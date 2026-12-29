// 7 silky-smooth, hydrodynamically grounded C1/C2-continuous maneuvers for Nalu
// the Humpback Whale (Megaptera novaeangliae).
//
// Zero weird stunts (no barrel rolls, no flat flips), zero sudden jumps:
// - 56 physics keyframes per transition with quintic smootherstep phase envelopes.
// - Frame 0 matches startStance pixel-for-pixel; final frame matches endStance pixel-for-pixel.
// - Authentic travelling cetacean fluke-wave propulsion (fluke pitch lags peduncle phase).
// - Pitch naturally tracks the smooth swimming trajectory tangent.

import {
  clamp,
  easeInOutSine,
  lerp,
  smootherstep,
  smoothstep,
  waveBaseY,
} from './nalu-types'
import type { NaluManeuver, NaluPose, NaluStance } from './nalu-types'
import { lerpNaluPose, restingPoseForNaluStance } from './nalu-stances'

function baseDurationForManeuver(maneuver: NaluManeuver, distPx: number): number {
  const distFactor = clamp(distPx / 84, 0.85, 2.2)
  switch (maneuver) {
    case 'graceful_breach':
      return clamp(2.85 * Math.sqrt(distFactor), 2.7, 3.8)
    case 'underwater_glide':
      return clamp(2.55 * Math.sqrt(distFactor), 2.4, 3.6)
    case 'porpoise_arc':
      return clamp(2.75 * Math.sqrt(distFactor), 2.6, 3.7)
    case 'pectoral_wave_swim':
      return clamp(2.65 * Math.sqrt(distFactor), 2.5, 3.6)
    case 'fluke_up_dive':
      return clamp(2.85 * Math.sqrt(distFactor), 2.7, 3.8)
    case 'bubble_net_sweep':
      return clamp(2.8 * Math.sqrt(distFactor), 2.65, 3.8)
    case 'surface_cruise_mist':
      return clamp(2.5 * Math.sqrt(distFactor), 2.35, 3.5)
  }
}

/**
 * Generates 56 C1/C2-smooth keyframes moving Nalu from `(xFrom, startStance)` to `(xTo, endStance)`
 * along `maneuver` in direction `moveDir`.
 */
export function sampleNaluManeuver(
  maneuver: NaluManeuver,
  startStance: NaluStance,
  endStance: NaluStance,
  xFrom: number,
  xTo: number,
  width: number,
  moveDir: 1 | -1,
): { poses: NaluPose[]; durSec: number } {
  const startPose = restingPoseForNaluStance(startStance, xFrom, width, moveDir)
  const endPose = restingPoseForNaluStance(endStance, xTo, width, moveDir)
  const distPx = Math.abs(xTo - xFrom)
  const durSec = baseDurationForManeuver(maneuver, distPx)

  const steps = 55 // 56 frames total (>= 55 for silky Blink SMIL interpolation)
  const poses: NaluPose[] = []

  // Smooth bell window strictly 0 at t=0 and t=1 with zero derivative at both ends
  const bell = (t: number): number => {
    const s = Math.sin(Math.PI * clamp(t, 0, 1))
    return s * s
  }

  // Smooth local pulse window strictly 0 outside [a, b]
  const pulse = (t: number, a: number, b: number): number => {
    if (t <= a || t >= b) return 0
    const u = (t - a) / Math.max(0.001, b - a)
    const s = Math.sin(Math.PI * u)
    return s * s
  }

  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    const s = smootherstep(t)
    const env = bell(t)
    const base = lerpNaluPose(startPose, endPose, s)

    // Exact endpoint locks guarantee 100% continuity with resting stances!
    if (i === 0) {
      poses.push({ ...startPose })
      continue
    }
    if (i === steps) {
      poses.push({ ...endPose })
      continue
    }

    const cxBase = lerp(startPose.cx, endPose.cx, easeInOutSine(t))
    const wy = waveBaseY(cxBase, width)
    const swimCycles = maneuver === 'underwater_glide' || maneuver === 'surface_cruise_mist' ? 2.5 : 2.0
    const phase = t * Math.PI * 2 * swimCycles
    const flukeWave = Math.sin(phase) * env
    const flukeLag = Math.sin(phase - 1.15) * env

    let cx = cxBase
    let cy = base.cy
    let pitch = base.pitch
    let spineBend = base.spineBend
    let tailPhase = base.tailPhase + flukeWave * 16
    let flukePitch = base.flukePitch + flukeLag * 14
    let flukeSpread = base.flukeSpread
    let nearFinAngle = base.nearFinAngle + Math.sin(phase * 0.5) * 10 * env
    let nearFinCurve = base.nearFinCurve + Math.cos(phase * 0.5) * 0.25 * env
    let farFinAngle = base.farFinAngle - Math.sin(phase * 0.5) * 8 * env
    let spoutProg = 0
    let splashProg = 0
    let splashX = lerp(xFrom, xTo, 0.45)
    let bubbleProg = 0
    let bubbleX = lerp(xFrom, xTo, 0.5)
    let waveForceX = cx
    let waveDeflect = base.waveDeflect
    const wavePhase = Math.sin(t * Math.PI) * 0.85 * moveDir
    let expression = base.expression ?? 'calm'

    switch (maneuver) {
      case 'graceful_breach': {
        // Gentle preparatory dip -> graceful low sunlit breach above the waterline -> smooth re-entry!
        const dip = pulse(t, 0.03, 0.28) * 16
        const arc = pulse(t, 0.20, 0.78)
        const peakY = wy - 19.5 // rises gracefully above waveBaseY (48 -> ~28.5, staying inside canvas!)
        const targetY = lerp(base.cy + dip, peakY, arc)
        cy = clamp(targetY, 24, 96)
        // Smooth trajectory pitch: nose up on launch, level at crest, gentle nose down on re-entry
        const launchTilt = pulse(t, 0.16, 0.48) * -28
        const reentryTilt = pulse(t, 0.48, 0.84) * 26
        pitch = clamp(base.pitch * (1 - env * 0.78) + launchTilt + reentryTilt, -54, 44)
        spineBend = base.spineBend * (1 - env * 0.7) - arc * 12 + reentryTilt * 0.25
        nearFinAngle = base.nearFinAngle * (1 - arc * 0.8) + arc * -28
        farFinAngle = base.farFinAngle * (1 - arc * 0.8) + arc * -20
        flukeSpread = lerp(base.flukeSpread, 1.12, arc)
        splashProg = t > 0.24 && t < 0.86 ? clamp((t - 0.24) / 0.62, 0, 1) : 0
        splashX = lerp(xFrom, xTo, 0.48)
        waveForceX = lerp(xFrom, xTo, s)
        waveDeflect = base.waveDeflect - pulse(t, 0.22, 0.42) * 3.0 + pulse(t, 0.58, 0.82) * 3.6
        expression = 'happy'
        break
      }

      case 'underwater_glide': {
        // Serene sinusoidal underwater glide beneath the translucent waves
        const targetDepth = wy + 29.0 + Math.sin(t * Math.PI * 2) * 5.2
        cy = clamp(lerp(base.cy, targetDepth, env), 28, 96)
        const glidePitch = Math.cos(t * Math.PI * 2) * 9.5 * env
        pitch = clamp(base.pitch * (1 - env * 0.82) + glidePitch, -54, 44)
        spineBend = base.spineBend * (1 - env * 0.75) + Math.sin(phase) * 9.5 * env
        tailPhase = base.tailPhase * (1 - env * 0.6) + flukeWave * 18
        flukePitch = base.flukePitch * (1 - env * 0.6) + flukeLag * 16
        nearFinAngle = base.nearFinAngle * (1 - env * 0.65) + (-12 + Math.sin(phase * 0.5) * 14) * env
        waveDeflect = base.waveDeflect - env * 0.9
        expression = 'calm'
        break
      }

      case 'porpoise_arc': {
        // Classic gentle double-crest whale swim along the waterline
        const crest1 = pulse(t, 0.08, 0.50)
        const crest2 = pulse(t, 0.48, 0.90)
        const surfaceY = wy + 3.5
        const dipY = wy + 23.0
        const waveHeight = lerp(dipY, surfaceY, clamp(crest1 + crest2, 0, 1))
        cy = clamp(lerp(base.cy, waveHeight, env), 26, 94)
        const dWave =
          (pulse(t, 0.06, 0.30) - pulse(t, 0.28, 0.52) + pulse(t, 0.46, 0.70) - pulse(t, 0.68, 0.92)) * -18
        pitch = clamp(base.pitch * (1 - env * 0.8) + dWave, -54, 44)
        spineBend = base.spineBend * (1 - env * 0.7) + (crest1 + crest2) * 11 - env * 4
        splashProg = t > 0.14 && t < 0.84 ? clamp((t - 0.14) / 0.7, 0, 1) : 0
        splashX = cx
        waveDeflect = base.waveDeflect - (crest1 + crest2) * 2.4
        expression = 'happy'
        break
      }

      case 'pectoral_wave_swim': {
        // Calm shallow swim where Nalu lifts its long white-rimmed scalloped flipper UP above the waterline in a friendly wave!
        const swimY = wy + 13.5 - Math.sin(t * Math.PI) * 3.0
        cy = clamp(lerp(base.cy, swimY, env), 28, 94)
        pitch = clamp(base.pitch * (1 - env * 0.75) - env * 6, -54, 44)
        spineBend = base.spineBend * (1 - env * 0.6) - env * 6
        const waveLift = pulse(t, 0.20, 0.80)
        const gentleSway = Math.sin(t * Math.PI * 4) * 11 * waveLift
        nearFinAngle = lerp(base.nearFinAngle, 126 + gentleSway, waveLift)
        nearFinCurve = lerp(base.nearFinCurve, -0.5, waveLift)
        waveDeflect = base.waveDeflect - waveLift * 1.8
        expression = 'happy'
        break
      }

      case 'fluke_up_dive': {
        // Iconic humpback sounding dive: arch high -> raise crescent flukes skyward -> smooth underwater cruise -> rise!
        const archUp = pulse(t, 0.06, 0.34)
        const diveDeep = pulse(t, 0.28, 0.84)
        const targetY = wy + 6.0 - archUp * 5.0 + diveDeep * 29.0
        cy = clamp(lerp(base.cy, targetY, env), 26, 96)
        const divePitch = pulse(t, 0.16, 0.50) * 32 - pulse(t, 0.56, 0.88) * 22
        pitch = clamp(base.pitch * (1 - env * 0.82) + divePitch, -54, 44)
        spineBend = base.spineBend * (1 - env * 0.7) + archUp * 18 - pulse(t, 0.58, 0.88) * 10
        tailPhase = base.tailPhase * (1 - env * 0.5) + archUp * 16 + flukeWave * 13
        flukeSpread = lerp(base.flukeSpread, 1.24, pulse(t, 0.12, 0.44))
        splashProg = t > 0.22 && t < 0.62 ? clamp((t - 0.22) / 0.4, 0, 1) : 0
        splashX = lerp(xFrom, xTo, 0.28)
        waveDeflect = base.waveDeflect + pulse(t, 0.18, 0.48) * 2.5
        expression = 'focused'
        break
      }

      case 'bubble_net_sweep': {
        // Authentic humpback bubble-net arc! Glides low, sweeps gently upward releasing a curtain of shimmering bubbles.
        const deepArc = pulse(t, 0.08, 0.68) * 24
        const rise = pulse(t, 0.54, 0.90) * -8
        cy = clamp(lerp(base.cy, wy + 17.5 + deepArc + rise, env), 26, 96)
        cx = cxBase + Math.sin(t * Math.PI * 2) * 5.5 * moveDir * env
        const arcPitch = pulse(t, 0.08, 0.38) * 16 - pulse(t, 0.40, 0.82) * 20
        pitch = clamp(base.pitch * (1 - env * 0.78) + arcPitch, -54, 44)
        spineBend = base.spineBend * (1 - env * 0.65) - pulse(t, 0.34, 0.78) * 12
        nearFinAngle = lerp(base.nearFinAngle, -32, env * 0.7)
        bubbleProg = t > 0.12 && t < 0.92 ? clamp((t - 0.12) / 0.8, 0, 1) : 0
        bubbleX = lerp(xFrom, xTo, 0.52)
        waveDeflect = base.waveDeflect - pulse(t, 0.35, 0.82) * 1.8
        expression = 'curious'
        break
      }

      case 'surface_cruise_mist': {
        // Stately calm surface swim releasing a crisp twin misty vapor spout!
        const surfY = wy + 7.4 + Math.sin(t * Math.PI * 2) * 2.4
        cy = clamp(lerp(base.cy, surfY, env), 28, 94)
        pitch = clamp(base.pitch * (1 - env * 0.8) + Math.cos(t * Math.PI * 2) * 5.0 * env, -54, 44)
        spineBend = base.spineBend * (1 - env * 0.65) + Math.sin(phase) * 6.5 * env
        spoutProg = t > 0.16 && t < 0.84 ? smoothstep(clamp((t - 0.16) / 0.68, 0, 1)) : 0
        waveDeflect = base.waveDeflect - env * 1.7
        expression = 'calm'
        break
      }
    }

    poses.push({
      dir: moveDir,
      cx,
      cy,
      pitch,
      spineBend,
      tailPhase,
      flukePitch,
      flukeSpread,
      nearFinAngle,
      nearFinCurve,
      farFinAngle,
      spoutProg,
      splashProg,
      splashX,
      bubbleProg,
      bubbleX,
      waveForceX,
      waveDeflect,
      wavePhase,
      expression,
    })
  }

  return { poses, durSec }
}
