// 7 heavy-inertia, hydrodynamically authentic Humpback Whale maneuvers for Nalu v2:
//   - Blowhole water spout & serene glide
//   - Hinged-jaw lunge-feeding through a darting school of small silver fish!
//   - Majestic ocean breach (jump) clear above the sunlit waves with cascading spray!
//   - Classic arched fluke-up sounding dive
//   - Spiral bubble-net herding & gulp
//   - Gentle double-crest rolling surface swim
//   - Slow, hypnotic deep horizontal ocean glide
//
// ZERO abrupt stops:
// Every maneuver uses 60 frames over 3.5-4.2s with heavy-inertia `heavyGlideEase` so the whale
// spends its entire final ~1.3s coasting smoothly down to zero velocity while its horizontal
// tail flukes gently damp into buoyant calm!

import {
  clamp,
  heavyGlideEase,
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
    case 'ocean_breach_jump':
      return clamp(4.0 * Math.sqrt(distFactor), 3.8, 4.8)
    case 'fish_school_lunge':
      return clamp(3.8 * Math.sqrt(distFactor), 3.6, 4.6)
    case 'fluke_sounding_dive':
      return clamp(3.9 * Math.sqrt(distFactor), 3.7, 4.7)
    case 'bubble_net_feast':
      return clamp(3.9 * Math.sqrt(distFactor), 3.7, 4.7)
    case 'surface_porpoise_roll':
      return clamp(3.7 * Math.sqrt(distFactor), 3.5, 4.5)
    case 'blowhole_spout_glide':
      return clamp(3.5 * Math.sqrt(distFactor), 3.3, 4.3)
    case 'deep_majestic_glide':
      return clamp(3.5 * Math.sqrt(distFactor), 3.3, 4.3)
  }
}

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

  const steps = 59 // 60 smooth keyframes
  const poses: NaluPose[] = []

  // Smooth bell window strictly 0 at t=0 and t=1 with zero derivative at both endpoints
  const pulse = (t: number, a: number, b: number): number => {
    if (t <= a || t >= b) return 0
    const u = (t - a) / Math.max(0.001, b - a)
    const s = Math.sin(Math.PI * u)
    return s * s
  }

  // Asymmetric heavy-inertia propulsion envelope: ramps smoothly in [0..0.15], drives [0.15..0.58],
  // then decays slowly & smoothly to 0 across the entire final coasting window [0.58..1.0]!
  const swimPower = (t: number): number => {
    if (t <= 0 || t >= 1) return 0
    const up = smootherstep(clamp(t / 0.16, 0, 1))
    const coast = Math.pow(1 - clamp((t - 0.50) / 0.50, 0, 1), 2.6)
    return up * coast
  }

  // Smooth motion envelope that settles softly well before t=1 so there is NEVER a sudden brake!
  const actionEnv = (t: number): number => {
    if (t <= 0 || t >= 1) return 0
    const fadeIn = smootherstep(clamp(t / 0.18, 0, 1))
    const fadeOut = smootherstep(clamp((1 - t) / 0.34, 0, 1))
    return fadeIn * fadeOut
  }

  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    if (i === 0) {
      poses.push({ ...startPose })
      continue
    }
    if (i === steps) {
      poses.push({ ...endPose })
      continue
    }

    const g = heavyGlideEase(t)
    const env = actionEnv(t)
    const pwr = swimPower(t)
    const base = lerpNaluPose(startPose, endPose, g)

    const cx = lerp(startPose.cx, endPose.cx, g)
    const wy = waveBaseY(cx, width)

    // Slow, heavy horizontal fluke beats (~1.6–2.0 full strokes per move, decaying smoothly during coast!)
    const cycles = maneuver === 'deep_majestic_glide' || maneuver === 'blowhole_spout_glide' ? 1.75 : 2.0
    const phase = t * Math.PI * 2 * cycles
    const flukeBeat = Math.sin(phase) * pwr
    const flukeLag = Math.sin(phase - 1.15) * pwr

    let cy = base.cy
    let pitch = base.pitch
    let spineBend = base.spineBend + flukeBeat * 4.5
    let jawOpen = 0
    let tailPhase = base.tailPhase + flukeBeat * 15.5
    let flukePitch = base.flukePitch + flukeLag * 14.0
    let flukePerspective = base.flukePerspective
    let nearFinAngle = base.nearFinAngle + Math.sin(phase * 0.5) * 6.0 * pwr
    let nearFinCurve = base.nearFinCurve + Math.cos(phase * 0.5) * 0.14 * pwr
    let farFinAngle = base.farFinAngle - Math.sin(phase * 0.5) * 5.0 * pwr
    let spoutProg = 0
    let splashProg = 0
    let splashX = lerp(xFrom, xTo, 0.44)
    let bubbleProg = 0
    let bubbleX = lerp(xFrom, xTo, 0.48)
    let fishFeedProg = 0
    const fishFeedX = lerp(xFrom, xTo, 0.56)
    let waveForceX = cx
    let waveDeflect = base.waveDeflect
    const wavePhase = Math.sin(t * Math.PI) * 0.7 * moveDir
    let expression = base.expression ?? 'calm'

    switch (maneuver) {
      case 'blowhole_spout_glide': {
        // Rises gently to the waterline, exhales a tall misty V-shaped water spout, then coasts smoothly!
        const surfLift = pulse(t, 0.06, 0.72)
        const targetY = wy + 8.6
        cy = clamp(lerp(base.cy, targetY, surfLift), 24, 92)
        const riseTilt = pulse(t, 0.04, 0.30) * -10 + pulse(t, 0.54, 0.84) * 6
        pitch = clamp(base.pitch * (1 - env * 0.65) + riseTilt, -38, 36)
        spoutProg = t > 0.18 && t < 0.78 ? smoothstep(clamp((t - 0.18) / 0.60, 0, 1)) : 0
        waveDeflect = base.waveDeflect - surfLift * 1.9
        expression = 'calm'
        break
      }

      case 'fish_school_lunge': {
        // Sweeps smoothly down, arcs UP with wide-open hinged pleated jaw scooping a shimmering school of silver fish,
        // closes jaw happily, and coasts effortlessly to buoyant rest!
        const prepDip = pulse(t, 0.04, 0.34) * 12
        const lungeRise = pulse(t, 0.24, 0.72)
        const lungeY = wy + 13.0
        cy = clamp(lerp(base.cy + prepDip, lungeY, lungeRise), 26, 92)
        const lungePitch = pulse(t, 0.18, 0.56) * -22 + pulse(t, 0.58, 0.84) * 10
        pitch = clamp(base.pitch * (1 - env * 0.75) + lungePitch, -38, 36)
        spineBend = base.spineBend * (1 - env * 0.5) - lungeRise * 7.5 + flukeBeat * 4
        // Hinged lower jaw opens smoothly as Nalu glides through the darting fish school!
        jawOpen = pulse(t, 0.24, 0.64)
        nearFinAngle = lerp(base.nearFinAngle, -16, lungeRise * 0.8)
        farFinAngle = lerp(base.farFinAngle, -12, lungeRise * 0.8)
        fishFeedProg = t > 0.06 && t < 0.78 ? clamp((t - 0.06) / 0.72, 0, 1) : 0
        splashProg = t > 0.34 && t < 0.74 ? clamp((t - 0.34) / 0.40, 0, 1) : 0
        splashX = fishFeedX
        waveDeflect = base.waveDeflect - lungeRise * 2.2
        expression = 'happy'
        break
      }

      case 'ocean_breach_jump': {
        // Deep momentum build -> majestic arcing leap clear above the sunlit waves -> soft splash re-entry -> long calm coast!
        const divePrep = pulse(t, 0.02, 0.24) * 15
        const leapArc = pulse(t, 0.18, 0.68)
        const peakY = wy - 19.5 // rises gracefully out of the ocean wave while keeping full whale inside 0..112!
        cy = clamp(lerp(base.cy + divePrep, peakY, leapArc), 22, 92)
        const climbTilt = pulse(t, 0.14, 0.44) * -32
        const reenterTilt = pulse(t, 0.44, 0.76) * 28
        pitch = clamp(base.pitch * (1 - env * 0.82) + climbTilt + reenterTilt, -40, 38)
        spineBend = base.spineBend * (1 - env * 0.65) - leapArc * 11 + reenterTilt * 0.28
        // Long scalloped flippers sweep gracefully back & outward during breach
        nearFinAngle = lerp(base.nearFinAngle, 22, leapArc)
        farFinAngle = lerp(base.farFinAngle, 24, leapArc)
        flukePerspective = lerp(base.flukePerspective, 1.18, leapArc)
        splashProg = t > 0.22 && t < 0.82 ? clamp((t - 0.22) / 0.60, 0, 1) : 0
        splashX = lerp(xFrom, xTo, 0.45)
        waveForceX = lerp(xFrom, xTo, g)
        waveDeflect = base.waveDeflect - pulse(t, 0.18, 0.38) * 2.8 + pulse(t, 0.52, 0.78) * 3.8
        expression = 'happy'
        break
      }

      case 'fluke_sounding_dive': {
        // Classic humpback sounding dive: arches smoothly at waterline -> wide horizontal flukes rise gracefully ->
        // glides deep beneath the surface -> long serene coast back to horizontal rest!
        const surfArch = pulse(t, 0.05, 0.34)
        const deepGlide = pulse(t, 0.28, 0.82)
        const targetY = wy + 8.5 - surfArch * 2.5 + deepGlide * 27.0
        cy = clamp(lerp(base.cy, targetY, env), 26, 94)
        const divePitch = pulse(t, 0.16, 0.48) * 26 - pulse(t, 0.54, 0.84) * 14
        pitch = clamp(base.pitch * (1 - env * 0.78) + divePitch, -36, 36)
        spineBend = base.spineBend * (1 - env * 0.6) + surfArch * 14 - pulse(t, 0.54, 0.84) * 7
        flukePerspective = lerp(base.flukePerspective, 1.24, pulse(t, 0.14, 0.46))
        spoutProg = t > 0.06 && t < 0.34 ? smoothstep(clamp((t - 0.06) / 0.28, 0, 1)) : 0
        splashProg = t > 0.22 && t < 0.58 ? clamp((t - 0.22) / 0.36, 0, 1) : 0
        splashX = lerp(xFrom, xTo, 0.30)
        waveDeflect = base.waveDeflect + pulse(t, 0.18, 0.46) * 2.4
        expression = 'focused'
        break
      }

      case 'bubble_net_feast': {
        // Sweeps deep releasing a rising shimmering bubble-net curtain herding tiny silver fish upward,
        // glides smoothly up with a gentle engulfment gulp, then coasts peacefully!
        const deepLoop = pulse(t, 0.06, 0.62) * 20
        const riseUp = pulse(t, 0.42, 0.76) * -12
        cy = clamp(lerp(base.cy, wy + 18.0 + deepLoop + riseUp, env), 26, 94)
        const arcPitch = pulse(t, 0.06, 0.34) * 14 - pulse(t, 0.36, 0.72) * 18
        pitch = clamp(base.pitch * (1 - env * 0.75) + arcPitch, -36, 34)
        spineBend = base.spineBend * (1 - env * 0.6) - pulse(t, 0.34, 0.70) * 9
        jawOpen = pulse(t, 0.38, 0.68) * 0.72
        bubbleProg = t > 0.10 && t < 0.84 ? clamp((t - 0.10) / 0.74, 0, 1) : 0
        bubbleX = lerp(xFrom, xTo, 0.52)
        fishFeedProg = t > 0.14 && t < 0.74 ? clamp((t - 0.14) / 0.60, 0, 1) : 0
        waveDeflect = base.waveDeflect - pulse(t, 0.34, 0.76) * 1.8
        expression = 'curious'
        break
      }

      case 'surface_porpoise_roll': {
        // Smooth rolling double-crest ocean travel along the sunlit waterline with gentle breathing mist + long coast!
        const c1 = pulse(t, 0.06, 0.44)
        const c2 = pulse(t, 0.40, 0.78)
        const waveY = lerp(wy + 24.0, wy + 7.5, clamp(c1 + c2, 0, 1))
        cy = clamp(lerp(base.cy, waveY, env), 24, 92)
        const rollPitch =
          (pulse(t, 0.05, 0.25) - pulse(t, 0.24, 0.44) + pulse(t, 0.38, 0.58) - pulse(t, 0.57, 0.78)) * -15
        pitch = clamp(base.pitch * (1 - env * 0.75) + rollPitch, -36, 34)
        spineBend = base.spineBend * (1 - env * 0.6) + (c1 + c2) * 8.5
        spoutProg = t > 0.44 && t < 0.78 ? smoothstep(clamp((t - 0.44) / 0.34, 0, 1)) : 0
        splashProg = t > 0.12 && t < 0.76 ? clamp((t - 0.12) / 0.64, 0, 1) : 0
        splashX = cx
        waveDeflect = base.waveDeflect - (c1 + c2) * 2.1
        expression = 'happy'
        break
      }

      case 'deep_majestic_glide': {
        // Hypnotic, slow, heavy-mass underwater glide with smooth full-body wave & effortless long coast!
        const targetDepth = wy + 28.5 + Math.sin(t * Math.PI * 1.8) * 5.0 * pwr
        cy = clamp(lerp(base.cy, targetDepth, env), 28, 94)
        const glidePitch = Math.cos(t * Math.PI * 1.8) * 7.5 * pwr
        pitch = clamp(base.pitch * (1 - env * 0.75) + glidePitch, -36, 34)
        spineBend = base.spineBend * (1 - env * 0.65) + flukeBeat * 7.5
        nearFinAngle = base.nearFinAngle + Math.sin(phase * 0.5) * 9.0 * pwr
        waveDeflect = base.waveDeflect - pwr * 0.8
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
      jawOpen,
      tailPhase,
      flukePitch,
      flukePerspective,
      nearFinAngle,
      nearFinCurve,
      farFinAngle,
      spoutProg,
      splashProg,
      splashX,
      bubbleProg,
      bubbleX,
      fishFeedProg,
      fishFeedX,
      waveForceX,
      waveDeflect,
      wavePhase,
      expression,
    })
  }

  return { poses, durSec }
}
