// Core types, avian flight/perch kinematics, organic tropical fig bough physics,
// and math utilities for Kiko — the Great Hornbill (Buceros bicornis) companion
// SVG 1.1 SMIL engine for Claude Desktop AbovePrompt Band.

export type Vec2 = { x: number; y: number }

export type KikoPerch = {
  xFrac: number
  facing: 1 | -1
  label: string
}

export type KikoStance =
  | 'proud_perch'
  | 'bill_preen'
  | 'curious_lean'
  | 'wing_stretch'
  | 'low_crouch'
  | 'lookout_tall'
  | 'twig_tuck'

export type KikoManeuver =
  | 'canopy_soar_glide'
  | 'under_branch_swoop'
  | 'branch_sidestep_hop'
  | 'thermal_arc_bank'
  | 'fig_toss_hop'
  | 'low_skim_flight'
  | 'hover_inspect_land'

export type KikoVignette =
  | 'fig_snack_perch'
  | 'brass_monocle_review'
  | 'mini_terminal_branch'
  | 'bug_beetle_snatch'
  | 'git_twig_merge'
  | 'espresso_cup_nest'
  | 'cache_amber_catch'
  | 'none_pure_canopy'
  | 'context_feather_sweep'
  | 'vim_chirp_wq'
  | 'paper_plane_escort'
  | 'bracket_toss'
  | 'rubber_duck_chat'
  | 'lofi_earmuffs'
  | 'hotfix_ember_catch'
  | 'lgtm_feather_stamp'
  | 'pr_scroll_delivery'
  | 'coffee_berry_toss'
  | 'none_sun_dapple'

export type KikoExpression = 'calm' | 'curious' | 'focused' | 'happy'

export type KikoMoodOpts = {
  alert?: boolean
  celebratory?: boolean
  threadStatus?: string
  overallScore?: number | null
  kvCacheHitPct?: number | null
  domainGaps?: number
}

export type KikoScenePlan = {
  tick: number
  fromSpot: number
  toSpot: number
  startStance: KikoStance
  endStance: KikoStance
  maneuver: KikoManeuver
  vignette: KikoVignette
}

export type KikoPose = {
  dir: 1 | -1
  /** Torso center in world coordinates. */
  cx: number
  cy: number
  /** Torso tilt in local forward-right space (degrees: negative = upright perched, 0 = level flight, positive = forward lean). */
  bodyAngle: number
  /** Articulated neck-head offset relative to upper torso (local forward-right space). */
  neckDx: number
  neckDy: number
  /** Head + golden casque bill pitch in local forward-right space (degrees). */
  headAngle: number
  /** Wing unfurl factor: 0 = sleek folded resting wing, 1 = full soaring wingspan. */
  wingSpread: number
  /** Near wing stroke phase: -1 = downward thrust, 0 = level glide, +1 = high upstroke. */
  wingFlap: number
  /** Far wing stroke phase for 3D avian parallax. */
  farWingFlap: number
  /** Long banded white-and-black tail angle in local forward-right space (degrees: positive = hanging downward). */
  tailAngle: number
  /** Tail feather fan spread multiplier (0.75..1.38). */
  tailFan: number
  /** Leg tuck: 0 = talons perched on bark, 1 = aerodynamically tucked under belly. */
  legsTuck: number
  /** World X coordinate of talon anchor when perched/hopping. */
  footX: number
  /** World Y coordinate of talon anchor when perched/hopping. */
  footY: number
  /** Optional wild-fig toss arc progress (0..1; 0 at rest). */
  figTossProg: number
  /** Dynamic fig bough flex & foliage shake. */
  boughForceX: number
  boughDeflect: number
  leafShake: number
  shadowX: number
  shadowScale: number
  shadowOpacity: number
  expression?: KikoExpression
}

export type KikoRig = {
  shoulder: Vec2
  head: Vec2
  billTip: Vec2
  rump: Vec2
  tailEnd: Vec2
  footAnchor: Vec2
}

export const HEIGHT = 112
export const BOUGH_Y_BASE = 64

// 7 evenly spaced sunlit tropical fig bough perches (~84px per step)
export const KIKO_PERCHES: readonly KikoPerch[] = [
  { xFrac: 0.15, facing: 1, label: 'on the left fig fork' },
  { xFrac: 0.265, facing: 1, label: 'by the sunlit left knot' },
  { xFrac: 0.38, facing: 1, label: 'near the left-center rise' },
  { xFrac: 0.50, facing: 1, label: 'at the high canopy crown' },
  { xFrac: 0.62, facing: -1, label: 'along the right-center bend' },
  { xFrac: 0.735, facing: -1, label: 'by the ripe fig cluster' },
  { xFrac: 0.85, facing: -1, label: 'at the slender right lookout' },
]

// 12-step smooth ping-pong sweep across all 7 perches.
// Every arrival matches its natural flight/hop direction (zero flat paper-cutout flips!).
export const KIKO_PATROL: readonly number[] = [0, 1, 2, 3, 4, 5, 6, 5, 4, 3, 2, 1]

export const KIKO_SPOTS: readonly KikoPerch[] = KIKO_PATROL.map((perchIdx, stepIdx) => {
  const prevPerch = KIKO_PATROL[(stepIdx - 1 + KIKO_PATROL.length) % KIKO_PATROL.length]!
  const base = KIKO_PERCHES[perchIdx]!
  const facing: 1 | -1 = stepIdx === 0 ? 1 : perchIdx >= prevPerch ? 1 : -1
  return {
    xFrac: base.xFrac,
    facing,
    label: base.label,
  }
})

export const KIKO_STANCES: readonly KikoStance[] = [
  'proud_perch',
  'bill_preen',
  'curious_lean',
  'wing_stretch',
  'low_crouch',
  'lookout_tall',
  'twig_tuck',
]

export const KIKO_MANEUVERS: readonly KikoManeuver[] = [
  'canopy_soar_glide',
  'under_branch_swoop',
  'branch_sidestep_hop',
  'thermal_arc_bank',
  'fig_toss_hop',
  'low_skim_flight',
  'hover_inspect_land',
]

export const KIKO_VIGNETTES: readonly KikoVignette[] = [
  'fig_snack_perch',
  'brass_monocle_review',
  'mini_terminal_branch',
  'bug_beetle_snatch',
  'git_twig_merge',
  'espresso_cup_nest',
  'cache_amber_catch',
  'none_pure_canopy',
  'context_feather_sweep',
  'vim_chirp_wq',
  'paper_plane_escort',
  'bracket_toss',
  'rubber_duck_chat',
  'lofi_earmuffs',
  'hotfix_ember_catch',
  'lgtm_feather_stamp',
  'pr_scroll_delivery',
  'coffee_berry_toss',
  'none_sun_dapple',
]

// 12 patrol edges * 49 de-correlated (maneuver x stance) pairs * 19 vignettes = 11,172 unique scenes!
export const KIKO_VARIETY_PERIOD =
  KIKO_SPOTS.length * KIKO_MANEUVERS.length * KIKO_STANCES.length * KIKO_VIGNETTES.length

export function isCalmKikoRestPropVignette(vignette: KikoVignette): boolean {
  return (
    vignette === 'fig_snack_perch' ||
    vignette === 'brass_monocle_review' ||
    vignette === 'mini_terminal_branch' ||
    vignette === 'espresso_cup_nest' ||
    vignette === 'lofi_earmuffs'
  )
}

export function f1(n: number): string {
  const safe = Number.isFinite(n) ? n : 0
  const r = Math.round(safe * 10) / 10
  return Object.is(r, -0) ? '0' : String(r)
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

export function smoothstep(t: number): number {
  const c = clamp(t, 0, 1)
  return c * c * (3 - 2 * c)
}

export function smootherstep(t: number): number {
  const c = clamp(t, 0, 1)
  return c * c * c * (c * (c * 6 - 15) + 10)
}

export function easeOutCubic(t: number): number {
  const c = clamp(t, 0, 1)
  const inv = 1 - c
  return 1 - inv * inv * inv
}

export function easeInOutSine(t: number): number {
  const c = clamp(t, 0, 1)
  return 0.5 - 0.5 * Math.cos(Math.PI * c)
}

export function degToRad(deg: number): number {
  return (deg * Math.PI) / 180
}

export function boughBaseY(x: number, width: number): number {
  const u = clamp(x / width, 0, 1)
  return BOUGH_Y_BASE - 3.2 * Math.sin(u * Math.PI * 1.9 - 0.25) + 1.35 * Math.cos(u * Math.PI * 3.6)
}

export function boughHalfThickness(x: number, width: number): number {
  const u = clamp(x / width, 0, 1)
  const base = lerp(4.4, 2.5, u)
  const d1 = (u - 0.26) / 0.06
  const d2 = (u - 0.74) / 0.06
  return base + 0.5 * Math.exp(-(d1 * d1)) + 0.4 * Math.exp(-(d2 * d2))
}

export function boughYWithFlex(x: number, width: number, forceX: number, deflect: number): number {
  const base = boughBaseY(x, width)
  if (Math.abs(deflect) < 0.01) return base
  const d = (x - forceX) / 72
  return base + deflect * Math.exp(-(d * d))
}

export function boughTopY(x: number, width: number, forceX = x, deflect = 0): number {
  return boughYWithFlex(x, width, forceX, deflect) - boughHalfThickness(x, width)
}

export function boughBottomY(x: number, width: number, forceX = x, deflect = 0): number {
  return boughYWithFlex(x, width, forceX, deflect) + boughHalfThickness(x, width)
}

export function kikoPerchX(spotIndex: number, width: number): number {
  const n = KIKO_SPOTS.length
  const safe = Number.isFinite(spotIndex) ? ((Math.floor(spotIndex) % n) + n) % n : 0
  return Math.round(width * KIKO_SPOTS[safe]!.xFrac)
}

/**
 * Computes world-space anchor joints for Kiko's shoulder, head, golden bill tip, rump, tail tip,
 * and talon contact from a compact `KikoPose`.
 */
export function computeKikoRig(p: KikoPose): KikoRig {
  const d = p.dir
  const bRad = degToRad(p.bodyAngle)
  const hRad = degToRad(p.headAngle)

  // Local torso frame: forward along bodyAngle, dorsal-up perpendicular
  const fwd = (len: number): Vec2 => ({
    x: d * Math.cos(bRad) * len,
    y: Math.sin(bRad) * len,
  })
  const up = (len: number): Vec2 => ({
    x: d * Math.sin(bRad) * len,
    y: -Math.cos(bRad) * len,
  })

  const shOff = fwd(6.8)
  const shUp = up(2.4)
  const shoulder: Vec2 = { x: p.cx + shOff.x + shUp.x, y: p.cy + shOff.y + shUp.y }

  const head: Vec2 = {
    x: shoulder.x + d * p.neckDx,
    y: shoulder.y + p.neckDy,
  }

  // Curved golden-amber bill extends ~15.5px ahead of head center
  const billTip: Vec2 = {
    x: head.x + d * Math.cos(hRad) * 15.5 - d * Math.sin(hRad) * 1.4,
    y: head.y + Math.sin(hRad) * 15.5 + Math.cos(hRad) * 1.4,
  }

  const rumpOff = fwd(-8.8)
  const rumpUp = up(-0.8)
  const rump: Vec2 = { x: p.cx + rumpOff.x + rumpUp.x, y: p.cy + rumpOff.y + rumpUp.y }

  const tRad = degToRad(p.tailAngle)
  const tailEnd: Vec2 = {
    x: rump.x - d * Math.cos(tRad) * 23.5,
    y: rump.y + Math.sin(tRad) * 23.5,
  }

  // Tucked foot position under belly vs perched talons on the bough
  const tuckedFoot: Vec2 = {
    x: p.cx - d * 3.5,
    y: p.cy + 6.4,
  }
  const footAnchor: Vec2 = {
    x: lerp(p.footX, tuckedFoot.x, p.legsTuck),
    y: lerp(p.footY, tuckedFoot.y, p.legsTuck),
  }

  return { shoulder, head, billTip, rump, tailEnd, footAnchor }
}
