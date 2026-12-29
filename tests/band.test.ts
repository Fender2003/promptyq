import { describe, expect, mock, test } from 'claude-code/testing'

import {
  CAPU_ACTIONS,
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
  selectCapuAction,
  selectCapuScene,
  selectCapuStance,
  selectCapuVignette,
} from '../hooks/band/capu'
import {
  MAX_NALU_SVG_CHARS,
  NALU_MANEUVERS,
  NALU_PERCHES,
  NALU_SPOTS,
  NALU_STANCES,
  NALU_VARIETY_PERIOD,
  NALU_VIGNETTES,
  buildNaluRailSvg,
  naluAltText,
  nextNaluSpot,
  normalizeNaluSpot,
  selectNaluManeuver,
  selectNaluScene,
  selectNaluStance,
  selectNaluVignette,
} from '../hooks/band/nalu'
import {
  KIKO_MANEUVERS,
  KIKO_PERCHES,
  KIKO_SPOTS,
  KIKO_STANCES,
  KIKO_VARIETY_PERIOD,
  KIKO_VIGNETTES,
  MAX_KIKO_SVG_CHARS,
  buildKikoRailSvg,
  kikoAltText,
  nextKikoSpot,
  normalizeKikoSpot,
  selectKikoManeuver,
  selectKikoScene,
  selectKikoStance,
  selectKikoVignette,
} from '../hooks/band/kiko'
import { boughTopY } from '../hooks/band/kiko-types'
import { sampleKikoManeuver } from '../hooks/band/kiko-maneuvers'
import { renderKikoScene } from '../hooks/band/kiko-render'
import {
  MASCOT_IDS,
  MASCOT_NAMES,
  buildMascotRailSvg,
  mascotAltText,
  nextMascot,
  normalizeMascot,
} from '../hooks/band/mascots'
import {
  EMPTY_BAND,
  baseName,
  buildBandCols,
  buildBandSvg,
  healthDisplay,
  healthTone,
  isScratchWorkspacePath,
  lowestHabit,
  normalizeMode,
  parseScorePayload,
  resolveProjectFromRegistry,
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

  test('Nalu v2 (Humpback Whale) swims with heavy-inertia coasting, hinged-jaw fish lunge, blowhole spout, horizontal flukes, and 11,172 natural ocean scenes', () => {
    expect(NALU_PERCHES.length).toBe(7)
    expect(NALU_SPOTS.length).toBe(12)
    expect(NALU_MANEUVERS.length).toBe(7)
    expect(NALU_STANCES.length).toBe(7)
    expect(NALU_VIGNETTES.length).toBe(19)
    expect(NALU_VARIETY_PERIOD).toBe(11_172)
    expect(MAX_NALU_SVG_CHARS).toBeLessThan(131_072)

    expect(nextNaluSpot(0)).toBe(1)
    expect(nextNaluSpot(11)).toBe(0)
    expect(normalizeNaluSpot(-1)).toBe(11)
    expect(normalizeNaluSpot(Number.NaN)).toBe(0)
    expect(selectNaluManeuver(1)).toBe('blowhole_spout_glide')
    expect(selectNaluManeuver(2)).toBe('fish_school_lunge')
    expect(selectNaluManeuver(3)).toBe('ocean_breach_jump')
    expect(selectNaluStance(0)).toBe('calm_glide_rest')
    expect(selectNaluStance(1)).toBe('surface_breathe')
    expect(selectNaluVignette(1)).toBe('school_silver_minnows')

    // Every arrival spot matches its natural swim travel direction (zero flat paper-squash flips)
    expect(NALU_SPOTS[0]!.facing).toBe(1)
    for (let i = 1; i < NALU_SPOTS.length; i++) {
      const moveDir = NALU_SPOTS[i]!.xFrac >= NALU_SPOTS[i - 1]!.xFrac ? 1 : -1
      expect(NALU_SPOTS[i]!.facing).toBe(moveDir)
    }

    // Mathematical proof of full 11,172-refresh non-repeating variety with zero consecutive repeats
    const seen = new Set<string>()
    let simSpot = 0
    let prevMan = ''
    let prevSt = selectNaluStance(0)
    let prevVig = ''
    for (let t = 1; t <= NALU_VARIETY_PERIOD; t++) {
      const nxt = nextNaluSpot(simSpot)
      const sc = selectNaluScene(nxt, simSpot, t)
      expect(sc.maneuver).not.toBe(prevMan)
      expect(sc.endStance).not.toBe(prevSt)
      expect(sc.vignette).not.toBe(prevVig)
      prevMan = sc.maneuver
      prevSt = sc.endStance
      prevVig = sc.vignette
      seen.add(`${sc.fromSpot}->${sc.toSpot}|${sc.maneuver}|${sc.endStance}|${sc.vignette}`)
      simSpot = nxt
    }
    expect(seen.size).toBe(NALU_VARIETY_PERIOD)
    expect(simSpot).toBe(0)

    // Calm resting stances & calm resting ocean companions match at idle rest (zero fill="freeze")
    const idleCalm = buildNaluRailSvg(0, 0, 0, false)
    expect(idleCalm).toContain('width="720" height="112"')
    expect(idleCalm).not.toContain('fill="freeze"')
    expect(idleCalm).not.toContain('additive="sum"')
    expect(idleCalm).not.toContain('>z<')

    const idleMinnows = buildNaluRailSvg(1, 1, 1, false)
    expect(idleMinnows).toContain('#e2e8f0') // calm school of silver minnows persists at rest
    expect(idleMinnows).not.toContain('fill="freeze"')
    expect(naluAltText(1, false, 1)).toContain('resting calmly at the waterline')

    // Exhaustive 49 (7 maneuvers x 7 stances) render, topology, smoothness, heavy-inertia coast & size-ceiling gate
    const cmdSeq = (d: string) => d.replace(/[^A-Za-z]/g, '')
    const headAnimRe = /<animateTransform attributeName="transform" type="translate" values="([^"]+)" dur="[^"]+" fill="freeze" repeatCount="1"\/><g><animateTransform attributeName="transform" type="rotate" values="([^"]+)"/
    const actionSvgs: string[] = []
    let spot = 0
    for (let tick = 1; tick <= 49; tick++) {
      const next = nextNaluSpot(spot)
      const svg = buildNaluRailSvg(next, spot, tick, false)
      expect(svg.length).toBeLessThanOrEqual(112_000)
      expect(svg.length).toBeLessThanOrEqual(MAX_NALU_SVG_CHARS)
      expect(svg).toContain('fill="freeze" repeatCount="1"')
      expect(svg).toContain('<animate attributeName="d"')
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
      const expectedFrames = pts.length
      expect(expectedFrames).toBeGreaterThanOrEqual(59)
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
      expect(matched).toBeGreaterThanOrEqual(8)

      for (let f = 1; f < pts.length; f++) {
        const dist = Math.hypot(pts[f]!.x - pts[f - 1]!.x, pts[f]!.y - pts[f - 1]!.y)
        const dAng = Math.abs(angs[f]! - angs[f - 1]!)
        expect(dist).toBeLessThanOrEqual(12.0)
        expect(dAng).toBeLessThanOrEqual(18.0)
        if (f === 1 || f === pts.length - 1) {
          // Strict C1/C2 endpoint continuity: zero startup or landing snaps!
          expect(dist).toBeLessThanOrEqual(2.5)
          expect(dAng).toBeLessThanOrEqual(2.5)
        }
        if (f >= pts.length - 4) {
          // Heavy-inertia whale coasting proof: velocity gently approaches 0 (ZERO abrupt stop!)
          expect(dist).toBeLessThanOrEqual(1.2)
        }
      }

      actionSvgs.push(svg)
      spot = next
    }

    // Wrap-around arrival 11 -> 0 keeps left-facing (-1) on subsequent idle/sleep renders
    expect(buildNaluRailSvg(0, 11, 60, false)).toContain('transform="scale(-1,1)"')
    expect(buildNaluRailSvg(0, 0, 60, false)).toContain('transform="scale(-1,1)"')
    expect(buildNaluRailSvg(0, 0, 60, true)).toContain('transform="scale(-1,1)"')

    // Narrow valid width=260 renders cleanly with zero NaN
    const narrowNalu = buildNaluRailSvg(2, 1, 2, false, 260)
    expect(narrowNalu).toContain('width="260"')
    expect(narrowNalu).not.toContain('NaN')

    // Worst-case heavy scene stays safely below MAX_NALU_SVG_CHARS
    const heavy = buildNaluRailSvg(10, 9, 12, false, 720, { alert: true, celebratory: true })
    expect(heavy.length).toBeLessThanOrEqual(MAX_NALU_SVG_CHARS)
    expect(heavy).toContain('fill="freeze" repeatCount="1"')

    // Signature realistic whale actions render cleanly (blowhole spout, fish lunge, breach, turtle, driftwood tern)
    expect(actionSvgs[0]).toContain('url(#nqSpout)') // tick 1: blowhole_spout_glide
    expect(actionSvgs[1]).toContain('url(#nqBaleen)') // tick 2: fish_school_lunge hinged jaw + baleen + fish school
    expect(actionSvgs[2]).toContain('#3d6b57') // tick 3: ocean_breach_jump + coral_sea_turtle
    expect(actionSvgs[5]).toContain('#7c5c43') // tick 6: floating_driftwood_tern

    // Alert vignettes + mood suppression during whale logging sleep (upright z/Z outside scale(-1,1))
    expect(selectNaluVignette(4, { alert: true })).toBe('seaweed_drift_clear')
    expect(selectNaluVignette(8, { alert: true })).toBe('hydrothermal_bubbles')
    const sleepDeep = buildNaluRailSvg(7, 6, 0, true, 720, { alert: true, celebratory: true })
    expect(sleepDeep).toContain('class="nalu-sleep"')
    expect(sleepDeep).toContain('<g transform="scale(-1,1)">')
    expect(sleepDeep).toContain('>z<animate')
    expect(sleepDeep).not.toContain('fill="#d97706"')
    expect(sleepDeep).not.toContain('fill="#eab308"')
    const flipIdx = sleepDeep.indexOf('<g transform="scale(-1,1)">')
    const zIdx = sleepDeep.indexOf('>z<animate')
    expect(zIdx).toBeGreaterThan(flipIdx)
    expect(sleepDeep.slice(flipIdx, zIdx)).toContain('</g><text ')
    expect(naluAltText(7, true, 0)).toContain('drifting quietly asleep')

    // Boundary width & NaN/Infinity guards
    const bad = buildNaluRailSvg(Number.NaN, -3, Number.POSITIVE_INFINITY, false, 180)
    expect(bad).toContain('width="720"')
    expect(bad).not.toContain('fill="freeze"')
    expect(bad).not.toContain('NaN')
  })

  test('Kiko v2 (Great Hornbill) flies with polar 2-joint wings, upright flare landings, hops & fig tosses across 11,172 natural rainforest scenes', () => {
    expect(KIKO_PERCHES.length).toBe(7)
    expect(KIKO_SPOTS.length).toBe(12)
    expect(KIKO_MANEUVERS.length).toBe(7)
    expect(KIKO_STANCES.length).toBe(7)
    expect(KIKO_VIGNETTES.length).toBe(19)
    expect(KIKO_VARIETY_PERIOD).toBe(11_172)
    expect(MAX_KIKO_SVG_CHARS).toBeLessThan(131_072)

    expect(nextKikoSpot(0)).toBe(1)
    expect(nextKikoSpot(11)).toBe(0)
    expect(normalizeKikoSpot(-1)).toBe(11)
    expect(normalizeKikoSpot(Number.NaN)).toBe(0)
    expect(selectKikoManeuver(1)).toBe('flap_flap_glide')
    expect(selectKikoManeuver(4)).toBe('wild_fig_toss_hop')
    expect(selectKikoStance(0)).toBe('regal_perch')
    expect(selectKikoStance(1)).toBe('curious_head_tilt')
    expect(selectKikoVignette(1)).toBe('ripe_wild_figs')

    // Every arrival spot matches travel direction (zero flat flips)
    expect(KIKO_SPOTS[0]!.facing).toBe(1)
    for (let i = 1; i < KIKO_SPOTS.length; i++) {
      const moveDir = KIKO_SPOTS[i]!.xFrac >= KIKO_SPOTS[i - 1]!.xFrac ? 1 : -1
      expect(KIKO_SPOTS[i]!.facing).toBe(moveDir)
    }

    // Mathematical proof of full 11,172-refresh non-repeating variety with zero consecutive repeats
    const seen = new Set<string>()
    let simSpot = 0
    let prevMan = ''
    let prevSt = selectKikoStance(0)
    let prevVig = ''
    for (let t = 1; t <= KIKO_VARIETY_PERIOD; t++) {
      const nxt = nextKikoSpot(simSpot)
      const sc = selectKikoScene(nxt, simSpot, t)
      expect(sc.maneuver).not.toBe(prevMan)
      expect(sc.endStance).not.toBe(prevSt)
      expect(sc.vignette).not.toBe(prevVig)
      prevMan = sc.maneuver
      prevSt = sc.endStance
      prevVig = sc.vignette
      seen.add(`${sc.fromSpot}->${sc.toSpot}|${sc.maneuver}|${sc.endStance}|${sc.vignette}`)
      simSpot = nxt
    }
    expect(seen.size).toBe(KIKO_VARIETY_PERIOD)
    expect(simSpot).toBe(0)

    // Calm resting stances & calm rainforest details match at idle rest
    const idlePerch = buildKikoRailSvg(0, 0, 0, false)
    expect(idlePerch).toContain('width="720" height="112"')
    expect(idlePerch).not.toContain('fill="freeze"')
    expect(idlePerch).not.toContain('additive="sum"')
    expect(idlePerch).not.toContain('>z<')

    const idleFigs = buildKikoRailSvg(1, 1, 1, false)
    expect(idleFigs).toContain('#c96442') // ripe wild figs persist calmly on the branch at rest
    expect(idleFigs).not.toContain('fill="freeze"')
    expect(kikoAltText(1, false, 1)).toContain('leaning curiously over the fig bough')

    // Exhaustive 49 (7 maneuvers x 7 stances) render, topology, smoothness & size-ceiling gate
    const cmdSeq = (d: string) => d.replace(/[^A-Za-z]/g, '')
    const headAnimRe = /<animateTransform attributeName="transform" type="translate" values="([^"]+)" dur="[^"]+" fill="freeze" repeatCount="1"\/><g><animateTransform attributeName="transform" type="rotate" values="([^"]+)"/
    const actionSvgs: string[] = []
    let spot = 0
    for (let tick = 1; tick <= 49; tick++) {
      const next = nextKikoSpot(spot)
      const svg = buildKikoRailSvg(next, spot, tick, false)
      expect(svg.length).toBeLessThanOrEqual(112_000)
      expect(svg.length).toBeLessThanOrEqual(MAX_KIKO_SVG_CHARS)
      expect(svg).toContain('fill="freeze" repeatCount="1"')
      expect(svg).toContain('<animate attributeName="d"')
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
      const expectedFrames = pts.length
      expect(expectedFrames).toBeGreaterThanOrEqual(59)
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
      expect(matched).toBeGreaterThanOrEqual(10)

      for (let f = 1; f < pts.length; f++) {
        const dist = Math.hypot(pts[f]!.x - pts[f - 1]!.x, pts[f]!.y - pts[f - 1]!.y)
        const dAng = Math.abs(angs[f]! - angs[f - 1]!)
        expect(dist).toBeLessThanOrEqual(12.0)
        expect(dAng).toBeLessThanOrEqual(18.0)
        if (f === 1 || f === pts.length - 1) {
          // Strict C1/C2 endpoint continuity: zero startup or landing snaps!
          expect(dist).toBeLessThanOrEqual(3.0)
          expect(dAng).toBeLessThanOrEqual(3.0)
        }
      }

      actionSvgs.push(svg)
      spot = next
    }

    // Flight branch-clearance & zero wing-root bowtie self-intersection across all 5 flight maneuvers
    const orient2d = (a: { x: number; y: number }, b: { x: number; y: number }, c: { x: number; y: number }) =>
      (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)
    const segCross = (
      a: { x: number; y: number },
      b: { x: number; y: number },
      c: { x: number; y: number },
      d: { x: number; y: number },
    ) => orient2d(a, b, c) * orient2d(a, b, d) < -1e-4 && orient2d(c, d, a) * orient2d(c, d, b) < -1e-4
    const flightManeuvers = [
      'flap_flap_glide',
      'canopy_thermal_soar',
      'low_bough_glide',
      'high_arc_swoop',
      'hover_flare_settle',
    ] as const
    for (const fm of flightManeuvers) {
      const { poses } = sampleKikoManeuver(fm, 'regal_perch', 'sunlit_wing_spread', 180, 500, 720, 1)
      for (let f = 6; f <= 53; f++) {
        const p = poses[f]!
        const { frontLayer } = renderKikoScene([p], 720, 0, false, false, 'none_calm_canopy', 'sunlit_wing_spread', 180, 500)
        const paths = [...frontLayer.matchAll(/<path d="([^"]+)"/g)].map(mm => mm[1]!)
        for (const wd of [paths[0]!, paths[9]!]) {
          const nums = (wd.match(/-?\d+(?:\.\d+)?/g) || []).map(Number)
          // Every control/vertex point of flight wings clears the solid wooden branch
          for (let i = 0; i + 1 < nums.length; i += 2) {
            const x = nums[i]!
            const y = nums[i + 1]!
            expect(boughTopY(x, 720, p.boughForceX, p.boughDeflect) - y).toBeGreaterThanOrEqual(0)
          }
          // Wing polygon anchors (M + first 5 cubic endpoints) never self-intersect into a bowtie
          if (p.wingSpread > 0.15) {
            const poly = [{ x: nums[0]!, y: nums[1]! }]
            for (let seg = 0; seg < 5; seg++) {
              poly.push({ x: nums[2 + seg * 6 + 4]!, y: nums[2 + seg * 6 + 5]! })
            }
            for (let i = 0; i < poly.length; i++) {
              for (let j = i + 2; j < poly.length; j++) {
                if (i === 0 && j === poly.length - 1) continue
                expect(segCross(poly[i]!, poly[(i + 1) % poly.length]!, poly[j]!, poly[(j + 1) % poly.length]!)).toBe(false)
              }
            }
          }
        }
      }
    }

    // Wrap-around arrival 11 -> 0 keeps left-facing (-1) on subsequent idle/sleep renders
    expect(buildKikoRailSvg(0, 11, 60, false)).toContain('transform="scale(-1,1)"')
    expect(buildKikoRailSvg(0, 0, 60, false)).toContain('transform="scale(-1,1)"')
    expect(buildKikoRailSvg(0, 0, 60, true)).toContain('transform="scale(-1,1)"')

    // Narrow valid width=260 renders cleanly with zero NaN
    const narrowKiko = buildKikoRailSvg(2, 1, 2, false, 260)
    expect(narrowKiko).toContain('width="260"')
    expect(narrowKiko).not.toContain('NaN')

    // Worst-case heavy scene stays safely below MAX_KIKO_SVG_CHARS
    const heavy = buildKikoRailSvg(10, 9, 12, false, 720, { alert: true, celebratory: true })
    expect(heavy.length).toBeLessThanOrEqual(MAX_KIKO_SVG_CHARS)
    expect(heavy).toContain('fill="freeze" repeatCount="1"')

    // Signature realistic rainforest vignettes render cleanly
    expect(actionSvgs[0]).toContain('#c96442') // tick 1: ripe_wild_figs
    expect(actionSvgs[1]).toContain('#fef3c7') // tick 2: canopy_orchid_bloom
    expect(actionSvgs[2]).toContain('#38bdf8') // tick 3: resting_blue_morpho
    expect(actionSvgs[4]).toContain('#22c55e') // tick 5: jungle_beetle_snatch

    // Alert vignettes + roosting sleep (upright z/Z outside scale(-1,1), mood suppressed)
    expect(selectKikoVignette(4, { alert: true })).toBe('morning_mist_wisp')
    expect(selectKikoVignette(8, { alert: true })).toBe('gentle_rain_drizzle')
    const sleepRoost = buildKikoRailSvg(7, 6, 1, true, 720, { alert: true, celebratory: true })
    expect(sleepRoost).toContain('class="kiko-sleep"')
    expect(sleepRoost).toContain('<g transform="scale(-1,1)">')
    expect(sleepRoost).toContain('>z<animate')
    expect(sleepRoost).not.toContain('fill="#d97706"')
    expect(sleepRoost).not.toContain('fill="#eab308"')
    const flipIdx = sleepRoost.indexOf('<g transform="scale(-1,1)">')
    const zIdx = sleepRoost.indexOf('>z<animate')
    expect(zIdx).toBeGreaterThan(flipIdx)
    expect(sleepRoost.slice(flipIdx, zIdx)).toContain('</g><text ')
    expect(kikoAltText(7, true, 1)).toContain('roosting asleep')

    // Boundary width & NaN/Infinity guards
    const bad = buildKikoRailSvg(Number.NaN, -3, Number.POSITIVE_INFINITY, false, 180)
    expect(bad).toContain('width="720"')
    expect(bad).not.toContain('fill="freeze"')
    expect(bad).not.toContain('NaN')
  })

  test('Companion switcher cycles Capu -> Nalu -> Kiko -> Capu, persists via store, hides cleanly when collapsed/terminal, and stays under SVG limit on Refresh', async ($, on) => {
    expect(MASCOT_IDS).toEqual(['capu', 'nalu', 'kiko'])
    expect(MASCOT_NAMES).toEqual({ capu: 'Capu', nalu: 'Nalu', kiko: 'Kiko' })
    expect(normalizeMascot('whale')).toBe('nalu')
    expect(normalizeMascot('hornbill')).toBe('kiko')
    expect(normalizeMascot('unknown')).toBe('capu')
    expect(nextMascot('capu')).toBe('nalu')
    expect(nextMascot('nalu')).toBe('kiko')
    expect(nextMascot('kiko')).toBe('capu')
    expect(mascotAltText('nalu', 0, false, 0)).toContain('Nalu')
    expect(mascotAltText('kiko', 0, false, 0)).toContain('Kiko')
    expect(buildMascotRailSvg('nalu', 0, 0, 0, false)).toContain('class="nalu-actor"')
    expect(buildMascotRailSvg('kiko', 0, 0, 0, false)).toContain('class="kiko-actor"')

    const storeMap = new Map<string, unknown>()
    on('store.get', (_$, e) => ({ value: storeMap.get(e.key) }) as never)
    on('store.set', (_$, e) => {
      storeMap.set(e.key, e.value)
      return { value: undefined } as never
    })
    on('env.get', (_$, e) => ({ value: e.name === 'HOME' ? '/home/u' : undefined }))
    on('session.repo', () => ({ value: { root: '/repo/wayfarer' } }) as never)
    on('session.id', () => ({ value: 's-mascots' }))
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
    const railSvgOf = (nodes: Record<string, unknown>[]) =>
      nodes.find(n => typeof propOf(n, 'source') === 'string' && String(propOf(n, 'source')).includes('height="112"'))
    const desktopEvent = { component: 'AbovePrompt', surface: 'desktop', props: { hasSurvey: false } } as never
    const terminalEvent = { component: 'AbovePrompt', surface: 'terminal', props: { hasSurvey: false, bodyColumns: 80 } } as never

    // Initial render draws Capu + `⇄` switcher before pressing
    const initialNodes = collectNodes(await $.ui.render(desktopEvent))
    expect(initialNodes.find(n => propOf(n, 'label') === 'Capu ▴')).toBeDefined()
    expect(initialNodes.find(n => propOf(n, 'label') === '⇄')).toBeDefined()

    // Switch Capu -> Nalu (calm at rest on switch, persists to store)
    await $.ui.press({ plugin: 'promptyq', key: 'pq-mascot-next' } as never)
    expect(storeMap.get('mascot')).toBe('nalu')
    const naluNodes = collectNodes(await $.ui.render(desktopEvent))
    const naluSvg = String(propOf(railSvgOf(naluNodes)!, 'source'))
    expect(naluSvg).toContain('class="nalu-actor"')
    expect(naluSvg).not.toContain('fill="freeze"')
    expect(naluNodes.find(n => propOf(n, 'label') === 'Nalu ▴')).toBeDefined()
    expect(naluNodes.find(n => propOf(n, 'label') === '⇄')).toBeDefined()

    // Refresh while Nalu active plays smooth animation within 120 KiB
    await $.ui.press({ plugin: 'promptyq', key: 'pq-refresh' } as never)
    const naluAnimSvg = String(propOf(railSvgOf(collectNodes(await $.ui.render(desktopEvent)))!, 'source'))
    expect(naluAnimSvg).toContain('class="nalu-actor"')
    expect(naluAnimSvg).toContain('fill="freeze" repeatCount="1"')
    expect(naluAnimSvg.length).toBeLessThanOrEqual(MAX_NALU_SVG_CHARS)

    // Switch Nalu -> Kiko and verify background session.start preserves Kiko
    await $.ui.press({ plugin: 'promptyq', key: 'pq-mascot-next' } as never)
    expect(storeMap.get('mascot')).toBe('kiko')
    await $.session.start({ cwd: '/repo/wayfarer', surface: null } as never)
    const kikoNodes = collectNodes(await $.ui.render(desktopEvent))
    const kikoSvg = String(propOf(railSvgOf(kikoNodes)!, 'source'))
    expect(kikoSvg).toContain('class="kiko-actor"')
    expect(kikoNodes.find(n => propOf(n, 'label') === 'Kiko ▴')).toBeDefined()

    // Refresh while Kiko active plays smooth animation within 120 KiB
    await $.ui.press({ plugin: 'promptyq', key: 'pq-refresh' } as never)
    const kikoAnimSvg = String(propOf(railSvgOf(collectNodes(await $.ui.render(desktopEvent)))!, 'source'))
    expect(kikoAnimSvg).toContain('class="kiko-actor"')
    expect(kikoAnimSvg).toContain('fill="freeze" repeatCount="1"')
    expect(kikoAnimSvg.length).toBeLessThanOrEqual(MAX_KIKO_SVG_CHARS)

    // Collapsing hides both rail AND ⇄ switcher; terminal hides all companion controls
    await $.ui.press({ plugin: 'promptyq', key: 'pq-capu-toggle' } as never)
    const collapsedNodes = collectNodes(await $.ui.render(desktopEvent))
    expect(railSvgOf(collapsedNodes)).toBeUndefined()
    expect(collapsedNodes.find(n => propOf(n, 'label') === '⇄')).toBeUndefined()
    expect(collapsedNodes.find(n => propOf(n, 'label') === 'Kiko ▾')).toBeDefined()

    const termNodes = collectNodes(await $.ui.render(terminalEvent))
    expect(railSvgOf(termNodes)).toBeUndefined()
    expect(termNodes.find(n => propOf(n, 'label') === '⇄')).toBeUndefined()
  })
})
