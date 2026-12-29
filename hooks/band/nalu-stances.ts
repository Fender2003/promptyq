// 7 serene, realistic resting stances (above-waterline AND deep-ocean poses)
// plus C2-smooth pose interpolation for Nalu the Humpback Whale.

import { lerp, waveBaseY } from './nalu-types'
import type { NaluPose, NaluStance } from './nalu-types'

/**
 * Stance 1: Classic calm surface cruise along the sunlit waterline — dorsal hump & brow
 * just kissing the translucent surface wave.
 */
export function surfaceFloatPose(px: number, width: number, dir: 1 | -1): NaluPose {
  const wy = waveBaseY(px, width)
  return {
    dir,
    cx: px,
    cy: wy + 7.2,
    pitch: -3,
    spineBend: 4,
    tailPhase: 4,
    flukePitch: -3,
    flukeSpread: 0.92,
    nearFinAngle: 6,
    nearFinCurve: 0.25,
    farFinAngle: 14,
    spoutProg: 0,
    splashProg: 0,
    splashX: px,
    bubbleProg: 0,
    bubbleX: px,
    waveForceX: px,
    waveDeflect: -1.1,
    wavePhase: 0,
    expression: 'calm',
  }
}

/**
 * Stance 2: Serene suspended underwater glide mid-depth beneath the translucent surface wave,
 * long scalloped pectoral fins spread gracefully for balance.
 */
export function underCruisePose(px: number, width: number, dir: 1 | -1): NaluPose {
  const wy = waveBaseY(px, width)
  return {
    dir,
    cx: px,
    cy: wy + 29.5,
    pitch: -2,
    spineBend: -3,
    tailPhase: -5,
    flukePitch: 4,
    flukeSpread: 1.0,
    nearFinAngle: -10,
    nearFinCurve: 0.35,
    farFinAngle: -2,
    spoutProg: 0,
    splashProg: 0,
    splashX: px,
    bubbleProg: 0,
    bubbleX: px,
    waveForceX: px,
    waveDeflect: 0,
    wavePhase: 0,
    expression: 'calm',
  }
}

/**
 * Stance 3: Iconic Humpback Spyhop! Nalu lifts its knobby head and curious eye vertically
 * above the translucent waterline to inspect your metrics, body suspended calmly below.
 */
export function spyhopPeekPose(px: number, width: number, dir: 1 | -1): NaluPose {
  const wy = waveBaseY(px, width)
  return {
    dir,
    cx: px - dir * 3.0,
    cy: wy + 7.5,
    pitch: -52,
    spineBend: -7,
    tailPhase: 8,
    flukePitch: 6,
    flukeSpread: 0.9,
    nearFinAngle: -20,
    nearFinCurve: 0.35,
    farFinAngle: -14,
    spoutProg: 0,
    splashProg: 0,
    splashX: px,
    bubbleProg: 0,
    bubbleX: px,
    waveForceX: px + dir * 7,
    waveDeflect: -2.0,
    wavePhase: 0,
    expression: 'curious',
  }
}

/**
 * Stance 4: Playful surface lounge — gently arched near the crest with the long white-rimmed
 * pectoral flipper lifted gracefully UP above the waterline in a cheerful humpback fin-wave!
 */
export function bellyLoungePose(px: number, width: number, dir: 1 | -1): NaluPose {
  const wy = waveBaseY(px, width)
  return {
    dir,
    cx: px,
    cy: wy + 10.2,
    pitch: -8,
    spineBend: -8,
    tailPhase: -8,
    flukePitch: 5,
    flukeSpread: 0.96,
    nearFinAngle: 122,
    nearFinCurve: -0.45,
    farFinAngle: 12,
    spoutProg: 0,
    splashProg: 0,
    splashX: px,
    bubbleProg: 0,
    bubbleX: px,
    waveForceX: px,
    waveDeflect: -1.6,
    wavePhase: 0,
    expression: 'happy',
  }
}

/**
 * Stance 5: Iconic Fluke-Balance ("tail sailing") — nose dipped gently beneath the water
 * while the notched crescent tail flukes rise proudly ABOVE the sunlit waterline!
 */
export function flukeBalancePose(px: number, width: number, dir: 1 | -1): NaluPose {
  const wy = waveBaseY(px, width)
  return {
    dir,
    cx: px + dir * 5.0,
    cy: wy + 15.2,
    pitch: 42,
    spineBend: 12,
    tailPhase: 16,
    flukePitch: -10,
    flukeSpread: 1.24,
    nearFinAngle: 16,
    nearFinCurve: 0.3,
    farFinAngle: 22,
    spoutProg: 0,
    splashProg: 0,
    splashX: px,
    bubbleProg: 0,
    bubbleX: px,
    waveForceX: px - dir * 20,
    waveDeflect: -1.8,
    wavePhase: 0,
    expression: 'curious',
  }
}

/**
 * Stance 6: Shallow pectoral fin rest — hovering buoyantly right beneath the gentle surface
 * with near flipper angled softly upward to skim the underside of the wave.
 */
export function finRestPose(px: number, width: number, dir: 1 | -1): NaluPose {
  const wy = waveBaseY(px, width)
  return {
    dir,
    cx: px,
    cy: wy + 18.5,
    pitch: 6,
    spineBend: 6,
    tailPhase: -6,
    flukePitch: 5,
    flukeSpread: 0.94,
    nearFinAngle: -38,
    nearFinCurve: -0.2,
    farFinAngle: 10,
    spoutProg: 0,
    splashProg: 0,
    splashX: px,
    bubbleProg: 0,
    bubbleX: px,
    waveForceX: px,
    waveDeflect: -0.6,
    wavePhase: 0,
    expression: 'calm',
  }
}

/**
 * Stance 7: Buoyant deep drift in the lower water column, subtle peaceful spinal S-curve.
 */
export function deepDriftPose(px: number, width: number, dir: 1 | -1): NaluPose {
  const wy = waveBaseY(px, width)
  return {
    dir,
    cx: px,
    cy: wy + 36.2,
    pitch: -8,
    spineBend: 7,
    tailPhase: 9,
    flukePitch: -7,
    flukeSpread: 1.05,
    nearFinAngle: 12,
    nearFinCurve: 0.4,
    farFinAngle: 18,
    spoutProg: 0,
    splashProg: 0,
    splashX: px,
    bubbleProg: 0,
    bubbleX: px,
    waveForceX: px,
    waveDeflect: 0,
    wavePhase: 0,
    expression: 'calm',
  }
}

export function restingPoseForNaluStance(
  stance: NaluStance,
  px: number,
  width: number,
  dir: 1 | -1,
): NaluPose {
  switch (stance) {
    case 'surface_float':
      return surfaceFloatPose(px, width, dir)
    case 'under_cruise':
      return underCruisePose(px, width, dir)
    case 'spyhop_peek':
      return spyhopPeekPose(px, width, dir)
    case 'belly_lounge':
      return bellyLoungePose(px, width, dir)
    case 'fluke_balance':
      return flukeBalancePose(px, width, dir)
    case 'fin_rest':
      return finRestPose(px, width, dir)
    case 'deep_drift':
      return deepDriftPose(px, width, dir)
  }
}

export function naluStanceDescription(stance: NaluStance): string {
  switch (stance) {
    case 'surface_float':
      return 'floating calmly at the waterline'
    case 'under_cruise':
      return 'gliding serenely beneath the waves'
    case 'spyhop_peek':
      return 'spyhopping above the waves to check metrics'
    case 'belly_lounge':
      return 'lounging at the surface with a raised pectoral fin'
    case 'fluke_balance':
      return 'lifting its crescent tail flukes above the waterline'
    case 'fin_rest':
      return 'resting buoyantly just beneath the swell'
    case 'deep_drift':
      return 'drifting peacefully in the lower current'
  }
}

/**
 * Smooth component-wise linear interpolation between two Nalu poses.
 */
export function lerpNaluPose(a: NaluPose, b: NaluPose, t: number): NaluPose {
  return {
    dir: t < 0.5 ? a.dir : b.dir,
    cx: lerp(a.cx, b.cx, t),
    cy: lerp(a.cy, b.cy, t),
    pitch: lerp(a.pitch, b.pitch, t),
    spineBend: lerp(a.spineBend, b.spineBend, t),
    tailPhase: lerp(a.tailPhase, b.tailPhase, t),
    flukePitch: lerp(a.flukePitch, b.flukePitch, t),
    flukeSpread: lerp(a.flukeSpread, b.flukeSpread, t),
    nearFinAngle: lerp(a.nearFinAngle, b.nearFinAngle, t),
    nearFinCurve: lerp(a.nearFinCurve, b.nearFinCurve, t),
    farFinAngle: lerp(a.farFinAngle, b.farFinAngle, t),
    spoutProg: lerp(a.spoutProg, b.spoutProg, t),
    splashProg: lerp(a.splashProg, b.splashProg, t),
    splashX: lerp(a.splashX, b.splashX, t),
    bubbleProg: lerp(a.bubbleProg, b.bubbleProg, t),
    bubbleX: lerp(a.bubbleX, b.bubbleX, t),
    waveForceX: lerp(a.waveForceX, b.waveForceX, t),
    waveDeflect: lerp(a.waveDeflect, b.waveDeflect, t),
    wavePhase: lerp(a.wavePhase, b.wavePhase, t),
    expression: t < 0.5 ? a.expression : b.expression,
  }
}
