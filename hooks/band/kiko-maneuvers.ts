// 7 aerodynamically realistic Great Hornbill maneuvers for Kiko v2:
//   - Authentic hornbill flight rhythm: crouch anticipation -> heavy deep downstroke/upstroke cycles
//     with real carpal wrist fold on upstroke + vertical lift bob -> serene horizontal glide ->
//     upright fanned-tail landing flare -> soft talon touchdown -> smooth wing-fold settle!
//   - Authentic hornbill branch side-hops & mid-hop wild-fig toss & catch!
//   - ZERO clipping through the solid wooden branch, ZERO rapid hummingbird jitter, ZERO sudden stops!

import {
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
    case 'flap_flap_glide':
      return clamp(3.15 * Math.sqrt(distFactor), 3.0, 4.1)
    case 'canopy_thermal_soar':
      return clamp(3.3 * Math.sqrt(distFactor), 3.1, 4.2)
    case 'branch_side_hops':
      return clamp(2.65 * Math.sqrt(distFactor), 2.5, 3.6)
    case 'wild_fig_toss_hop':
      return clamp(2.85 * Math.sqrt(distFactor), 2.7, 3.8)
    case 'low_bough_glide':
      return clamp(2.85 * Math.sqrt(distFactor), 2.7, 3.7)
    case 'high_arc_swoop':
      return clamp(3.2 * Math.sqrt(distFactor), 3.0, 4.1)
    case 'hover_flare_settle':
      return clamp(3.25 * Math.sqrt(distFactor), 3.05, 4.2)
  }
}

/**
 * Real avian 2-joint wingbeat helper:
 * Given continuous stroke angle `theta` (0 = top of stroke, PI = bottom of power downstroke):
 * - Downstroke (`sin(theta) > 0`): wing fully extended (`fold ≈ 0`), driving air down -> positive body lift!
 * - Upstroke (`sin(theta) < 0`): carpal wrist folds gracefully (`fold ≈ 0.82`) as wing lifts cleanly back up!
 */
function avianStroke(theta: number, amp: number): {
  lift: number
  fold: number
  farLift: number
  farFold: number
  heaveY: number
} {
  const lift = Math.cos(theta) * amp // +1 = top, -1 = deep downstroke bottom
  const velDown = Math.sin(theta) // >0 during downstroke, <0 during upstroke
  const fold = clamp(-velDown, 0, 1) * 0.82 * amp
  // Subtle natural 0.22 rad depth offset on far wing so both wings read cleanly in 3D!
  const farTheta = theta - 0.22
  const farLift = Math.cos(farTheta) * amp
  const farFold = clamp(-Math.sin(farTheta), 0, 1) * 0.82 * amp
  // Real bird body rises smoothly during downstroke thrust and dips lightly on upstroke!
  const heaveY = -velDown * 2.4 * amp
  return { lift, fold, farLift, farFold, heaveY }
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

  const steps = 59 // 60 silky-smooth keyframes
  const poses: KikoPose[] = []

  const pulse = (t: number, a: number, b: number): number => {
    if (t <= a || t >= b) return 0
    const u = (t - a) / Math.max(0.001, b - a)
    const s = Math.sin(Math.PI * u)
    return s * s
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

    const s = smootherstep(t)
    const base = lerpKikoPose(startPose, endPose, s)

    // Flight moves pause briefly for crouch anticipation [0..0.10] and smooth wing-fold settle [0.88..1.0]
    const isHop = maneuver === 'branch_side_hops' || maneuver === 'wild_fig_toss_hop'
    const travelU = isHop
      ? smootherstep(clamp((t - 0.06) / 0.86, 0, 1))
      : smootherstep(clamp((t - 0.10) / 0.76, 0, 1))

    const cx = lerp(startPose.cx, endPose.cx, isHop ? easeInOutSine(travelU) : travelU)
    const topY = boughTopY(cx, width)

    let cy = base.cy
    let bodyAngle = base.bodyAngle
    let neckDx = base.neckDx
    let neckDy = base.neckDy
    let headAngle = base.headAngle
    let wingSpread = base.wingSpread
    let wingLift = base.wingLift
    let wingFold = base.wingFold
    let farWingLift = base.farWingLift
    let farWingFold = base.farWingFold
    let tailAngle = base.tailAngle
    let tailFan = base.tailFan
    let legsTuck = base.legsTuck
    let footX = lerp(startPose.footX, endPose.footX, travelU)
    let hopFootLift = 0
    let figTossProg = 0
    const boughForceX = lerp(xFrom, xTo, travelU)
    let boughDeflect = base.boughDeflect
    let leafShake = 0
    const shadowX = cx
    let shadowScale = base.shadowScale
    let shadowOpacity = base.shadowOpacity
    let expression = base.expression ?? 'calm'

    /**
     * Shared photorealistic avian takeoff -> flight -> upright tail-fanning flare -> wing-fold settle helper!
     */
    const applyFlightCycle = (
      cruiseClearance: number,
      flapWindows: Array<{ a: number; b: number; beats: number; amp: number }>,
      glideNearLift: number,
      glideFarLift: number,
      flareStrength: number,
    ) => {
      const crouch = pulse(t, 0.0, 0.14)
      // Smooth rapid climb off the branch & gentle descent onto the branch (keeps full wing clearance!)
      const airborne = smoothstep(clamp((t - 0.08) / 0.16, 0, 1)) * smoothstep(clamp((0.89 - t) / 0.18, 0, 1))
      const flare = pulse(t, 0.68, 0.90)
      const settle = pulse(t, 0.84, 0.99)

      // Combine deliberate slow wingbeat windows with true 3D outstretched soaring glide!
      let flapActive = 0
      let flapWLift = 0
      let flapWFold = 0
      let flapFLift = 0
      let flapFFold = 0
      let heave = 0
      for (const fw of flapWindows) {
        if (t > fw.a && t < fw.b) {
          const u = (t - fw.a) / (fw.b - fw.a)
          const env = Math.sin(Math.PI * u)
          const theta = u * Math.PI * 2 * fw.beats
          const st = avianStroke(theta, fw.amp)
          flapActive = Math.max(flapActive, env)
          flapWLift += st.lift * env
          flapWFold = Math.max(flapWFold, st.fold * env)
          flapFLift += st.farLift * env
          flapFFold = Math.max(flapFFold, st.farFold * env)
          heave += st.heaveY * env
        }
      }

      const cruiseY = clamp(topY - cruiseClearance, 28, topY - 26)
      cy = clamp(lerp(base.cy + crouch * 2.6 + settle * 1.4, cruiseY, airborne) + heave, 27, topY - 10)

      // Physical ground/branch clearance guard: birds raise wings up on takeoff/landing and never beat through a solid branch!
      const clearance = topY - cy
      const minDownLift = lerp(0.55, -0.95, smoothstep(clamp((clearance - 17) / 16, 0, 1)))
      // Keep lift positive during wing unfurl/fold so the wing opens upward off the back & folds cleanly back in!
      const wLift = clamp(lerp(glideNearLift, flapWLift, flapActive) + flare * 0.82, minDownLift, 1)
      const fLift = clamp(lerp(glideFarLift, flapFLift, flapActive) + flare * 0.88, minDownLift, 1)
      const wFold = flapWFold
      const fFold = flapFFold

      // Horizontal streamlined flight body -> dramatic upright braking flare approaching the branch!
      const takeoffPitch = pulse(t, 0.10, 0.28) * -14
      const flarePitch = flare * (-36 * flareStrength)
      bodyAngle = lerp(base.bodyAngle + crouch * 8, -2, airborne) + takeoffPitch + flarePitch

      // Extended streamlined cream neck in flight, retracting softly upright during flare & settle
      neckDx = lerp(base.neckDx, lerp(7.8, 3.0, flare), airborne)
      neckDy = lerp(base.neckDy, lerp(-2.6, -8.8, flare), airborne)
      headAngle = lerp(base.headAngle, lerp(-2, 10, flare), airborne)

      // Wings unfurl cleanly on pushoff [0.04..0.16], stay full during flight/flare, and fold smoothly [0.84..0.96]!
      const spreadEnv = smoothstep(clamp((t - 0.04) / 0.12, 0, 1)) * smoothstep(clamp((0.96 - t) / 0.12, 0, 1))
      wingSpread = clamp(lerp(base.wingSpread, 1.0, spreadEnv), 0, 1)
      wingLift = clamp(lerp(base.wingLift, wLift, spreadEnv), -1.0, 1.0)
      wingFold = clamp(lerp(base.wingFold, wFold, spreadEnv), 0, 1)
      farWingLift = clamp(lerp(base.farWingLift, fLift, spreadEnv), -1.0, 1.0)
      farWingFold = clamp(lerp(base.farWingFold, fFold, spreadEnv), 0, 1)

      // Long white-and-black banded tail streams straight behind in flight, then FANS WIDE DOWNWARD as airbrake on flare!
      tailAngle = lerp(base.tailAngle, lerp(4, 54 * flareStrength, flare), airborne)
      tailFan = lerp(base.tailFan, lerp(1.08, 1.56, flare), airborne)

      // Talons tuck sleekly under white belly during cruise, then reach forward early during landing flare!
      const tuckEnv = smoothstep(clamp((t - 0.14) / 0.12, 0, 1)) * smoothstep(clamp((0.82 - t) / 0.14, 0, 1))
      legsTuck = lerp(base.legsTuck, 1.0, tuckEnv)

      boughDeflect = base.boughDeflect * (1 - airborne) + crouch * 1.6 + settle * 2.0
      leafShake = (crouch * 1.4 - settle * 1.8) * moveDir
      shadowScale = lerp(base.shadowScale, 0.44, airborne)
      shadowOpacity = lerp(base.shadowOpacity, 0.12, airborne)
    }

    switch (maneuver) {
      case 'flap_flap_glide': {
        // Real Great Hornbill flight signature: 1.5 slow heavy beats -> 3D outstretched glide -> 1 braking flare beat!
        applyFlightCycle(
          36.0,
          [
            { a: 0.12, b: 0.48, beats: 1.5, amp: 0.94 },
            { a: 0.68, b: 0.88, beats: 1.0, amp: 0.78 },
          ],
          -0.34,
          0.66,
          1.0,
        )
        expression = 'happy'
        break
      }

      case 'canopy_thermal_soar': {
        // 1.5 strong climb beats -> long silent high 3D soaring glide -> graceful upright flare touchdown!
        applyFlightCycle(
          38.0,
          [
            { a: 0.12, b: 0.40, beats: 1.5, amp: 0.94 },
            { a: 0.72, b: 0.90, beats: 1.0, amp: 0.74 },
          ],
          -0.30,
          0.72,
          1.05,
        )
        expression = 'calm'
        break
      }

      case 'low_bough_glide': {
        // Sleek low-altitude canopy skim cleanly above the mossy bark: 1.5 crisp beats -> effortless glide -> soft perch!
        applyFlightCycle(
          33.0,
          [
            { a: 0.12, b: 0.44, beats: 1.5, amp: 0.84 },
            { a: 0.72, b: 0.88, beats: 0.8, amp: 0.66 },
          ],
          -0.26,
          0.62,
          0.88,
        )
        expression = 'focused'
        break
      }

      case 'high_arc_swoop': {
        // Dynamic sweeping canopy arc: climbs smoothly on 1.5 deliberate beats -> serene 3D glide -> wide flare landing!
        applyFlightCycle(
          37.5,
          [
            { a: 0.12, b: 0.50, beats: 1.5, amp: 0.94 },
            { a: 0.70, b: 0.90, beats: 1.0, amp: 0.80 },
          ],
          -0.36,
          0.68,
          1.08,
        )
        expression = 'happy'
        break
      }

      case 'hover_flare_settle': {
        // Glides across, then performs a dramatic slow-motion hovering flare right above the perch (matching ref_hornbill bottom-right!)
        applyFlightCycle(
          35.0,
          [
            { a: 0.12, b: 0.40, beats: 1.5, amp: 0.88 },
            { a: 0.56, b: 0.88, beats: 1.5, amp: 0.84 },
          ],
          -0.28,
          0.66,
          1.18,
        )
        expression = 'curious'
        break
      }

      case 'branch_side_hops': {
        // Authentic Great Hornbill branch locomotion: two bouncy parabolic hops along the bark with cute balance wing flicks!
        const env = pulse(t, 0.02, 0.98)
        const hop1 = pulse(t, 0.08, 0.48)
        const hop2 = pulse(t, 0.52, 0.90)
        const hopLift = clamp(hop1 + hop2, 0, 1)
        const crouch = pulse(t, 0.02, 0.12) * 2.4 + pulse(t, 0.45, 0.55) * 2.8 + pulse(t, 0.88, 0.98) * 1.8
        cy = clamp(lerp(base.cy, topY - 15.2, env) - hopLift * 13.5 + crouch, 24, topY - 10)
        bodyAngle = lerp(base.bodyAngle, -28, env) + hopLift * 6
        neckDx = lerp(base.neckDx, 3.2, env)
        neckDy = lerp(base.neckDy, -8.4, env)
        headAngle = lerp(base.headAngle, 4, env) - hopLift * 6
        // Brief poised balance wing lift during each hop (NOT frantic flapping!)
        wingSpread = clamp(lerp(base.wingSpread, 0.54, hopLift), 0, 1)
        wingLift = lerp(base.wingLift, 0.45, hopLift)
        wingFold = lerp(base.wingFold, 0.18, hopLift)
        farWingLift = lerp(base.farWingLift, 0.35, hopLift)
        tailAngle = lerp(base.tailAngle, 54 - hopLift * 14, env)
        tailFan = lerp(base.tailFan, 1.15, hopLift)
        legsTuck = lerp(base.legsTuck, 0.42, hopLift)
        footX = lerp(base.footX, cx, hopLift)
        hopFootLift = hopLift * 11.5
        boughDeflect = base.boughDeflect + crouch * 0.55
        leafShake = (hop1 - hop2) * 1.2 * moveDir
        shadowScale = lerp(base.shadowScale, 0.68, hopLift)
        shadowOpacity = lerp(base.shadowOpacity, 0.22, hopLift)
        expression = 'happy'
        break
      }

      case 'wild_fig_toss_hop': {
        // Iconic hornbill feeding signature: hops along the branch, tosses a ripe golden-red wild fig up from its bill tip & catches it!
        const env = pulse(t, 0.02, 0.98)
        const hop = pulse(t, 0.08, 0.86)
        const tossUp = pulse(t, 0.24, 0.62)
        cy = clamp(lerp(base.cy, topY - 15.2, env) - hop * 11.0, 24, topY - 10)
        bodyAngle = lerp(base.bodyAngle, -34, env)
        neckDx = lerp(base.neckDx, 2.8, env)
        neckDy = lerp(base.neckDy, -9.4, env)
        headAngle = lerp(base.headAngle, -24, tossUp)
        wingSpread = clamp(lerp(base.wingSpread, 0.42, hop), 0, 1)
        wingLift = lerp(base.wingLift, 0.38, hop)
        wingFold = lerp(base.wingFold, 0.15, hop)
        farWingLift = lerp(base.farWingLift, 0.28, hop)
        tailAngle = lerp(base.tailAngle, 58 - hop * 12, env)
        tailFan = lerp(base.tailFan, 1.1, hop)
        legsTuck = lerp(base.legsTuck, 0.32, hop)
        footX = lerp(base.footX, cx, hop)
        hopFootLift = hop * 9.0
        figTossProg = t > 0.20 && t < 0.78 ? clamp((t - 0.20) / 0.58, 0, 1) : 0
        boughDeflect = base.boughDeflect + pulse(t, 0.82, 0.96) * 1.5
        leafShake = hop * 1.2 * moveDir
        shadowScale = lerp(base.shadowScale, 0.72, hop)
        shadowOpacity = lerp(base.shadowOpacity, 0.24, hop)
        expression = 'happy'
        break
      }
    }

    // Compute footY with live boughDeflect so frames 0->1 and 58->59 have exact 0.0px talon continuity!
    const footY = boughTopY(footX, width, boughForceX, boughDeflect) + 0.6 - hopFootLift

    poses.push({
      dir: moveDir,
      cx,
      cy,
      bodyAngle,
      neckDx,
      neckDy,
      headAngle,
      wingSpread,
      wingLift,
      wingFold,
      farWingLift,
      farWingFold,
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
