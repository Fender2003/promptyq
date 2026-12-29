// 7 silky-smooth, aerodynamically grounded C1/C2-continuous maneuvers for Kiko
// the Great Hornbill (Buceros bicornis).
//
// Authentic Great Hornbill locomotion (zero weird stunts, zero sudden snaps):
// - 56 physics keyframes per move with quintic smootherstep envelopes.
// - Frame 0 matches startStance pixel-for-pixel; final frame matches endStance pixel-for-pixel.
// - Smooth wing-beat launch -> gliding / swooping / thermal banking -> aerodynamic flare landing.
// - Authentic hornbill branch side-hops & mid-hop wild-fig toss!

import {
  boughBottomY,
  boughTopY,
  clamp,
  easeInOutSine,
  lerp,
  smootherstep,
  smoothstep,
} from './kiko-types'
import type { KikoManeuver, KikoPose, KikoStance } from './kiko-types'
import { lerpKikoPose, restingPoseForKikoStance } from './kiko-stances'

function baseDurationForKikoManeuver(maneuver: KikoManeuver, distPx: number): number {
  const distFactor = clamp(distPx / 84, 0.85, 2.2)
  switch (maneuver) {
    case 'canopy_soar_glide':
      return clamp(2.45 * Math.sqrt(distFactor), 2.35, 3.5)
    case 'under_branch_swoop':
      return clamp(2.7 * Math.sqrt(distFactor), 2.55, 3.7)
    case 'branch_sidestep_hop':
      return clamp(2.25 * Math.sqrt(distFactor), 2.15, 3.3)
    case 'thermal_arc_bank':
      return clamp(2.65 * Math.sqrt(distFactor), 2.5, 3.65)
    case 'fig_toss_hop':
      return clamp(2.4 * Math.sqrt(distFactor), 2.3, 3.45)
    case 'low_skim_flight':
      return clamp(2.2 * Math.sqrt(distFactor), 2.1, 3.2)
    case 'hover_inspect_land':
      return clamp(2.65 * Math.sqrt(distFactor), 2.5, 3.65)
  }
}

export function sampleKikoManeuver(
  maneuver: KikoManeuver,
  startStance: KikoStance,
  endStance: KikoStance,
  xFrom: number,
  xTo: number,
  width: number,
  moveDir: 1 | -1,
): { poses: KikoPose[]; durSec: number } {
  const startPose = restingPoseForKikoStance(startStance, xFrom, width, moveDir)
  const endPose = restingPoseForKikoStance(endStance, xTo, width, moveDir)
  const distPx = Math.abs(xTo - xFrom)
  const durSec = baseDurationForKikoManeuver(maneuver, distPx)

  const steps = 55 // 56 smooth keyframes
  const poses: KikoPose[] = []

  const bell = (t: number): number => {
    const s = Math.sin(Math.PI * clamp(t, 0, 1))
    return s * s
  }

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
    const base = lerpKikoPose(startPose, endPose, s)

    if (i === 0) {
      poses.push({ ...startPose })
      continue
    }
    if (i === steps) {
      poses.push({ ...endPose })
      continue
    }

    const cx = lerp(startPose.cx, endPose.cx, easeInOutSine(t))
    const topY = boughTopY(cx, width)
    const botY = boughBottomY(cx, width)

    let cy = base.cy
    let bodyAngle = base.bodyAngle
    let neckDx = base.neckDx
    let neckDy = base.neckDy
    let headAngle = base.headAngle
    let wingSpread = base.wingSpread
    let wingFlap = base.wingFlap
    let farWingFlap = base.farWingFlap
    let tailAngle = base.tailAngle
    let tailFan = base.tailFan
    let legsTuck = base.legsTuck
    let footX = lerp(startPose.footX, endPose.footX, s)
    let footY = boughTopY(footX, width) + 0.6
    let figTossProg = 0
    let boughForceX = lerp(xFrom, xTo, s)
    let boughDeflect = base.boughDeflect
    let leafShake = 0
    let shadowX = cx
    let shadowScale = base.shadowScale
    let shadowOpacity = base.shadowOpacity
    let expression = base.expression ?? 'calm'

    switch (maneuver) {
      case 'canopy_soar_glide': {
        // 2 graceful launch beats -> wide serene sunlit glide -> gentle flare touchdown!
        const lift = pulse(t, 0.04, 0.96)
        const flightY = clamp(topY - 34.5, 22, topY - 22)
        cy = lerp(base.cy, flightY, lift)
        const takeoffTilt = pulse(t, 0.04, 0.32) * -16
        const flareTilt = pulse(t, 0.72, 0.96) * -22
        bodyAngle = lerp(base.bodyAngle, -2, lift) + takeoffTilt + flareTilt
        neckDx = lerp(base.neckDx, 6.2, lift)
        neckDy = lerp(base.neckDy, -3.2, lift)
        headAngle = lerp(base.headAngle, 0, lift)
        wingSpread = clamp(lerp(base.wingSpread, 1.0, smoothstep(clamp(lift * 1.4, 0, 1))), 0, 1)
        // Flap early on takeoff, arch wings into a majestic dihedral soar in middle, soft braking beat on flare
        const beatEnv = pulse(t, 0.06, 0.36) + pulse(t, 0.72, 0.94) * 0.75
        const soarGlide = pulse(t, 0.28, 0.78)
        const flap = Math.sin(t * Math.PI * 6.0) * beatEnv * 0.72 + soarGlide * 0.58
        wingFlap = lerp(base.wingFlap, flap, lift)
        farWingFlap = lerp(base.farWingFlap, Math.sin(t * Math.PI * 6.0 - 0.35) * beatEnv * 0.68 + soarGlide * 0.78, lift)
        tailAngle = lerp(base.tailAngle, 6, lift) + pulse(t, 0.72, 0.96) * 24
        tailFan = lerp(base.tailFan, 1.24, lift)
        legsTuck = lerp(base.legsTuck, 0.95, pulse(t, 0.12, 0.84))
        boughDeflect = base.boughDeflect * (1 - lift) + pulse(t, 0.02, 0.18) * 1.6 + pulse(t, 0.84, 0.98) * 1.8
        leafShake = (pulse(t, 0.04, 0.24) - pulse(t, 0.80, 0.98)) * 1.8 * moveDir
        shadowScale = lerp(base.shadowScale, 0.45, lift)
        shadowOpacity = lerp(base.shadowOpacity, 0.14, lift)
        expression = 'happy'
        break
      }

      case 'under_branch_swoop': {
        // Sweeps gracefully DOWN beneath the fig bough in a wide U-arc and climbs smoothly back on top!
        const dipArc = pulse(t, 0.10, 0.90)
        const swoopY = clamp(botY + 18.0, botY + 12, 92)
        cy = lerp(base.cy, swoopY, dipArc)
        const downPitch = pulse(t, 0.06, 0.42) * 26
        const climbPitch = pulse(t, 0.56, 0.92) * -32
        bodyAngle = lerp(base.bodyAngle, 2, dipArc) + downPitch + climbPitch
        neckDx = lerp(base.neckDx, 6.4, dipArc)
        neckDy = lerp(base.neckDy, -2.6, dipArc)
        headAngle = lerp(base.headAngle, downPitch * 0.45 + climbPitch * 0.45, dipArc)
        wingSpread = clamp(lerp(base.wingSpread, 0.96, smoothstep(clamp(dipArc * 1.5, 0, 1))), 0, 1)
        const climbBeats = pulse(t, 0.58, 0.92)
        const swoopGlide = pulse(t, 0.18, 0.68)
        const glideCurve = swoopGlide * 0.48 + Math.sin(t * Math.PI * 5.0) * climbBeats * 0.75
        wingFlap = lerp(base.wingFlap, glideCurve, dipArc)
        farWingFlap = lerp(base.farWingFlap, swoopGlide * 0.66 + Math.sin(t * Math.PI * 5.0 - 0.3) * climbBeats * 0.72, dipArc)
        tailAngle = lerp(base.tailAngle, 4, dipArc)
        tailFan = lerp(base.tailFan, 1.28, dipArc)
        legsTuck = lerp(base.legsTuck, 1.0, pulse(t, 0.12, 0.86))
        boughDeflect = base.boughDeflect * (1 - dipArc) + pulse(t, 0.02, 0.16) * 1.3 + pulse(t, 0.86, 0.98) * 1.8
        leafShake = pulse(t, 0.30, 0.74) * 2.1 * Math.sin(t * Math.PI * 4)
        shadowScale = lerp(base.shadowScale, 0.35, dipArc)
        shadowOpacity = lerp(base.shadowOpacity, 0.08, dipArc)
        expression = 'focused'
        break
      }

      case 'branch_sidestep_hop': {
        // Authentic Great Hornbill locomotion: two smooth bouncy parabolic hops along the bough with brief balance flutters!
        const hop1 = pulse(t, 0.06, 0.48)
        const hop2 = pulse(t, 0.52, 0.94)
        const hopLift = clamp(hop1 + hop2, 0, 1)
        const crouch = pulse(t, 0.44, 0.56) * 3.0
        cy = clamp(lerp(base.cy, topY - 13.8, env) - hopLift * 14.5 + crouch, 22, topY - 9)
        bodyAngle = lerp(base.bodyAngle, -20, env) + hopLift * 6
        neckDx = lerp(base.neckDx, 3.0, env)
        neckDy = lerp(base.neckDy, -7.2, env)
        headAngle = lerp(base.headAngle, 4, env) - hopLift * 6
        wingSpread = clamp(lerp(base.wingSpread, 0.52, hopLift), 0, 1)
        wingFlap = lerp(base.wingFlap, Math.sin(t * Math.PI * 8) * 0.55 * hopLift, env)
        farWingFlap = lerp(base.farWingFlap, Math.sin(t * Math.PI * 8 - 0.3) * 0.45 * hopLift, env)
        tailAngle = lerp(base.tailAngle, 52 - hopLift * 18, env)
        tailFan = lerp(base.tailFan, 1.12, hopLift)
        legsTuck = lerp(base.legsTuck, 0.48, hopLift)
        footX = lerp(base.footX, cx, hopLift)
        footY = boughTopY(footX, width) + 0.6 - hopLift * 12.5
        boughForceX = cx
        boughDeflect = base.boughDeflect + crouch * 0.55 + pulse(t, 0.88, 0.98) * 1.2
        leafShake = (hop1 - hop2) * 1.3 * moveDir
        shadowScale = lerp(base.shadowScale, 0.68, hopLift)
        shadowOpacity = lerp(base.shadowOpacity, 0.22, hopLift)
        expression = 'happy'
        break
      }

      case 'thermal_arc_bank': {
        // High sweeping sunlit thermal soar near the top of the rail (y ~ 22) with smooth banking wings!
        const soar = pulse(t, 0.04, 0.96)
        const highY = clamp(topY - 41.0, 20, topY - 26)
        cy = lerp(base.cy, highY, soar)
        const climbTilt = pulse(t, 0.05, 0.38) * -22
        const descendTilt = pulse(t, 0.60, 0.94) * 18
        bodyAngle = lerp(base.bodyAngle, -4, soar) + climbTilt + descendTilt
        neckDx = lerp(base.neckDx, 6.4, soar)
        neckDy = lerp(base.neckDy, -3.4, soar)
        headAngle = lerp(base.headAngle, -4, soar)
        wingSpread = clamp(lerp(base.wingSpread, 1.0, smoothstep(clamp(soar * 1.4, 0, 1))), 0, 1)
        const beats = pulse(t, 0.06, 0.34) * Math.sin(t * Math.PI * 7.0) * 0.7
        const bankGlide = pulse(t, 0.28, 0.80)
        wingFlap = lerp(base.wingFlap, beats + bankGlide * 0.52, soar)
        farWingFlap = lerp(base.farWingFlap, beats * 0.85 + bankGlide * 0.72, soar)
        tailAngle = lerp(base.tailAngle, 10, soar) + pulse(t, 0.76, 0.96) * 20
        tailFan = lerp(base.tailFan, 1.32, soar)
        legsTuck = lerp(base.legsTuck, 0.98, pulse(t, 0.10, 0.86))
        boughDeflect = base.boughDeflect * (1 - soar) + pulse(t, 0.02, 0.16) * 1.5 + pulse(t, 0.86, 0.98) * 1.7
        leafShake = pulse(t, 0.82, 0.98) * 1.6 * moveDir
        shadowScale = lerp(base.shadowScale, 0.38, soar)
        shadowOpacity = lerp(base.shadowOpacity, 0.10, soar)
        expression = 'calm'
        break
      }

      case 'fig_toss_hop': {
        // Iconic Great Hornbill move: lively hop along the bough while tossing & catching a wild golden fig!
        const hop = pulse(t, 0.08, 0.88)
        cy = clamp(lerp(base.cy, topY - 14.0, env) - hop * 11.5, 24, topY - 9)
        const tossUp = pulse(t, 0.22, 0.58)
        bodyAngle = lerp(base.bodyAngle, -26, env)
        neckDx = lerp(base.neckDx, 2.8, env)
        neckDy = lerp(base.neckDy, -8.4, env)
        // Tilt golden bill cheerfully upward to toss and catch the wild fig!
        headAngle = lerp(base.headAngle, -24, tossUp)
        wingSpread = clamp(lerp(base.wingSpread, 0.42, hop), 0, 1)
        wingFlap = lerp(base.wingFlap, Math.sin(t * Math.PI * 5) * 0.42 * hop, env)
        farWingFlap = lerp(base.farWingFlap, Math.sin(t * Math.PI * 5 - 0.3) * 0.35 * hop, env)
        tailAngle = lerp(base.tailAngle, 56 - hop * 14, env)
        tailFan = lerp(base.tailFan, 1.08, hop)
        legsTuck = lerp(base.legsTuck, 0.35, hop)
        footX = lerp(base.footX, cx, hop)
        footY = boughTopY(footX, width) + 0.6 - hop * 9.5
        figTossProg = t > 0.18 && t < 0.82 ? clamp((t - 0.18) / 0.64, 0, 1) : 0
        boughForceX = cx
        boughDeflect = base.boughDeflect + pulse(t, 0.82, 0.96) * 1.4
        leafShake = hop * 1.2 * moveDir
        shadowScale = lerp(base.shadowScale, 0.72, hop)
        shadowOpacity = lerp(base.shadowOpacity, 0.24, hop)
        expression = 'happy'
        break
      }

      case 'low_skim_flight': {
        // Sleek swift-yet-smooth low canopy skim just above the fig bough with 3 rhythmic wingbeats!
        const skim = pulse(t, 0.05, 0.95)
        cy = clamp(lerp(base.cy, topY - 22.0, skim), 24, topY - 9)
        bodyAngle = lerp(base.bodyAngle, 2, skim) + pulse(t, 0.76, 0.95) * -20
        neckDx = lerp(base.neckDx, 6.8, skim)
        neckDy = lerp(base.neckDy, -2.8, skim)
        headAngle = lerp(base.headAngle, 2, skim)
        wingSpread = clamp(lerp(base.wingSpread, 0.95, smoothstep(clamp(skim * 1.5, 0, 1))), 0, 1)
        wingFlap = lerp(base.wingFlap, Math.sin(t * Math.PI * 6.5) * 0.92, skim)
        farWingFlap = lerp(base.farWingFlap, Math.sin(t * Math.PI * 6.5 - 0.35) * 0.84, skim)
        tailAngle = lerp(base.tailAngle, 4, skim) + pulse(t, 0.74, 0.95) * 22
        tailFan = lerp(base.tailFan, 1.18, skim)
        legsTuck = lerp(base.legsTuck, 0.95, pulse(t, 0.10, 0.84))
        boughDeflect = base.boughDeflect * (1 - skim) + pulse(t, 0.84, 0.98) * 1.6
        leafShake = Math.sin(t * Math.PI * 5) * 1.6 * skim
        shadowScale = lerp(base.shadowScale, 0.62, skim)
        shadowOpacity = lerp(base.shadowOpacity, 0.22, skim)
        expression = 'focused'
        break
      }

      case 'hover_inspect_land': {
        // Lifts cleanly, glides over the target perch, performs a gentle hovering brake, and lands softly!
        const fly = pulse(t, 0.04, 0.94)
        const hoverWindow = pulse(t, 0.56, 0.86)
        const cruiseY = clamp(topY - 31.0, 22, topY - 20)
        const hoverY = clamp(topY - 23.0 + Math.sin(t * Math.PI * 8) * 1.6, 24, topY - 16)
        cy = lerp(base.cy, lerp(cruiseY, hoverY, hoverWindow), fly)
        bodyAngle = lerp(base.bodyAngle, lerp(-6, -30, hoverWindow), fly)
        neckDx = lerp(base.neckDx, lerp(5.8, 3.2, hoverWindow), fly)
        neckDy = lerp(base.neckDy, lerp(-3.6, -6.8, hoverWindow), fly)
        headAngle = lerp(base.headAngle, hoverWindow * 16, fly)
        wingSpread = clamp(lerp(base.wingSpread, 0.96, smoothstep(clamp(fly * 1.5, 0, 1))), 0, 1)
        const hoverBeats = Math.sin(t * Math.PI * 9.0) * (0.45 + hoverWindow * 0.55)
        wingFlap = lerp(base.wingFlap, hoverBeats, fly)
        farWingFlap = lerp(base.farWingFlap, Math.sin(t * Math.PI * 9.0 - 0.35) * (0.4 + hoverWindow * 0.5), fly)
        tailAngle = lerp(base.tailAngle, lerp(14, 52, hoverWindow), fly)
        tailFan = lerp(base.tailFan, 1.32, fly)
        legsTuck = lerp(base.legsTuck, 0.85 * (1 - hoverWindow * 0.72), pulse(t, 0.08, 0.88))
        boughDeflect = base.boughDeflect * (1 - fly) + pulse(t, 0.84, 0.98) * 1.4
        leafShake = hoverWindow * 1.5 * Math.sin(t * Math.PI * 8)
        shadowScale = lerp(base.shadowScale, lerp(0.48, 0.76, hoverWindow), fly)
        shadowOpacity = lerp(base.shadowOpacity, lerp(0.16, 0.28, hoverWindow), fly)
        expression = 'curious'
        break
      }
    }

    poses.push({
      dir: moveDir,
      cx,
      cy,
      bodyAngle,
      neckDx,
      neckDy,
      headAngle,
      wingSpread,
      wingFlap,
      farWingFlap,
      tailAngle,
      tailFan,
      legsTuck,
      footX,
      footY,
      figTossProg,
      boughForceX,
      boughDeflect,
      leafShake,
      shadowX,
      shadowScale,
      shadowOpacity,
      expression,
    })
  }

  return { poses, durSec }
}
