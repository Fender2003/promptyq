// 7 expressive, anatomically authentic resting stances for Kiko the Great Hornbill
// (Buceros bicornis) perched along the sunlit tropical fig bough.

import { boughTopY, lerp } from './kiko-types'
import type { KikoPose, KikoStance } from './kiko-types'

/**
 * Stance 1: Classic regal upright Great Hornbill perch — chest proud, cream neck tall,
 * long white-and-black banded tail hanging gracefully below the fig bough.
 */
export function proudPerchPose(px: number, width: number, dir: 1 | -1, deflect = 0.5): KikoPose {
  const topY = boughTopY(px, width, px, deflect)
  return {
    dir,
    cx: px - dir * 1.4,
    cy: topY - 14.5,
    bodyAngle: -32,
    neckDx: 1.8,
    neckDy: -8.6,
    headAngle: -3,
    wingSpread: 0.0,
    wingFlap: 0.0,
    farWingFlap: 0.0,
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
  }
}

/**
 * Stance 2: Affectionate feather-preen — Kiko curves its warm cream neck and golden bill
 * gracefully downward toward its glossy black wing shoulder.
 */
export function billPreenPose(px: number, width: number, dir: 1 | -1, deflect = 0.5): KikoPose {
  const topY = boughTopY(px, width, px, deflect)
  return {
    dir,
    cx: px - dir * 1.8,
    cy: topY - 13.8,
    bodyAngle: -24,
    neckDx: -0.6,
    neckDy: -6.4,
    headAngle: 44,
    wingSpread: 0.14,
    wingFlap: -0.1,
    farWingFlap: 0.0,
    tailAngle: 58,
    tailFan: 0.96,
    legsTuck: 0,
    footX: px,
    footY: topY + 0.6,
    figTossProg: 0,
    boughForceX: px,
    boughDeflect: deflect,
    leafShake: 0,
    shadowX: px,
    shadowScale: 1.02,
    shadowOpacity: 0.4,
    expression: 'happy',
  }
}

/**
 * Stance 3: Curious lean over the bough edge — peering downward right at your live metrics!
 */
export function curiousLeanPose(px: number, width: number, dir: 1 | -1, deflect = 0.6): KikoPose {
  const topY = boughTopY(px, width, px, deflect)
  return {
    dir,
    cx: px + dir * 1.8,
    cy: topY - 13.2,
    bodyAngle: 12,
    neckDx: 4.8,
    neckDy: -5.2,
    headAngle: 24,
    wingSpread: 0.06,
    wingFlap: 0.05,
    farWingFlap: 0.0,
    tailAngle: 32,
    tailFan: 1.0,
    legsTuck: 0,
    footX: px,
    footY: topY + 0.6,
    figTossProg: 0,
    boughForceX: px,
    boughDeflect: deflect,
    leafShake: 0,
    shadowX: px + dir * 1.0,
    shadowScale: 1.08,
    shadowOpacity: 0.42,
    expression: 'curious',
  }
}

/**
 * Stance 4: Sunlit canopy wing-stretch — near wing gently unfurled displaying the crisp
 * white median wing-bar and scalloped trailing feathers in calm stillness!
 */
export function wingStretchPose(px: number, width: number, dir: 1 | -1, deflect = 0.5): KikoPose {
  const topY = boughTopY(px, width, px, deflect)
  return {
    dir,
    cx: px - dir * 1.0,
    cy: topY - 15.6,
    bodyAngle: -28,
    neckDx: 2.6,
    neckDy: -9.0,
    headAngle: -8,
    wingSpread: 0.78,
    wingFlap: 0.48,
    farWingFlap: 0.18,
    tailAngle: 68,
    tailFan: 1.18,
    legsTuck: 0,
    footX: px,
    footY: topY + 0.6,
    figTossProg: 0,
    boughForceX: px,
    boughDeflect: deflect,
    leafShake: 0,
    shadowX: px,
    shadowScale: 1.16,
    shadowOpacity: 0.36,
    expression: 'happy',
  }
}

/**
 * Stance 5: Sleek low perch crouch — relaxed aerodynamic posture close to the bark.
 */
export function lowCrouchPose(px: number, width: number, dir: 1 | -1, deflect = 0.7): KikoPose {
  const topY = boughTopY(px, width, px, deflect)
  return {
    dir,
    cx: px,
    cy: topY - 10.6,
    bodyAngle: -6,
    neckDx: 3.4,
    neckDy: -5.8,
    headAngle: 6,
    wingSpread: 0.0,
    wingFlap: -0.05,
    farWingFlap: 0.0,
    tailAngle: 38,
    tailFan: 0.88,
    legsTuck: 0.18,
    footX: px,
    footY: topY + 0.6,
    figTossProg: 0,
    boughForceX: px,
    boughDeflect: deflect,
    leafShake: 0,
    shadowX: px,
    shadowScale: 1.18,
    shadowOpacity: 0.44,
    expression: 'focused',
  }
}

/**
 * Stance 6: Tall canopy lookout — neck extended proudly upward scanning the horizon.
 */
export function lookoutTallPose(px: number, width: number, dir: 1 | -1, deflect = 0.5): KikoPose {
  const topY = boughTopY(px, width, px, deflect)
  return {
    dir,
    cx: px - dir * 1.8,
    cy: topY - 15.8,
    bodyAngle: -42,
    neckDx: 1.0,
    neckDy: -10.8,
    headAngle: -14,
    wingSpread: 0.0,
    wingFlap: 0.0,
    farWingFlap: 0.0,
    tailAngle: 74,
    tailFan: 0.86,
    legsTuck: 0,
    footX: px,
    footY: topY + 0.6,
    figTossProg: 0,
    boughForceX: px,
    boughDeflect: deflect,
    leafShake: 0,
    shadowX: px,
    shadowScale: 0.94,
    shadowOpacity: 0.38,
    expression: 'curious',
  }
}

/**
 * Stance 7: Cozy fluffed twig-tuck — settled comfortably low over its talons with fanned tail below.
 */
export function twigTuckPose(px: number, width: number, dir: 1 | -1, deflect = 0.7): KikoPose {
  const topY = boughTopY(px, width, px, deflect)
  return {
    dir,
    cx: px - dir * 0.8,
    cy: topY - 11.4,
    bodyAngle: -18,
    neckDx: 1.4,
    neckDy: -6.2,
    headAngle: 2,
    wingSpread: 0.04,
    wingFlap: -0.05,
    farWingFlap: 0.0,
    tailAngle: 60,
    tailFan: 1.12,
    legsTuck: 0.25,
    footX: px,
    footY: topY + 0.6,
    figTossProg: 0,
    boughForceX: px,
    boughDeflect: deflect,
    leafShake: 0,
    shadowX: px,
    shadowScale: 1.14,
    shadowOpacity: 0.44,
    expression: 'calm',
  }
}

export function restingPoseForKikoStance(
  stance: KikoStance,
  px: number,
  width: number,
  dir: 1 | -1,
): KikoPose {
  switch (stance) {
    case 'proud_perch':
      return proudPerchPose(px, width, dir)
    case 'bill_preen':
      return billPreenPose(px, width, dir)
    case 'curious_lean':
      return curiousLeanPose(px, width, dir)
    case 'wing_stretch':
      return wingStretchPose(px, width, dir)
    case 'low_crouch':
      return lowCrouchPose(px, width, dir)
    case 'lookout_tall':
      return lookoutTallPose(px, width, dir)
    case 'twig_tuck':
      return twigTuckPose(px, width, dir)
  }
}

export function kikoStanceDescription(stance: KikoStance): string {
  switch (stance) {
    case 'proud_perch':
      return 'perched tall with its banded tail draped below'
    case 'bill_preen':
      return 'preening its glossy wing feathers'
    case 'curious_lean':
      return 'leaning curiously over the fig bough'
    case 'wing_stretch':
      return 'stretching its white-barred wing in the canopy light'
    case 'low_crouch':
      return 'crouched smoothly along the bark'
    case 'lookout_tall':
      return 'surveying the canopy horizon'
    case 'twig_tuck':
      return 'tucked cozily over its talons'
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
    wingFlap: lerp(a.wingFlap, b.wingFlap, t),
    farWingFlap: lerp(a.farWingFlap, b.farWingFlap, t),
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
