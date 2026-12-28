import { describe, expect, mock, test } from 'claude-code/testing'

import { CAPU_SPOTS, buildCapuRailSvg, capuAltText, nextCapuSpot, normalizeCapuSpot } from '../hooks/band/capu'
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

  test('Capu mascot top-rail SVG animates with SMIL across all 4 behaviors, reacts to mood, and sleeps when off', () => {
    expect(CAPU_SPOTS.length).toBe(4)
    expect(nextCapuSpot(0)).toBe(1)
    expect(nextCapuSpot(3)).toBe(0)
    expect(normalizeCapuSpot(-1)).toBe(3)
    expect(normalizeCapuSpot(Number.NaN)).toBe(0)
    expect(normalizeCapuSpot(Number.POSITIVE_INFINITY)).toBe(0)

    const creepSvg = buildCapuRailSvg(0, 0, 0, false)
    expect(creepSvg).toContain('width="720" height="64"')
    expect(creepSvg).toContain('<animateTransform attributeName="transform" type="translate"')
    expect(creepSvg).toContain('<animateTransform attributeName="transform" type="rotate"')
    expect(creepSvg).toContain('calcMode="discrete"')
    expect(creepSvg).not.toContain('additive="sum"')
    expect(creepSvg).not.toContain('>z<')

    const vineSvg = buildCapuRailSvg(1, 0, 1, false)
    expect(vineSvg).toContain('values="-36; 34; -36"')
    expect(vineSvg).toContain('keyTimes="0; 0.5; 1"')
    expect(vineSvg).toContain('calcMode="spline"')
    expect(capuAltText(1, false)).toContain('Capu')

    const hopSvg = buildCapuRailSvg(2, 1, 2, false, Number.NaN)
    expect(hopSvg).toContain('width="720"')
    expect(hopSvg).toContain('values="0; 10; -16; 4;')
    expect(hopSvg).not.toContain('NaN')

    const hangSvg = buildCapuRailSvg(3, 2, 3, false)
    expect(hangSvg).toContain('values="-20; 20; -20"')
    expect(hangSvg).toContain('keyTimes="0; 0.5; 1"')

    const boundarySvg = buildCapuRailSvg(Number.NaN, -5, 0, false, 200)
    expect(boundarySvg).toContain('width="720"')
    expect(boundarySvg).not.toContain('NaN')
    expect(boundarySvg).not.toContain('Infinity')
    expect(capuAltText(Number.NaN, false)).toContain('Capu')

    const alertSvg = buildCapuRailSvg(0, 0, 4, false, 720, { alert: true })
    expect(alertSvg).toContain('#e05246')
    expect(alertSvg).toContain('>!<')

    const celSvg = buildCapuRailSvg(0, 0, 5, false, 720, { celebratory: true })
    expect(celSvg).toContain('#facc15')

    const sleepSvg = buildCapuRailSvg(1, 0, 2, true, 720, { alert: true, celebratory: true })
    expect(sleepSvg).toContain('>z<animate')
    expect(sleepSvg).toContain('>Z<animate')
    expect(sleepSvg).not.toContain('#e05246')
    expect(sleepSvg).not.toContain('#facc15')
    expect(capuAltText(1, true)).toBe('Capu curled asleep on the branch (paused)')
  })
})
