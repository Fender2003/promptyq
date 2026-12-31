// Pure, zero-dependency helpers for the PromptyQ AbovePrompt Band.
// Reads ONLY local score summaries produced by the open-source `pq` CLI.

import type { BandCol, BandMode, HabitScore, PromptyQBandState, PromptyQMastery } from './types'

export const BAND_MODES: readonly BandMode[] = ['off', 'on']

export const EMPTY_MASTERY: PromptyQMastery = {
  assistedPct: null,
  soloPct: null,
  survival14dPct: null,
}

export const EMPTY_BAND: PromptyQBandState = {
  mode: 'on',
  details: true,
  projectId: '',
  projectName: '',
  projectPath: '',
  enabled: false,
  hasData: false,
  overallScore: null,
  efficiencyScore: null,
  kvCacheHitPct: null,
  wastePct: null,
  threadStatus: '',
  contextPct: null,
  turnsToGreen: null,
  nextFocus: '',
  domainGaps: 0,
  habits: [],
  mastery: EMPTY_MASTERY,
  updatedAt: 0,
  capuSpot: 0,
  capuPrevSpot: 0,
  capuTick: 0,
  capuVisible: true,
}

export type ProjectEntry = {
  id: string
  name: string
  path: string
  enabled: boolean
}

const optInt = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v)
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return Math.round(n)
  }
  return null
}

const optFloat = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return null
}

const cleanText = (v: unknown, maxLen = 120): string => {
  if (typeof v !== 'string') return ''
  return v.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen)
}

const normPath = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '')

const SCRATCH_PATH_HINTS = [
  '/application support/claude/scratch-workspaces',
  '/appdata/roaming/claude/scratch-workspaces',
  '/.t3/scratch',
  '/tmp/',
  '/private/tmp/',
  '/var/folders/',
]

export function isScratchWorkspacePath(p: string): boolean {
  const norm = normPath(p).toLowerCase()
  if (!norm || norm === '/' || /^[a-z]:$/.test(norm)) return true
  const trail = `${norm}/`
  if (SCRATCH_PATH_HINTS.some(h => trail.includes(h))) return true
  const leaf = norm.split('/').pop() ?? ''
  return leaf.startsWith('scratch-') || leaf.startsWith('scratch_') || leaf === 'empty-window'
}

export const baseName = (p: string): string => {
  if (isScratchWorkspacePath(p)) return 'General / Scratch'
  const cleaned = normPath(p)
  const last = cleaned.split('/').pop()
  return last && last.length > 0 ? last : cleaned
}

export function normalizeMode(value: unknown, fallback: BandMode = 'on'): BandMode {
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase()
    if (v === 'off' || v === 'paused') return 'off'
    if (v === 'on' || v === 'live' || v === 'full' || v === 'lite' || v === 'compact') return 'on'
  }
  return fallback
}

export function shortHabitLabel(label: string): string {
  const low = label.toLowerCase()
  if (low.includes('clarity')) return 'Clarity'
  if (low.includes('plan') || low.includes('scope')) return 'Plan'
  if (low.includes('test') || low.includes('debug')) return 'Testing'
  if (low.includes('sec') || low.includes('quality')) return 'Security'
  if (low.includes('context') || low.includes('token')) return 'Context'
  return cleanText(label, 12) || 'Habit'
}

/**
 * Resolve the active repository entry from `~/.promptyq/projects.json`
 * using longest-path-prefix matching (handles nested directories and Windows/POSIX paths).
 */
export function resolveProjectFromRegistry(rawJson: string, cwd: string): ProjectEntry | null {
  if (!rawJson.trim() || !cwd.trim()) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const projects = (parsed as Record<string, unknown>).projects
  if (!projects || typeof projects !== 'object') return null

  const target = normPath(cwd)
  const targetLow = target.toLowerCase()
  let best: ProjectEntry | null = null
  let bestLen = -1

  for (const [key, rawEntry] of Object.entries(projects as Record<string, unknown>)) {
    if (!rawEntry || typeof rawEntry !== 'object') continue
    const e = rawEntry as Record<string, unknown>
    const rawPath = typeof e.path === 'string' ? normPath(e.path) : ''
    if (!rawPath || rawPath === '/') continue
    const pathLow = rawPath.toLowerCase()
    const matches =
      target === rawPath ||
      target.startsWith(`${rawPath}/`) ||
      targetLow === pathLow ||
      targetLow.startsWith(`${pathLow}/`)
    if (!matches) continue
    if (rawPath.length > bestLen) {
      bestLen = rawPath.length
      const id = cleanText(e.id || key, 64)
      const name = cleanText(e.name, 64) || baseName(rawPath)
      best = {
        id,
        name,
        path: rawPath,
        enabled: e.enabled === true,
      }
    }
  }
  if (!best && isScratchWorkspacePath(cwd)) {
    const scratchRaw = (projects as Record<string, unknown>)['general-scratch']
    if (scratchRaw && typeof scratchRaw === 'object') {
      const se = scratchRaw as Record<string, unknown>
      return {
        id: 'general-scratch',
        name: 'General / Scratch',
        path: normPath(cwd),
        enabled: se.enabled === true,
      }
    }
  }
  return best
}

/**
 * Resolve the active session project preferring `cwd` when `cwd` matches a non-scratch
 * workspace in `projects.json` (so a parent folder containing a nested git repo is not
 * hijacked by the child repo even when paused/disabled), while letting `/tmp` worktrees
 * resolve to their real registered `repoRoot` rather than `general-scratch`.
 */
export function resolveSessionProject(
  rawJson: string,
  cwd: string,
  repoRoot?: string | null,
): { entry: ProjectEntry | null; root: string } {
  const cleanCwd = (cwd || '').trim()
  const cleanRepo = (repoRoot || '').trim()
  const cwdEntry = cleanCwd ? resolveProjectFromRegistry(rawJson, cleanCwd) : null
  const repoEntry = cleanRepo ? resolveProjectFromRegistry(rawJson, cleanRepo) : null

  const normCwd = normPath(cleanCwd).toLowerCase()
  const normRepo = normPath(cleanRepo).toLowerCase()
  const repoIsNestedInsideCwd =
    normCwd !== '' && normRepo !== '' && normRepo !== normCwd && normRepo.startsWith(`${normCwd}/`)

  const cwdIsScratch = cwdEntry?.id === 'general-scratch'
  const repoIsReal = repoEntry !== null && repoEntry.id !== 'general-scratch'

  // 1. Real (non-scratch) workspace matching `cwd`:
  //    - Always wins when enabled.
  //    - Also wins when disabled if `repoRoot` is strictly nested *inside* `cwd`
  //      (child git repo inside a disabled parent workspace must not hijack the parent).
  if (cwdEntry && !cwdIsScratch && (cwdEntry.enabled || repoIsNestedInsideCwd)) {
    return { entry: cwdEntry, root: cwdEntry.path || cleanCwd }
  }
  // 2. Real registered `repoRoot` (handles subfolders, symlinks, and `/tmp` worktrees
  //    even when `general-scratch` is enabled).
  if (repoIsReal && repoEntry.enabled) {
    return { entry: repoEntry, root: repoEntry.path || cleanRepo }
  }
  // 3. Fall back to `cwdEntry` (including enabled `general-scratch` when no real repo matched).
  if (cwdEntry?.enabled) {
    return { entry: cwdEntry, root: cwdEntry.path || cleanCwd }
  }
  if (cwdEntry && !cwdIsScratch) {
    return { entry: cwdEntry, root: cwdEntry.path || cleanCwd }
  }
  if (repoIsReal) {
    return { entry: repoEntry, root: repoEntry.path || cleanRepo }
  }
  if (cwdEntry) {
    return { entry: cwdEntry, root: cwdEntry.path || cleanCwd }
  }
  if (repoEntry) {
    return { entry: repoEntry, root: repoEntry.path || cleanRepo }
  }
  return { entry: null, root: cleanRepo || cleanCwd }
}

/**
 * Read ONLY an explicit numeric `updated_at` timestamp from a local score_cache JSON file.
 * Returns `null` when absent or malformed so render-time cache sync never triggers spuriously.
 */
export function extractCacheUpdatedAt(rawJson: string): number | null {
  if (!rawJson.trim()) return null
  try {
    const parsed = JSON.parse(rawJson)
    if (!parsed || typeof parsed !== 'object') return null
    return optFloat((parsed as Record<string, unknown>).updated_at)
  } catch {
    return null
  }
}

/**
 * Parse either `~/.promptyq/score_cache/<project_id>.json` OR full `pq score --json` output
 * into a normalized partial `PromptyQBandState`.
 */
export function parseScorePayload(rawJson: string): Partial<PromptyQBandState> | null {
  if (!rawJson.trim()) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const root = parsed as Record<string, unknown>

  const proj = root.project && typeof root.project === 'object' ? (root.project as Record<string, unknown>) : {}
  const coach = root.coach_view && typeof root.coach_view === 'object' ? (root.coach_view as Record<string, unknown>) : {}
  const tokens = root.tokens && typeof root.tokens === 'object' ? (root.tokens as Record<string, unknown>) : {}
  const th = coach.thread_health && typeof coach.thread_health === 'object' ? (coach.thread_health as Record<string, unknown>) : {}
  const masteryObj = root.mastery && typeof root.mastery === 'object' ? (root.mastery as Record<string, unknown>) : {}

  const overallScore = optInt('overall_score' in coach ? coach.overall_score : root.overall_score)
  const efficiencyScore = optInt('efficiency_score' in coach ? coach.efficiency_score : root.efficiency_score)
  const kvCacheHitPct = optInt(
    coach.kv_cache_hit_pct !== undefined
      ? coach.kv_cache_hit_pct
      : tokens.kv_cache_hit_pct !== undefined
        ? tokens.kv_cache_hit_pct
        : root.kv_cache_hit_pct,
  )
  const wastePct = optInt('waste_pct' in coach ? coach.waste_pct : root.waste_pct)

  let threadStatus = ''
  if (th.context_polluted === true || root.context_polluted === true) {
    threadStatus = 'polluted'
  } else {
    threadStatus = cleanText(th.status ?? root.thread_status, 32).toLowerCase()
  }

  const contextPct = optInt(th.context_pct !== undefined ? th.context_pct : root.context_pct)
  const turnsToGreen = optFloat(
    th.avg_turns_to_green !== undefined ? th.avg_turns_to_green : root.turns_to_green,
  )

  let nextFocus = ''
  if (coach.next_focus && typeof coach.next_focus === 'object') {
    const nf = coach.next_focus as Record<string, unknown>
    nextFocus = cleanText(nf.label || nf.title || nf.text, 80)
  } else if (typeof root.next_focus === 'string') {
    nextFocus = cleanText(root.next_focus, 80)
  }

  let domainGaps = optInt(root.domain_gaps) ?? 0
  if (Array.isArray(root.active_domains)) {
    domainGaps = root.active_domains.reduce((acc: number, item: unknown) => {
      if (item && typeof item === 'object') {
        const g = optInt((item as Record<string, unknown>).gap_count) ?? 0
        return acc + (g > 0 ? g : 0)
      }
      return acc
    }, 0)
  }

  const rawCats = Array.isArray(coach.categories)
    ? coach.categories
    : Array.isArray(root.categories)
      ? root.categories
      : []
  const habits: HabitScore[] = []
  for (const item of rawCats.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const label = cleanText(rec.label || rec.key, 48)
    if (!label) continue
    habits.push({
      label,
      shortLabel: shortHabitLabel(label),
      score: optInt(rec.score),
    })
  }

  const mastery: PromptyQMastery = {
    assistedPct: optInt(masteryObj.assisted_pct),
    soloPct: optInt(masteryObj.indep_pct),
    survival14dPct: optInt(masteryObj.survival_14d_pct),
  }

  const projectName = cleanText(proj.name || root.project_name, 64)
  const projectId = cleanText(proj.id || root.project_id, 64)
  const updatedAt = optFloat(root.updated_at) ?? Date.now() / 1000

  const hasData =
    overallScore !== null ||
    efficiencyScore !== null ||
    kvCacheHitPct !== null ||
    habits.some(h => h.score !== null)

  return {
    ...(projectId ? { projectId } : {}),
    ...(projectName ? { projectName } : {}),
    hasData,
    overallScore,
    efficiencyScore,
    kvCacheHitPct,
    wastePct,
    threadStatus,
    contextPct,
    turnsToGreen,
    nextFocus,
    domainGaps,
    habits,
    mastery,
    updatedAt,
  }
}

export function scoreTone(score: number | null): 'success' | 'warning' | 'error' | undefined {
  if (score === null) return undefined
  if (score >= 80) return 'success'
  if (score < 50) return 'error'
  if (score < 65) return 'warning'
  return undefined
}

export function healthTone(status: string): 'success' | 'warning' | 'error' | undefined {
  const s = status.toLowerCase()
  if (s === 'polluted') return 'error'
  if (s === 'watch' || s === 'drifting') return 'warning'
  if (s === 'clean') return 'success'
  return undefined
}

export function healthDisplay(status: string): string {
  const s = status.toLowerCase()
  if (s === 'polluted') return 'polluted'
  if (s === 'watch' || s === 'drifting') return 'watch'
  if (s === 'clean') return 'clean'
  return 'waiting'
}

export function lowestHabit(habits: readonly HabitScore[]): HabitScore | null {
  let lowest: HabitScore | null = null
  for (const h of habits) {
    if (h.score === null) continue
    if (lowest === null || (lowest.score !== null && h.score < lowest.score)) {
      lowest = h
    }
  }
  return lowest
}

export function fmtTurns(turns: number | null): string {
  if (turns === null) return ''
  const s = turns.toFixed(1).replace(/\.0$/, '')
  return `${s}t green`
}

export function buildBandCols(b: PromptyQBandState): BandCol[] {
  const low = lowestHabit(b.habits)
  const craftSub = low && low.score !== null
    ? `lowest: ${low.shortLabel} ${low.score}`
    : b.nextFocus || (b.projectName ? b.projectName : '14d window')

  const cachePart = b.kvCacheHitPct !== null ? `${b.kvCacheHitPct}% cache` : 'cache --'
  const wastePart = b.wastePct !== null ? `${b.wastePct}% waste` : ''
  const effSub = wastePart ? `${cachePart} · ${wastePart}` : cachePart

  const ctxLabel = healthDisplay(b.threadStatus)
  const ctxParts: string[] = []
  if (b.contextPct !== null) ctxParts.push(`${b.contextPct}% ctx`)
  if (b.turnsToGreen !== null) ctxParts.push(fmtTurns(b.turnsToGreen))
  if (b.threadStatus === 'polluted') ctxParts.push('/compact')
  else if (b.domainGaps > 0) ctxParts.push(`${b.domainGaps} gap${b.domainGaps === 1 ? '' : 's'}`)
  const ctxSub = ctxParts.length > 0 ? ctxParts.join(' · ') : '14d rolling'

  const masteryVal = b.mastery.assistedPct !== null ? `${b.mastery.assistedPct}% AI` : '--'
  const soloStr = b.mastery.soloPct !== null ? `Solo ${b.mastery.soloPct}%` : 'Solo --'
  const survStr = b.mastery.survival14dPct !== null ? `14d ${b.mastery.survival14dPct}%` : '14d --'

  return [
    {
      key: 'craft',
      label: 'craft',
      value: b.overallScore !== null ? `${b.overallScore}/100` : '--',
      sub: craftSub,
      tone: scoreTone(b.overallScore),
    },
    {
      key: 'efficiency',
      label: 'efficiency',
      value: b.efficiencyScore !== null ? `${b.efficiencyScore}/100` : '--',
      sub: effSub,
      tone: scoreTone(b.efficiencyScore),
    },
    {
      key: 'context',
      label: 'context',
      value: ctxLabel,
      sub: ctxSub,
      tone: healthTone(b.threadStatus),
    },
    {
      key: 'mastery',
      label: 'mastery',
      value: masteryVal,
      sub: `${soloStr} · ${survStr}`,
    },
  ]
}

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

const fit = (s: string, max: number): string =>
  s.length > max ? `${s.slice(0, Math.max(1, max - 1))}…` : s

const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif"
const SVG_STYLE =
  `.l,.s{fill:#87867f;font:12px ${FONT}}` +
  `.v{fill:#1f1e1d;font:600 16px ${FONT}}` +
  `.hl{fill:#87867f;font:11.5px ${FONT}}` +
  `.hv{fill:#1f1e1d;font:600 12px ${FONT}}` +
  `.d{stroke:#1f1e1d;stroke-opacity:.12}` +
  `.warning{fill:#a86400}.success{fill:#2e7d32}.error{fill:#c62828}` +
  `@media (prefers-color-scheme:dark){` +
  `.v,.hv{fill:#ecebe6}.d{stroke:#fff;stroke-opacity:.14}` +
  `.warning{fill:#e3a03d}.success{fill:#6abf69}.error{fill:#ef6a5a}}`

/**
 * Render the desktop SVG grid matching Claude Desktop's native AbovePrompt Band style:
 * real 1px dividers, 4 KPI columns, plus an optional 5-habit bottom strip in `full` mode.
 */
export function buildBandSvg(
  cols: readonly BandCol[],
  habits: readonly HabitScore[],
  showHabits: boolean,
  width = 720,
): string {
  const visibleHabits = showHabits ? habits.slice(0, 5) : []
  const height = visibleHabits.length > 0 ? 96 : 66
  const colW = width / Math.max(1, cols.length)

  let body = `<line class="d" x1="0" y1="0.5" x2="${width}" y2="0.5"/>`
  cols.forEach((c, i) => {
    const x = i * colW + (i === 0 ? 0 : 12)
    const tone = c.tone ? ` ${c.tone}` : ''
    if (i > 0) {
      body += `<line class="d" x1="${i * colW}" y1="12" x2="${i * colW}" y2="60"/>`
    }
    body += `<text class="l" x="${x}" y="22">${esc(c.label)}</text>`
    body += `<text class="v${tone}" x="${x}" y="43">${esc(fit(c.value, Math.floor((colW - 14) / 9)))}</text>`
    if (c.sub) {
      const subTone = c.tone === 'warning' || c.tone === 'error' ? tone : ''
      body += `<text class="s${subTone}" x="${x}" y="59">${esc(fit(c.sub, Math.floor((colW - 14) / 6.2)))}</text>`
    }
  })

  if (visibleHabits.length > 0) {
    body += `<line class="d" x1="0" y1="69.5" x2="${width}" y2="69.5"/>`
    const hColW = width / visibleHabits.length
    visibleHabits.forEach((h, i) => {
      const x = i * hColW + (i === 0 ? 0 : 6)
      const valText = h.score !== null ? String(h.score) : '--'
      const hTone = scoreTone(h.score)
      const toneCls = hTone ? ` ${hTone}` : ''
      body += `<text class="hl" x="${x}" y="88">${esc(h.shortLabel)} <tspan class="hv${toneCls}">${esc(valText)}</tspan></text>`
    })
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><style>${SVG_STYLE}</style>${body}</svg>`
}
