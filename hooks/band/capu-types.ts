// Core types, 2-bone analytical IK, organic tapered branch physics, and math utilities
// for the Capu v2 Arboreal Engineer Companion SVG SMIL engine.

export type Vec2 = { x: number; y: number }

export type CapuPerch = {
  xFrac: number
  facing: 1 | -1
  label: string
}

export type CapuStance =
  | 'perch_sit'
  | 'hang_tail_invert'
  | 'edge_dangle'
  | 'hang_one_arm'
  | 'lounge_draped'
  | 'hang_two_arm'
  | 'hang_tail_lounge'

export type CapuScoreTier = 'bad' | 'okay' | 'good'

export type CapuNormalManeuver =
  | 'under_brachiate'
  | 'arboreal_prowl'
  | 'tail_drop_traverse'
  | 'canopy_leap'
  | 'one_arm_swing'
  | 'vine_pendulum'
  | 'double_hop_peek'

export type CapuBadManeuver =
  | 'panic_hop_scurry'
  | 'branch_slip_save'
  | 'nervous_pace_facepalm'
  | 'frantic_fire_dash'

export type CapuGoodManeuver =
  | 'victory_vine_vault'
  | 'hero_double_swing_salute'
  | 'swag_moonwalk_hop'
  | 'tail_trapeze_flourish'

export type CapuManeuver = CapuNormalManeuver | CapuBadManeuver | CapuGoodManeuver

export type CapuVignette =
  | 'diff_magnifier'
  | 'mini_laptop_ship'
  | 'espresso_sip'
  | 'bug_squash'
  | 'git_branch_rebase'
  | 'rubber_duck_debug'
  | 'cache_crystal_snatch'
  | 'none_pure_nature'
  | 'context_broom_sweep'
  | 'vim_escape'
  | 'paper_plane_deploy'
  | 'stack_brackets_juggle'
  | 'ping_orb_chase'
  | 'lofi_headphones'
  | 'hotfix_spark'
  | 'lgtm_stamp'
  | 'hex_acorn_snack'
  | 'coffee_bean_toss'
  | 'none_breeze_dapple'
  | 'prod_fire_extinguish'
  | 'sweat_panic_drops'
  | 'stack_overflow_pile'
  | 'ship_rocket_launch'
  | 'golden_trophy_hoist'
  | 'confetti_burst_ship'

export type CapuExpression = 'calm' | 'curious' | 'focused' | 'happy' | 'worried' | 'cool'

export type CapuMoodOpts = {
  alert?: boolean
  celebratory?: boolean
  threadStatus?: string
  overallScore?: number | null
  efficiencyScore?: number | null
  kvCacheHitPct?: number | null
  wastePct?: number | null
  domainGaps?: number
}

export type CapuScenePlan = {
  tick: number
  fromSpot: number
  toSpot: number
  startStance: CapuStance
  endStance: CapuStance
  maneuver: CapuManeuver
  vignette: CapuVignette
  tier: CapuScoreTier
}

export type CapuAnchorOverlay = {
  x: number
  y: number
  opacity: number
}

export type CapuPropState = {
  // Hanging canopy liana vine
  vineAnchorX?: number
  vineGrip?: Vec2
  vineTip?: Vec2
  vineOpacity?: number
  // Impact falling leaves
  impactLeafProg?: number
  impactLeafX?: number
}

export type CapuPose = {
  dir: 1 | -1
  hip: Vec2
  shoulder: Vec2
  arch: number
  headAngle: number
  neckOffsetX: number
  neckOffsetY: number
  nearHand: Vec2
  farHand: Vec2
  nearFoot: Vec2
  farFoot: Vec2
  tailC1: Vec2
  tailC2: Vec2
  tailMid: Vec2
  tailC3: Vec2
  tailC4: Vec2
  tailTip: Vec2
  // 3D depth layering around the tapered branch with smooth opacity interpolation:
  tailCoil?: CapuAnchorOverlay
  handGripTop?: CapuAnchorOverlay
  handGripTop2?: CapuAnchorOverlay
  shadowX: number
  shadowScale: number
  shadowOpacity: number
  branchForceX: number
  branchDeflect: number
  leafShake: number
  expression?: CapuExpression
  props?: CapuPropState
}

export const HEIGHT = 112
export const BRANCH_Y_BASE = 50

// 7 gentle, evenly spaced canopy perches spanning the tapered bough (~84px per single-perch move)
export const CAPU_PERCHES: readonly CapuPerch[] = [
  { xFrac: 0.15, facing: 1, label: 'on the left bough fork' },
  { xFrac: 0.265, facing: 1, label: 'by the mossy left dip' },
  { xFrac: 0.38, facing: 1, label: 'near the left-center arch' },
  { xFrac: 0.50, facing: 1, label: 'at the center crown' },
  { xFrac: 0.62, facing: -1, label: 'by the right-center swell' },
  { xFrac: 0.735, facing: -1, label: 'along the right mossy rise' },
  { xFrac: 0.85, facing: -1, label: 'at the right slender fork' },
]

// 12-step smooth ping-pong sweep across all 7 perches.
// Each spot rests facing its arrival direction so Capu NEVER does a flat paper-cutout flip at the end!
export const CAPU_PATROL: readonly number[] = [0, 1, 2, 3, 4, 5, 6, 5, 4, 3, 2, 1]

export const CAPU_SPOTS: readonly CapuPerch[] = CAPU_PATROL.map((perchIdx, stepIdx) => {
  const prevPerch = CAPU_PATROL[(stepIdx - 1 + CAPU_PATROL.length) % CAPU_PATROL.length]!
  const base = CAPU_PERCHES[perchIdx]!
  // Initial spot 0 faces right into the branch; all arrivals match their natural arrival travel direction.
  const facing: 1 | -1 = stepIdx === 0 ? 1 : perchIdx >= prevPerch ? 1 : -1
  return {
    xFrac: base.xFrac,
    facing,
    label: base.label,
  }
})

export const CAPU_STANCES: readonly CapuStance[] = [
  'perch_sit',
  'hang_tail_invert',
  'edge_dangle',
  'hang_one_arm',
  'lounge_draped',
  'hang_two_arm',
  'hang_tail_lounge',
]

export const CAPU_MANEUVERS: readonly CapuNormalManeuver[] = [
  'under_brachiate',
  'arboreal_prowl',
  'tail_drop_traverse',
  'canopy_leap',
  'one_arm_swing',
  'vine_pendulum',
  'double_hop_peek',
]

export const CAPU_BAD_MANEUVERS: readonly CapuBadManeuver[] = [
  'panic_hop_scurry',
  'branch_slip_save',
  'nervous_pace_facepalm',
  'frantic_fire_dash',
]

export const CAPU_GOOD_MANEUVERS: readonly CapuGoodManeuver[] = [
  'victory_vine_vault',
  'hero_double_swing_salute',
  'swag_moonwalk_hop',
  'tail_trapeze_flourish',
]

export const CAPU_VIGNETTES: readonly CapuVignette[] = [
  'diff_magnifier',
  'mini_laptop_ship',
  'espresso_sip',
  'bug_squash',
  'git_branch_rebase',
  'rubber_duck_debug',
  'cache_crystal_snatch',
  'none_pure_nature',
  'context_broom_sweep',
  'vim_escape',
  'paper_plane_deploy',
  'stack_brackets_juggle',
  'ping_orb_chase',
  'lofi_headphones',
  'hotfix_spark',
  'lgtm_stamp',
  'hex_acorn_snack',
  'coffee_bean_toss',
  'none_breeze_dapple',
]

export const CAPU_BAD_VIGNETTES: readonly CapuVignette[] = [
  'prod_fire_extinguish',
  'sweat_panic_drops',
  'stack_overflow_pile',
  'context_broom_sweep',
  'git_branch_rebase',
  'bug_squash',
  'hotfix_spark',
]

export const CAPU_GOOD_VIGNETTES: readonly CapuVignette[] = [
  'ship_rocket_launch',
  'golden_trophy_hoist',
  'confetti_burst_ship',
  'lgtm_stamp',
  'paper_plane_deploy',
  'cache_crystal_snatch',
  'lofi_headphones',
  'mini_laptop_ship',
  'espresso_sip',
]

/**
 * Score-tier resolver driving Capu's mood, maneuvers, face, and vignettes:
 * - 'bad'  : overallScore < 55 (or efficiencyScore < 50 when overallScore absent) OR threadStatus === 'polluted' OR alert
 * - 'good' : overallScore >= 80 OR celebratory (when not in 'bad' state)
 * - 'okay' : normal everyday range (55..79 or no score data yet)
 */
export function resolveCapuTier(opts?: CapuMoodOpts): CapuScoreTier {
  if (!opts) return 'okay'
  const status = typeof opts.threadStatus === 'string' ? opts.threadStatus.trim().toLowerCase() : ''
  const score =
    typeof opts.overallScore === 'number' && Number.isFinite(opts.overallScore)
      ? opts.overallScore
      : null
  const eff =
    typeof opts.efficiencyScore === 'number' && Number.isFinite(opts.efficiencyScore)
      ? opts.efficiencyScore
      : null
  const waste =
    typeof opts.wastePct === 'number' && Number.isFinite(opts.wastePct) ? opts.wastePct : null

  if (Boolean(opts.alert) || status === 'polluted') return 'bad'
  if (score !== null && score < 55) return 'bad'
  if (score === null && eff !== null && eff < 50) return 'bad'
  if (score === null && eff === null && waste !== null && waste >= 35) return 'bad'

  if (Boolean(opts.celebratory) || (score !== null && score >= 80)) return 'good'
  return 'okay'
}

// 12 patrol edges * 49 de-correlated (maneuver x stance) pairs * 19 vignettes = 11,172 unique scenes!
export const CAPU_VARIETY_PERIOD =
  CAPU_SPOTS.length * CAPU_MANEUVERS.length * CAPU_STANCES.length * CAPU_VIGNETTES.length

export function isHangingStance(stance: CapuStance): boolean {
  return (
    stance === 'hang_tail_invert' ||
    stance === 'hang_one_arm' ||
    stance === 'hang_two_arm' ||
    stance === 'hang_tail_lounge'
  )
}

export function isInvertedStance(stance: CapuStance): boolean {
  return stance === 'hang_tail_invert' || stance === 'hang_tail_lounge'
}

/**
 * Calm resting-prop vignettes: zero motion at rest, so Capu keeps its cozy dev prop
 * (magnifying glass, mini-laptop, espresso mug, rubber duck, or lo-fi headphones) calmly
 * until the next refresh, matching pixel-for-pixel between transition freeze and static idle.
 */
export function isCalmRestPropVignette(vignette: CapuVignette): boolean {
  return (
    vignette === 'diff_magnifier' ||
    vignette === 'mini_laptop_ship' ||
    vignette === 'espresso_sip' ||
    vignette === 'rubber_duck_debug' ||
    vignette === 'lofi_headphones'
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

export function lerpVec(a: Vec2, b: Vec2, t: number): Vec2 {
  return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) }
}

export function addVec(a: Vec2, b: Vec2): Vec2 {
  return { x: a.x + b.x, y: a.y + b.y }
}

export function unitPerp(dx: number, dy: number): Vec2 {
  const len = Math.hypot(dx, dy) || 1
  return { x: -dy / len, y: dx / len }
}

/**
 * Exact organic bark centerline Y(x) used by both the tapered branch artwork and Capu's IK paws.
 */
export function branchBaseY(x: number, width: number): number {
  const u = clamp(x / width, 0, 1)
  return BRANCH_Y_BASE - 3.6 * Math.sin(u * Math.PI * 2.15 - 0.3) + 1.5 * Math.cos(u * Math.PI * 3.8)
}

/**
 * Natural organic taper: sturdier trunk bough on left (4.7px half-height), gracefully tapering
 * to a nimble canopy tip on right (2.6px half-height), with two subtle organic bark swells.
 */
export function branchHalfThickness(x: number, width: number): number {
  const u = clamp(x / width, 0, 1)
  const base = lerp(4.7, 2.6, u)
  const d1 = (u - 0.28) / 0.06
  const d2 = (u - 0.72) / 0.06
  const swell1 = 0.55 * Math.exp(-(d1 * d1))
  const swell2 = 0.42 * Math.exp(-(d2 * d2))
  return base + swell1 + swell2
}

export function branchYWithFlex(x: number, width: number, forceX: number, deflect: number): number {
  const base = branchBaseY(x, width)
  if (Math.abs(deflect) < 0.01) return base
  const d = (x - forceX) / 76
  return base + deflect * Math.exp(-(d * d))
}

export function branchTopY(x: number, width: number, forceX = x, deflect = 0): number {
  return branchYWithFlex(x, width, forceX, deflect) - branchHalfThickness(x, width)
}

export function branchBottomY(x: number, width: number, forceX = x, deflect = 0): number {
  return branchYWithFlex(x, width, forceX, deflect) + branchHalfThickness(x, width)
}

export function perchX(index: number, width: number): number {
  const n = CAPU_SPOTS.length
  const safe = Number.isFinite(index) ? ((Math.floor(index) % n) + n) % n : 0
  const spot = CAPU_SPOTS[safe] ?? CAPU_SPOTS[0]!
  return Math.round(width * spot.xFrac)
}

/**
 * 2-bone analytical inverse kinematics (Law of Cosines).
 * bendSign: +dir bends elbows dorsally (backward); -dir bends knees ventrally (forward).
 */
export function solveIK2(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  L1: number,
  L2: number,
  bendSign: number,
): Vec2 {
  const dx = bx - ax
  const dy = by - ay
  const rawDist = Math.hypot(dx, dy)
  const minD = Math.abs(L1 - L2) + 0.8
  const maxD = L1 + L2 - 0.15
  const dist = clamp(rawDist, minD, maxD)
  const base = Math.atan2(dy, dx)
  const cosA = clamp((L1 * L1 + dist * dist - L2 * L2) / (2 * L1 * dist), -1, 1)
  const angle = base + bendSign * Math.acos(cosA)
  return {
    x: ax + L1 * Math.cos(angle),
    y: ay + L1 * Math.sin(angle),
  }
}
