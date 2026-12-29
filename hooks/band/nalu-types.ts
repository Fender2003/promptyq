// Core types, articulated cetacean spine kinematics, dynamic ocean wave ribbon physics,
// and math utilities for Nalu — the Humpback Whale (Megaptera novaeangliae) companion
// SVG 1.1 SMIL engine for Claude Desktop AbovePrompt Band.

export type Vec2 = { x: number; y: number }

export type NaluSpot = {
  xFrac: number
  facing: 1 | -1
  label: string
}

export type NaluStance =
  | 'surface_float'
  | 'under_cruise'
  | 'spyhop_peek'
  | 'belly_lounge'
  | 'fluke_balance'
  | 'fin_rest'
  | 'deep_drift'

export type NaluManeuver =
  | 'graceful_breach'
  | 'underwater_glide'
  | 'porpoise_arc'
  | 'pectoral_wave_swim'
  | 'fluke_up_dive'
  | 'bubble_net_sweep'
  | 'surface_cruise_mist'

export type NaluVignette =
  | 'sonar_ping_scope'
  | 'docker_cargo_float'
  | 'message_bottle_pr'
  | 'bug_jelly_boop'
  | 'git_stream_merge'
  | 'submarine_periscope'
  | 'cache_pearl_bubble'
  | 'none_pure_ocean'
  | 'context_kelp_clear'
  | 'vim_wave_wq'
  | 'paper_boat_deploy'
  | 'stack_bubble_rings'
  | 'ping_sonar_pulse'
  | 'abyssal_lantern_pearl'
  | 'hotfix_biolume_flash'
  | 'lgtm_spout'
  | 'coffee_thermos_bob'
  | 'starfish_highfive'
  | 'none_sunbeam_drift'

export type NaluExpression = 'calm' | 'curious' | 'focused' | 'happy'

export type NaluMoodOpts = {
  alert?: boolean
  celebratory?: boolean
  threadStatus?: string
  overallScore?: number | null
  kvCacheHitPct?: number | null
  domainGaps?: number
}

export type NaluScenePlan = {
  tick: number
  fromSpot: number
  toSpot: number
  startStance: NaluStance
  endStance: NaluStance
  maneuver: NaluManeuver
  vignette: NaluVignette
}

export type NaluPose = {
  dir: 1 | -1
  cx: number
  cy: number
  /** Body pitch in local forward-right space (degrees: negative = nose up, positive = nose down). */
  pitch: number
  /** Continuous spinal curvature in degrees (positive = dorsal arch, negative = ventral curve). */
  spineBend: number
  /** Peduncle / tail-stock swing angle in degrees. */
  tailPhase: number
  /** Crescent tail fluke pitch relative to peduncle in degrees. */
  flukePitch: number
  /** Visual spread multiplier for the twin fluke lobes (0.65..1.25). */
  flukeSpread: number
  /** Near scalloped pectoral flipper sweep angle (degrees: negative = raised toward surface). */
  nearFinAngle: number
  /** Near pectoral flipper graceful tip curl (-1..1). */
  nearFinCurve: number
  /** Far pectoral flipper sweep angle (degrees). */
  farFinAngle: number
  /** Optional twin vapor mist spout progression (0..1; 0 at rest). */
  spoutProg: number
  /** Optional waterline splash crest progression (0..1; 0 at rest). */
  splashProg: number
  splashX: number
  /** Optional rising bubble-net curtain progression (0..1; 0 at rest). */
  bubbleProg: number
  bubbleX: number
  /** Dynamic ocean surface wave swell parameters. */
  waveForceX: number
  waveDeflect: number
  wavePhase: number
  expression?: NaluExpression
}

export type NaluSpineRig = {
  rostrum: Vec2
  head: Vec2
  headAngleDeg: number
  shoulder: Vec2
  mid: Vec2
  dorsal: Vec2
  peduncle: Vec2
  tailBase: Vec2
  flukeTip: Vec2
  nearFinBase: Vec2
  nearFinTip: Vec2
  farFinBase: Vec2
  farFinTip: Vec2
  blowhole: Vec2
}

export const HEIGHT = 112
export const WAVE_Y_BASE = 48

// 7 evenly spaced ocean stations across the 720px translucent waterline (~84px per step)
export const NALU_PERCHES: readonly NaluSpot[] = [
  { xFrac: 0.15, facing: 1, label: 'near the sunlit left cove' },
  { xFrac: 0.265, facing: 1, label: 'along the gentle left swell' },
  { xFrac: 0.38, facing: 1, label: 'in the left-center current' },
  { xFrac: 0.50, facing: 1, label: 'at the open-water crest' },
  { xFrac: 0.62, facing: -1, label: 'past the right-center drift' },
  { xFrac: 0.735, facing: -1, label: 'by the right kelp shelf' },
  { xFrac: 0.85, facing: -1, label: 'in the calm right bay' },
]

// 12-step smooth ping-pong patrol across all 7 ocean stations.
// Every arrival matches its natural swim travel direction (zero flat paper-cutout flips!).
export const NALU_PATROL: readonly number[] = [0, 1, 2, 3, 4, 5, 6, 5, 4, 3, 2, 1]

export const NALU_SPOTS: readonly NaluSpot[] = NALU_PATROL.map((perchIdx, stepIdx) => {
  const prevPerch = NALU_PATROL[(stepIdx - 1 + NALU_PATROL.length) % NALU_PATROL.length]!
  const base = NALU_PERCHES[perchIdx]!
  const facing: 1 | -1 = stepIdx === 0 ? 1 : perchIdx >= prevPerch ? 1 : -1
  return {
    xFrac: base.xFrac,
    facing,
    label: base.label,
  }
})

export const NALU_STANCES: readonly NaluStance[] = [
  'surface_float',
  'under_cruise',
  'spyhop_peek',
  'belly_lounge',
  'fluke_balance',
  'fin_rest',
  'deep_drift',
]

export const NALU_MANEUVERS: readonly NaluManeuver[] = [
  'graceful_breach',
  'underwater_glide',
  'porpoise_arc',
  'pectoral_wave_swim',
  'fluke_up_dive',
  'bubble_net_sweep',
  'surface_cruise_mist',
]

export const NALU_VIGNETTES: readonly NaluVignette[] = [
  'sonar_ping_scope',
  'docker_cargo_float',
  'message_bottle_pr',
  'bug_jelly_boop',
  'git_stream_merge',
  'submarine_periscope',
  'cache_pearl_bubble',
  'none_pure_ocean',
  'context_kelp_clear',
  'vim_wave_wq',
  'paper_boat_deploy',
  'stack_bubble_rings',
  'ping_sonar_pulse',
  'abyssal_lantern_pearl',
  'hotfix_biolume_flash',
  'lgtm_spout',
  'coffee_thermos_bob',
  'starfish_highfive',
  'none_sunbeam_drift',
]

// 12 patrol edges * 49 de-correlated (maneuver x stance) pairs * 19 vignettes = 11,172 unique scenes!
export const NALU_VARIETY_PERIOD =
  NALU_SPOTS.length * NALU_MANEUVERS.length * NALU_STANCES.length * NALU_VIGNETTES.length

export function isDeepNaluStance(stance: NaluStance): boolean {
  return (
    stance === 'under_cruise' ||
    stance === 'fluke_balance' ||
    stance === 'fin_rest' ||
    stance === 'deep_drift'
  )
}

/**
 * 5 calm resting-prop vignettes that persist serenely at rest (pixel-exact match between t=1 freeze & static idle).
 */
export function isCalmNaluRestPropVignette(vignette: NaluVignette): boolean {
  return (
    vignette === 'sonar_ping_scope' ||
    vignette === 'docker_cargo_float' ||
    vignette === 'message_bottle_pr' ||
    vignette === 'submarine_periscope' ||
    vignette === 'abyssal_lantern_pearl'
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

export function waveBaseY(x: number, width: number, phase = 0): number {
  const u = clamp(x / width, 0, 1)
  return (
    WAVE_Y_BASE -
    2.5 * Math.sin(u * Math.PI * 3.0 - 0.35 + phase) +
    1.05 * Math.cos(u * Math.PI * 5.2 - phase * 0.7)
  )
}

export function waveYWithSwell(
  x: number,
  width: number,
  forceX: number,
  deflect: number,
  phase = 0,
): number {
  const base = waveBaseY(x, width, phase)
  if (Math.abs(deflect) < 0.01) return base
  const d = (x - forceX) / 56
  // Central swell + subtle flanking ring ripple
  return base + deflect * Math.exp(-(d * d)) * Math.cos(d * 1.45)
}

export function naluSpotX(spotIndex: number, width: number): number {
  const n = NALU_SPOTS.length
  const safe = Number.isFinite(spotIndex) ? ((Math.floor(spotIndex) % n) + n) % n : 0
  return Math.round(width * NALU_SPOTS[safe]!.xFrac)
}

/**
 * Computes the complete articulated 5-segment cetacean spine, blowhole, pectoral flipper tips,
 * and crescent tail fluke joints from a compact `NaluPose` in world coordinates.
 */
export function computeNaluRig(p: NaluPose): NaluSpineRig {
  const d = p.dir
  const pitchRad = degToRad(p.pitch)
  const bendRad = degToRad(p.spineBend)
  const tailRad = degToRad(p.tailPhase)
  const flukeRad = degToRad(p.flukePitch)

  const fwd = (angRad: number, len: number): Vec2 => ({
    x: d * Math.cos(angRad) * len,
    y: Math.sin(angRad) * len,
  })
  const up = (angRad: number, len: number): Vec2 => ({
    x: d * Math.sin(angRad) * len,
    y: -Math.cos(angRad) * len,
  })

  const mid: Vec2 = { x: p.cx, y: p.cy }

  // Forward segments: mid -> shoulder -> head -> rostrum tip (fuller majestic humpback scale)
  const shAng = pitchRad - bendRad * 0.25
  const shStep = fwd(shAng, 12.2)
  const shoulder: Vec2 = { x: mid.x + shStep.x, y: mid.y + shStep.y }

  const headAng = pitchRad - bendRad * 0.55
  const headStep = fwd(headAng, 11.8)
  const head: Vec2 = { x: shoulder.x + headStep.x, y: shoulder.y + headStep.y }

  const rostStep = fwd(headAng, 12.2)
  const rostrum: Vec2 = { x: head.x + rostStep.x, y: head.y + rostStep.y }

  // Blowhole sits cleanly on the upper dorsal crest just behind the brow
  const bhUp = up(headAng, 7.2)
  const bhBack = fwd(headAng, -2.2)
  const blowhole: Vec2 = { x: head.x + bhUp.x + bhBack.x, y: head.y + bhUp.y + bhBack.y }

  // Aft segments: mid -> dorsal hump -> peduncle -> tail base -> fluke tip
  const dorAng = pitchRad + bendRad * 0.35
  const dorStep = fwd(dorAng, -12.8)
  const dorsal: Vec2 = { x: mid.x + dorStep.x, y: mid.y + dorStep.y }

  const pedAng = dorAng + bendRad * 0.45 + tailRad * 0.55
  const pedStep = fwd(pedAng, -13.0)
  const peduncle: Vec2 = { x: dorsal.x + pedStep.x, y: dorsal.y + pedStep.y }

  const tbAng = pedAng + tailRad * 0.55
  const tbStep = fwd(tbAng, -11.4)
  const tailBase: Vec2 = { x: peduncle.x + tbStep.x, y: peduncle.y + tbStep.y }

  const flkAng = tbAng + flukeRad
  const flkStep = fwd(flkAng, -10.4)
  const flukeTip: Vec2 = { x: tailBase.x + flkStep.x, y: tailBase.y + flkStep.y }

  // Long scalloped humpback pectoral flippers (~1/3 body length!) attached at lower shoulder
  const nearBaseOff = up(shAng, -5.0)
  const nearFinBase: Vec2 = { x: shoulder.x + nearBaseOff.x, y: shoulder.y + nearBaseOff.y }
  const nearFinAng = shAng + degToRad(132 + p.nearFinAngle)
  const nearFinVec = fwd(nearFinAng, 23.0)
  const nearFinTip: Vec2 = { x: nearFinBase.x + nearFinVec.x, y: nearFinBase.y + nearFinVec.y }

  const farBaseOff = up(shAng, -3.6)
  const farFwdOff = fwd(shAng, 3.6)
  const farFinBase: Vec2 = {
    x: shoulder.x + farBaseOff.x + farFwdOff.x,
    y: shoulder.y + farBaseOff.y + farFwdOff.y,
  }
  const farFinAng = shAng + degToRad(122 + p.farFinAngle)
  const farFinVec = fwd(farFinAng, 19.2)
  const farFinTip: Vec2 = { x: farFinBase.x + farFinVec.x, y: farFinBase.y + farFinVec.y }

  return {
    rostrum,
    head,
    headAngleDeg: (headAng * 180) / Math.PI,
    shoulder,
    mid,
    dorsal,
    peduncle,
    tailBase,
    flukeTip,
    nearFinBase,
    nearFinTip,
    farFinBase,
    farFinTip,
    blowhole,
  }
}
