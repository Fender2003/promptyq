// Core types, 2-joint articulated avian wing biomechanics (shoulder -> carpal wrist -> splayed primaries),
// tropical rainforest fig bough physics, and math utilities for Kiko v2 — Great Hornbill (Buceros bicornis).

export type Vec2 = { x: number; y: number }

export type KikoPerch = {
  xFrac: number
  facing: 1 | -1
  label: string
}

export type KikoStance =
  | 'regal_perch'
  | 'curious_head_tilt'
  | 'wing_preen'
  | 'sunlit_wing_spread'
  | 'alert_lookout'
  | 'relaxed_low_perch'
  | 'fig_watch_poise'

export type KikoManeuver =
  | 'flap_flap_glide'
  | 'canopy_thermal_soar'
  | 'branch_side_hops'
  | 'wild_fig_toss_hop'
  | 'low_bough_glide'
  | 'high_arc_swoop'
  | 'hover_flare_settle'

export type KikoVignette =
  | 'ripe_wild_figs'
  | 'canopy_orchid_bloom'
  | 'resting_blue_morpho'
  | 'fig_pluck_catch'
  | 'jungle_beetle_snatch'
  | 'moss_fern_tuft'
  | 'morpho_butterfly_escort'
  | 'none_calm_canopy'
  | 'morning_mist_wisp'
  | 'drifting_canopy_leaves'
  | 'forest_dragonfly_zip'
  | 'falling_fig_petals'
  | 'sunbeam_canopy_shafts'
  | 'sunlit_dewdrop_twig'
  | 'gentle_rain_drizzle'
  | 'songbird_silhouette'
  | 'ripe_berry_arc'
  | 'firefly_dusk_motes'
  | 'none_warm_breeze'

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
  /** Torso pitch in local forward-right space (degrees: -44 = upright regal perch, 0 = level flight). */
  bodyAngle: number
  /** Articulated neck-head offset from shoulder in local forward-right space. */
  neckDx: number
  neckDy: number
  /** Head + golden saddle-casque bill pitch in local forward-right space (degrees). */
  headAngle: number
  /** Wing unfurl factor: 0 = sleek folded resting wing on back, 1 = full broad hornbill wingspan. */
  wingSpread: number
  /** Near wing wrist vertical lift: -1 = deep downstroke power sweep, 0 = level glide, +1 = high upstroke recovery. */
  wingLift: number
  /** Near wing carpal fold during upstroke recovery (0 = fully extended broad sail on downstroke/glide, 1 = wrist tucked gracefully on upstroke). */
  wingFold: number
  /** Far wing wrist vertical lift for authentic 3D avian pair-wing flight! */
  farWingLift: number
  /** Far wing carpal fold on upstroke recovery. */
  farWingFold: number
  /** Long white-and-black banded hornbill tail pitch (degrees: 58 = hanging cleanly below bough, 4 = streaming straight behind in flight). */
  tailAngle: number
  /** Tail feather fan spread (0.85 = sleek perched, 1.55 = wide fanned airbrake flare on landing!). */
  tailFan: number
  /** Leg tuck: 0 = grasping bark, 1 = tucked sleekly under white lower belly in flight. */
  legsTuck: number
  /** World talon anchor when perched or hopping. */
  footX: number
  footY: number
  /** Optional wild-fig toss arc progress (0..1; 0 at rest). */
  figTossProg: number
  /** Dynamic fig bough flex & foliage rustle. */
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
export const BOUGH_Y_BASE = 68

// 7 evenly spaced sunlit tropical canopy branch perches (with generous open sky y=4..68 for full 2-joint wingbeats!)
export const KIKO_PERCHES: readonly KikoPerch[] = [
  { xFrac: 0.15, facing: 1, label: 'on the left fig fork' },
  { xFrac: 0.265, facing: 1, label: 'by the mossy left knot' },
  { xFrac: 0.38, facing: 1, label: 'near the sunlit left arch' },
  { xFrac: 0.50, facing: 1, label: 'at the high canopy crown' },
  { xFrac: 0.62, facing: -1, label: 'along the right-center bend' },
  { xFrac: 0.735, facing: -1, label: 'by the ripe fig cluster' },
  { xFrac: 0.85, facing: -1, label: 'at the slender right lookout' },
]

// 12-step smooth ping-pong patrol across all 7 perches.
// Every arrival matches travel direction so Kiko NEVER flat-flips!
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
  'regal_perch',
  'curious_head_tilt',
  'wing_preen',
  'sunlit_wing_spread',
  'alert_lookout',
  'relaxed_low_perch',
  'fig_watch_poise',
]

export const KIKO_MANEUVERS: readonly KikoManeuver[] = [
  'flap_flap_glide',
  'canopy_thermal_soar',
  'branch_side_hops',
  'wild_fig_toss_hop',
  'low_bough_glide',
  'high_arc_swoop',
  'hover_flare_settle',
]

export const KIKO_VIGNETTES: readonly KikoVignette[] = [
  'ripe_wild_figs',
  'canopy_orchid_bloom',
  'resting_blue_morpho',
  'fig_pluck_catch',
  'jungle_beetle_snatch',
  'moss_fern_tuft',
  'morpho_butterfly_escort',
  'none_calm_canopy',
  'morning_mist_wisp',
  'drifting_canopy_leaves',
  'forest_dragonfly_zip',
  'falling_fig_petals',
  'sunbeam_canopy_shafts',
  'sunlit_dewdrop_twig',
  'gentle_rain_drizzle',
  'songbird_silhouette',
  'ripe_berry_arc',
  'firefly_dusk_motes',
  'none_warm_breeze',
]

// 12 patrol edges * 49 de-correlated (maneuver x stance) pairs * 19 vignettes = 11,172 unique scenes!
export const KIKO_VARIETY_PERIOD =
  KIKO_SPOTS.length * KIKO_MANEUVERS.length * KIKO_STANCES.length * KIKO_VIGNETTES.length

export function isCalmKikoRestPropVignette(vignette: KikoVignette): boolean {
  return (
    vignette === 'ripe_wild_figs' ||
    vignette === 'canopy_orchid_bloom' ||
    vignette === 'resting_blue_morpho' ||
    vignette === 'moss_fern_tuft' ||
    vignette === 'sunlit_dewdrop_twig'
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
  return BOUGH_Y_BASE - 3.0 * Math.sin(u * Math.PI * 1.85 - 0.25) + 1.25 * Math.cos(u * Math.PI * 3.5)
}

export function boughHalfThickness(x: number, width: number): number {
  const u = clamp(x / width, 0, 1)
  const base = lerp(4.5, 2.5, u)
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
 * Computes world-space anchor joints for Kiko v2's shoulder, head, long banana-curved bill tip,
 * rump, sweeping white-and-black banded tail tip, and grasping talons.
 */
export function computeKikoRig(p: KikoPose): KikoRig {
  const d = p.dir
  const bRad = degToRad(p.bodyAngle)
  const hRad = degToRad(p.headAngle)

  const fwd = (len: number): Vec2 => ({
    x: d * Math.cos(bRad) * len,
    y: Math.sin(bRad) * len,
  })
  const up = (len: number): Vec2 => ({
    x: d * Math.sin(bRad) * len,
    y: -Math.cos(bRad) * len,
  })

  const shOff = fwd(7.6)
  const shUp = up(2.6)
  const shoulder: Vec2 = { x: p.cx + shOff.x + shUp.x, y: p.cy + shOff.y + shUp.y }

  const head: Vec2 = {
    x: shoulder.x + d * p.neckDx,
    y: shoulder.y + p.neckDy,
  }

  // Long majestic Great Hornbill banana-curved golden bill (~20.5px from head center!)
  const billTip: Vec2 = {
    x: head.x + d * Math.cos(hRad) * 20.5 - d * Math.sin(hRad) * 3.0,
    y: head.y + Math.sin(hRad) * 20.5 + Math.cos(hRad) * 3.0,
  }

  const rumpOff = fwd(-10.2)
  const rumpUp = up(-1.2)
  const rump: Vec2 = { x: p.cx + rumpOff.x + rumpUp.x, y: p.cy + rumpOff.y + rumpUp.y }

  const tRad = degToRad(p.tailAngle)
  const tailEnd: Vec2 = {
    x: rump.x - d * Math.cos(tRad) * 29.0,
    y: rump.y + Math.sin(tRad) * 29.0,
  }

  const tuckedFoot: Vec2 = {
    x: p.cx - d * 5.0,
    y: p.cy + 7.2,
  }
  const footAnchor: Vec2 = {
    x: lerp(p.footX, tuckedFoot.x, p.legsTuck),
    y: lerp(p.footY, tuckedFoot.y, p.legsTuck),
  }

  return { shoulder, head, billTip, rump, tailEnd, footAnchor }
}
