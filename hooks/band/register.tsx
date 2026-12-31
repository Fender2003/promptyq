import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { BandMode, PromptyQBandState } from './types'
import { buildCapuRailSvg, capuAltText, nextCapuSpot } from './capu'
import {
  BAND_MODES,
  EMPTY_BAND,
  baseName,
  buildBandCols,
  buildBandSvg,
  extractCacheUpdatedAt,
  fmtTurns,
  healthDisplay,
  healthTone,
  normalizeMode,
  parseScorePayload,
  resolveSessionProject,
  scoreTone,
} from './metrics'

const band = atom({ plugin: 'promptyq', key: 'band' } as const, EMPTY_BAND)
const load = async ($: EngineInterface): Promise<PromptyQBandState> => ({
  ...EMPTY_BAND,
  ...(await read($, band)),
})

const MODE_LABELS: Record<BandMode, string> = {
  off: 'Off',
  on: 'Live',
}

const homeDir = async ($: EngineInterface): Promise<string> =>
  (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? ''

const promptyqDir = async ($: EngineInterface): Promise<string> => {
  const override = await $.env.get('PROMPTYQ_HOME')
  if (override && override.trim() !== '') return override.trim().replace(/\/+$/, '')
  return `${await homeDir($)}/.promptyq`
}

// macOS GUI apps (Claude Desktop) often launch with a minimal PATH that omits ~/.local/bin.
async function resolvePqBin($: EngineInterface): Promise<string> {
  const pqHome = await promptyqDir($)
  const home = await homeDir($)
  const candidates = [
    `${pqHome}/venv/bin/pq`,
    `${pqHome}/bin/pq`,
    `${pqHome}/venv/Scripts/pq.exe`,
    `${home}/.local/bin/pq`,
    `${home}/.local/bin/pq.cmd`,
  ]
  for (const cand of candidates) {
    if (cand && (await $.fs.exists(cand).catch(() => false))) return cand
  }
  return 'pq'
}

async function resolveProjectRoot($: EngineInterface): Promise<string> {
  const pqHome = await promptyqDir($)
  const [cwd, repo, regRaw] = await Promise.all([
    $.session.cwd().catch(() => ''),
    $.session.repo().catch(() => null),
    $.fs.read(`${pqHome}/projects.json`).catch(() => ''),
  ])
  const resolved = resolveSessionProject(regRaw, cwd || '', repo?.root)
  return resolved.root
}

async function readLocalSnapshot($: EngineInterface, forceFetch = false): Promise<Partial<PromptyQBandState>> {
  const pqHome = await promptyqDir($)
  const [cwd, repo, regRaw] = await Promise.all([
    $.session.cwd().catch(() => ''),
    $.session.repo().catch(() => null),
    $.fs.read(`${pqHome}/projects.json`).catch(() => ''),
  ])
  const { entry, root } = resolveSessionProject(regRaw, cwd || '', repo?.root)

  const projectId = entry?.id ?? ''
  const projectName = entry?.name || baseName(root) || 'project'
  const projectPath = entry?.path || root
  const enabled = entry ? entry.enabled : false

  let scoreData: Partial<PromptyQBandState> | null = null
  if (projectId !== '' && !forceFetch) {
    const cacheRaw = await $.fs.read(`${pqHome}/score_cache/${projectId}.json`).catch(() => '')
    scoreData = parseScorePayload(cacheRaw)
  }

  if (enabled && forceFetch) {
    const pqBin = await resolvePqBin($)
    const dirArgs = projectPath ? ['--project-dir', projectPath] : []
    // Flush recent transcript + spool events before reading scores so `turn.complete`
    // and Refresh always observe the latest assistant usage and never show stale `cache --`.
    let res = await $.process.run([pqBin, 'score', '--flush', '--surface', 'claude_plugin', '--json', ...dirArgs]).catch(() => undefined)
    // Backwards-compatible fallback ONLY when an older `pq` binary rejects `--surface` or `--flush` (argparse exit 2),
    // so offline/network failures (exit 1) never double the timeout inside `turn.complete`.
    if (res && res.exitCode === 2 && String(res.stderr || '').includes('--surface')) {
      res = await $.process.run([pqBin, 'score', '--flush', '--json', ...dirArgs]).catch(() => undefined)
    }
    if (res && res.exitCode === 2 && String(res.stderr || '').includes('--flush')) {
      await $.process.run([pqBin, 'flush']).catch(() => undefined)
      res = await $.process.run([pqBin, 'score', '--json', ...dirArgs]).catch(() => undefined)
    }
    if (res && res.exitCode === 0 && res.stdout.trim() !== '') {
      const liveParsed = parseScorePayload(res.stdout)
      if (liveParsed) scoreData = liveParsed
    }
    if (projectId !== '' && scoreData === null) {
      const cacheRaw = await $.fs.read(`${pqHome}/score_cache/${projectId}.json`).catch(() => '')
      scoreData = parseScorePayload(cacheRaw)
    }
  }

  return {
    projectId,
    projectName,
    projectPath,
    enabled,
    ...(scoreData ?? { hasData: false }),
  }
}

async function syncBand($: EngineInterface, forceFetch = false): Promise<PromptyQBandState> {
  const snap = await readLocalSnapshot($, forceFetch)
  const savedMode = normalizeMode(await $.store.get('mode').catch(() => undefined), 'on')
  const savedDetails = await $.store.get('details').catch(() => undefined)
  const details = typeof savedDetails === 'boolean' ? savedDetails : true
  const savedCapu = await $.store.get('capu').catch(() => undefined)
  const capuVisible = typeof savedCapu === 'boolean' ? savedCapu : true
  const effectiveMode: BandMode = snap.enabled === false && savedMode !== 'off' ? 'off' : savedMode
  const effectiveEnabled = effectiveMode === 'off' ? false : Boolean(snap.enabled)

  return update($, band, cur => {
    const sameEnabledProject =
      effectiveEnabled && Boolean(snap.projectId) && cur.projectId === snap.projectId
    const baseState = sameEnabledProject ? { ...EMPTY_BAND, ...cur } : { ...EMPTY_BAND }
    const curSpot = cur.capuSpot ?? 0
    return {
      ...baseState,
      ...snap,
      enabled: effectiveEnabled,
      mode: effectiveMode,
      details,
      capuVisible,
      // Collapse prevSpot === curSpot on background syncs so Capu stays calmly perched
      // and only plays a movement transition when the user clicks Refresh.
      capuSpot: curSpot,
      capuPrevSpot: curSpot,
      capuTick: cur.capuTick ?? 0,
    }
  })
}

async function hydrateAndMaybeFetch(
  $: EngineInterface,
  queueRefresh: (fn: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const state = await syncBand($, false)
  if (state.enabled && !state.hasData && state.mode !== 'off') {
    await queueRefresh(async () => {
      await syncBand($, true)
    })
  }
}

export const register: Register = on => {
  let pendingRefresh = Promise.resolve()
  const queueRefresh = (fn: () => Promise<void>) => {
    pendingRefresh = pendingRefresh.then(fn, fn).catch(() => {})
    return pendingRefresh
  }

  on('session.start', async ($, e, next) => {
    await hydrateAndMaybeFetch($, queueRefresh).catch(() => {})
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: ['clear', 'resume', 'branch'] }, async ($, e, next) => {
    const prev = await $.session.id().catch(() => '')
    const result = await next(e)
    const after = await $.session.id().catch(() => '')
    if (after !== prev) {
      await hydrateAndMaybeFetch($, queueRefresh).catch(() => {})
    }
    return result
  }).catch(($, e, next) => next(e))

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    // Only refresh on main-thread turns, never subagent turns; await while `$` is live
    // so Claude's mod runtime does not revoke `$` before flush + score fetch finishes.
    if (e.agentId === undefined) {
      await queueRefresh(async () => {
        const cur = await load($)
        if (cur.mode !== 'off') {
          await syncBand($, true)
        }
      })
    }
    return result
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    // Coexist cleanly with other AbovePrompt plugins by stacking above them.
    const below = await next(e).catch(() => undefined)

    let b = await load($)
    // Pure read-only sync with external score_cache refreshes (e.g. PromptyQ.app or `pq score`)
    // whenever score_cache carries a newer explicit `updated_at` timestamp. Never mutate state
    // inside `ui.render` because Claude's mod engine enforces pure drawing hooks.
    if (b.enabled && b.mode !== 'off' && b.projectId) {
      const pqHome = await promptyqDir($)
      const cacheRaw = await $.fs.read(`${pqHome}/score_cache/${b.projectId}.json`).catch(() => '')
      const cacheTs = extractCacheUpdatedAt(cacheRaw)
      if (cacheTs !== null && cacheTs > (b.updatedAt ?? 0)) {
        const parsedCache = parseScorePayload(cacheRaw)
        if (parsedCache && parsedCache.hasData) {
          const spot = b.capuSpot ?? 0
          b = {
            ...b,
            ...parsedCache,
            updatedAt: cacheTs,
            capuSpot: spot,
            capuPrevSpot: spot,
          }
        }
      }
    }

    const setMode = async (mode: BandMode) => {
      const pqBin = await resolvePqBin($)
      const root = b.projectPath || (await resolveProjectRoot($))
      await $.store.set('mode', mode).catch(() => {})

      if (mode === 'off') {
        await update($, band, cur => {
          const spot = cur.capuSpot ?? 0
          return { ...cur, mode: 'off' as const, enabled: false, capuSpot: spot, capuPrevSpot: spot }
        })
        if (root) {
          await $.process.run([pqBin, 'disable', root]).catch(() => undefined)
        }
        await $.process.run([pqBin, 'bar', 'off']).catch(() => undefined)
        return
      }

      const wasDisabled = !b.enabled
      await update($, band, cur => {
        const spot = cur.capuSpot ?? 0
        return {
          ...cur,
          mode: 'on' as const,
          enabled: true,
          capuSpot: spot,
          capuPrevSpot: spot,
        }
      })
      if (wasDisabled && root) {
        await $.process.run([pqBin, 'enable', root]).catch(() => undefined)
      }
      await $.process.run([pqBin, 'bar', 'full']).catch(() => undefined)
      await syncBand($, true).catch(() => {})
    }

    const toggleDetails = async () => {
      const nextDetails = !b.details
      await $.store.set('details', nextDetails).catch(() => {})
      await update($, band, cur => {
        const spot = cur.capuSpot ?? 0
        return { ...cur, details: nextDetails, capuSpot: spot, capuPrevSpot: spot }
      })
    }

    const toggleCapu = async () => {
      const nextCapu = !b.capuVisible
      await $.store.set('capu', nextCapu).catch(() => {})
      await update($, band, cur => {
        const spot = cur.capuSpot ?? 0
        return { ...cur, capuVisible: nextCapu, capuSpot: spot, capuPrevSpot: spot }
      })
    }

    const refreshNow = async () => {
      await syncBand($, true).catch(() => {})
      await update($, band, cur => {
        const prev = cur.capuSpot ?? 0
        if (cur.mode === 'off' || cur.capuVisible === false) {
          return { ...cur, capuSpot: prev, capuPrevSpot: prev }
        }
        return {
          ...cur,
          capuPrevSpot: prev,
          capuSpot: nextCapuSpot(prev),
          capuTick: (cur.capuTick ?? 0) + 1,
        }
      })
      $.ui.toast('Scores refreshed')
    }

    const { Box, Text, Button } = $.ui.resolve(e)
    const width = e.surface === 'terminal' ? e.props.bodyColumns : undefined
    const stack = (mine: NonNullable<typeof below>) =>
      below ? (
        <Box flexDirection="column">
          {mine}
          {below}
        </Box>
      ) : (
        mine
      )

    let capuRail: ReturnType<typeof Box> | undefined
    if (e.surface === 'desktop' && b.capuVisible) {
      const { Svg } = $.ui.resolve(e)
      const isOff = b.mode === 'off'
      const capuOpts = {
        alert: b.threadStatus === 'polluted',
        celebratory: (b.overallScore ?? 0) >= 80,
        threadStatus: b.threadStatus,
        overallScore: b.overallScore,
        efficiencyScore: b.efficiencyScore,
        kvCacheHitPct: b.kvCacheHitPct,
        wastePct: b.wastePct,
        domainGaps: b.domainGaps,
      }
      capuRail = (
        <Svg
          source={buildCapuRailSvg(b.capuSpot, b.capuPrevSpot, b.capuTick, isOff, 720, capuOpts)}
          alt={capuAltText(b.capuSpot, isOff, b.capuTick, capuOpts)}
        />
      )
    }

    const capuToggle =
      e.surface === 'desktop' ? (
        <Button
          key="pq-capu-toggle"
          plain
          {...(b.capuVisible ? {} : { dimColor: true })}
          label={b.capuVisible ? 'Capu ▴' : 'Capu ▾'}
          onPress={toggleCapu}
        />
      ) : undefined

    if (!b.details) {
      const craftStr = b.overallScore !== null ? `Craft ${b.overallScore}` : 'Craft --'
      const effStr = b.efficiencyScore !== null ? `Eff ${b.efficiencyScore}` : 'Eff --'
      const cacheStr = b.kvCacheHitPct !== null ? `${b.kvCacheHitPct}% cache` : ''
      const ctxStr = healthDisplay(b.threadStatus)
      const aiStr = b.mastery.assistedPct !== null ? `AI ${b.mastery.assistedPct}%` : ''
      const turnsStr = fmtTurns(b.turnsToGreen)

      return stack(
        <Box flexDirection="column" width={width}>
          {capuRail}
          <Box flexDirection="row" alignItems="center" gap={2} width={width}>
            <Button key="pq-mode" plain onPress={toggleDetails}>
              <Text color={b.mode === 'off' ? 'inactive' : 'suggestion'}>●</Text> {MODE_LABELS[b.mode]}
            </Button>
            {b.mode === 'off' ? (
              <Text dimColor>{b.projectName || 'project'} paused</Text>
            ) : (
              <Box flexDirection="row" alignItems="center" gap={2}>
                <Text bold color={scoreTone(b.overallScore)}>
                  {craftStr}
                </Text>
                <Text color={scoreTone(b.efficiencyScore)}>{effStr}</Text>
                {cacheStr !== '' ? <Text dimColor>{cacheStr}</Text> : undefined}
                <Text color={healthTone(b.threadStatus)}>{ctxStr}</Text>
                {aiStr !== '' ? <Text dimColor>{aiStr}</Text> : undefined}
                {turnsStr !== '' ? <Text dimColor>{turnsStr}</Text> : undefined}
              </Box>
            )}
            <Box flexGrow={1} />
            {capuToggle}
            <Button key="pq-refresh" plain label="Refresh" onPress={refreshNow} />
            <Button key="pq-toggle" plain label="▾" onPress={toggleDetails} />
          </Box>
        </Box>,
      )
    }

    const cols = buildBandCols(b)

    let body: ReturnType<typeof Box>
    if (b.mode === 'off') {
      body = (
        <Box flexDirection="column">
          <Text dimColor>
            Tracking paused for {b.projectName || 'this project'}. Click Live to enable.
          </Text>
        </Box>
      )
    } else if (e.surface === 'desktop') {
      const { Svg } = $.ui.resolve(e)
      body = (
        <Svg
          source={buildBandSvg(cols, b.habits, true)}
          alt={cols.map(c => `${c.label} ${c.value}`).join(', ')}
        />
      )
    } else {
      const colW = width === undefined ? undefined : Math.max(10, Math.floor(width / cols.length) - 2)
      body = (
        <Box flexDirection="column">
          <Text dimColor wrap="truncate-end">
            {'─'.repeat(Math.max(20, e.props.bodyColumns ?? 72))}
          </Text>
          <Box flexDirection="row" gap={2}>
            {cols.map(c => (
              <Box
                key={c.key}
                flexDirection="column"
                {...(colW === undefined ? { flexGrow: 1 } : { width: colW })}
              >
                <Text dimColor>{c.label}</Text>
                <Text bold color={c.tone}>
                  {c.value}
                </Text>
                <Text dimColor wrap="truncate-end">
                  {c.sub}
                </Text>
              </Box>
            ))}
          </Box>
          {b.habits.length > 0 ? (
            <Box flexDirection="row" gap={2}>
              {b.habits.slice(0, 5).map(h => (
                <Text key={h.shortLabel} dimColor>
                  {h.shortLabel}{' '}
                  <Text bold color={scoreTone(h.score)}>
                    {h.score !== null ? String(h.score) : '--'}
                  </Text>
                </Text>
              ))}
            </Box>
          ) : undefined}
        </Box>
      )
    }

    return stack(
      <Box flexDirection="column" width={width} gap={e.surface === 'desktop' ? 1 : 0}>
        {capuRail}
        <Box flexDirection="row" alignItems="center" gap={1}>
          {BAND_MODES.map(m => (
            <Button
              key={`pq-mode-${m}`}
              label={MODE_LABELS[m]}
              {...(m === b.mode ? { variant: 'primary' as const } : { plain: true as const, dimColor: true })}
              onPress={() => setMode(m)}
            />
          ))}
          <Box flexGrow={1} />
          {capuToggle}
          <Button key="pq-refresh" plain label="Refresh" onPress={refreshNow} />
          <Button key="pq-toggle" plain label="▴" onPress={toggleDetails} />
        </Box>
        {body}
      </Box>,
    )
  }).catch(($, e, next) => next(e))
}
