// 7 naturalist-reference resting stances for Kiko v2 the Great Hornbill (Buceros bicornis)
// perched along the sunlit tropical rainforest branch.

import { boughTopY, lerp } from './kiko-types'
import type { KikoPose, KikoStance } from './kiko-types'

function basePerchPose(px: number, width: number, dir: 1 | -1, overrides: Partial<KikoPose>): KikoPose {
  const deflect = overrides.boughDeflect ?? 0.55
  const topY = boughTopY(px, width, px, deflect)
  return {
    dir,
    cx: px - dir * 1.2,
    cy: topY - 15.8,
    bodyAngle: -42,
    neckDx: 2.0,
    neckDy: -9.8,
    headAngle: -2,
    wingSpread: 0,
    wingLift: 0.45,
    wingFold: 0,
    farWingLift: 0.45,
    farWingFold: 0,
    tailAngle: 64,
    tailFan: 0.92,
    legsTuck: 0,
    footX: px,
    footY: topY + 0.6,
    figTossProg: 0,
    boughForceX: px,
    boughDeflect: deflect,
    leafShake: 0,
    shadowX: px,
    shadowScale: 1.0,
    shadowOpacity: 0.4,
    expression: 'calm',
    ...overrides,
  }
}

/** Stance 1: Classic regal upright Great Hornbill perch (matching ref_hornbill_v2 top-left!). */
export function regalPerchPose(px: number, width: number, dir: 1 | -1): KikoPose {
  return basePerchPose(px, width, dir, {})
}

/** Stance 2: Leaning slightly forward with curious head tilt gazing down toward the workspace. */
export function curiousHeadTiltPose(px: number, width: number, dir: 1 | -1): KikoPose {
  const topY = boughTopY(px, width, px, 0.6)
  return basePerchPose(px, width, dir, {
    cx: px + dir * 1.6,
    cy: topY - 14.4,
    bodyAngle: -16,
    neckDx: 5.0,
    neckDy: -7.2,
    headAngle: 20,
    tailAngle: 46,
    tailFan: 0.98,
    boughDeflect: 0.6,
    shadowX: px + dir * 1.0,
    expression: 'curious',
  })
}

/** Stance 3: Affectionately curving cream neck & golden bill down toward its glossy folded wing shoulder. */
export function wingPreenPose(px: number, width: number, dir: 1 | -1): KikoPose {
  const topY = boughTopY(px, width, px, 0.55)
  return basePerchPose(px, width, dir, {
    cx: px - dir * 1.6,
    cy: topY - 15.0,
    bodyAngle: -32,
    neckDx: -0.6,
    neckDy: -7.0,
    headAngle: 40,
    wingSpread: 0.12,
    tailAngle: 60,
    expression: 'happy',
  })
}

/** Stance 4: Sunlit canopy wing stretch — gently opening its white-barred near wing in calm stillness. */
export function sunlitWingSpreadPose(px: number, width: number, dir: 1 | -1): KikoPose {
  const topY = boughTopY(px, width, px, 0.55)
  return basePerchPose(px, width, dir, {
    cx: px - dir * 0.8,
    cy: topY - 16.4,
    bodyAngle: -36,
    neckDx: 2.8,
    neckDy: -10.2,
    headAngle: -8,
    wingSpread: 0.62,
    wingLift: 0.42,
    wingFold: 0.12,
    farWingLift: 0.44,
    tailAngle: 68,
    tailFan: 1.12,
    shadowScale: 1.15,
    expression: 'happy',
  })
}

/** Stance 5: Tall alert canopy lookout scanning the distant trees. */
export function alertLookoutPose(px: number, width: number, dir: 1 | -1): KikoPose {
  const topY = boughTopY(px, width, px, 0.5)
  return basePerchPose(px, width, dir, {
    cx: px - dir * 1.6,
    cy: topY - 17.2,
    bodyAngle: -50,
    neckDx: 1.2,
    neckDy: -11.4,
    headAngle: -14,
    tailAngle: 72,
    tailFan: 0.86,
    boughDeflect: 0.5,
    shadowScale: 0.94,
    expression: 'curious',
  })
}

/** Stance 6: Relaxed lower perch settled comfortably over its talons. */
export function relaxedLowPerchPose(px: number, width: number, dir: 1 | -1): KikoPose {
  const topY = boughTopY(px, width, px, 0.7)
  return basePerchPose(px, width, dir, {
    cx: px - dir * 0.6,
    cy: topY - 12.6,
    bodyAngle: -24,
    neckDx: 2.6,
    neckDy: -7.2,
    headAngle: 4,
    tailAngle: 52,
    tailFan: 1.05,
    legsTuck: 0.18,
    boughDeflect: 0.7,
    shadowScale: 1.12,
    expression: 'calm',
  })
}

/** Stance 7: Poised forward branch stance gazing eagerly at wild figs along the bough. */
export function figWatchPoisePose(px: number, width: number, dir: 1 | -1): KikoPose {
  const topY = boughTopY(px, width, px, 0.6)
  return basePerchPose(px, width, dir, {
    cx: px + dir * 0.8,
    cy: topY - 14.0,
    bodyAngle: -22,
    neckDx: 4.4,
    neckDy: -8.0,
    headAngle: 10,
    tailAngle: 50,
    tailFan: 0.96,
    boughDeflect: 0.6,
    expression: 'focused',
  })
}

export function restingPoseForKikoStance(
  stance: KikoStance,
  px: number,
  width: number,
  dir: 1 | -1,
): KikoPose {
  switch (stance) {
    case 'regal_perch':
      return regalPerchPose(px, width, dir)
    case 'curious_head_tilt':
      return curiousHeadTiltPose(px, width, dir)
    case 'wing_preen':
      return wingPreenPose(px, width, dir)
    case 'sunlit_wing_spread':
      return sunlitWingSpreadPose(px, width, dir)
    case 'alert_lookout':
      return alertLookoutPose(px, width, dir)
    case 'relaxed_low_perch':
      return relaxedLowPerchPose(px, width, dir)
    case 'fig_watch_poise':
      return figWatchPoisePose(px, width, dir)
  }
}

export function kikoStanceDescription(stance: KikoStance): string {
  switch (stance) {
    case 'regal_perch':
      return 'perched tall with its banded tail draped below'
    case 'curious_head_tilt':
      return 'leaning curiously over the fig bough'
    case 'wing_preen':
      return 'preening its glossy black wing feathers'
    case 'sunlit_wing_spread':
      return 'stretching its white-barred wing in the canopy light'
    case 'alert_lookout':
      return 'surveying the rainforest canopy horizon'
    case 'relaxed_low_perch':
      return 'settled comfortably over its talons'
    case 'fig_watch_poise':
      return 'poised alertly along the mossy fig bough'
  }
}

export function lerpKikoPose(a: KikoPose, b: KikoPose, t: number): KikoPose {
  return {
    dir: t < 0.5 ? a.dir : b.dir,
    cx: lerp(a.cx, b.cx, t),
    cy: lerp(a.cy, b.cy, t),
    bodyAngle: lerp(a.bodyAngle, b.bodyAngle, t),
    neckDx: lerp(a.neckDx, b.neckDx, t),
    neckDy: lerp(a.neckDy, b.neckDy, t),
    headAngle: lerp(a.headAngle, b.headAngle, t),
    wingSpread: lerp(a.wingSpread, b.wingSpread, t),
    wingLift: lerp(a.wingLift, b.wingLift, t),
    wingFold: lerp(a.wingFold, b.wingFold, t),
    farWingLift: lerp(a.farWingLift, b.farWingLift, t),
    farWingFold: lerp(a.farWingFold, b.farWingFold, t),
    tailAngle: lerp(a.tailAngle, b.tailAngle, t),
    tailFan: lerp(a.tailFan, b.tailFan, t),
    legsTuck: lerp(a.legsTuck, b.legsTuck, t),
    footX: lerp(a.footX, b.footX, t),
    footY: lerp(a.footY, b.footY, t),
    figTossProg: lerp(a.figTossProg, b.figTossProg, t),
    boughForceX: lerp(a.boughForceX, b.boughForceX, t),
    boughDeflect: lerp(a.boughDeflect, b.boughDeflect, t),
    leafShake: lerp(a.leafShake, b.leafShake, t),
    shadowX: lerp(a.shadowX, b.shadowX, t),
    shadowScale: lerp(a.shadowScale, b.shadowScale, t),
    shadowOpacity: lerp(a.shadowOpacity, b.shadowOpacity, t),
    expression: t < 0.5 ? a.expression : b.expression,
  }
}
