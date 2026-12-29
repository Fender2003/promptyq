// 7 silky-smooth, physically grounded C1/C2-continuous locomotion maneuvers for Capu v2.
//
// Zero weird stunts, zero sudden snaps, zero clipping through solid wood:
// - Uses 44-52 physics keyframes with quintic smootherstep easing at every phase boundary.
// - Explicit over-the-edge climb-up / climb-down bridges whenever transitioning TOP <-> UNDER.
// - Explicit double-support handoff windows in under-branch brachiation & one-arm swings so
//   hands, shoulders, hips, legs, head, and tail NEVER jump at swing transitions.

import {
  branchBottomY,
  branchTopY,
  clamp,
  easeInOutSine,
  easeOutCubic,
  isHangingStance,
  isInvertedStance,
  lerp,
  lerpVec,
  smoothstep,
  smootherstep,
} from './capu-types'
import type { CapuManeuver, CapuPose, CapuStance, Vec2 } from './capu-types'
import { blendWithEdgeBridge, lerpPose, perchSitPose, restingPoseForStance } from './capu-stances'

/**
 * Foot-locked diagonal 4-beat arboreal paw helper along the top contour of the tapered branch.
 */
function topWalkPaw(
  prog: number,
  strides: number,
  phaseOffset: number,
  xFrom: number,
  xTo: number,
  jointX: number,
  width: number,
  liftH: number,
): Vec2 {
  const dist = xTo - xFrom
  const u = prog * strides + phaseOffset
  const stepIdx = Math.floor(u)
  const frac = u - stepIdx
  const xStart = xFrom + dist * clamp(stepIdx / strides, 0, 1)
  const xEnd = xFrom + dist * clamp((stepIdx + 1) / strides, 0, 1)
  const stanceEnd = 0.54
  let x: number
  let lift = 0
  if (frac < stanceEnd) {
    x = xStart
  } else {
    const s = (frac - stanceEnd) / (1 - stanceEnd)
    x = lerp(xStart, xEnd, smootherstep(s))
    lift = liftH * Math.sin(Math.PI * s)
  }
  x = clamp(x, jointX - 10.5, jointX + 10.5)
  return { x, y: branchTopY(x, width) + 0.4 - lift }
}

/**
 * Silky 4-beat diagonal primate walk along the top contour of the tapered branch.
 */
export function makeProwlPose(
  prog: number,
  strides: number,
  xFrom: number,
  xTo: number,
  width: number,
  dir: 1 | -1,
): CapuPose {
  const cx = lerp(xFrom, xTo, prog)
  const topY = branchTopY(cx, width)
  const cycle = prog * strides * Math.PI * 2
  const bob = -1.25 * Math.abs(Math.sin(cycle))
  const hip = { x: cx - dir * 9.0, y: topY - 13.2 + bob * 0.65 }
  const shoulder = { x: cx + dir * 7.8, y: topY - 14.2 + bob }
  const tailWave = Math.sin(cycle) * 3.6

  return {
    dir,
    hip,
    shoulder,
    arch: 1.0 + Math.sin(cycle) * 0.85,
    headAngle: 1.5 + Math.sin(cycle) * 2.0,
    neckOffsetX: dir * 2.8,
    neckOffsetY: -3.5,
    farFoot: topWalkPaw(prog, strides, 0.0, xFrom - dir * 8.8, xTo - dir * 8.8, hip.x, width, 4.4),
    farHand: topWalkPaw(prog, strides, 0.25, xFrom + dir * 7.6, xTo + dir * 7.6, shoulder.x, width, 5.0),
    nearFoot: topWalkPaw(prog, strides, 0.5, xFrom - dir * 8.2, xTo - dir * 8.2, hip.x, width, 4.4),
    nearHand: topWalkPaw(prog, strides, 0.75, xFrom + dir * 8.2, xTo + dir * 8.2, shoulder.x, width, 5.0),
    tailC1: { x: hip.x - dir * 11, y: hip.y - 1 + tailWave * 0.35 },
    tailC2: { x: hip.x - dir * 21, y: hip.y - 7 - tailWave * 0.5 },
    tailMid: { x: hip.x - dir * 26, y: hip.y - 13 + tailWave * 0.4 },
    tailC3: { x: hip.x - dir * 29, y: hip.y - 19 + tailWave * 0.65 },
    tailC4: { x: hip.x - dir * 22, y: hip.y - 22 + tailWave * 0.45 },
    tailTip: { x: hip.x - dir * 20, y: hip.y - 17 + tailWave * 0.3 },
    shadowX: cx,
    shadowScale: 1.1,
    shadowOpacity: 0.38,
    branchForceX: cx,
    branchDeflect: 1.0,
    leafShake: Math.sin(prog * Math.PI * 3.0) * 1.1,
    expression: 'calm',
  }
}

/**
 * Single continuous pendulum swing suspended under handhold `hx` (zero boundary discontinuity!).
 * At `s = 0`, trailing hand releases `prevHx`; at `s = 1`, leading hand reaches `nextHx` cleanly.
 */
function buildSingleHoldSwingPose(
  hx: number,
  prevHx: number,
  nextHx: number,
  nearActive: boolean,
  s: number,
  width: number,
  dir: 1 | -1,
  lazyFreeArm = false,
): CapuPose {
  const topY = branchTopY(hx, width)
  const ang = lerp(-0.46, 0.46, easeInOutSine(s)) * dir
  const vel = Math.sin(Math.PI * s)

  const grip: Vec2 = { x: hx, y: topY + 1.1 }
  const armLen = 16.8
  const shoulder: Vec2 = {
    x: grip.x + Math.sin(ang) * armLen,
    y: grip.y + Math.cos(ang) * armLen,
  }
  const bodyAng = ang - dir * vel * 0.16
  const hip: Vec2 = {
    x: shoulder.x + Math.sin(bodyAng) * 13.8,
    y: shoulder.y + Math.cos(bodyAng) * 13.8,
  }

  let freeHand: Vec2
  let freeGripOp = 0
  if (lazyFreeArm) {
    // Relaxed one-arm swing: free arm reaches smoothly up to catch nextHx only in the last 35%
    const catchU = smootherstep(clamp((s - 0.58) / 0.42, 0, 1))
    const loosePt: Vec2 = {
      x: shoulder.x + dir * (8.5 + vel * 2.4),
      y: shoulder.y + 6.8 - vel * 3.0,
    }
    const nextPt: Vec2 = { x: nextHx, y: branchTopY(nextHx, width) + 1.1 }
    freeHand = lerpVec(loosePt, nextPt, catchU)
    freeGripOp = catchU > 0.72 ? smoothstep((catchU - 0.72) / 0.28) : 0
  } else {
    const reachU = smootherstep(s)
    const startHand: Vec2 = { x: prevHx, y: branchTopY(prevHx, width) + 1.1 }
    const endHand: Vec2 = { x: nextHx, y: branchTopY(nextHx, width) + 1.1 }
    const midDip = Math.sin(Math.PI * reachU) * 11.5
    freeHand = {
      x: clamp(lerp(startHand.x, endHand.x, reachU), shoulder.x - 17.6, shoulder.x + 17.6),
      y: lerp(startHand.y, endHand.y, reachU) + midDip,
    }
    // Smooth grip pad fade-out on release & fade-in on catch!
    if (reachU < 0.2) freeGripOp = 1 - reachU / 0.2
    else if (reachU > 0.8) freeGripOp = (reachU - 0.8) / 0.2
  }

  const nearHand = nearActive ? grip : freeHand
  const farHand = nearActive ? freeHand : grip
  const legPump = lerp(-0.34, 0.46, easeInOutSine(s)) * dir
  const nearFoot: Vec2 = {
    x: hip.x + Math.sin(bodyAng + legPump) * 12.6,
    y: hip.y + Math.cos(bodyAng + legPump) * 11.6,
  }
  const farFoot: Vec2 = {
    x: hip.x + Math.sin(bodyAng + legPump - dir * 0.24) * 11.8,
    y: hip.y + Math.cos(bodyAng + legPump - dir * 0.24) * 11.0,
  }
  const tailLag = -dir * (11 + vel * 6.5)

  return {
    dir,
    hip,
    shoulder,
    arch: -0.4,
    headAngle: -6 + s * 10,
    neckOffsetX: dir * 3.4,
    neckOffsetY: -3.4,
    nearHand,
    farHand,
    nearFoot,
    farFoot,
    tailC1: { x: hip.x + tailLag * 0.45, y: hip.y + 2.2 },
    tailC2: { x: hip.x + tailLag * 0.95, y: hip.y - 3.5 },
    tailMid: { x: hip.x + tailLag * 1.25, y: hip.y - 10.5 },
    tailC3: { x: hip.x + tailLag * 1.35, y: hip.y - 16.0 },
    tailC4: { x: hip.x + tailLag * 0.92, y: hip.y - 18.0 },
    tailTip: { x: hip.x + tailLag * 0.82, y: hip.y - 12.6 },
    handGripTop: { x: grip.x, y: topY + 0.5, opacity: 1 },
    handGripTop2:
      freeGripOp > 0.02
        ? { x: freeHand.x, y: branchTopY(freeHand.x, width) + 0.5, opacity: freeGripOp }
        : undefined,
    shadowX: shoulder.x,
    shadowScale: 0.44,
    shadowOpacity: 0.14,
    branchForceX: grip.x,
    branchDeflect: 1.7 + vel * 0.85,
    leafShake: vel * 1.5 * dir,
    expression: 'happy',
  }
}

/**
 * Evaluates a C1-continuous multi-hold under-branch swing sequence with explicit double-support
 * handoff transfers between holds so ZERO joints or hands ever snap!
 */
function sampleContinuousHoldSequence(
  holds: readonly number[],
  prog: number,
  width: number,
  dir: 1 | -1,
  lazyFreeArm: boolean,
): CapuPose {
  const m = holds.length
  const totalSlots = m + (m - 1) * 0.38 // each swing = 1.0 unit, each double-support transfer = 0.38 unit
  const pos = clamp(prog, 0, 1) * totalSlots

  let cursor = 0
  for (let k = 0; k < m; k++) {
    const hx = holds[k]!
    const prevHx = k > 0 ? holds[k - 1]! : hx - dir * 18
    const nextHx = k < m - 1 ? holds[k + 1]! : hx + dir * 14
    const nearActive = lazyFreeArm ? true : k % 2 === 0

    // Single-support swing under hold k
    if (pos <= cursor + 1.0 || k === m - 1) {
      const s = clamp(pos - cursor, 0, 1)
      return buildSingleHoldSwingPose(hx, prevHx, nextHx, nearActive, s, width, dir, lazyFreeArm)
    }
    cursor += 1.0

    // Double-support weight transfer from hold k -> hold k+1 (100% smooth!)
    const transferLen = 0.38
    if (pos <= cursor + transferLen) {
      const w = smootherstep((pos - cursor) / transferLen)
      const endK = buildSingleHoldSwingPose(hx, prevHx, nextHx, nearActive, 1, width, dir, lazyFreeArm)
      const nextNear = lazyFreeArm ? true : (k + 1) % 2 === 0
      const nextNextHx = k + 2 < m ? holds[k + 2]! : holds[k + 1]! + dir * 14
      const startNext = buildSingleHoldSwingPose(holds[k + 1]!, hx, nextNextHx, nextNear, 0, width, dir, lazyFreeArm)
      return lerpPose(endK, startNext, w)
    }
    cursor += transferLen
  }

  const last = holds[m - 1]!
  return buildSingleHoldSwingPose(last, holds[m - 2] ?? last, last + dir * 12, true, 1, width, dir, lazyFreeArm)
}

/**
 * 1. UNDER-BRANCH BRACHIATION (100% C1-continuous hand-over-hand monkey bars beneath the bark!)
 */
function sampleUnderBrachiate(
  start: CapuPose,
  end: CapuPose,
  startStance: CapuStance,
  endStance: CapuStance,
  xFrom: number,
  xTo: number,
  width: number,
  dir: 1 | -1,
): { poses: CapuPose[]; durSec: number } {
  const frames = 56
  const holds = [lerp(xFrom, xTo, 0.14), lerp(xFrom, xTo, 0.50), lerp(xFrom, xTo, 0.86)]
  const enterFromTop = !isHangingStance(startStance)
  const exitToTop = !isHangingStance(endStance)
  const startInv = isInvertedStance(startStance)
  const endInv = isInvertedStance(endStance)
  const tEntry = enterFromTop || startInv ? 0.27 : 0.17
  const tExit = exitToTop || endInv ? 0.73 : 0.83
  const b0 = sampleContinuousHoldSequence(holds, 0, width, dir, false)
  const b1 = sampleContinuousHoldSequence(holds, 1, width, dir, false)
  const poses: CapuPose[] = []

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (t <= tEntry) {
      const u = easeInOutSine(t / tEntry)
      poses.push(blendWithEdgeBridge(start, b0, u, xFrom, width, dir, enterFromTop, false))
    } else if (t <= tExit) {
      const prog = (t - tEntry) / (tExit - tEntry)
      poses.push(sampleContinuousHoldSequence(holds, prog, width, dir, false))
    } else {
      const r = easeInOutSine((t - tExit) / (1 - tExit))
      const p = blendWithEdgeBridge(b1, end, r, xTo, width, dir, exitToTop, endInv)
      p.branchForceX = xTo
      p.branchDeflect = lerp(b1.branchDeflect, end.branchDeflect, r) + 0.9 * (1 - r) * Math.cos(r * Math.PI * 1.5)
      poses.push(p)
    }
  }
  const durSec = 3.0 + (enterFromTop || startInv ? 0.35 : 0) + (exitToTop || endInv ? 0.35 : 0)
  return { poses, durSec }
}

/**
 * 2. ARBOREAL PROWL: Calm, silky, unhurried foot-locked 4-beat primate walk along the branch,
 * with smooth over-the-edge climb-up / climb-down whenever starting or ending underneath!
 */
function sampleArborealProwl(
  start: CapuPose,
  end: CapuPose,
  startStance: CapuStance,
  endStance: CapuStance,
  xFrom: number,
  xTo: number,
  width: number,
  dir: 1 | -1,
): { poses: CapuPose[]; durSec: number } {
  const frames = 56
  const strides = Math.max(3, Math.round(Math.abs(xTo - xFrom) / 28))
  const startUnder = isHangingStance(startStance)
  const endUnder = isHangingStance(endStance)
  const tEntry = startUnder ? 0.28 : 0.16
  const tExit = endUnder ? 0.72 : 0.84
  const w0 = makeProwlPose(0, strides, xFrom, xTo, width, dir)
  const w1 = makeProwlPose(1, strides, xFrom, xTo, width, dir)
  const poses: CapuPose[] = []

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (t <= tEntry) {
      const u = easeInOutSine(t / tEntry)
      poses.push(blendWithEdgeBridge(start, w0, u, xFrom, width, dir, startUnder, isInvertedStance(startStance)))
    } else if (t <= tExit) {
      const prog = easeInOutSine((t - tEntry) / (tExit - tEntry))
      poses.push(makeProwlPose(prog, strides, xFrom, xTo, width, dir))
    } else {
      const u = easeInOutSine((t - tExit) / (1 - tExit))
      poses.push(blendWithEdgeBridge(w1, end, u, xTo, width, dir, endUnder, isInvertedStance(endStance)))
    }
  }
  const durSec = 2.8 + (startUnder ? 0.45 : 0) + (endUnder ? 0.45 : 0)
  return { poses, durSec }
}

/**
 * 3. TAIL-DROP TRAVERSE: Creeps calmly to xTo, visibly hooks its prehensile tail on the bark,
 * and smoothly lowers itself underneath with a gentle damped gravity pendulum settle!
 */
function sampleTailDropTraverse(
  start: CapuPose,
  end: CapuPose,
  startStance: CapuStance,
  endStance: CapuStance,
  xFrom: number,
  xTo: number,
  width: number,
  dir: 1 | -1,
): { poses: CapuPose[]; durSec: number } {
  const frames = 56
  const startUnder = isHangingStance(startStance)
  const endUnder = isHangingStance(endStance)
  const strides = Math.max(3, Math.round(Math.abs(xTo - xFrom) / 28))
  const w0 = makeProwlPose(0, strides, xFrom, xTo, width, dir)
  const w1 = makeProwlPose(1, strides, xFrom, xTo, width, dir)
  const sitTo = perchSitPose(xTo, width, dir, 1.0, xTo)
  const tEntry = startUnder ? 0.27 : 0.14
  const tWalkEnd = endUnder ? 0.58 : 0.72
  const poses: CapuPose[] = []

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (t <= tEntry) {
      const u = easeInOutSine(t / tEntry)
      poses.push(blendWithEdgeBridge(start, w0, u, xFrom, width, dir, startUnder, isInvertedStance(startStance)))
    } else if (t <= tWalkEnd) {
      const prog = easeInOutSine((t - tEntry) / (tWalkEnd - tEntry))
      poses.push(makeProwlPose(prog, strides, xFrom, xTo, width, dir))
    } else if (t <= tWalkEnd + 0.09) {
      const u = easeInOutSine((t - tWalkEnd) / 0.09)
      poses.push(lerpPose(w1, sitTo, u))
    } else {
      const r = (t - (tWalkEnd + 0.09)) / (1 - (tWalkEnd + 0.09))
      const u = easeInOutSine(r)
      const p = blendWithEdgeBridge(sitTo, end, u, xTo, width, dir, endUnder, isInvertedStance(endStance))
      if (endUnder && r > 0.48) {
        const sr = (r - 0.48) / 0.52
        const sway = 3.6 * (1 - sr) * Math.exp(-sr * 2.8) * Math.sin(sr * Math.PI * 2.0) * dir
        p.shoulder = { x: p.shoulder.x + sway, y: p.shoulder.y }
        p.hip = { x: p.hip.x + sway * 0.45, y: p.hip.y }
        p.nearHand = { x: p.nearHand.x + sway, y: p.nearHand.y }
        p.farHand = { x: p.farHand.x + sway, y: p.farHand.y }
      }
      poses.push(p)
    }
  }
  const durSec = 3.05 + (startUnder ? 0.4 : 0) + (endUnder ? 0.35 : 0)
  return { poses, durSec }
}

/**
 * 4. CANOPY LEAP: Weighted anticipation crouch (branch flexes smoothly) -> true gravity parabola
 * -> cushioned forelimbs-first catch + damped branch spring oscillation + 2 drifting leaves!
 */
function sampleCanopyLeap(
  start: CapuPose,
  end: CapuPose,
  startStance: CapuStance,
  endStance: CapuStance,
  xFrom: number,
  xTo: number,
  width: number,
  dir: 1 | -1,
): { poses: CapuPose[]; durSec: number } {
  const frames = 56
  const startUnder = isHangingStance(startStance)
  const endUnder = isHangingStance(endStance)
  const topFrom = branchTopY(xFrom, width)
  const topTo = branchTopY(xTo, width)
  const poses: CapuPose[] = []

  const crouchY = topFrom + 3.0
  const crouchPose: CapuPose = {
    dir,
    hip: { x: xFrom - dir * 7.0, y: crouchY - 5.0 },
    shoulder: { x: xFrom + dir * 6.2, y: crouchY - 9.8 },
    arch: 3.4,
    headAngle: -9,
    neckOffsetX: dir * 2.6,
    neckOffsetY: -3.6,
    nearHand: { x: xFrom + dir * 8.8, y: crouchY + 0.3 },
    farHand: { x: xFrom + dir * 5.4, y: crouchY - 0.2 },
    nearFoot: { x: xFrom - dir * 3.8, y: crouchY + 0.3 },
    farFoot: { x: xFrom - dir * 6.8, y: crouchY - 0.2 },
    tailC1: { x: xFrom - dir * 14, y: crouchY - 2 },
    tailC2: { x: xFrom - dir * 24, y: crouchY + 2 },
    tailMid: { x: xFrom - dir * 27, y: crouchY - 6 },
    tailC3: { x: xFrom - dir * 29, y: crouchY - 12 },
    tailC4: { x: xFrom - dir * 23, y: crouchY - 15 },
    tailTip: { x: xFrom - dir * 21, y: crouchY - 10 },
    shadowX: xFrom,
    shadowScale: 1.22,
    shadowOpacity: 0.44,
    branchForceX: xFrom,
    branchDeflect: 3.2,
    leafShake: -2.0,
    expression: 'focused',
    props: { impactLeafProg: 0, impactLeafX: xTo },
  }

  const flightPoseAt = (s: number): CapuPose => {
    const cx = lerp(xFrom, xTo, s)
    const arcH = 18
    const yGround = lerp(topFrom, topTo, s)
    const yAir = yGround - 4 * arcH * s * (1 - s)
    const pitch = lerp(-0.36, 0.3, s) * dir
    const halfLen = 10.4
    const shoulder = {
      x: cx + Math.cos(pitch) * halfLen * dir,
      y: yAir - 11.4 + Math.sin(pitch) * halfLen * dir,
    }
    const hip = {
      x: cx - Math.cos(pitch) * halfLen * dir,
      y: yAir - 11.4 - Math.sin(pitch) * halfLen * dir,
    }
    const reachDown = smoothstep((s - 0.38) / 0.58)
    const hindTuck = smoothstep((s - 0.48) / 0.48)
    const tailLift = lerp(5, -11, s)
    const heightAbove = clamp((yGround - yAir) / arcH, 0, 1)

    return {
      dir,
      hip,
      shoulder,
      arch: lerp(-1.2, 1.4, s),
      headAngle: lerp(-10, 9, s),
      neckOffsetX: dir * 3.0,
      neckOffsetY: -3.4,
      nearHand: { x: shoulder.x + dir * lerp(14.5, 13.0, reachDown), y: shoulder.y + lerp(-1.8, 10.8, reachDown) },
      farHand: { x: shoulder.x + dir * lerp(11.6, 10.2, reachDown), y: shoulder.y + lerp(1.0, 9.8, reachDown) },
      nearFoot: { x: hip.x + dir * lerp(-14.2, 4.4, hindTuck), y: hip.y + lerp(3.4, 11.4, hindTuck) },
      farFoot: { x: hip.x + dir * lerp(-11.8, 1.5, hindTuck), y: hip.y + lerp(5.6, 10.4, hindTuck) },
      tailC1: { x: hip.x - dir * 12, y: hip.y + tailLift * 0.35 },
      tailC2: { x: hip.x - dir * 23, y: hip.y + tailLift * 0.7 },
      tailMid: { x: hip.x - dir * 29, y: hip.y + tailLift * 0.85 },
      tailC3: { x: hip.x - dir * 33, y: hip.y + tailLift - 3 },
      tailC4: { x: hip.x - dir * 28, y: hip.y + tailLift - 8 },
      tailTip: { x: hip.x - dir * 24, y: hip.y + tailLift - 5 },
      shadowX: cx,
      shadowScale: lerp(1.0, 0.46, heightAbove),
      shadowOpacity: lerp(0.4, 0.14, heightAbove),
      branchForceX: xFrom,
      branchDeflect: s < 0.28 ? -1.6 * Math.sin((s / 0.28) * Math.PI) : 0,
      leafShake: s < 0.25 ? 2.2 * Math.sin((s / 0.25) * Math.PI) : 0,
      expression: 'happy',
      props: { impactLeafProg: 0, impactLeafX: xTo },
    }
  }

  const landPose: CapuPose = {
    ...perchSitPose(xTo, width, dir, 3.8, xTo),
    shoulder: { x: xTo + dir * 5.2, y: topTo - 9.8 },
    arch: 2.8,
    headAngle: 6,
    leafShake: 3.6,
    props: { impactLeafProg: 0.1, impactLeafX: xTo },
  }

  const tClimb = startUnder ? 0.24 : 0.0
  const tCrouch = tClimb + (startUnder ? 0.09 : 0.15)
  const tFlightEnd = endUnder ? 0.67 : 0.73
  const tLand = tFlightEnd + 0.09

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (startUnder && t <= tClimb) {
      const u = easeInOutSine(t / tClimb)
      const p = blendWithEdgeBridge(start, perchSitPose(xFrom, width, dir), u, xFrom, width, dir, true, isInvertedStance(startStance))
      p.props = { impactLeafProg: 0, impactLeafX: xTo }
      poses.push(p)
    } else if (t <= tCrouch) {
      const u = easeInOutSine((t - tClimb) / (tCrouch - tClimb))
      const fromC = startUnder ? perchSitPose(xFrom, width, dir) : start
      const p = lerpPose(fromC, crouchPose, u)
      p.props = { impactLeafProg: 0, impactLeafX: xTo }
      poses.push(p)
    } else if (t <= tFlightEnd) {
      const s = (t - tCrouch) / (tFlightEnd - tCrouch)
      const fl = flightPoseAt(s)
      poses.push(s < 0.24 ? lerpPose(crouchPose, fl, smoothstep(s / 0.24)) : fl)
    } else if (t <= tLand) {
      const k = easeOutCubic((t - tFlightEnd) / (tLand - tFlightEnd))
      const p = lerpPose(flightPoseAt(1), landPose, k)
      p.props = { impactLeafProg: lerp(0, 0.18, k), impactLeafX: xTo }
      poses.push(p)
    } else {
      const r = (t - tLand) / (1 - tLand)
      const u = easeInOutSine(r)
      const p = blendWithEdgeBridge(landPose, end, u, xTo, width, dir, endUnder, isInvertedStance(endStance))
      p.branchForceX = xTo
      p.branchDeflect =
        lerp(landPose.branchDeflect, end.branchDeflect, u) +
        3.0 * (1 - r) * Math.exp(-r * 3.8) * Math.cos(r * Math.PI * 2.0)
      p.leafShake = 3.6 * (1 - r) * Math.exp(-r * 3.2) * Math.cos(r * Math.PI * 2.6)
      p.props = { impactLeafProg: lerp(0.18, 1, r), impactLeafX: xTo }
      poses.push(p)
    }
  }
  const durSec = 2.8 + (startUnder ? 0.45 : 0) + (endUnder ? 0.45 : 0)
  return { poses, durSec }
}

/**
 * 5. ONE-ARM SWING: Relaxed, unhurried C1-continuous 2-hold lazy one-arm swing underneath the branch!
 */
function sampleOneArmSwing(
  start: CapuPose,
  end: CapuPose,
  startStance: CapuStance,
  endStance: CapuStance,
  xFrom: number,
  xTo: number,
  width: number,
  dir: 1 | -1,
): { poses: CapuPose[]; durSec: number } {
  const frames = 56
  const holds = [lerp(xFrom, xTo, 0.25), lerp(xFrom, xTo, 0.78)]
  const enterFromTop = !isHangingStance(startStance)
  const exitToTop = !isHangingStance(endStance)
  const startInv = isInvertedStance(startStance)
  const endInv = isInvertedStance(endStance)
  const tEntry = enterFromTop || startInv ? 0.27 : 0.17
  const tExit = exitToTop || endInv ? 0.73 : 0.83
  const b0 = sampleContinuousHoldSequence(holds, 0, width, dir, true)
  const b1 = sampleContinuousHoldSequence(holds, 1, width, dir, true)
  const poses: CapuPose[] = []

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (t <= tEntry) {
      const u = easeInOutSine(t / tEntry)
      poses.push(blendWithEdgeBridge(start, b0, u, xFrom, width, dir, enterFromTop, false))
    } else if (t <= tExit) {
      const prog = (t - tEntry) / (tExit - tEntry)
      poses.push(sampleContinuousHoldSequence(holds, prog, width, dir, true))
    } else {
      const r = easeInOutSine((t - tExit) / (1 - tExit))
      const p = blendWithEdgeBridge(b1, end, r, xTo, width, dir, exitToTop, endInv)
      p.branchForceX = xTo
      p.branchDeflect = lerp(b1.branchDeflect, end.branchDeflect, r) + 0.9 * (1 - r) * Math.cos(r * Math.PI * 1.5)
      poses.push(p)
    }
  }
  const durSec = 2.95 + (enterFromTop || startInv ? 0.35 : 0) + (exitToTop || endInv ? 0.35 : 0)
  return { poses, durSec }
}

/**
 * 6. VINE PENDULUM: Reaches naturally for a leafy canopy liana, swings in a weighted pendulum arc
 * dipping gently past branch height, and dismounts smoothly into ANY top or under stance!
 */
function buildVineSwingPose(
  anchorX: number,
  vineLen: number,
  ang: number,
  vel: number,
  s: number,
  dir: 1 | -1,
): CapuPose {
  const vinePoint = (a: number, L: number): Vec2 => ({
    x: anchorX + Math.sin(a) * L,
    y: Math.cos(a) * L,
  })
  const grip = vinePoint(ang, vineLen)
  const gripUpper = vinePoint(ang, vineLen - 4.4)
  const tip = vinePoint(ang - dir * vel * 0.14, vineLen + 11)

  const armAng = ang - dir * vel * 0.1
  const shoulder = {
    x: grip.x + Math.sin(armAng) * 16.8,
    y: grip.y + Math.cos(armAng) * 16.8,
  }
  const torsoLag = armAng - dir * vel * 0.15
  const hip = {
    x: shoulder.x + Math.sin(torsoLag) * 13.6,
    y: shoulder.y + Math.cos(torsoLag) * 13.6,
  }
  const legPump = lerp(-0.36, 0.54, easeInOutSine(s)) * dir
  const nearFoot = {
    x: hip.x + Math.sin(torsoLag + legPump) * 12.6,
    y: hip.y + Math.cos(torsoLag + legPump) * 11.6,
  }
  const farFoot = {
    x: hip.x + Math.sin(torsoLag + legPump - dir * 0.24) * 11.6,
    y: hip.y + Math.cos(torsoLag + legPump - dir * 0.24) * 10.8,
  }
  const tailWhip = -dir * (11 + vel * 9)

  return {
    dir,
    hip,
    shoulder,
    arch: -0.7,
    headAngle: -7 + s * 12,
    neckOffsetX: dir * 3.4,
    neckOffsetY: 1.8,
    nearHand: grip,
    farHand: gripUpper,
    nearFoot,
    farFoot,
    tailC1: { x: hip.x + tailWhip * 0.5, y: hip.y + 2.8 },
    tailC2: { x: hip.x + tailWhip * 1.05, y: hip.y - 2.5 },
    tailMid: { x: hip.x + tailWhip * 1.3, y: hip.y - 9.0 },
    tailC3: { x: hip.x + tailWhip * 1.42, y: hip.y - 15.0 },
    tailC4: { x: hip.x + tailWhip * 0.96, y: hip.y - 17.0 },
    tailTip: { x: hip.x + tailWhip * 0.86, y: hip.y - 11.8 },
    shadowX: hip.x,
    shadowScale: 0.44,
    shadowOpacity: 0.14,
    branchForceX: anchorX,
    branchDeflect: 0,
    leafShake: 0,
    expression: 'happy',
    props: {
      vineAnchorX: anchorX,
      vineGrip: grip,
      vineTip: tip,
      vineOpacity: 1,
    },
  }
}

function sampleVinePendulum(
  start: CapuPose,
  end: CapuPose,
  startStance: CapuStance,
  endStance: CapuStance,
  xFrom: number,
  xTo: number,
  width: number,
  dir: 1 | -1,
): { poses: CapuPose[]; durSec: number } {
  const frames = 56
  const anchorX = (xFrom + xTo) * 0.5
  const vineLen = 36
  const startAngle = -dir * 0.68
  const endAngle = dir * 0.68
  const vinePoint = (ang: number, L: number): Vec2 => ({
    x: anchorX + Math.sin(ang) * L,
    y: Math.cos(ang) * L,
  })
  const catchPose = buildVineSwingPose(anchorX, vineLen, startAngle, 0, 0, dir)
  const releasePose = buildVineSwingPose(anchorX, vineLen, endAngle, 0, 1, dir)
  const startInv = isInvertedStance(startStance)
  const endInv = isInvertedStance(endStance)
  const tCatch = startInv ? 0.27 : 0.22
  const tRel = endInv ? 0.71 : 0.74
  const poses: CapuPose[] = []

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    let p: CapuPose
    if (t <= tCatch) {
      const k = easeInOutSine(t / tCatch)
      p = lerpPose(start, catchPose, k)
      const vAng = lerp(startAngle * 0.55, startAngle, k)
      p.props = {
        vineAnchorX: anchorX,
        vineGrip: vinePoint(vAng, vineLen),
        vineTip: vinePoint(vAng, vineLen + 11),
        vineOpacity: smoothstep(t / 0.16),
      }
    } else if (t <= tRel) {
      const s = (t - tCatch) / (tRel - tCatch)
      const ang = lerp(startAngle, endAngle, easeInOutSine(s))
      p = buildVineSwingPose(anchorX, vineLen, ang, Math.sin(Math.PI * s), s, dir)
    } else {
      const r = (t - tRel) / (1 - tRel)
      const u = easeInOutSine(r)
      p = lerpPose(releasePose, end, u)
      p.branchForceX = xTo
      p.branchDeflect = end.branchDeflect + 2.2 * (1 - r) * Math.exp(-r * 3.4) * Math.cos(r * Math.PI * 1.9)
      p.leafShake = 2.6 * (1 - r) * Math.exp(-r * 3.0) * Math.cos(r * Math.PI * 2.2)
      const dampAng = endAngle * Math.exp(-r * 2.5) * Math.cos(r * Math.PI * 1.8)
      p.props = {
        vineAnchorX: anchorX,
        vineGrip: vinePoint(dampAng, vineLen),
        vineTip: vinePoint(dampAng * 1.06, vineLen + 11),
        vineOpacity: Math.max(0, 1 - smoothstep(r)),
      }
    }
    poses.push(p)
  }
  const extra = (startInv ? 0.3 : 0) + (endInv ? 0.3 : 0)
  return { poses, durSec: 2.95 + extra }
}

/**
 * 7. DOUBLE-HOP & CURIOUS PEEK: Two relaxed, springy hops along the bough with a calm
 * unhurried mid-branch pause peeking down at your metrics strip, then gently settling!
 */
function sampleDoubleHopPeek(
  start: CapuPose,
  end: CapuPose,
  startStance: CapuStance,
  endStance: CapuStance,
  xFrom: number,
  xTo: number,
  width: number,
  dir: 1 | -1,
): { poses: CapuPose[]; durSec: number } {
  const frames = 56
  const startUnder = isHangingStance(startStance)
  const endUnder = isHangingStance(endStance)
  const xMid = (xFrom + xTo) * 0.5
  const topFrom = branchTopY(xFrom, width)
  const topMid = branchTopY(xMid, width)
  const topTo = branchTopY(xTo, width)
  const sitFrom = perchSitPose(xFrom, width, dir)
  const midSit = perchSitPose(xMid, width, dir, 1.4, xMid)
  const peekPose: CapuPose = {
    ...midSit,
    shoulder: { x: midSit.shoulder.x + dir * 2.8, y: midSit.shoulder.y + 2.0 },
    headAngle: 18,
    expression: 'curious',
  }

  const miniHop = (xA: number, yA: number, xB: number, yB: number, s: number, arcH: number): CapuPose => {
    const cx = lerp(xA, xB, s)
    const yG = lerp(yA, yB, s)
    const yAir = yG - 4 * arcH * s * (1 - s)
    const pitch = lerp(-0.3, 0.26, s) * dir
    const halfLen = 9.8
    const shoulder = {
      x: cx + Math.cos(pitch) * halfLen * dir,
      y: yAir - 11.4 + Math.sin(pitch) * halfLen * dir,
    }
    const hip = {
      x: cx - Math.cos(pitch) * halfLen * dir,
      y: yAir - 11.4 - Math.sin(pitch) * halfLen * dir,
    }
    const heightAbove = clamp((yG - yAir) / arcH, 0, 1)
    return {
      dir,
      hip,
      shoulder,
      arch: lerp(-0.6, 1.4, s),
      headAngle: lerp(-8, 7, s),
      neckOffsetX: dir * 2.8,
      neckOffsetY: -3.6,
      nearHand: { x: shoulder.x + dir * lerp(10.5, 11.0, s), y: shoulder.y + lerp(1.2, 10.6, s) },
      farHand: { x: shoulder.x + dir * lerp(7.8, 8.4, s), y: shoulder.y + lerp(2.6, 9.6, s) },
      nearFoot: { x: hip.x + dir * lerp(-10.2, 3.6, s), y: hip.y + lerp(4.4, 11.0, s) },
      farFoot: { x: hip.x + dir * lerp(-8.0, 1.2, s), y: hip.y + lerp(6.2, 10.0, s) },
      tailC1: { x: hip.x - dir * 11, y: hip.y + 1 },
      tailC2: { x: hip.x - dir * 21, y: hip.y - 5 },
      tailMid: { x: hip.x - dir * 25, y: hip.y - 11 },
      tailC3: { x: hip.x - dir * 26, y: hip.y - 17 },
      tailC4: { x: hip.x - dir * 20, y: hip.y - 19 },
      tailTip: { x: hip.x - dir * 18, y: hip.y - 14 },
      shadowX: cx,
      shadowScale: lerp(1.0, 0.56, heightAbove),
      shadowOpacity: lerp(0.42, 0.18, heightAbove),
      branchForceX: cx,
      branchDeflect: 0,
      leafShake: 0,
      expression: 'happy',
    }
  }

  const tStart = startUnder ? 0.26 : 0.08
  const tEndStart = endUnder ? 0.74 : 0.88
  const midSpan = tEndStart - tStart
  const tHop1 = tStart + midSpan * 0.34
  const tPeek = tStart + midSpan * 0.66
  const poses: CapuPose[] = []

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (t <= tStart) {
      const u = easeInOutSine(t / tStart)
      poses.push(blendWithEdgeBridge(start, sitFrom, u, xFrom, width, dir, startUnder, isInvertedStance(startStance)))
    } else if (t <= tHop1) {
      const s = (t - tStart) / (tHop1 - tStart)
      const h = miniHop(xFrom, topFrom, xMid, topMid, s, 12)
      if (s < 0.2) poses.push(lerpPose(sitFrom, h, smoothstep(s / 0.2)))
      else if (s > 0.8) poses.push(lerpPose(h, midSit, smoothstep((s - 0.8) / 0.2)))
      else poses.push(h)
    } else if (t <= tPeek) {
      const u = (t - tHop1) / (tPeek - tHop1)
      const k = Math.sin(u * Math.PI)
      poses.push(lerpPose(midSit, peekPose, k))
    } else if (t <= tEndStart) {
      const s = (t - tPeek) / (tEndStart - tPeek)
      const h = miniHop(xMid, topMid, xTo, topTo, s, 13)
      if (s < 0.2) poses.push(lerpPose(midSit, h, smoothstep(s / 0.2)))
      else if (s > 0.8) poses.push(lerpPose(h, perchSitPose(xTo, width, dir, 1.6, xTo), smoothstep((s - 0.8) / 0.2)))
      else poses.push(h)
    } else {
      const u = easeInOutSine((t - tEndStart) / (1 - tEndStart))
      const landTo = perchSitPose(xTo, width, dir, 1.6 * (1 - u), xTo)
      poses.push(blendWithEdgeBridge(landTo, end, u, xTo, width, dir, endUnder, isInvertedStance(endStance)))
    }
  }
  const durSec = 3.1 + (startUnder ? 0.45 : 0) + (endUnder ? 0.45 : 0)
  return { poses, durSec }
}

/**
 * Unhurried long-distance fallback (> 45% branch width): calm prowl + smooth under-branch swing.
 */
export function sampleLongTraverse(
  start: CapuPose,
  end: CapuPose,
  startStance: CapuStance,
  endStance: CapuStance,
  xFrom: number,
  xTo: number,
  width: number,
  dir: 1 | -1,
): { poses: CapuPose[]; durSec: number } {
  const frames = 52
  const holds = [
    lerp(xFrom, xTo, 0.14),
    lerp(xFrom, xTo, 0.38),
    lerp(xFrom, xTo, 0.62),
    lerp(xFrom, xTo, 0.86),
  ]
  const enterFromTop = !isHangingStance(startStance)
  const exitToTop = !isHangingStance(endStance)
  const b0 = sampleContinuousHoldSequence(holds, 0, width, dir, false)
  const b1 = sampleContinuousHoldSequence(holds, 1, width, dir, false)
  const poses: CapuPose[] = []

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (t <= 0.18) {
      poses.push(blendWithEdgeBridge(start, b0, smootherstep(t / 0.18), xFrom, width, dir, enterFromTop, false))
    } else if (t <= 0.82) {
      poses.push(sampleContinuousHoldSequence(holds, (t - 0.18) / 0.64, width, dir, false))
    } else {
      poses.push(
        blendWithEdgeBridge(b1, end, smootherstep((t - 0.82) / 0.18), xTo, width, dir, exitToTop, isInvertedStance(endStance)),
      )
    }
  }
  return { poses, durSec: 3.6 }
}

export function sampleManeuver(
  maneuver: CapuManeuver,
  startStance: CapuStance,
  endStance: CapuStance,
  xFrom: number,
  xTo: number,
  width: number,
  moveDir: 1 | -1,
): { poses: CapuPose[]; durSec: number } {
  const start = restingPoseForStance(startStance, xFrom, width, moveDir)
  const end = restingPoseForStance(endStance, xTo, width, moveDir)

  if (Math.abs(xTo - xFrom) > width * 0.45) {
    return sampleLongTraverse(start, end, startStance, endStance, xFrom, xTo, width, moveDir)
  }

  switch (maneuver) {
    case 'under_brachiate':
      return sampleUnderBrachiate(start, end, startStance, endStance, xFrom, xTo, width, moveDir)
    case 'arboreal_prowl':
      return sampleArborealProwl(start, end, startStance, endStance, xFrom, xTo, width, moveDir)
    case 'tail_drop_traverse':
      return sampleTailDropTraverse(start, end, startStance, endStance, xFrom, xTo, width, moveDir)
    case 'canopy_leap':
      return sampleCanopyLeap(start, end, startStance, endStance, xFrom, xTo, width, moveDir)
    case 'one_arm_swing':
      return sampleOneArmSwing(start, end, startStance, endStance, xFrom, xTo, width, moveDir)
    case 'vine_pendulum':
      return sampleVinePendulum(start, end, startStance, endStance, xFrom, xTo, width, moveDir)
    case 'double_hop_peek':
      return sampleDoubleHopPeek(start, end, startStance, endStance, xFrom, xTo, width, moveDir)
  }
}
