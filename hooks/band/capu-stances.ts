// 7 natural resting stances (both above-branch AND under-branch hanging/draped poses)
// plus C2-smooth pose blending and physical over-the-edge climb-up / climb-down waypoints
// so Capu NEVER clips suddenly through the solid wooden branch.

import {
  branchBottomY,
  branchTopY,
  branchYWithFlex,
  lerp,
  lerpVec,
} from './capu-types'
import type { CapuAnchorOverlay, CapuPose, CapuStance } from './capu-types'

/**
 * Stance 1: Classic alert capuchin seated on the bough, with its prehensile tail
 * draped gracefully DOWN underneath the branch.
 */
export function perchSitPose(
  px: number,
  width: number,
  dir: 1 | -1,
  deflect = 0,
  forceX = px,
): CapuPose {
  const topY = branchTopY(px, width, forceX, deflect)
  const botY = branchBottomY(px, width, forceX, deflect)
  const hip = { x: px - dir * 5.6, y: topY - 5.6 }
  const shoulder = { x: px + dir * 2.4, y: topY - 18.6 }
  return {
    dir,
    hip,
    shoulder,
    arch: 2.0,
    headAngle: -2,
    neckOffsetX: dir * 2.4,
    neckOffsetY: -4.0,
    nearHand: { x: px + dir * 8.2, y: topY + 0.7 },
    farHand: { x: px + dir * 4.8, y: topY - 0.2 },
    nearFoot: { x: px - dir * 0.6, y: topY + 0.6 },
    farFoot: { x: px - dir * 4.0, y: topY - 0.1 },
    tailC1: { x: hip.x - dir * 6.5, y: topY + 3.2 },
    tailC2: { x: hip.x - dir * 9.5, y: botY + 10.5 },
    tailMid: { x: hip.x - dir * 6.8, y: botY + 18.5 },
    tailC3: { x: hip.x - dir * 3.8, y: botY + 25.5 },
    tailC4: { x: hip.x + dir * 3.2, y: botY + 25.2 },
    tailTip: { x: hip.x + dir * 3.6, y: botY + 19.6 },
    shadowX: px + dir * 0.5,
    shadowScale: 1.0,
    shadowOpacity: 0.42,
    branchForceX: forceX,
    branchDeflect: deflect,
    leafShake: 0,
    expression: 'calm',
  }
}

/**
 * Stance 2: HANGING UPSIDE-DOWN BELOW THE BRANCH by its prehensile tail coiled securely
 * around the bark, arms relaxed, gazing upside-down at your metrics!
 */
export function hangTailInvertPose(
  px: number,
  width: number,
  dir: 1 | -1,
  deflect = 1.4,
  forceX = px,
): CapuPose {
  const midY = branchYWithFlex(px, width, forceX, deflect)
  const topY = branchTopY(px, width, forceX, deflect)
  const botY = branchBottomY(px, width, forceX, deflect)
  const hip = { x: px + dir * 1.4, y: botY + 12.2 }
  const shoulder = { x: px - dir * 1.8, y: botY + 26.4 }
  return {
    dir,
    hip,
    shoulder,
    arch: 1.8,
    headAngle: 158,
    neckOffsetX: -dir * 2.5,
    neckOffsetY: 4.3,
    nearHand: { x: shoulder.x - dir * 6.6, y: shoulder.y + 4.4 },
    farHand: { x: shoulder.x - dir * 8.2, y: shoulder.y + 1.2 },
    nearFoot: { x: hip.x - dir * 7.8, y: hip.y + 4.2 },
    farFoot: { x: hip.x - dir * 5.0, y: hip.y + 7.2 },
    tailC1: { x: hip.x + dir * 2.6, y: botY + 7.8 },
    tailC2: { x: px + dir * 2.4, y: botY + 2.6 },
    tailMid: { x: px + dir * 1.2, y: topY - 1.4 },
    tailC3: { x: px - dir * 2.2, y: topY - 2.0 },
    tailC4: { x: px - dir * 2.4, y: botY + 2.2 },
    tailTip: { x: px + dir * 1.2, y: botY + 2.8 },
    tailCoil: { x: px, y: midY, opacity: 1 },
    shadowX: px,
    shadowScale: 0.45,
    shadowOpacity: 0.14,
    branchForceX: forceX,
    branchDeflect: deflect,
    leafShake: 0,
    expression: 'curious',
  }
}

/**
 * Stance 3: Sitting perched on the bark with BOTH hind legs & tail dangling freely
 * BELOW the branch!
 */
export function edgeDanglePose(
  px: number,
  width: number,
  dir: 1 | -1,
  deflect = 0.6,
  forceX = px,
): CapuPose {
  const topY = branchTopY(px, width, forceX, deflect)
  const botY = branchBottomY(px, width, forceX, deflect)
  const hip = { x: px - dir * 2.8, y: topY - 4.2 }
  const shoulder = { x: px + dir * 2.4, y: topY - 18.0 }
  return {
    dir,
    hip,
    shoulder,
    arch: 1.6,
    headAngle: 6,
    neckOffsetX: dir * 2.4,
    neckOffsetY: -3.9,
    nearHand: { x: px + dir * 7.2, y: topY + 1.0 },
    farHand: { x: px - dir * 6.4, y: topY + 0.4 },
    nearFoot: { x: px + dir * 5.6, y: botY + 12.2 },
    farFoot: { x: px + dir * 1.6, y: botY + 11.2 },
    tailC1: { x: hip.x - dir * 8.5, y: topY + 1.5 },
    tailC2: { x: hip.x - dir * 13.5, y: botY + 9.0 },
    tailMid: { x: hip.x - dir * 11.5, y: botY + 17.2 },
    tailC3: { x: hip.x - dir * 9.0, y: botY + 23.5 },
    tailC4: { x: hip.x - dir * 2.5, y: botY + 23.0 },
    tailTip: { x: hip.x - dir * 2.0, y: botY + 17.8 },
    shadowX: px,
    shadowScale: 0.92,
    shadowOpacity: 0.38,
    branchForceX: forceX,
    branchDeflect: deflect,
    leafShake: 0,
    expression: 'calm',
  }
}

/**
 * Stance 4: HANGING LAZILY BELOW THE BRANCH BY ONE ARM (+ tail balance hook),
 * arm rises cleanly behind the ear/shoulder so it never overlaps Capu's face!
 */
export function hangOneArmPose(
  px: number,
  width: number,
  dir: 1 | -1,
  deflect = 1.6,
  forceX = px,
): CapuPose {
  const midY = branchYWithFlex(px, width, forceX, deflect)
  const topY = branchTopY(px, width, forceX, deflect)
  const botY = branchBottomY(px, width, forceX, deflect)
  const gripX = px - dir * 3.2
  const grip = { x: gripX, y: topY + 1.2 }
  const shoulder = { x: px - dir * 0.4, y: botY + 12.8 }
  const hip = { x: px - dir * 2.4, y: botY + 26.8 }
  return {
    dir,
    hip,
    shoulder,
    arch: 1.0,
    headAngle: -7,
    neckOffsetX: dir * 4.4,
    neckOffsetY: -3.6,
    nearHand: grip,
    farHand: { x: shoulder.x + dir * 8.6, y: shoulder.y + 8.0 },
    nearFoot: { x: hip.x + dir * 5.4, y: hip.y + 13.6 },
    farFoot: { x: hip.x - dir * 2.4, y: hip.y + 12.4 },
    tailC1: { x: hip.x - dir * 9.5, y: hip.y - 3.5 },
    tailC2: { x: px - dir * 13.8, y: botY + 12.0 },
    tailMid: { x: px - dir * 11.8, y: topY - 1.2 },
    tailC3: { x: px - dir * 8.8, y: topY - 2.4 },
    tailC4: { x: px - dir * 8.2, y: botY + 2.0 },
    tailTip: { x: px - dir * 10.8, y: botY + 3.4 },
    tailCoil: { x: px - dir * 10.0, y: midY, opacity: 0.9 },
    handGripTop: { x: gripX, y: topY + 0.6, opacity: 1 },
    shadowX: px,
    shadowScale: 0.42,
    shadowOpacity: 0.14,
    branchForceX: forceX,
    branchDeflect: deflect,
    leafShake: 0,
    expression: 'calm',
  }
}

/**
 * Stance 5: LAZY CANOPY LOUNGE — belly draped comfortably along the bark,
 * near arm, near hind leg, and curly tail dangling loosely BELOW the branch!
 */
export function loungeDrapedPose(
  px: number,
  width: number,
  dir: 1 | -1,
  deflect = 0.8,
  forceX = px,
): CapuPose {
  const topY = branchTopY(px, width, forceX, deflect)
  const botY = branchBottomY(px, width, forceX, deflect)
  const hip = { x: px - dir * 8.0, y: topY - 4.4 }
  const shoulder = { x: px + dir * 6.8, y: topY - 5.8 }
  return {
    dir,
    hip,
    shoulder,
    arch: 1.5,
    headAngle: 11,
    neckOffsetX: dir * 3.6,
    neckOffsetY: -2.6,
    nearHand: { x: px + dir * 12.8, y: botY + 4.2 },
    farHand: { x: px + dir * 11.2, y: topY + 0.2 },
    nearFoot: { x: px - dir * 6.2, y: botY + 12.6 },
    farFoot: { x: px - dir * 14.0, y: topY + 0.3 },
    tailC1: { x: hip.x - dir * 7.0, y: topY + 4.2 },
    tailC2: { x: hip.x - dir * 9.2, y: botY + 12.5 },
    tailMid: { x: hip.x - dir * 6.5, y: botY + 20.5 },
    tailC3: { x: hip.x - dir * 3.5, y: botY + 26.5 },
    tailC4: { x: hip.x + dir * 2.8, y: botY + 26.0 },
    tailTip: { x: hip.x + dir * 3.2, y: botY + 21.0 },
    shadowX: px,
    shadowScale: 1.25,
    shadowOpacity: 0.44,
    branchForceX: forceX,
    branchDeflect: deflect,
    leafShake: 0,
    expression: 'happy',
  }
}

/**
 * Stance 6: HANGING BELOW THE BRANCH BY BOTH HANDS — wide framing grip so Capu's
 * peeking head sits cleanly between both arms with zero overlap!
 */
export function hangTwoArmPose(
  px: number,
  width: number,
  dir: 1 | -1,
  deflect = 1.5,
  forceX = px,
): CapuPose {
  const topY = branchTopY(px, width, forceX, deflect)
  const botY = branchBottomY(px, width, forceX, deflect)
  const g1 = { x: px + dir * 9.8, y: topY + 1.0 }
  const g2 = { x: px - dir * 8.6, y: topY + 1.0 }
  const shoulder = { x: px + dir * 0.4, y: botY + 10.4 }
  const hip = { x: px - dir * 4.0, y: botY + 23.6 }
  return {
    dir,
    hip,
    shoulder,
    arch: 2.0,
    headAngle: 12,
    neckOffsetX: dir * 2.4,
    neckOffsetY: -2.8,
    nearHand: g1,
    farHand: g2,
    nearFoot: { x: px + dir * 3.6, y: botY + 33.8 },
    farFoot: { x: px - dir * 2.0, y: botY + 35.0 },
    tailC1: { x: hip.x - dir * 9.5, y: hip.y + 3.2 },
    tailC2: { x: hip.x - dir * 18.5, y: hip.y - 2.0 },
    tailMid: { x: hip.x - dir * 21.0, y: hip.y - 11.0 },
    tailC3: { x: hip.x - dir * 21.5, y: hip.y - 19.0 },
    tailC4: { x: hip.x - dir * 15.0, y: hip.y - 21.5 },
    tailTip: { x: hip.x - dir * 13.5, y: hip.y - 15.5 },
    handGripTop: { x: g1.x, y: topY + 0.5, opacity: 1 },
    handGripTop2: { x: g2.x, y: topY + 0.5, opacity: 1 },
    shadowX: px,
    shadowScale: 0.45,
    shadowOpacity: 0.14,
    branchForceX: forceX,
    branchDeflect: deflect,
    leafShake: 0,
    expression: 'curious',
  }
}

/**
 * Stance 7: RECLINED DIAGONAL HANG BELOW THE BRANCH — anchored by coiled tail plus
 * one hind foot casually hooked onto the underside of the bough!
 */
export function hangTailLoungePose(
  px: number,
  width: number,
  dir: 1 | -1,
  deflect = 1.4,
  forceX = px,
): CapuPose {
  const midY = branchYWithFlex(px, width, forceX, deflect)
  const topY = branchTopY(px, width, forceX, deflect)
  const botY = branchBottomY(px, width, forceX, deflect)
  const hip = { x: px + dir * 4.8, y: botY + 10.6 }
  const shoulder = { x: px - dir * 4.2, y: botY + 21.8 }
  return {
    dir,
    hip,
    shoulder,
    arch: 1.4,
    headAngle: 126,
    neckOffsetX: -dir * 3.6,
    neckOffsetY: 2.5,
    nearHand: { x: shoulder.x - dir * 5.2, y: shoulder.y - 2.6 },
    farHand: { x: shoulder.x - dir * 7.6, y: shoulder.y + 6.4 },
    nearFoot: { x: hip.x - dir * 6.8, y: hip.y + 8.6 },
    farFoot: { x: px + dir * 10.6, y: botY + 0.8 },
    tailC1: { x: hip.x + dir * 1.4, y: botY + 6.4 },
    tailC2: { x: px + dir * 4.8, y: botY + 2.0 },
    tailMid: { x: px + dir * 4.4, y: topY - 1.4 },
    tailC3: { x: px + dir * 1.2, y: topY - 2.0 },
    tailC4: { x: px + dir * 1.0, y: botY + 2.2 },
    tailTip: { x: px + dir * 4.0, y: botY + 2.6 },
    tailCoil: { x: px + dir * 3.0, y: midY, opacity: 1 },
    shadowX: px,
    shadowScale: 0.45,
    shadowOpacity: 0.14,
    branchForceX: forceX,
    branchDeflect: deflect,
    leafShake: 0,
    expression: 'focused',
  }
}

/**
 * Physical edge-climb intermediate pose (body smoothly sliding over the front edge of the bark,
 * hands gripping top ridge, legs easing over — prevents any abrupt clipping through solid wood!).
 */
export function edgeClimbBridgePose(
  px: number,
  width: number,
  dir: 1 | -1,
  invertedWay = false,
): CapuPose {
  const midY = branchYWithFlex(px, width, px, 1.8)
  const topY = branchTopY(px, width, px, 1.8)
  const botY = branchBottomY(px, width, px, 1.8)

  if (invertedWay) {
    // Leaning gracefully head-first down over the front of the branch while tail coils on top!
    return {
      dir,
      hip: { x: px - dir * 1.5, y: topY - 1.0 },
      shoulder: { x: px + dir * 4.8, y: botY + 11.2 },
      arch: 2.2,
      headAngle: 78,
      neckOffsetX: dir * 1.6,
      neckOffsetY: 3.6,
      nearHand: { x: px + dir * 5.2, y: topY + 2.4 },
      farHand: { x: px - dir * 1.2, y: topY + 2.0 },
      nearFoot: { x: px - dir * 5.0, y: topY + 1.2 },
      farFoot: { x: px - dir * 2.2, y: topY + 1.0 },
      tailC1: { x: px - dir * 2.4, y: topY - 2.0 },
      tailC2: { x: px + dir * 1.2, y: topY - 2.8 },
      tailMid: { x: px + dir * 1.4, y: topY - 1.4 },
      tailC3: { x: px - dir * 1.8, y: topY - 2.0 },
      tailC4: { x: px - dir * 2.0, y: botY + 2.2 },
      tailTip: { x: px + dir * 1.0, y: botY + 2.8 },
      tailCoil: { x: px, y: midY, opacity: 0.75 },
      shadowX: px,
      shadowScale: 0.72,
      shadowOpacity: 0.28,
      branchForceX: px,
      branchDeflect: 1.8,
      leafShake: 1.2,
      expression: 'curious',
    }
  }

  // Upright arm-supported climb over the front edge of the bark
  const g1 = { x: px + dir * 6.4, y: topY + 0.9 }
  const g2 = { x: px - dir * 4.8, y: topY + 0.9 }
  return {
    dir,
    hip: { x: px - dir * 4.2, y: botY + 9.4 },
    shoulder: { x: px + dir * 2.2, y: topY - 1.2 },
    arch: 2.2,
    headAngle: 8,
    neckOffsetX: dir * 2.8,
    neckOffsetY: -3.4,
    nearHand: g1,
    farHand: g2,
    nearFoot: { x: px - dir * 1.4, y: botY + 19.6 },
    farFoot: { x: px - dir * 6.4, y: botY + 18.8 },
    tailC1: { x: px - dir * 11, y: botY + 10 },
    tailC2: { x: px - dir * 17, y: botY + 4 },
    tailMid: { x: px - dir * 17, y: topY + 2 },
    tailC3: { x: px - dir * 13, y: topY - 2 },
    tailC4: { x: px - dir * 8, y: botY + 2 },
    tailTip: { x: px - dir * 10, y: botY + 5 },
    handGripTop: { x: g1.x, y: topY + 0.5, opacity: 0.85 },
    handGripTop2: { x: g2.x, y: topY + 0.5, opacity: 0.7 },
    shadowX: px,
    shadowScale: 0.72,
    shadowOpacity: 0.28,
    branchForceX: px,
    branchDeflect: 1.8,
    leafShake: 1.2,
    expression: 'calm',
  }
}

export function restingPoseForStance(
  stance: CapuStance,
  px: number,
  width: number,
  dir: 1 | -1,
  deflect?: number,
  forceX = px,
): CapuPose {
  switch (stance) {
    case 'perch_sit':
      return perchSitPose(px, width, dir, deflect ?? 0, forceX)
    case 'hang_tail_invert':
      return hangTailInvertPose(px, width, dir, deflect ?? 1.4, forceX)
    case 'edge_dangle':
      return edgeDanglePose(px, width, dir, deflect ?? 0.6, forceX)
    case 'hang_one_arm':
      return hangOneArmPose(px, width, dir, deflect ?? 1.6, forceX)
    case 'lounge_draped':
      return loungeDrapedPose(px, width, dir, deflect ?? 0.8, forceX)
    case 'hang_two_arm':
      return hangTwoArmPose(px, width, dir, deflect ?? 1.5, forceX)
    case 'hang_tail_lounge':
      return hangTailLoungePose(px, width, dir, deflect ?? 1.4, forceX)
  }
}

export function stanceDescription(stance: CapuStance): string {
  switch (stance) {
    case 'perch_sit':
      return 'perched'
    case 'hang_tail_invert':
      return 'hanging upside-down by its tail'
    case 'edge_dangle':
      return 'sitting with legs dangling under the branch'
    case 'hang_one_arm':
      return 'hanging casually by one arm'
    case 'lounge_draped':
      return 'lounging draped along the branch'
    case 'hang_two_arm':
      return 'hanging underneath peeking at metrics'
    case 'hang_tail_lounge':
      return 'reclining upside-down under the branch'
  }
}

function lerpOverlay(a?: CapuAnchorOverlay, b?: CapuAnchorOverlay, t = 0): CapuAnchorOverlay | undefined {
  if (!a && !b) return undefined
  if (a && b) {
    return {
      x: lerp(a.x, b.x, t),
      y: lerp(a.y, b.y, t),
      opacity: lerp(a.opacity, b.opacity, t),
    }
  }
  if (a) return { x: a.x, y: a.y, opacity: lerp(a.opacity, 0, t) }
  return { x: b!.x, y: b!.y, opacity: lerp(0, b!.opacity, t) }
}

/**
 * Shortest-arc angle interpolation so upright <-> inverted head transitions rotate smoothly
 * forward/downward without ever spinning backward.
 */
export function lerpAngle(a: number, b: number, t: number): number {
  let diff = b - a
  while (diff > 180) diff -= 360
  while (diff < -180) diff += 360
  return a + diff * t
}

function lerpRad(a: number, b: number, t: number): number {
  let diff = b - a
  while (diff > Math.PI) diff -= Math.PI * 2
  while (diff < -Math.PI) diff += Math.PI * 2
  return a + diff * t
}

/**
 * Rigid-body spine + polar neck interpolation so Capu's torso NEVER collapses to 0px length
 * and head NEVER sinks into the chest during upright <-> upside-down hanging transitions!
 */
export function lerpPose(a: CapuPose, b: CapuPose, t: number, shortestAngle = true): CapuPose {
  const midA = { x: (a.hip.x + a.shoulder.x) * 0.5, y: (a.hip.y + a.shoulder.y) * 0.5 }
  const midB = { x: (b.hip.x + b.shoulder.x) * 0.5, y: (b.hip.y + b.shoulder.y) * 0.5 }
  const lenA = Math.hypot(a.shoulder.x - a.hip.x, a.shoulder.y - a.hip.y) || 14.2
  const lenB = Math.hypot(b.shoulder.x - b.hip.x, b.shoulder.y - b.hip.y) || 14.2
  const angA = Math.atan2(a.shoulder.y - a.hip.y, a.shoulder.x - a.hip.x)
  const angB = Math.atan2(b.shoulder.y - b.hip.y, b.shoulder.x - b.hip.x)
  const mid = lerpVec(midA, midB, t)
  const halfLen = lerp(lenA, lenB, t) * 0.5
  const ang = lerpRad(angA, angB, t)
  const hip = { x: mid.x - Math.cos(ang) * halfLen, y: mid.y - Math.sin(ang) * halfLen }
  const shoulder = { x: mid.x + Math.cos(ang) * halfLen, y: mid.y + Math.sin(ang) * halfLen }

  const nLenA = Math.hypot(a.neckOffsetX, a.neckOffsetY) || 4.4
  const nLenB = Math.hypot(b.neckOffsetX, b.neckOffsetY) || 4.4
  const nAngA = Math.atan2(a.neckOffsetY, a.neckOffsetX)
  const nAngB = Math.atan2(b.neckOffsetY, b.neckOffsetX)
  const nLen = lerp(nLenA, nLenB, t)
  const nAng = lerpRad(nAngA, nAngB, t)

  return {
    dir: t < 0.5 ? a.dir : b.dir,
    hip,
    shoulder,
    arch: lerp(a.arch, b.arch, t),
    headAngle: shortestAngle ? lerpAngle(a.headAngle, b.headAngle, t) : lerp(a.headAngle, b.headAngle, t),
    neckOffsetX: Math.cos(nAng) * nLen,
    neckOffsetY: Math.sin(nAng) * nLen,
    nearHand: lerpVec(a.nearHand, b.nearHand, t),
    farHand: lerpVec(a.farHand, b.farHand, t),
    nearFoot: lerpVec(a.nearFoot, b.nearFoot, t),
    farFoot: lerpVec(a.farFoot, b.farFoot, t),
    tailC1: lerpVec(a.tailC1, b.tailC1, t),
    tailC2: lerpVec(a.tailC2, b.tailC2, t),
    tailMid: lerpVec(a.tailMid, b.tailMid, t),
    tailC3: lerpVec(a.tailC3, b.tailC3, t),
    tailC4: lerpVec(a.tailC4, b.tailC4, t),
    tailTip: lerpVec(a.tailTip, b.tailTip, t),
    tailCoil: lerpOverlay(a.tailCoil, b.tailCoil, t),
    handGripTop: lerpOverlay(a.handGripTop, b.handGripTop, t),
    handGripTop2: lerpOverlay(a.handGripTop2, b.handGripTop2, t),
    shadowX: lerp(a.shadowX, b.shadowX, t),
    shadowScale: lerp(a.shadowScale, b.shadowScale, t),
    shadowOpacity: lerp(a.shadowOpacity, b.shadowOpacity, t),
    branchForceX: lerp(a.branchForceX, b.branchForceX, t),
    branchDeflect: lerp(a.branchDeflect, b.branchDeflect, t),
    leafShake: lerp(a.leafShake, b.leafShake, t),
    expression: t < 0.5 ? a.expression : b.expression,
    props: b.props ?? a.props,
  }
}

/**
 * C-infinity smooth quadratic Bezier (De Casteljau) pose bridge between `fromPose` and `toPose`
 * pulled gracefully around the front edge of the bark (`edgeClimbBridgePose`) whenever crossing
 * between above-branch and under-branch zones — zero midpoint kink, zero wood clipping!
 */
export function blendWithEdgeBridge(
  fromPose: CapuPose,
  toPose: CapuPose,
  u: number,
  px: number,
  width: number,
  dir: 1 | -1,
  needsBridge: boolean,
  invertedWay: boolean,
): CapuPose {
  if (!needsBridge) return lerpPose(fromPose, toPose, u)
  const bridge = edgeClimbBridgePose(px, width, dir, invertedWay)
  const p1 = lerpPose(fromPose, bridge, u)
  const p2 = lerpPose(bridge, toPose, u)
  return lerpPose(p1, p2, u)
}
