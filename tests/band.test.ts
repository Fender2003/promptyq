import { describe, expect, mock, test } from 'claude-code/testing'

import {
  CAPU_ACTIONS,
  CAPU_SPOTS,
  buildCapuRailSvg,
  capuAltText,
  nextCapuSpot,
  normalizeCapuSpot,
  selectCapuAction,
} from '../hooks/band/capu'
import {
  EMPTY_BAND,
  buildBandCols,
  buildBandSvg,
  healthDisplay,
  healthTone,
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

  test('Capu mascot sits calmly at rest, cycles 8 distinct physics/IK actions across 6 ping-pong perches on refresh with fill=freeze, and sleeps in place when off', () => {
    expect(CAPU_SPOTS.length).toBe(6)
    expect(CAPU_ACTIONS.length).toBe(8)
    expect(nextCapuSpot(0)).toBe(1)
    expect(nextCapuSpot(5)).toBe(0)
    expect(normalizeCapuSpot(-1)).toBe(5)
    expect(normalizeCapuSpot(Number.NaN)).toBe(0)
    expect(normalizeCapuSpot(Number.POSITIVE_INFINITY)).toBe(0)
    expect(selectCapuAction(1)).toBe('creep')
    expect(selectCapuAction(4)).toBe('butterfly_chase')
    expect(selectCapuAction(8)).toBe('handstand_vault')
    expect(selectCapuAction(9)).toBe('creep')
    expect(selectCapuAction(Number.NaN)).toBe('creep')

    // Idle perch (prev === cur or tick === 0): calm at rest, zero continuous path movement
    const idleSvg = buildCapuRailSvg(0, 0, 0, false)
    expect(idleSvg).toContain('width="720" height="82"')
    expect(idleSvg).not.toContain('fill="freeze"')
    expect(idleSvg).not.toContain('additive="sum"')
    expect(idleSvg).not.toContain('>z<')
    expect(idleSvg).toContain('rotate(-3)')

    const idleLeftSvg = buildCapuRailSvg(3, 3, 0, false)
    expect(idleLeftSvg).toContain('rotate(3)')

    // Cycle full lcm(6, 8) = 24 unique (perch-edge, action) refreshes covering all 8 actions in both directions
    const actionSvgs: string[] = []
    let spot = 0
    for (let tick = 1; tick <= 24; tick++) {
      const next = nextCapuSpot(spot)
      const svg = buildCapuRailSvg(next, spot, tick, false)
      expect(svg).toContain('fill="freeze" repeatCount="1"')
      expect(svg).toContain('<animate attributeName="d"')
      expect(svg).not.toContain('additive="sum"')
      expect(svg).not.toContain('NaN')
      expect(svg).not.toContain('Infinity')
      actionSvgs.push(svg)
      spot = next
    }
    expect(spot).toBe(0)
    // Verify signature prop elements, clean ;0 opacity cleanup, and 357-deg somersault wrap
    expect(actionSvgs[2]).toContain('stroke="#3f8f54"') // tick 3: vine swing
    expect(actionSvgs[2]).toContain('calcMode="discrete"') // 2->3 turn left
    expect(actionSvgs[3]).toContain('#38bdf8') // tick 4: morpho butterfly chase
    expect(actionSvgs[3]).toContain(';0" keyTimes=') // butterfly fades cleanly to 0
    expect(actionSvgs[3]).toContain('end="2.7s"') // wing flutter stops cleanly at dur
    expect(actionSvgs[4]).toContain('dur="2.6s"') // tick 5: double hop + peek
    expect(actionSvgs[5]).toContain('dur="2.3s"') // tick 6: 360 somersault (5->0 left)
    expect(actionSvgs[5]).toContain(';-357"') // left-facing somersault wraps cleanly to -357 deg
    expect(actionSvgs[5]).toContain('calcMode="discrete"')
    expect(actionSvgs[13]).toContain(';357"') // tick 14: right-facing somersault wraps cleanly to +357 deg
    expect(actionSvgs[6]).toContain('url(#pqBerry)') // tick 7: golden berry snatch
    expect(actionSvgs[6]).toContain(';0" keyTimes=') // berry & stem fade cleanly to 0
    expect(actionSvgs[7]).toContain('dur="2.6s"') // tick 8: handstand vault

    // Boundary width & NaN/Infinity tick & spot guards (including exact narrow valid width=260)
    const boundarySvg = buildCapuRailSvg(Number.NaN, -5, 5, false, 200)
    expect(boundarySvg).toContain('width="720"')
    expect(boundarySvg).not.toContain('NaN')
    expect(boundarySvg).not.toContain('Infinity')
    expect(capuAltText(Number.NaN, false)).toContain('Capu')

    const narrowValidSvg = buildCapuRailSvg(2, 1, 2, false, 260)
    expect(narrowValidSvg).toContain('width="260"')
    expect(narrowValidSvg).not.toContain('NaN')
    expect(narrowValidSvg).not.toContain('Infinity')

    const badTickSvg = buildCapuRailSvg(1, 0, Number.NaN, false)
    expect(badTickSvg).not.toContain('fill="freeze"')
    const infTickSvg = buildCapuRailSvg(1, 0, Number.POSITIVE_INFINITY, false)
    expect(infTickSvg).not.toContain('fill="freeze"')

    // Every <animate attributeName="d"> and <animateTransform ... keyTimes> across all 24 ticks must keep invariant topology & length parity
    const cmdSeq = (d: string) => d.replace(/[^A-Za-z]/g, '')
    for (const svg of actionSvgs) {
      const pathAnimRe = /<path(?![^>]*\/>)[^>]*\sd="([^"]+)"[^>]*><animate attributeName="d" values="([^"]+)" keyTimes="([^"]+)"/g
      let matched = 0
      for (const m of svg.matchAll(pathAnimRe)) {
        matched += 1
        const baseCmds = cmdSeq(m[1]!)
        const frames = m[2]!.split(';')
        const times = m[3]!.split(';')
        expect(frames.length).toBe(times.length)
        for (const frame of frames) {
          expect(cmdSeq(frame)).toBe(baseCmds)
        }
      }
      expect(matched).toBeGreaterThan(8)

      const tfAnimRe = /<animateTransform[^>]*values="([^"]+)" keyTimes="([^"]+)"/g
      for (const m of svg.matchAll(tfAnimRe)) {
        expect(m[1]!.split(';').length).toBe(m[2]!.split(';').length)
      }
    }

    // Mood badges when live
    const alertSvg = buildCapuRailSvg(1, 1, 0, false, 720, { alert: true })
    expect(alertSvg).toContain('#e05246')
    expect(alertSvg).toContain('>!<')

    const celSvg = buildCapuRailSvg(1, 1, 0, false, 720, { celebratory: true })
    expect(celSvg).toContain('#facc15')

    // Sleep stays at current perch (no teleporting), suppresses alert/celebratory badges,
    // and keeps z/Z text outside scale(-1,1) when facing left at perch 3
    const sleepSvg = buildCapuRailSvg(2, 1, 3, true, 720, { alert: true, celebratory: true })
    expect(sleepSvg).toContain('translate(468,')
    expect(sleepSvg).toContain('>z<animate')
    expect(sleepSvg).toContain('>Z<animate')
    expect(sleepSvg).not.toContain('#e05246')
    expect(sleepSvg).not.toContain('#facc15')
    expect(capuAltText(2, true)).toBe('Capu curled asleep on the branch (paused)')

    const sleepLeftSvg = buildCapuRailSvg(3, 2, 4, true)
    expect(sleepLeftSvg).toContain('translate(612,')
    expect(sleepLeftSvg).toContain('<g transform="scale(-1,1)">')
    expect(sleepLeftSvg).toContain('x="-21"')
    expect(sleepLeftSvg).toContain('x="-28"')
    // Ensure z/Z text appears AFTER closing </g> of the scale(-1,1) wrapper
    const flipIdx = sleepLeftSvg.indexOf('<g transform="scale(-1,1)">')
    const zIdx = sleepLeftSvg.indexOf('>z<animate')
    expect(zIdx).toBeGreaterThan(flipIdx)
    expect(sleepLeftSvg.slice(flipIdx, zIdx)).toContain('</g><text ')
  })
})
