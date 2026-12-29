// Core types, naturalist-reference Humpback Whale (Megaptera novaeangliae) spine & hinged-jaw
// kinematics, horizontal 3/4-perspective fluke physics, and translucent ocean wave math for Nalu v2.

export type Vec2 = { x: number; y: number }

export type NaluSpot = {
  xFrac: number
  facing: 1 | -1
  label: string
}

export type NaluStance =
  | 'calm_glide_rest'
  | 'surface_breathe'
  | 'shallow_drift'
  | 'gentle_rise_gaze'
  | 'deep_ocean_rest'
  | 'arch_float'
  | 'cove_cruise_rest'

export type NaluManeuver =
  | 'blowhole_spout_glide'
  | 'fish_school_lunge'
  | 'ocean_breach_jump'
  | 'fluke_sounding_dive'
  | 'bubble_net_feast'
  | 'surface_porpoise_roll'
  | 'deep_majestic_glide'

export type NaluVignette =
  | 'school_silver_minnows'
  | 'drifting_moon_jelly'
  | 'coral_sea_turtle'
  | 'silver_fish_scatter'
  | 'tall_mist_rainbow'
  | 'floating_driftwood_tern'
  | 'bubble_ring_chain'
  | 'none_calm_sea'
  | 'seaweed_drift_clear'
  | 'surface_foam_wake'
  | 'flying_fish_skim'
  | 'pelican_flyby'
  | 'krill_shimmer_cloud'
  | 'biolume_motes_calm'
  | 'hydrothermal_bubbles'
  | 'sunbeam_shimmer_rays'
  | 'nautilus_drift'
  | 'starfish_current_float'
  | 'none_gentle_swell'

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
  /** Mid-body center of mass in world coordinates. */
  cx: number
  cy: number
  /** Body pitch in local forward-right space (degrees: negative = nose up, positive = nose down). */
  pitch: number
  /** Smooth dorsal/ventral spinal curvature (degrees: positive = dorsal arch, negative = upward scoop). */
  spineBend: number
  /** Hinged lower jaw engulfment opening (0 = closed sleek mouth, 1 = wide lunge-feed gulp with ballooned throat pleats!). */
  jawOpen: number
  /** Caudal peduncle vertical swimming wave angle (degrees). */
  tailPhase: number
  /** Horizontal tail flukes hydrodynamic pitch relative to peduncle (degrees, lagging tailPhase). */
  flukePitch: number
  /** Subtle 3/4 perspective roll of the horizontal tail flukes (0.55..1.25; widens when diving/breaching). */
  flukePerspective: number
  /** Near scalloped pectoral flipper gentle hydrofoil sweep (degrees: 0 = sleek natural sweep back-down, negative = forward/lift in breach). */
  nearFinAngle: number
  /** Near flipper soft hydrofoil curvature (-0.4..0.6). */
  nearFinCurve: number
  /** Far pectoral flipper gentle hydrofoil sweep (degrees). */
  farFinAngle: number
  /** Billowing twin V-shaped blowhole vapor mist spout progression (0..1; 0 at rest). */
  spoutProg: number
  /** Waterline breach/re-entry spray droplets progression (0..1; 0 at rest). */
  splashProg: number
  splashX: number
  /** Rising bubble-net curtain progression (0..1; 0 at rest). */
  bubbleProg: number
  bubbleX: number
  /** Lunge-feeding school of tiny silver fish progression (0..1; 0 at rest). */
  fishFeedProg: number
  fishFeedX: number
  /** Dynamic ocean surface wave swell parameters. */
  waveForceX: number
  waveDeflect: number
  wavePhase: number
  expression?: NaluExpression
}

export type NaluSpineRig = {
  rostrumTip: Vec2
  jawTip: Vec2
  head: Vec2
  headAngleDeg: number
  eyePos: Vec2
  blowhole: Vec2
  shoulder: Vec2
  mid: Vec2
  dorsal: Vec2
  peduncle: Vec2
  tailBase: Vec2
  flukeAngleRad: number
  nearFinBase: Vec2
  nearFinTip: Vec2
  farFinBase: Vec2
  farFinTip: Vec2
}

export const HEIGHT = 112
export const WAVE_Y_BASE = 46

// 7 generous, evenly spaced ocean stations across the 720px rail (with comfortable clearance for a full 100px whale)
export const NALU_PERCHES: readonly NaluSpot[] = [
  { xFrac: 0.17, facing: 1, label: 'near the sunlit left cove' },
  { xFrac: 0.28, facing: 1, label: 'along the gentle left swell' },
  { xFrac: 0.39, facing: 1, label: 'in the left-center current' },
  { xFrac: 0.50, facing: 1, label: 'in the open sunlit water' },
  { xFrac: 0.61, facing: -1, label: 'past the right-center drift' },
  { xFrac: 0.72, facing: -1, label: 'by the right ocean shelf' },
  { xFrac: 0.83, facing: -1, label: 'in the calm right bay' },
]

// 12-step smooth ping-pong patrol across all 7 ocean stations.
// Every arrival faces its travel direction so Nalu NEVER snaps or paper-flips!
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
  'calm_glide_rest',
  'surface_breathe',
  'shallow_drift',
  'gentle_rise_gaze',
  'deep_ocean_rest',
  'arch_float',
  'cove_cruise_rest',
]

export const NALU_MANEUVERS: readonly NaluManeuver[] = [
  'blowhole_spout_glide',
  'fish_school_lunge',
  'ocean_breach_jump',
  'fluke_sounding_dive',
  'bubble_net_feast',
  'surface_porpoise_roll',
  'deep_majestic_glide',
]

export const NALU_VIGNETTES: readonly NaluVignette[] = [
  'school_silver_minnows',
  'drifting_moon_jelly',
  'coral_sea_turtle',
  'silver_fish_scatter',
  'tall_mist_rainbow',
  'floating_driftwood_tern',
  'bubble_ring_chain',
  'none_calm_sea',
  'seaweed_drift_clear',
  'surface_foam_wake',
  'flying_fish_skim',
  'pelican_flyby',
  'krill_shimmer_cloud',
  'biolume_motes_calm',
  'hydrothermal_bubbles',
  'sunbeam_shimmer_rays',
  'nautilus_drift',
  'starfish_current_float',
  'none_gentle_swell',
]

// 12 patrol edges * 49 de-correlated (maneuver x stance) pairs * 19 vignettes = 11,172 unique scenes!
export const NALU_VARIETY_PERIOD =
  NALU_SPOTS.length * NALU_MANEUVERS.length * NALU_STANCES.length * NALU_VIGNETTES.length

export function isDeepNaluStance(stance: NaluStance): boolean {
  return (
    stance === 'calm_glide_rest' ||
    stance === 'gentle_rise_gaze' ||
    stance === 'deep_ocean_rest' ||
    stance === 'cove_cruise_rest'
  )
}

/**
 * 5 calm resting marine companions that remain serenely present at rest (matching t=1 freeze pixel-for-pixel).
 */
export function isCalmNaluRestPropVignette(vignette: NaluVignette): boolean {
  return (
    vignette === 'school_silver_minnows' ||
    vignette === 'drifting_moon_jelly' ||
    vignette === 'coral_sea_turtle' ||
    vignette === 'floating_driftwood_tern' ||
    vignette === 'biolume_motes_calm'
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

/**
 * Heavy-inertia cetacean glide curve: accelerates softly, carries smooth mass, then spends the
 * final ~35% coasting gracefully to zero velocity with ZERO abrupt stop!
 */
export function heavyGlideEase(t: number): number {
  const c = clamp(t, 0, 1)
  // Blend gentle start (t^2) with long quartic coasting settle (1 - (1-t)^4)
  const startIn = c * c * (3 - 2 * c)
  const longCoast = 1 - Math.pow(1 - c, 4)
  return lerp(startIn, longCoast, smoothstep(clamp((c - 0.18) / 0.55, 0, 1)))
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
    2.4 * Math.sin(u * Math.PI * 3.0 - 0.35 + phase) +
    1.0 * Math.cos(u * Math.PI * 5.0 - phase * 0.65)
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
  const d = (x - forceX) / 62
  return base + deflect * Math.exp(-(d * d)) * Math.cos(d * 1.35)
}

export function naluSpotX(spotIndex: number, width: number): number {
  const n = NALU_SPOTS.length
  const safe = Number.isFinite(spotIndex) ? ((Math.floor(spotIndex) % n) + n) % n : 0
  return Math.round(width * NALU_SPOTS[safe]!.xFrac)
}

/**
 * Computes the complete naturalist-proportioned Humpback Whale skeleton (~98px nose-to-flukes):
 * - Broad flat-topped knobby rostrum & articulated hinged lower jaw for fish lunge-feeding
 * - Authentic low-set eye right above the rear corner of the sweeping mouthline
 * - Long scalloped pectoral flippers (~1/3 total body length, sweeping naturally down & back)
 * - Muscular tapered caudal peduncle driving horizontal 3/4-perspective notched flukes!
 */
export function computeNaluRig(p: NaluPose): NaluSpineRig {
  const d = p.dir
  const pitchRad = degToRad(p.pitch)
  const bendRad = degToRad(p.spineBend)
  const tailRad = degToRad(p.tailPhase)
  const flukeRad = degToRad(p.flukePitch)
  const jaw = clamp(p.jawOpen, 0, 1)

  const fwd = (angRad: number, len: number): Vec2 => ({
    x: d * Math.cos(angRad) * len,
    y: Math.sin(angRad) * len,
  })
  const up = (angRad: number, len: number): Vec2 => ({
    x: d * Math.sin(angRad) * len,
    y: -Math.cos(angRad) * len,
  })

  const mid: Vec2 = { x: p.cx, y: p.cy }

  // Anterior spine: mid -> heavy chest shoulder -> head/mouth corner -> knobby upper rostrum & hinged lower jaw
  const shAng = pitchRad - bendRad * 0.22
  const shStep = fwd(shAng, 14.5)
  const shoulder: Vec2 = { x: mid.x + shStep.x, y: mid.y + shStep.y }

  const headAng = pitchRad - bendRad * 0.48
  const headStep = fwd(headAng, 13.5)
  const head: Vec2 = { x: shoulder.x + headStep.x, y: shoulder.y + headStep.y }

  // Upper rostrum tilts slightly upward when engulfing fish; lower jaw swings wide downward!
  const upperJawAng = headAng - degToRad(18 * jaw)
  const rostStep = fwd(upperJawAng, 18.5)
  const rostrumTip: Vec2 = { x: head.x + rostStep.x, y: head.y + rostStep.y }

  const lowerJawAng = headAng + degToRad(38 * jaw)
  const jawStep = fwd(lowerJawAng, 18.0)
  const jawDown = up(lowerJawAng, -2.6 - jaw * 2.4)
  const jawTip: Vec2 = {
    x: head.x + jawStep.x + jawDown.x,
    y: head.y + jawStep.y + jawDown.y,
  }

  // Real Humpback eye sits LOW, right behind & slightly above the rear corner of the long mouthline!
  const eyeBack = fwd(headAng, -1.8)
  const eyeOff = up(headAng, -0.6)
  const eyePos: Vec2 = { x: head.x + eyeBack.x + eyeOff.x, y: head.y + eyeBack.y + eyeOff.y }

  // Twin blowhole crest on top of head just ahead of the shoulder
  const bhBack = fwd(headAng, -2.6)
  const bhUp = up(headAng, 7.6)
  const blowhole: Vec2 = { x: head.x + bhBack.x + bhUp.x, y: head.y + bhBack.y + bhUp.y }

  // Posterior spine: mid -> low dorsal hump & fin -> muscular peduncle -> narrow tail wrist -> horizontal flukes
  const dorAng = pitchRad + bendRad * 0.30
  const dorStep = fwd(dorAng, -15.5)
  const dorsal: Vec2 = { x: mid.x + dorStep.x, y: mid.y + dorStep.y }

  const pedAng = dorAng + bendRad * 0.42 + tailRad * 0.55
  const pedStep = fwd(pedAng, -15.0)
  const peduncle: Vec2 = { x: dorsal.x + pedStep.x, y: dorsal.y + pedStep.y }

  const tbAng = pedAng + tailRad * 0.52
  const tbStep = fwd(tbAng, -13.0)
  const tailBase: Vec2 = { x: peduncle.x + tbStep.x, y: peduncle.y + tbStep.y }

  const flukeAngleRad = tbAng + flukeRad

  // Iconic long scalloped humpback pectoral flippers (~31px = 1/3 total body length!), sweeping naturally back-down!
  const nearSocket = up(shAng, -5.2)
  const nearBack = fwd(shAng, -1.2)
  const nearFinBase: Vec2 = {
    x: shoulder.x + nearSocket.x + nearBack.x,
    y: shoulder.y + nearSocket.y + nearBack.y,
  }
  const nearFinAng = shAng + degToRad(134 + p.nearFinAngle)
  const nearFinVec = fwd(nearFinAng, 30.5)
  const nearFinTip: Vec2 = {
    x: nearFinBase.x + nearFinVec.x,
    y: nearFinBase.y + nearFinVec.y,
  }

  // Far pectoral flipper peeking cleanly under the chest slightly forward of the near flipper
  const farSocket = up(shAng, -5.6)
  const farFwd = fwd(shAng, 5.2)
  const farFinBase: Vec2 = {
    x: shoulder.x + farSocket.x + farFwd.x,
    y: shoulder.y + farSocket.y + farFwd.y,
  }
  const farFinAng = shAng + degToRad(116 + p.farFinAngle)
  const farFinVec = fwd(farFinAng, 24.5)
  const farFinTip: Vec2 = {
    x: farFinBase.x + farFinVec.x,
    y: farFinBase.y + farFinVec.y,
  }

  return {
    rostrumTip,
    jawTip,
    head,
    headAngleDeg: (headAng * 180) / Math.PI,
    eyePos,
    blowhole,
    shoulder,
    mid,
    dorsal,
    peduncle,
    tailBase,
    flukeAngleRad,
    nearFinBase,
    nearFinTip,
    farFinBase,
    farFinTip,
  }
}
