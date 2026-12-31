import { describe, expect, mock, test } from 'claude-code/testing'

import {
  CAPU_ACTIONS,
  CAPU_BAD_MANEUVERS,
  CAPU_BAD_VIGNETTES,
  CAPU_GOOD_MANEUVERS,
  CAPU_GOOD_VIGNETTES,
  CAPU_MANEUVERS,
  CAPU_PERCHES,
  CAPU_SPOTS,
  CAPU_STANCES,
  CAPU_VARIETY_PERIOD,
  CAPU_VIGNETTES,
  MAX_CAPU_SVG_CHARS,
  buildCapuRailSvg,
  capuAltText,
  nextCapuSpot,
  normalizeCapuSpot,
  resolveCapuTier,
  selectCapuAction,
  selectCapuManeuver,
  selectCapuScene,
  selectCapuStance,
  selectCapuVignette,
} from '../hooks/band/capu'
import { sampleManeuver } from '../hooks/band/capu-maneuvers'
import { applyVignetteChoreography } from '../hooks/band/capu-vignettes'
import { perchX } from '../hooks/band/capu-types'
import {
  EMPTY_BAND,
  baseName,
  buildBandCols,
  buildBandSvg,
  extractCacheUpdatedAt,
  healthDisplay,
  healthTone,
  isScratchWorkspacePath,
  lowestHabit,
  normalizeMode,
  parseScorePayload,
  resolveProjectFromRegistry,
  resolveSessionProject,
} from '../hooks/band/metrics'

describe('PromptyQ AbovePrompt Band helpers', () => {
  test('resolveProjectFromRegistry uses longest path prefix and handles slashes', () => {
    const reg = JSON.stringify({
      projects: {
        root: { id: 'root1', name: '/', path: '/', enabled: false },
        parent: { id: 'p1', name: 'workspace', path: '/Users/dhruv/work', enabled: false },
        child: { id: 'p2', name: 'wayfarer', path: '/Users/dhruv/work/wayfarer', enabled: true },
      },
    })
    const hit = resolveProjectFromRegistry(reg, '/Users/dhruv/work/wayfarer/src/app')
    expect(hit).toEqual({
      id: 'p2',
      name: 'wayfarer',
      path: '/Users/dhruv/work/wayfarer',
      enabled: true,
    })
    expect(resolveProjectFromRegistry(reg, '/Users/dhruv/other')).toBeNull()
    expect(resolveProjectFromRegistry('{bad json', '/Users/dhruv/work')).toBeNull()
  })

  test('isScratchWorkspacePath, baseName, and resolveProjectFromRegistry handle folderless/scratch sessions on macOS and Windows', () => {
    expect(isScratchWorkspacePath('/Users/dhruv/Library/Application Support/Claude/scratch-workspaces/abc')).toBe(true)
    expect(isScratchWorkspacePath('C:\\Users\\dhruv\\AppData\\Roaming\\Claude\\scratch-workspaces\\xyz')).toBe(true)
    expect(isScratchWorkspacePath('/Users/dhruv/.t3/scratch/empty')).toBe(true)
    expect(isScratchWorkspacePath('/tmp/quick-chat')).toBe(true)
    expect(isScratchWorkspacePath('/Users/dhruv/code/promptIQ_3.0')).toBe(false)

    expect(baseName('/Users/dhruv/Library/Application Support/Claude/scratch-workspaces/abc')).toBe('General / Scratch')
    expect(baseName('C:\\Users\\dhruv\\code\\promptIQ_3.0')).toBe('promptIQ_3.0')

    const reg = JSON.stringify({
      projects: {
        'general-scratch': { id: 'general-scratch', name: 'General / Scratch', path: '', enabled: true },
        p2: { id: 'p2', name: 'wayfarer', path: '/Users/dhruv/work/wayfarer', enabled: true },
      },
    })
    const scratchHit = resolveProjectFromRegistry(
      reg,
      '/Users/dhruv/Library/Application Support/Claude/scratch-workspaces/session-1'
    )
    expect(scratchHit).toEqual({
      id: 'general-scratch',
      name: 'General / Scratch',
      path: '/Users/dhruv/Library/Application Support/Claude/scratch-workspaces/session-1',
      enabled: true,
    })
  })

  test('parseScorePayload reads both score_cache and full pq score --json payloads', () => {
    const cacheRaw = JSON.stringify({
      project_name: 'wayfarer',
      overall_score: 67,
      efficiency_score: 70,
      kv_cache_hit_pct: 100,
      waste_pct: 2,
      thread_status: 'watch',
      context_pct: 92,
      turns_to_green: 2.0,
      domain_gaps: 1,
      categories: [
        { label: 'Prompt Clarity', score: 57 },
        { label: 'Plan & Scope', score: 72 },
        { label: 'Testing & Debug', score: 77 },
        { label: 'Security & Quality', score: 76 },
        { label: 'Token & Context', score: 70 },
      ],
      mastery: { assisted_pct: 59, indep_pct: null, survival_14d_pct: null },
    })
    const parsed = parseScorePayload(cacheRaw)
    expect(parsed).not.toBeNull()
    expect(parsed?.overallScore).toBe(67)
    expect(parsed?.efficiencyScore).toBe(70)
    expect(parsed?.kvCacheHitPct).toBe(100)
    expect(parsed?.wastePct).toBe(2)
    expect(parsed?.threadStatus).toBe('watch')
    expect(parsed?.contextPct).toBe(92)
    expect(parsed?.domainGaps).toBe(1)
    expect(parsed?.habits?.length).toBe(5)
    expect(lowestHabit(parsed?.habits ?? [])?.shortLabel).toBe('Clarity')

    const liveRaw = JSON.stringify({
      project: { id: 'abc', name: 'demo' },
      coach_view: {
        overall_score: 84,
        efficiency_score: 88,
        kv_cache_hit_pct: 95,
        waste_pct: 4,
        thread_health: { status: 'watch', context_polluted: true, avg_turns_to_green: 1.5, context_pct: 96 },
        categories: [{ label: 'Prompt Clarity', score: 85 }],
      },
      active_domains: [{ domain: 'api', gap_count: 2 }],
      mastery: { assisted_pct: 70, indep_pct: 45, survival_14d_pct: 82 },
    })
    const live = parseScorePayload(liveRaw)
    expect(live?.threadStatus).toBe('polluted')
    expect(live?.domainGaps).toBe(2)
    expect(live?.mastery).toEqual({ assistedPct: 70, soloPct: 45, survival14dPct: 82 })
  })

  test('buildBandCols and buildBandSvg render 4 KPI columns + 5 habits and escape XML safely', () => {
    const state = {
      ...EMPTY_BAND,
      mode: 'on' as const,
      enabled: true,
      hasData: true,
      projectName: 'way<farer>&"x"',
      overallScore: 67,
      efficiencyScore: 70,
      kvCacheHitPct: 100,
      wastePct: 2,
      threadStatus: 'watch',
      contextPct: 92,
      turnsToGreen: 2.0,
      habits: [
        { label: 'Prompt Clarity', shortLabel: 'Clarity', score: 57 },
        { label: 'Plan & Scope', shortLabel: 'Plan', score: 72 },
        { label: 'Testing & Debug', shortLabel: 'Testing', score: 77 },
        { label: 'Security & Quality', shortLabel: 'Security', score: 76 },
        { label: 'Token & Context', shortLabel: 'Context', score: 70 },
      ],
      mastery: { assistedPct: 59, soloPct: 48, survival14dPct: 81 },
    }
    const cols = buildBandCols(state)
    expect(cols.map(c => c.key)).toEqual(['craft', 'efficiency', 'context', 'mastery'])
    expect(cols[0]?.value).toBe('67/100')
    expect(cols[0]?.sub).toBe('lowest: Clarity 57')
    expect(cols[1]?.sub).toBe('100% cache · 2% waste')
    expect(cols[2]?.value).toBe('watch')
    expect(cols[2]?.tone).toBe('warning')
    expect(cols[3]?.value).toBe('59% AI')

    const svgFull = buildBandSvg(cols, state.habits, true)
    expect(svgFull).toContain('height="96"')
    expect(svgFull).toContain('Clarity')
    expect(svgFull).toContain('Security')
    expect(svgFull).not.toContain('<farer>')

    const svgLite = buildBandSvg(cols, state.habits, false)
    expect(svgLite).toContain('height="66"')
    expect(svgLite).not.toContain('Security')
  })

  test('normalizeMode, healthDisplay, and healthTone', () => {
    expect(normalizeMode('on')).toBe('on')
    expect(normalizeMode('live')).toBe('on')
    expect(normalizeMode('full')).toBe('on')
    expect(normalizeMode('lite')).toBe('on')
    expect(normalizeMode('compact')).toBe('on')
    expect(normalizeMode('off')).toBe('off')
    expect(normalizeMode('paused')).toBe('off')
    expect(normalizeMode('unknown', 'on')).toBe('on')

    expect(healthDisplay('watch')).toBe('watch')
    expect(healthTone('watch')).toBe('warning')
    expect(healthTone('polluted')).toBe('error')
    expect(healthTone('clean')).toBe('success')
  })

  test('session.start hydrates local cache without blocking on pq subprocess', async ($, on) => {
    mock.store(on)
    on('env.get', (_$, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.repo', () => ({ value: { root: '/repo/wayfarer' } }) as never)
    on('session.id', () => ({ value: 's1' }))
    const spawned: (readonly string[])[] = []
    on('process.run', (_$, e) => {
      spawned.push(e.argv)
      return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    })
    on('fs.read', (_$, e) => {
      if (e.path.endsWith('projects.json')) {
        return {
          value: JSON.stringify({
            projects: { p1: { id: 'p1', name: 'wayfarer', path: '/repo/wayfarer', enabled: true } },
          }),
        }
      }
      if (e.path.endsWith('/score_cache/p1.json')) {
        return {
          value: JSON.stringify({
            project_name: 'wayfarer',
            overall_score: 67,
            efficiency_score: 70,
            kv_cache_hit_pct: 100,
            waste_pct: 2,
            thread_status: 'watch',
            context_pct: 92,
            turns_to_green: 2.0,
            categories: [{ label: 'Prompt Clarity', score: 57 }],
            mastery: { assisted_pct: 59, indep_pct: null, survival_14d_pct: null },
          }),
        }
      }
      return { deny: 'missing' } as never
    })
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    await $.session.start({ cwd: '/repo/wayfarer', surface: null } as never)
    expect(spawned).toEqual([])
  })

  test('Capu collapse toggle persists capuVisible via store, hides Capu rail on desktop, omits toggle on terminal, and survives background sync', async ($, on) => {
    const storeMap = new Map<string, unknown>()
    on('store.get', (_$, e) => ({ value: storeMap.get(e.key) }) as never)
    on('store.set', (_$, e) => {
      storeMap.set(e.key, e.value)
      return { value: undefined } as never
    })
    on('env.get', (_$, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.repo', () => ({ value: { root: '/repo/wayfarer' } }) as never)
    on('session.id', () => ({ value: 's-capu' }))
    on('ui.toast', () => ({ value: undefined }) as never)
    on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '' } }) as never)
    on('fs.exists', () => ({ value: false }) as never)
    on('fs.read', (_$, e) => {
      if (e.path.endsWith('projects.json')) {
        return {
          value: JSON.stringify({
            projects: { p1: { id: 'p1', name: 'wayfarer', path: '/repo/wayfarer', enabled: true } },
          }),
        }
      }
      if (e.path.endsWith('/score_cache/p1.json')) {
        return {
          value: JSON.stringify({
            project_name: 'wayfarer',
            overall_score: 74,
            efficiency_score: 79,
            kv_cache_hit_pct: 94,
            waste_pct: 4,
            thread_status: 'clean',
            context_pct: 52,
            turns_to_green: 1.6,
            categories: [{ label: 'Prompt Clarity', score: 71 }],
            mastery: { assisted_pct: 68, indep_pct: 57, survival_14d_pct: 86 },
          }),
        }
      }
      return { deny: 'missing' } as never
    })
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    on('ui.render', () => ({ type: 'Text', children: [''] }) as never)

    await $.session.start({ cwd: '/repo/wayfarer', surface: null } as never)

    const collectNodes = (node: unknown, out: Record<string, unknown>[] = []): Record<string, unknown>[] => {
      if (!node || typeof node !== 'object') return out
      if (Array.isArray(node)) {
        for (const child of node) collectNodes(child, out)
        return out
      }
      const rec = node as Record<string, unknown>
      out.push(rec)
      if (rec.children !== undefined) collectNodes(rec.children, out)
      if (rec.props && typeof rec.props === 'object') {
        const p = rec.props as Record<string, unknown>
        if (p.children !== undefined) collectNodes(p.children, out)
      }
      return out
    }

    const propOf = (node: Record<string, unknown>, key: string): unknown => {
      if (key in node) return node[key]
      if (node.props && typeof node.props === 'object') return (node.props as Record<string, unknown>)[key]
      return undefined
    }

    const desktopEvent = { component: 'AbovePrompt', surface: 'desktop', props: { hasSurvey: false } } as never
    const terminalEvent = { component: 'AbovePrompt', surface: 'terminal', props: { hasSurvey: false, bodyColumns: 80 } } as never

    // 1. Desktop default: Capu SVG rail rendered + `Capu ▴` button visible
    const treeOpen = await $.ui.render(desktopEvent)
    const nodesOpen = collectNodes(treeOpen)
    const capuSvgOf = (nodes: Record<string, unknown>[]) =>
      nodes.find(n => typeof propOf(n, 'source') === 'string' && String(propOf(n, 'source')).includes('height="112"'))
    const findToggle = (nodes: Record<string, unknown>[]) =>
      nodes.find(n => propOf(n, 'label') === 'Capu ▴' || propOf(n, 'label') === 'Capu ▾')

    expect(capuSvgOf(nodesOpen)).toBeDefined()
    expect(propOf(findToggle(nodesOpen)!, 'label')).toBe('Capu ▴')

    // 2. Press `Capu ▴`: persists `capu=false` and hides Capu rail while showing `Capu ▾`
    await $.ui.press({ plugin: 'promptyq', key: 'pq-capu-toggle' } as never)
    expect(storeMap.get('capu')).toBe(false)

    const treeCollapsed = await $.ui.render(desktopEvent)
    const nodesCollapsed = collectNodes(treeCollapsed)
    expect(capuSvgOf(nodesCollapsed)).toBeUndefined()
    expect(propOf(findToggle(nodesCollapsed)!, 'label')).toBe('Capu ▾')

    // 3. Pressing Refresh while collapsed keeps Capu hidden and preserves `capu=false`
    await $.ui.press({ plugin: 'promptyq', key: 'pq-refresh' } as never)
    const treeAfterRefresh = await $.ui.render(desktopEvent)
    expect(capuSvgOf(collectNodes(treeAfterRefresh))).toBeUndefined()
    expect(storeMap.get('capu')).toBe(false)

    // 4. Re-hydrating session (background syncBand) preserves `capu=false`
    await $.session.start({ cwd: '/repo/wayfarer', surface: null } as never)
    const treeAfterSync = await $.ui.render(desktopEvent)
    expect(capuSvgOf(collectNodes(treeAfterSync))).toBeUndefined()

    // 5. Pressing `Capu ▾` expands Capu back calmly at rest (no animation replay)
    await $.ui.press({ plugin: 'promptyq', key: 'pq-capu-toggle' } as never)
    expect(storeMap.get('capu')).toBe(true)
    const treeReopened = await $.ui.render(desktopEvent)
    const reopenedSvg = capuSvgOf(collectNodes(treeReopened))
    expect(reopenedSvg).toBeDefined()
    expect(String(propOf(reopenedSvg!, 'source'))).not.toContain('fill="freeze"')
    expect(propOf(findToggle(collectNodes(treeReopened))!, 'label')).toBe('Capu ▴')

    // 6. Pressing Refresh 19 times consecutively while Capu is VISIBLE must NEVER fail Claude's
    //    AbovePrompt <Svg> validator (131,072-char cap): every single refresh renders both the
    //    animated Capu rail and the Refresh button intact across all 7 maneuvers, 7 stances, and 19 vignettes.
    for (let step = 1; step <= 19; step++) {
      await $.ui.press({ plugin: 'promptyq', key: 'pq-refresh' } as never)
      const treeAnim = await $.ui.render(desktopEvent)
      const nodesAnim = collectNodes(treeAnim)
      const animSvgNode = capuSvgOf(nodesAnim)
      expect(animSvgNode).toBeDefined()
      const animSrc = String(propOf(animSvgNode!, 'source'))
      expect(animSrc.length).toBeLessThanOrEqual(MAX_CAPU_SVG_CHARS)
      expect(animSrc.length).toBeLessThan(131_072)
      expect(animSrc).toContain('fill="freeze" repeatCount="1"')
      const refreshBtn = nodesAnim.find(n => propOf(n, 'label') === 'Refresh')
      expect(refreshBtn).toBeDefined()
    }

    // 7. Terminal surface never shows Capu rail or desktop-only Capu toggle
    const treeTerm = await $.ui.render(terminalEvent)
    const nodesTerm = collectNodes(treeTerm)
    expect(capuSvgOf(nodesTerm)).toBeUndefined()
    expect(findToggle(nodesTerm)).toBeUndefined()
  })

  test('Capu v2 hangs above and below tapered branch with 11,172 non-repeating smooth tech scenes, zero sudden jumps, and under-branch hammock sleep', () => {
    expect(EMPTY_BAND.capuVisible).toBe(true)
    expect(CAPU_PERCHES.length).toBe(7)
    expect(CAPU_SPOTS.length).toBe(12)
    expect(CAPU_MANEUVERS.length).toBe(7)
    expect(CAPU_ACTIONS.length).toBe(7)
    expect(CAPU_STANCES.length).toBe(7)
    expect(CAPU_VIGNETTES.length).toBe(19)
    expect(CAPU_VARIETY_PERIOD).toBe(11_172)

    expect(nextCapuSpot(0)).toBe(1)
    expect(nextCapuSpot(11)).toBe(0)
    expect(normalizeCapuSpot(-1)).toBe(11)
    expect(normalizeCapuSpot(Number.NaN)).toBe(0)
    expect(normalizeCapuSpot(Number.POSITIVE_INFINITY)).toBe(0)
    expect(selectCapuAction(1)).toBe('under_brachiate')
    expect(selectCapuStance(0)).toBe('perch_sit')
    expect(selectCapuStance(1)).toBe('hang_tail_invert')
    expect(selectCapuVignette(1)).toBe('diff_magnifier')
    expect(selectCapuAction(Number.NaN)).toBe('under_brachiate')

    // Every arrival spot matches its natural arrival travel direction (zero paper-thin pancake flips!)
    expect(CAPU_SPOTS[0]!.facing).toBe(1)
    for (let i = 1; i < CAPU_SPOTS.length; i++) {
      const prev = i - 1
      const moveDir = CAPU_SPOTS[i]!.xFrac >= CAPU_SPOTS[prev]!.xFrac ? 1 : -1
      expect(CAPU_SPOTS[i]!.facing).toBe(moveDir)
    }

    // Mathematical proof of full 11,172-refresh non-repeating variety with zero consecutive repeats on any dimension
    const seenScenes = new Set<string>()
    let simSpot = 0
    let prevMan = ''
    let prevSt = selectCapuStance(0)
    let prevVig = ''
    for (let t = 1; t <= CAPU_VARIETY_PERIOD; t++) {
      const nxt = nextCapuSpot(simSpot)
      const sc = selectCapuScene(nxt, simSpot, t)
      expect(sc.maneuver).not.toBe(prevMan)
      expect(sc.endStance).not.toBe(prevSt)
      expect(sc.vignette).not.toBe(prevVig)
      prevMan = sc.maneuver
      prevSt = sc.endStance
      prevVig = sc.vignette
      const key = `${sc.fromSpot}->${sc.toSpot}|${sc.maneuver}|${sc.endStance}|${sc.vignette}`
      seenScenes.add(key)
      simSpot = nxt
    }
    expect(seenScenes.size).toBe(CAPU_VARIETY_PERIOD)
    expect(simSpot).toBe(0)

    // Idle perches at rest: calm (no fill="freeze"), renders both above-branch AND under-branch hanging resting stances
    // plus calm resting dev props (magnifying glass at tick 1, espresso at tick 3) matching transition freeze!
    const idleAbove = buildCapuRailSvg(0, 0, 0, false)
    expect(idleAbove).toContain('width="720" height="112"')
    expect(idleAbove).not.toContain('fill="freeze"')
    expect(idleAbove).not.toContain('additive="sum"')
    expect(idleAbove).not.toContain('>z<')

    const idleHangInvert = buildCapuRailSvg(1, 1, 1, false)
    expect(idleHangInvert).toContain('rotate(158)')
    expect(idleHangInvert).toContain('#d49b54') // calm brass magnifying glass persists at rest!
    expect(idleHangInvert).not.toContain('fill="freeze"')
    expect(capuAltText(1, false, 1)).toContain('hanging upside-down by its tail')

    const idleHangOneArm = buildCapuRailSvg(3, 3, 3, false)
    expect(idleHangOneArm).toContain('rotate(-7)')
    expect(idleHangOneArm).toContain('#e7e0d2') // calm espresso mug persists at rest in free hand!
    expect(capuAltText(3, false, 3)).toContain('hanging casually by one arm')

    // Render and exhaustively validate all 49 de-correlated (7 maneuvers x 7 stances) refreshes
    // (also covers all 19 vignettes, both travel directions, and both smooth corner turnarounds!)
    expect(MAX_CAPU_SVG_CHARS).toBeLessThan(131_072)
    const actionSvgs: string[] = []
    let spot = 0
    for (let tick = 1; tick <= 49; tick++) {
      const next = nextCapuSpot(spot)
      const svg = buildCapuRailSvg(next, spot, tick, false)
      expect(svg.length).toBeLessThanOrEqual(110_000)
      expect(svg.length).toBeLessThanOrEqual(MAX_CAPU_SVG_CHARS)
      expect(svg).toContain('fill="freeze" repeatCount="1"')
      expect(svg).toContain('<animate attributeName="d"')
      expect(svg).not.toContain('additive="sum"')
      expect(svg).not.toContain('calcMode="discrete"')
      expect(svg).not.toContain('NaN')
      expect(svg).not.toContain('Infinity')
      actionSvgs.push(svg)
      spot = next
    }

    // Worst-case heavy scene (vine_pendulum + stack_brackets_juggle + alert + celebratory) stays well below 128 KiB
    const heavySvg = buildCapuRailSvg(10, 9, 202, false, 720, { alert: true, celebratory: true })
    expect(heavySvg.length).toBeLessThanOrEqual(110_000)
    expect(heavySvg).toContain('fill="freeze" repeatCount="1"')

    // Verify signature dev/tech vignettes render crisply
    expect(actionSvgs[0]).toContain('#d49b54') // tick 1: diff_magnifier brass lens
    expect(actionSvgs[1]).toContain('#38bdf8') // tick 2: mini_laptop_ship glowing terminal
    expect(actionSvgs[2]).toContain('#e7e0d2') // tick 3: espresso_sip ceramic cup
    expect(actionSvgs[3]).toContain('#22c55e') // tick 4: bug_squash emerald beetle
    expect(actionSvgs[4]).toContain('#f59e0b') // tick 5: git_branch_rebase conflict -> merged green
    expect(actionSvgs[4]).toContain('#4ade80')
    expect(actionSvgs[5]).toContain('#facc15') // tick 6: rubber_duck_debug
    expect(actionSvgs[6]).toContain('#bae6fd') // tick 7: cache_crystal_snatch
    expect(actionSvgs[8]).toContain('#94a3b8') // tick 9: context_broom_sweep
    expect(actionSvgs[9]).toContain('>:wq<') // tick 10: vim_escape!
    expect(actionSvgs[10]).toContain('#e2e8f0') // tick 11: paper_plane_deploy
    expect(actionSvgs[11]).toContain('>&#x03BB;<') // tick 12: stack_brackets_juggle
    expect(actionSvgs[13]).toContain('#64748b') // tick 14: lofi_headphones
    expect(actionSvgs[14]).toContain('#f97316') // tick 15: hotfix_spark
    expect(actionSvgs[15]).toContain('>LGTM<') // tick 16: lgtm_stamp!
    expect(actionSvgs[16]).toContain('url(#pqGold)') // tick 17: hex_acorn_snack
    expect(actionSvgs[17]).toContain('#6f4e37') // tick 18: coffee_bean_toss

    // Zero flat paper-squash flips anywhere across all 49 scenes!
    for (const svg of actionSvgs) {
      expect(svg).not.toContain('0.18 1;-1 1')
      expect(svg).not.toContain('0.08 1;-1 1')
    }

    // Wrap-around arrival 11 -> 0 (every 12th refresh) keeps left-facing (-1) on subsequent idle/sleep renders
    const wrapTrans = buildCapuRailSvg(0, 11, 60, false)
    const wrapIdle = buildCapuRailSvg(0, 0, 60, false)
    const wrapSleep = buildCapuRailSvg(0, 0, 60, true)
    expect(wrapTrans).toContain('transform="scale(-1,1)"')
    expect(wrapIdle).toContain('transform="scale(-1,1)"')
    expect(wrapSleep).toContain('transform="scale(-1,1)"')

    // Boundary width & NaN/Infinity guards (including narrow valid width=260 and long jump fallback)
    const boundarySvg = buildCapuRailSvg(Number.NaN, -5, 5, false, 200)
    expect(boundarySvg).toContain('width="720"')
    expect(boundarySvg).not.toContain('NaN')
    expect(boundarySvg).not.toContain('Infinity')
    expect(capuAltText(Number.NaN, false)).toContain('Capu')

    const narrowValidSvg = buildCapuRailSvg(2, 1, 2, false, 260)
    expect(narrowValidSvg).toContain('width="260"')
    expect(narrowValidSvg).not.toContain('NaN')

    const longJumpSvg = buildCapuRailSvg(6, 0, 1, false, 720)
    expect(longJumpSvg).toContain('dur="3.6s"')
    expect(longJumpSvg).not.toContain('NaN')

    const badTickSvg = buildCapuRailSvg(1, 0, Number.NaN, false)
    expect(badTickSvg).not.toContain('fill="freeze"')
    const infTickSvg = buildCapuRailSvg(1, 0, Number.POSITIVE_INFINITY, false)
    expect(infTickSvg).not.toContain('fill="freeze"')

    // AUTOMATED SMOOTHNESS & TOPOLOGY GATE across all 49 rendered SVGs:
    // 1. Invariant path command topology + consistent frame count across all uniform SMIL animations.
    // 2. Bounded frame-to-frame head displacement & rotation (mathematically proves zero sudden snaps/teleports!).
    const cmdSeq = (d: string) => d.replace(/[^A-Za-z]/g, '')
    const headAnimRe = /<animateTransform attributeName="transform" type="translate" values="([^"]+)" dur="[^"]+" fill="freeze" repeatCount="1"\/><g><animateTransform attributeName="transform" type="rotate" values="([^"]+)"/
    for (let idx = 0; idx < actionSvgs.length; idx++) {
      const svg = actionSvgs[idx]!
      const hm = svg.match(headAnimRe)
      expect(hm).not.toBeNull()
      const pts = hm![1]!.split(';').map(pair => {
        const [x, y] = pair.split(',').map(Number)
        return { x: x!, y: y! }
      })
      const angs = hm![2]!.split(';').map(Number)
      const expectedFrames = pts.length
      expect(expectedFrames).toBeGreaterThanOrEqual(55)
      expect(angs.length).toBe(expectedFrames)

      const pathAnimRe = /<path(?![^>]*\/>)[^>]*\sd="([^"]+)"[^>]*><animate attributeName="d" values="([^"]+)" dur="[^"]+" fill="freeze"/g
      let matched = 0
      for (const m of svg.matchAll(pathAnimRe)) {
        matched += 1
        const baseCmds = cmdSeq(m[1]!)
        const frames = m[2]!.split(';')
        expect(frames.length).toBe(expectedFrames)
        for (const frame of frames) {
          expect(cmdSeq(frame)).toBe(baseCmds)
        }
      }
      expect(matched).toBeGreaterThan(8)

      const tfAnimRe = /<animateTransform[^>]*values="([^"]+)" dur="[^"]+" fill="freeze"/g
      for (const m of svg.matchAll(tfAnimRe)) {
        expect(m[1]!.split(';').length).toBe(expectedFrames)
      }

      // Check head trajectory smoothness (max step <= 13px and max angle delta <= 22 deg per frame!)
      for (let f = 1; f < pts.length; f++) {
        const dist = Math.hypot(pts[f]!.x - pts[f - 1]!.x, pts[f]!.y - pts[f - 1]!.y)
        const dAng = Math.abs(angs[f]! - angs[f - 1]!)
        expect(dist).toBeLessThanOrEqual(13.0)
        expect(dAng).toBeLessThanOrEqual(22.0)
      }
    }

    // Tasteful telemetry mood cues (subtle amber thought-dots when polluted, refined gold sparkle when >= 80)
    const alertSvg = buildCapuRailSvg(1, 1, 0, false, 720, { alert: true })
    expect(alertSvg).toContain('#d97706')
    expect(alertSvg).not.toContain('>!<')
    expect(selectCapuVignette(4, { alert: true })).toBe('context_broom_sweep')
    expect(selectCapuVignette(8, { alert: true })).toBe('hotfix_spark')

    const celSvg = buildCapuRailSvg(1, 1, 0, false, 720, { celebratory: true })
    expect(celSvg).toContain('fill="#eab308"')

    // Sleep stays in place, suppresses mood hints, renders cozy under-branch hammock on hanging stances
    // and tail-draped bark nap on above-branch stances, keeping z/Z upright outside scale(-1,1)
    const sleepAbove = buildCapuRailSvg(2, 1, 0, true, 720, { alert: true, celebratory: true })
    expect(sleepAbove).toContain('>z<animate')
    expect(sleepAbove).toContain('>Z<animate')
    expect(sleepAbove).not.toContain('fill="#d97706"')
    expect(sleepAbove).not.toContain('fill="#eab308"')
    expect(sleepAbove).not.toContain('url(#pqHammock)')
    expect(capuAltText(2, true, 0)).toContain('curled asleep on the branch')

    const sleepHammock = buildCapuRailSvg(7, 6, 1, true, 720, { alert: true, celebratory: true })
    expect(sleepHammock).toContain('url(#pqHammock)')
    expect(sleepHammock).toContain('<g transform="scale(-1,1)">')
    expect(sleepHammock).toContain('>z<animate')
    const flipIdx = sleepHammock.indexOf('<g transform="scale(-1,1)">')
    const zIdx = sleepHammock.indexOf('>z<animate')
    expect(zIdx).toBeGreaterThan(flipIdx)
    expect(sleepHammock.slice(flipIdx, zIdx)).toContain('</g><text ')
    expect(capuAltText(7, true, 1)).toContain('hammock beneath the branch')
  })

  test('Capu score-reactive tiers adapt face, maneuvers, and vignettes cleanly across bad (<55/polluted), okay (55..79), and good (>=80)', () => {
    expect(CAPU_BAD_MANEUVERS.length).toBe(4)
    expect(CAPU_GOOD_MANEUVERS.length).toBe(4)
    expect(CAPU_BAD_VIGNETTES.length).toBe(7)
    expect(CAPU_GOOD_VIGNETTES.length).toBe(9)

    // Tier resolution across score boundaries, polluted override, efficiency/waste fallbacks & edge inputs
    expect(resolveCapuTier(undefined)).toBe('okay')
    expect(resolveCapuTier({ overallScore: null })).toBe('okay')
    expect(resolveCapuTier({ overallScore: 0 })).toBe('bad')
    expect(resolveCapuTier({ overallScore: 42 })).toBe('bad')
    expect(resolveCapuTier({ overallScore: 54 })).toBe('bad')
    expect(resolveCapuTier({ overallScore: 55 })).toBe('okay')
    expect(resolveCapuTier({ overallScore: 55, efficiencyScore: 40 })).toBe('okay')
    expect(resolveCapuTier({ overallScore: 79 })).toBe('okay')
    expect(resolveCapuTier({ overallScore: 80 })).toBe('good')
    expect(resolveCapuTier({ overallScore: 95 })).toBe('good')
    expect(resolveCapuTier({ overallScore: 40, celebratory: true })).toBe('bad')
    expect(resolveCapuTier({ overallScore: 90, threadStatus: 'polluted' })).toBe('bad')
    expect(resolveCapuTier({ overallScore: 90, threadStatus: ' POLLUTED ' })).toBe('bad')
    expect(resolveCapuTier({ overallScore: null, efficiencyScore: 45 })).toBe('bad')
    expect(resolveCapuTier({ overallScore: null, efficiencyScore: 50 })).toBe('okay')
    expect(resolveCapuTier({ overallScore: null, efficiencyScore: 65 })).toBe('okay')
    expect(resolveCapuTier({ overallScore: null, efficiencyScore: null, wastePct: 40 })).toBe('bad')
    expect(resolveCapuTier({ overallScore: Number.NaN, efficiencyScore: Number.NaN })).toBe('okay')

    // Zero consecutive vignette repeats across 48 ticks in both bad and good tiers + patrol edge rotation
    let prevBadVig = ''
    let prevGoodVig = ''
    for (let t = 1; t <= 48; t++) {
      const bv = selectCapuVignette(t, { overallScore: 38 })
      const gv = selectCapuVignette(t, { overallScore: 92 })
      expect(bv).not.toBe(prevBadVig)
      expect(gv).not.toBe(prevGoodVig)
      prevBadVig = bv
      prevGoodVig = gv
    }
    // Lap 2 (tick 13) shifts maneuvers onto different patrol edges than lap 1 (tick 1)
    expect(selectCapuManeuver(13, { overallScore: 38 })).not.toBe(selectCapuManeuver(1, { overallScore: 38 }))
    expect(selectCapuManeuver(13, { overallScore: 92 })).not.toBe(selectCapuManeuver(1, { overallScore: 92 }))

    // Maneuver & vignette dispatch per tier
    expect(selectCapuManeuver(1, { overallScore: 38 })).toBe('panic_hop_scurry')
    expect(selectCapuManeuver(2, { overallScore: 38 })).toBe('branch_slip_save')
    expect(selectCapuManeuver(3, { overallScore: 38 })).toBe('nervous_pace_facepalm')
    expect(selectCapuManeuver(4, { overallScore: 38 })).toBe('frantic_fire_dash')
    expect(selectCapuVignette(1, { overallScore: 38 })).toBe('prod_fire_extinguish')
    expect(selectCapuVignette(2, { overallScore: 38 })).toBe('sweat_panic_drops')
    expect(selectCapuVignette(3, { overallScore: 38 })).toBe('stack_overflow_pile')

    expect(selectCapuManeuver(1, { overallScore: 68 })).toBe('under_brachiate')
    expect(selectCapuManeuver(1, { overallScore: 92 })).toBe('victory_vine_vault')
    expect(selectCapuManeuver(2, { overallScore: 92 })).toBe('hero_double_swing_salute')
    expect(selectCapuManeuver(3, { overallScore: 92 })).toBe('swag_moonwalk_hop')
    expect(selectCapuManeuver(4, { overallScore: 92 })).toBe('tail_trapeze_flourish')
    expect(selectCapuVignette(1, { overallScore: 92 })).toBe('ship_rocket_launch')
    expect(selectCapuVignette(2, { overallScore: 92 })).toBe('golden_trophy_hoist')
    expect(selectCapuVignette(3, { overallScore: 92 })).toBe('confetti_burst_ship')

    // Face & alt-text cues at rest: worried + sweat drop when bad, shades + gold when good, plain when okay
    const badIdle = buildCapuRailSvg(0, 0, 0, false, 720, { overallScore: 40 })
    expect(badIdle).toContain('#38bdf8') // temple sweat drop
    expect(badIdle).toContain('#d97706') // amber worry dots
    expect(badIdle).not.toContain('class="capu-shades"')
    expect(capuAltText(0, false, 0, { overallScore: 40 })).toContain('worried')

    const goodIdle = buildCapuRailSvg(0, 0, 0, false, 720, { overallScore: 90 })
    expect(goodIdle).toContain('class="capu-shades"')
    expect(goodIdle).toContain('fill="#eab308"')
    expect(capuAltText(0, false, 0, { overallScore: 90 })).toContain('shades')

    const okayIdle = buildCapuRailSvg(0, 0, 0, false, 720, { overallScore: 68 })
    expect(okayIdle).not.toContain('class="capu-shades"')
    expect(okayIdle).not.toContain('#d97706')

    // Exhaustive smoothness, topology, viewport margin, and SVG size ceiling across 28 bad & 28 good refreshes
    const cmdSeq = (d: string) => d.replace(/[^A-Za-z]/g, '')
    const headAnimRe = /<animateTransform attributeName="transform" type="translate" values="([^"]+)" dur="[^"]+" fill="freeze" repeatCount="1"\/><g><animateTransform attributeName="transform" type="rotate" values="([^"]+)"/
    const pathAnimRe = /<path(?![^>]*\/>)[^>]*\sd="([^"]+)"[^>]*><animate attributeName="d" values="([^"]+)" dur="[^"]+" fill="freeze"/g

    for (const opts of [{ overallScore: 38 }, { overallScore: 92 }]) {
      let sp = 0
      for (let tick = 1; tick <= 28; tick++) {
        const nxt = nextCapuSpot(sp)
        const svg = buildCapuRailSvg(nxt, sp, tick, false, 720, opts)
        expect(svg.length).toBeLessThanOrEqual(110_000)
        expect(svg.length).toBeLessThanOrEqual(MAX_CAPU_SVG_CHARS)
        expect(svg).toContain('fill="freeze" repeatCount="1"')
        expect(svg).not.toContain('additive="sum"')
        expect(svg).not.toContain('calcMode="discrete"')
        expect(svg).not.toContain('NaN')
        expect(svg).not.toContain('Infinity')

        const hm = svg.match(headAnimRe)
        expect(hm).not.toBeNull()
        const pts = hm![1]!.split(';').map(pair => {
          const [x, y] = pair.split(',').map(Number)
          return { x: x!, y: y! }
        })
        const angs = hm![2]!.split(';').map(Number)
        expect(pts.length).toBeGreaterThanOrEqual(55)
        expect(angs.length).toBe(pts.length)

        for (const m of svg.matchAll(pathAnimRe)) {
          const baseCmds = cmdSeq(m[1]!)
          const frames = m[2]!.split(';')
          expect(frames.length).toBe(pts.length)
          for (const frame of frames) {
            expect(cmdSeq(frame)).toBe(baseCmds)
          }
        }

        for (let f = 1; f < pts.length; f++) {
          const dist = Math.hypot(pts[f]!.x - pts[f - 1]!.x, pts[f]!.y - pts[f - 1]!.y)
          const dAng = Math.abs(angs[f]! - angs[f - 1]!)
          expect(dist).toBeLessThanOrEqual(13.0)
          expect(dAng).toBeLessThanOrEqual(22.0)
          expect(pts[f]!.y).toBeGreaterThanOrEqual(8.0)
        }
        sp = nxt
      }
    }

    // Sleep mode suppresses shades & worry cues even on extreme scores
    const sleepBad = buildCapuRailSvg(0, 0, 0, true, 720, { overallScore: 25, threadStatus: 'polluted' })
    const sleepGood = buildCapuRailSvg(0, 0, 0, true, 720, { overallScore: 98, celebratory: true })
    expect(sleepBad).not.toContain('#d97706')
    expect(sleepBad).not.toContain('#38bdf8')
    expect(sleepGood).not.toContain('class="capu-shades"')
    expect(sleepGood).not.toContain('fill="#eab308"')
  })

  const assertTierKinematics = (maneuvers: readonly (typeof CAPU_BAD_MANEUVERS)[number][] | readonly (typeof CAPU_GOOD_MANEUVERS)[number][], isGoodM: boolean) => {
    const highFrom = perchX(1, 720)
    const highTo = perchX(2, 720)
    for (const m of maneuvers) {
      for (const s0 of CAPU_STANCES) {
        for (const s1 of CAPU_STANCES) {
          const { poses } = sampleManeuver(m, s0, s1, highFrom, highTo, 720, 1)
          if (isGoodM) applyVignetteChoreography(poses, 'lofi_headphones', s1, highTo, 720)
          for (let f = 0; f < poses.length; f++) {
            const p = poses[f]!
            const hx = p.shoulder.x + p.neckOffsetX
            const hy = p.shoulder.y + p.neckOffsetY
            const rad = (p.headAngle * p.dir * Math.PI) / 180
            const accY = hy + Math.sin(rad) * (isGoodM ? 11.4 : 16.4) * p.dir + Math.cos(rad) * (isGoodM ? -13.8 : -11.4) - 1.5
            const tailTop = Math.min(p.tailC1.y, p.tailC2.y, p.tailMid.y, p.tailC3.y, p.tailC4.y, p.tailTip.y) - 2.5
            expect(Math.min(hy - 9.2, accY, tailTop)).toBeGreaterThanOrEqual(0)
            expect(Math.max(hy + 9.2, p.nearFoot.y + 3, p.farFoot.y + 3, p.tailTip.y + 2.5)).toBeLessThanOrEqual(112)
            if (f > 0) {
              const a = poses[f - 1]!
              const dHead = Math.hypot(hx - (a.shoulder.x + a.neckOffsetX), hy - (a.shoulder.y + a.neckOffsetY))
              const dAng = Math.abs(p.headAngle * p.dir - a.headAngle * a.dir)
              const dHand = Math.max(
                Math.hypot(p.nearHand.x - a.nearHand.x, p.nearHand.y - a.nearHand.y),
                Math.hypot(p.farHand.x - a.farHand.x, p.farHand.y - a.farHand.y),
              )
              expect(dHead).toBeLessThanOrEqual(13.0)
              expect(dAng).toBeLessThanOrEqual(22.0)
              expect(dHand).toBeLessThanOrEqual(18.0)
              expect(Math.abs(p.branchDeflect - a.branchDeflect)).toBeLessThanOrEqual(2.2)
            }
          }
        }
      }
    }
  }

  test('Capu bad maneuvers keep smooth head/hand continuity and full 112px viewport bounds across all 49 stance pairs on high branch arch', () => {
    assertTierKinematics(CAPU_BAD_MANEUVERS, false)
  })

  test('Capu good maneuvers keep smooth head/hand continuity and full 112px viewport bounds across all 49 stance pairs on high branch arch', () => {
    assertTierKinematics(CAPU_GOOD_MANEUVERS, true)
  })

  test('resolveSessionProject prefers enabled cwd parent workspace over nested git repo root', () => {
    const reg = JSON.stringify({
      projects: {
        parent: { id: 'p-quantum', name: 'quantum', path: '/Users/dhruv/quantum', enabled: true },
        nested: {
          id: 'p-nested',
          name: 'hc_lab_quantum_2',
          path: '/Users/dhruv/quantum/hc_lab_quantum_2',
          enabled: true,
        },
        gitrepo: { id: 'p-pq', name: 'promptIQ_3.0', path: '/Users/dhruv/promptIQ_3.0', enabled: true },
      },
    })

    // Case 1: Parent workspace opened in Claude (`cwd = /Users/dhruv/quantum`), nested git repo discovered
    const res1 = resolveSessionProject(reg, '/Users/dhruv/quantum', '/Users/dhruv/quantum/hc_lab_quantum_2')
    expect(res1.entry?.id).toBe('p-quantum')
    expect(res1.root).toBe('/Users/dhruv/quantum')

    // Case 2: Subfolder inside a normal git repo still resolves to the git repo
    const res2 = resolveSessionProject(reg, '/Users/dhruv/promptIQ_3.0/promptiq/evaluation', '/Users/dhruv/promptIQ_3.0')
    expect(res2.entry?.id).toBe('p-pq')
    expect(res2.root).toBe('/Users/dhruv/promptIQ_3.0')

    // Case 3: Worktree under /private/tmp when general-scratch is ALSO enabled still resolves to real repoRoot
    const regWithScratch = JSON.stringify({
      projects: {
        'general-scratch': { id: 'general-scratch', name: 'General / Scratch', path: '', enabled: true },
        gitrepo: { id: 'p-pq', name: 'promptIQ_3.0', path: '/Users/dhruv/promptIQ_3.0', enabled: true },
      },
    })
    const res3 = resolveSessionProject(regWithScratch, '/private/tmp/wt-1', '/Users/dhruv/promptIQ_3.0')
    expect(res3.entry?.id).toBe('p-pq')
    expect(res3.root).toBe('/Users/dhruv/promptIQ_3.0')

    // Case 4: Disabled parent workspace with enabled nested child git repo stays disabled (child must not hijack parent)
    const regDisabledParent = JSON.stringify({
      projects: {
        parent: { id: 'p-quantum', name: 'quantum', path: '/Users/dhruv/quantum', enabled: false },
        nested: {
          id: 'p-nested',
          name: 'hc_lab_quantum_2',
          path: '/Users/dhruv/quantum/hc_lab_quantum_2',
          enabled: true,
        },
      },
    })
    const res4 = resolveSessionProject(regDisabledParent, '/Users/dhruv/quantum', '/Users/dhruv/quantum/hc_lab_quantum_2')
    expect(res4.entry?.id).toBe('p-quantum')
    expect(res4.entry?.enabled).toBe(false)

    // extractCacheUpdatedAt reads only explicit numeric timestamps
    expect(extractCacheUpdatedAt(JSON.stringify({ updated_at: 1798714500.5 }))).toBe(1798714500.5)
    expect(extractCacheUpdatedAt(JSON.stringify({ overall_score: 70 }))).toBeNull()
    expect(extractCacheUpdatedAt('{bad')).toBeNull()
  })

  test('turn.complete runs pq score --flush --json and ui.render auto-syncs fresher external score_cache without replaying Capu animation', async ($, on) => {
    mock.store(on)
    on('env.get', (_$, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.cwd', () => ({ value: '/Users/dhruv/quantum' }))
    on('session.repo', () => ({ value: { root: '/Users/dhruv/quantum/hc_lab_quantum_2' } }) as never)
    on('session.id', () => ({ value: 's-sync' }))
    on('fs.exists', () => ({ value: false }) as never)
    on('ui.render', () => ({ type: 'Text', children: [''] }) as never)

    let cachePayload = {
      project_name: 'quantum',
      overall_score: 64,
      efficiency_score: 84,
      kv_cache_hit_pct: null as number | null,
      waste_pct: 0,
      thread_status: 'clean',
      categories: [{ label: 'Prompt Clarity', score: 56 }],
      mastery: { assisted_pct: 64, indep_pct: null, survival_14d_pct: null },
      updated_at: 1000,
    }

    const spawned: (readonly string[])[] = []
    on('process.run', (_$, e) => {
      spawned.push(e.argv)
      if (e.argv.includes('--flush')) {
        return {
          value: {
            exitCode: 0,
            stdout: JSON.stringify({
              project: { id: 'p-quantum', name: 'quantum' },
              coach_view: {
                overall_score: 62,
                efficiency_score: 74,
                kv_cache_hit_pct: 100,
                waste_pct: 0,
                thread_health: { status: 'clean' },
                categories: [{ label: 'Prompt Clarity', score: 70 }],
              },
              mastery: { assisted_pct: 62, indep_pct: null, survival_14d_pct: null },
              updated_at: 1500,
            }),
            stderr: '',
          },
        } as never
      }
      return { value: { exitCode: 0, stdout: '', stderr: '' } } as never
    })
    on('fs.read', (_$, e) => {
      if (e.path.endsWith('projects.json')) {
        return {
          value: JSON.stringify({
            projects: {
              p1: { id: 'p-quantum', name: 'quantum', path: '/Users/dhruv/quantum', enabled: true },
              p2: { id: 'p-nested', name: 'hc_lab_quantum_2', path: '/Users/dhruv/quantum/hc_lab_quantum_2', enabled: true },
            },
          }),
        }
      }
      if (e.path.endsWith('/score_cache/p-quantum.json')) {
        return { value: JSON.stringify(cachePayload) }
      }
      return { deny: 'missing' } as never
    })
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    on('turn.complete', () => ({ text: '' }) as never)

    await $.session.start({ cwd: '/Users/dhruv/quantum', surface: null } as never)

    // 1. Trigger turn.complete -> must flush & fetch for parent `quantum` (NOT nested `hc_lab_quantum_2`)!
    await $.turn.complete({
      answer: 'Done.',
      durationMs: 250,
      isAborted: false,
      turnId: 'turn-1',
      reason: 'end_turn',
    } as never)
    expect(spawned.length).toBe(1)
    expect(spawned[0]).toEqual(['pq', 'score', '--flush', '--surface', 'claude_plugin', '--json', '--project-dir', '/Users/dhruv/quantum'])

    // 2. External refresh (e.g. PromptyQ.app) writes a newer score_cache with updated_at=2000
    cachePayload = {
      project_name: 'quantum',
      overall_score: 79,
      efficiency_score: 88,
      kv_cache_hit_pct: 98,
      waste_pct: 1,
      thread_status: 'clean',
      categories: [{ label: 'Prompt Clarity', score: 81 }],
      mastery: { assisted_pct: 79, indep_pct: null, survival_14d_pct: null },
      updated_at: 2000,
    }
    const desktopEvent = { component: 'AbovePrompt', surface: 'desktop', props: { hasSurvey: false } } as never
    const tree = await $.ui.render(desktopEvent)
    const renderedJson = JSON.stringify(tree)
    expect(renderedJson).toContain('79/100')
    expect(renderedJson).toContain('98% cache')
    // Capu must remain calmly perched (no fill="freeze" replay on external score_cache sync)
    expect(renderedJson).not.toContain('fill=\\"freeze\\"')
  })
})
