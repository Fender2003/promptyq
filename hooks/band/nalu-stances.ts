// 7 natural, buoyant, anatomically realistic resting stances for Nalu v2 the Humpback Whale.
// Every resting pose is genuinely calm and horizontally balanced — ZERO awkward frozen vertical
// sticks or upside-down stalls!

import { lerp, waveBaseY } from './nalu-types'
import type { NaluPose, NaluStance } from './nalu-types'

function baseIdlePose(px: number, wy: number, dir: 1 | -1, overrides: Partial<NaluPose>): NaluPose {
  return {
    dir,
    cx: px,
    cy: wy + 30,
    pitch: -2,
    spineBend: 2,
    jawOpen: 0,
    tailPhase: 4,
    flukePitch: -3,
    flukePerspective: 0.92,
    nearFinAngle: 0,
    nearFinCurve: 0.25,
    farFinAngle: 4,
    spoutProg: 0,
    splashProg: 0,
    splashX: px,
    bubbleProg: 0,
    bubbleX: px,
    fishFeedProg: 0,
    fishFeedX: px,
    waveForceX: px,
    waveDeflect: 0,
    wavePhase: 0,
    expression: 'calm',
    ...overrides,
  }
}

/** Stance 1: Serene horizontal mid-water buoyant hover — iconic naturalist side profile. */
export function calmGlideRestPose(px: number, width: number, dir: 1 | -1): NaluPose {
  const wy = waveBaseY(px, width)
  return baseIdlePose(px, wy, dir, {
    cy: wy + 29.0,
    pitch: -2,
    spineBend: 3,
    tailPhase: 5,
    flukePitch: -4,
    nearFinAngle: 0,
    farFinAngle: 4,
  })
}

/** Stance 2: Calm surface breathing posture — flat dorsal back & blowhole kissing the sunlit waterline. */
export function surfaceBreathePose(px: number, width: number, dir: 1 | -1): NaluPose {
  const wy = waveBaseY(px, width)
  return baseIdlePose(px, wy, dir, {
    cy: wy + 9.2,
    pitch: -1,
    spineBend: 4,
    tailPhase: 7,
    flukePitch: -5,
    nearFinAngle: 6,
    farFinAngle: 10,
    waveDeflect: -1.1,
  })
}

/** Stance 3: Buoyant shallow drift just beneath the sunlit rolling wave crest. */
export function shallowDriftPose(px: number, width: number, dir: 1 | -1): NaluPose {
  const wy = waveBaseY(px, width)
  return baseIdlePose(px, wy, dir, {
    cy: wy + 21.5,
    pitch: -4,
    spineBend: -2,
    tailPhase: -4,
    flukePitch: 3,
    nearFinAngle: -5,
    farFinAngle: 2,
    waveDeflect: -0.4,
  })
}

/** Stance 4: Gentle upward buoyant gaze toward the sunlit surface waves (soft ~12 deg tilt, natural & calm!). */
export function gentleRiseGazePose(px: number, width: number, dir: 1 | -1): NaluPose {
  const wy = waveBaseY(px, width)
  return baseIdlePose(px, wy, dir, {
    cy: wy + 27.5,
    pitch: -12,
    spineBend: -4,
    tailPhase: 6,
    flukePitch: -4,
    nearFinAngle: -10,
    farFinAngle: -4,
    expression: 'curious',
  })
}

/** Stance 5: Peaceful hover deeper in the calm ocean current. */
export function deepOceanRestPose(px: number, width: number, dir: 1 | -1): NaluPose {
  const wy = waveBaseY(px, width)
  return baseIdlePose(px, wy, dir, {
    cy: wy + 36.5,
    pitch: 2,
    spineBend: 4,
    tailPhase: -5,
    flukePitch: 4,
    nearFinAngle: 4,
    farFinAngle: 8,
  })
}

/** Stance 6: Relaxed gentle humpback dorsal arch near the sunlit waterline. */
export function archFloatPose(px: number, width: number, dir: 1 | -1): NaluPose {
  const wy = waveBaseY(px, width)
  return baseIdlePose(px, wy, dir, {
    cy: wy + 14.5,
    pitch: 3,
    spineBend: 8,
    tailPhase: 8,
    flukePitch: -6,
    nearFinAngle: 5,
    farFinAngle: 9,
    waveDeflect: -0.8,
  })
}

/** Stance 7: Serene subtle downward poise in mid-water, long flippers swept softly back. */
export function coveCruiseRestPose(px: number, width: number, dir: 1 | -1): NaluPose {
  const wy = waveBaseY(px, width)
  return baseIdlePose(px, wy, dir, {
    cy: wy + 24.5,
    pitch: 6,
    spineBend: -3,
    tailPhase: -6,
    flukePitch: 5,
    nearFinAngle: -3,
    farFinAngle: 3,
  })
}

export function restingPoseForNaluStance(
  stance: NaluStance,
  px: number,
  width: number,
  dir: 1 | -1,
): NaluPose {
  switch (stance) {
    case 'calm_glide_rest':
      return calmGlideRestPose(px, width, dir)
    case 'surface_breathe':
      return surfaceBreathePose(px, width, dir)
    case 'shallow_drift':
      return shallowDriftPose(px, width, dir)
    case 'gentle_rise_gaze':
      return gentleRiseGazePose(px, width, dir)
    case 'deep_ocean_rest':
      return deepOceanRestPose(px, width, dir)
    case 'arch_float':
      return archFloatPose(px, width, dir)
    case 'cove_cruise_rest':
      return coveCruiseRestPose(px, width, dir)
  }
}

export function naluStanceDescription(stance: NaluStance): string {
  switch (stance) {
    case 'calm_glide_rest':
      return 'gliding serenely beneath the sunlit waves'
    case 'surface_breathe':
      return 'resting calmly at the waterline to breathe'
    case 'shallow_drift':
      return 'drifting buoyantly just below the swell'
    case 'gentle_rise_gaze':
      return 'gazing gently up toward the sunlit surface'
    case 'deep_ocean_rest':
      return 'hovering peacefully in the deep current'
    case 'arch_float':
      return 'floating calmly near the rolling crest'
    case 'cove_cruise_rest':
      return 'cruising quietly through the ocean shelf'
  }
}

export function lerpNaluPose(a: NaluPose, b: NaluPose, t: number): NaluPose {
  return {
    dir: t < 0.5 ? a.dir : b.dir,
    cx: lerp(a.cx, b.cx, t),
    cy: lerp(a.cy, b.cy, t),
    pitch: lerp(a.pitch, b.pitch, t),
    spineBend: lerp(a.spineBend, b.spineBend, t),
    jawOpen: lerp(a.jawOpen, b.jawOpen, t),
    tailPhase: lerp(a.tailPhase, b.tailPhase, t),
    flukePitch: lerp(a.flukePitch, b.flukePitch, t),
    flukePerspective: lerp(a.flukePerspective, b.flukePerspective, t),
    nearFinAngle: lerp(a.nearFinAngle, b.nearFinAngle, t),
    nearFinCurve: lerp(a.nearFinCurve, b.nearFinCurve, t),
    farFinAngle: lerp(a.farFinAngle, b.farFinAngle, t),
    spoutProg: lerp(a.spoutProg, b.spoutProg, t),
    splashProg: lerp(a.splashProg, b.splashProg, t),
    splashX: lerp(a.splashX, b.splashX, t),
    bubbleProg: lerp(a.bubbleProg, b.bubbleProg, t),
    bubbleX: lerp(a.bubbleX, b.bubbleX, t),
    fishFeedProg: lerp(a.fishFeedProg, b.fishFeedProg, t),
    fishFeedX: lerp(a.fishFeedX, b.fishFeedX, t),
    waveForceX: lerp(a.waveForceX, b.waveForceX, t),
    waveDeflect: lerp(a.waveDeflect, b.waveDeflect, t),
    wavePhase: lerp(a.wavePhase, b.wavePhase, t),
    expression: t < 0.5 ? a.expression : b.expression,
  }
}
