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
 * Continuous C-infinity brisk arboreal strut/scurry pose for short half-branch segments (8-16 frames),
 * avoiding step-discontinuous foot lock swings so paws move smoothly (<= 14px/frame) at every speed.
 */
function makeBriskStrutPose(
  prog: number,
  cycles: number,
  xFrom: number,
  xTo: number,
  width: number,
  dir: 1 | -1,
  expression: 'worried' | 'cool',
): CapuPose {
  const cx = lerp(xFrom, xTo, prog)
  const topY = branchTopY(cx, width)
  const cycle = prog * cycles * Math.PI * 2
  const env = Math.sin(Math.PI * clamp(prog, 0, 1))
  const bob = -1.2 * Math.abs(Math.sin(cycle)) * env
  const hip = { x: cx - dir * 8.6, y: topY - 12.6 + bob * 0.6 }
  const shoulder = { x: cx + dir * 7.4, y: topY - 13.8 + bob }
  const sw = Math.sin(cycle) * 5.0 * env
  const nLift = Math.max(0, Math.cos(cycle)) * 4.4 * env
  const fLift = Math.max(0, -Math.cos(cycle)) * 4.4 * env
  const nhx = shoulder.x + dir * 2.2 + sw * dir
  const fhx = shoulder.x + dir * 0.8 - sw * dir
  const nfx = hip.x + dir * 1.4 - sw * dir
  const ffx = hip.x - dir * 0.8 + sw * dir
  const tailWave = Math.sin(cycle) * 3.0 * env
  return {
    dir,
    hip,
    shoulder,
    arch: 1.0 + Math.sin(cycle) * 0.7 * env,
    headAngle: (expression === 'worried' ? -4 : 1.5) + Math.sin(cycle) * 2.0 * env,
    neckOffsetX: dir * 2.8,
    neckOffsetY: -3.5,
    nearHand: { x: nhx, y: branchTopY(nhx, width) + 0.4 - nLift },
    farHand: { x: fhx, y: branchTopY(fhx, width) + 0.2 - fLift },
    nearFoot: { x: nfx, y: branchTopY(nfx, width) + 0.4 - fLift * 0.85 },
    farFoot: { x: ffx, y: branchTopY(ffx, width) + 0.2 - nLift * 0.85 },
    tailC1: { x: hip.x - dir * 11, y: Math.max(7, hip.y - 1 + tailWave * 0.3) },
    tailC2: { x: hip.x - dir * 20, y: Math.max(7, hip.y - 6 - tailWave * 0.4) },
    tailMid: { x: hip.x - dir * 25, y: Math.max(7, hip.y - 11 + tailWave * 0.35) },
    tailC3: { x: hip.x - dir * 27, y: Math.max(6.5, hip.y - 16 + tailWave * 0.5) },
    tailC4: { x: hip.x - dir * 21, y: Math.max(6.5, hip.y - 18 + tailWave * 0.35) },
    tailTip: { x: hip.x - dir * 19, y: Math.max(7.5, hip.y - 14 + tailWave * 0.25) },
    shadowX: cx,
    shadowScale: 1.08,
    shadowOpacity: 0.38,
    branchForceX: cx,
    branchDeflect: 1.0,
    leafShake: Math.sin(prog * Math.PI * 2.0) * 1.1,
    expression,
  }
}

/**
 * BAD-1: PANIC HOP SCURRY ("jump-jimp!"): Three rapid, springy startled hops along the branch
 * with raised alarmed paws, glancing nervously, and the branch trembling under each touchdown!
 */
function samplePanicHopScurry(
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
  const sitFrom = perchSitPose(xFrom, width, dir, 0.8, xFrom)
  const sitTo = perchSitPose(xTo, width, dir, 1.2, xTo)
  const tStart = startUnder ? 0.25 : 0.08
  const tEnd = endUnder ? 0.74 : 0.90
  const hops = 3
  const poses: CapuPose[] = []

  const scaredHopPose = (prog: number): CapuPose => {
    const u = prog * hops
    const hopIdx = Math.min(hops - 1, Math.floor(u))
    const s = clamp(u - hopIdx, 0, 1)
    const xA = lerp(xFrom, xTo, hopIdx / hops)
    const xB = lerp(xFrom, xTo, (hopIdx + 1) / hops)
    const cx = lerp(xA, xB, easeInOutSine(s))
    const yG = branchTopY(cx, width)
    const arcH = hopIdx === 1 ? 6.5 : 5.5
    const lift = 4 * arcH * s * (1 - s)
    const yAir = yG - lift
    const alarm = Math.sin(Math.PI * s)
    const hip = { x: cx - dir * 6.4, y: Math.max(30, yAir - 5.2 - alarm * 1.0) }
    const shoulder = { x: cx + dir * 2.6, y: Math.max(22.5, yAir - 14.5 - alarm * 1.0) }
    // Alarmed jump-jimp: both paws lift up nervously at hop apex (staying cleanly inside 112px height)!
    const nearHand = {
      x: shoulder.x + dir * lerp(6.6, 10.2, alarm),
      y: Math.max(8, lerp(yG + 0.4, shoulder.y - 3.0, alarm)),
    }
    const farHand = {
      x: shoulder.x + dir * lerp(3.4, 7.8, alarm),
      y: Math.max(8, lerp(yG - 0.1, shoulder.y - 4.4, alarm)),
    }
    const footLift = alarm * 6.8
    const nearFoot = { x: cx - dir * 0.4, y: yAir + 0.4 - footLift * 0.4 }
    const farFoot = { x: cx - dir * 4.2, y: yAir - 0.2 - footLift * 0.5 }
    // Tail curls up briskly in startled puff (strictly >= 6.5px so stroke never touches y=0!)
    const tailUp = 13 + alarm * 5
    const impact = s < 0.16 ? (1 - s / 0.16) * 2.0 : s > 0.84 ? ((s - 0.84) / 0.16) * 2.0 : 0
    return {
      dir,
      hip,
      shoulder,
      arch: 2.4 + alarm * 1.2,
      headAngle: -8 - alarm * (hopIdx === 1 ? 5 : 10),
      neckOffsetX: dir * 2.4,
      neckOffsetY: -4.0,
      nearHand,
      farHand,
      nearFoot,
      farFoot,
      tailC1: { x: hip.x - dir * 8, y: Math.max(7, hip.y - 3) },
      tailC2: { x: hip.x - dir * 15, y: Math.max(7, hip.y - tailUp * 0.65) },
      tailMid: { x: hip.x - dir * 18, y: Math.max(7, hip.y - tailUp) },
      tailC3: { x: hip.x - dir * 19, y: Math.max(6.5, hip.y - tailUp - 5) },
      tailC4: { x: hip.x - dir * 12, y: Math.max(6.5, hip.y - tailUp - 6) },
      tailTip: { x: hip.x - dir * 10, y: Math.max(7.5, hip.y - tailUp - 2) },
      shadowX: cx,
      shadowScale: lerp(1.05, 0.56, clamp(lift / arcH, 0, 1)),
      shadowOpacity: lerp(0.42, 0.18, clamp(lift / arcH, 0, 1)),
      branchForceX: cx,
      branchDeflect: impact,
      leafShake: Math.sin(prog * Math.PI * hops) * 2.2,
      expression: 'worried',
    }
  }

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (i === 0) {
      poses.push({ ...start, expression: 'worried' })
      continue
    }
    if (i === frames) {
      poses.push({ ...end, expression: 'worried' })
      continue
    }
    if (t <= tStart) {
      const u = easeInOutSine(t / tStart)
      poses.push(blendWithEdgeBridge(start, sitFrom, u, xFrom, width, dir, startUnder, isInvertedStance(startStance)))
    } else if (t <= tEnd) {
      const prog = (t - tStart) / (tEnd - tStart)
      const hp = scaredHopPose(prog)
      if (prog < 0.08) poses.push(lerpPose(sitFrom, hp, smoothstep(prog / 0.08)))
      else if (prog > 0.92) poses.push(lerpPose(hp, sitTo, smoothstep((prog - 0.92) / 0.08)))
      else poses.push(hp)
    } else {
      const u = easeInOutSine((t - tEnd) / (1 - tEnd))
      const p = blendWithEdgeBridge(sitTo, end, u, xTo, width, dir, endUnder, isInvertedStance(endStance))
      p.expression = 'worried'
      poses.push(p)
    }
  }
  return { poses, durSec: 2.55 + (startUnder ? 0.35 : 0) + (endUnder ? 0.35 : 0) }
}

/**
 * BAD-2: BRANCH SLIP SAVE ("whoa almost fell!"): Hurries across, slips briefly into a startled
 * two-hand dangle underneath with scrambling feet, pulls itself back up safely, and settles worried!
 */
function sampleBranchSlipSave(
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
  const xMid = lerp(xFrom, xTo, 0.72)
  const topMid = branchTopY(xMid, width, xMid, 2.8)
  const botMid = branchBottomY(xMid, width, xMid, 2.8)
  const sitFrom = perchSitPose(xFrom, width, dir)
  const wMid = makeBriskStrutPose(1, 2, xFrom, xMid, width, dir, 'worried')

  const slipPoseAt = (u: number): CapuPose => {
    const scramble = Math.sin(u * Math.PI * 5.0)
    const env = Math.sin(u * Math.PI)
    const g1 = { x: xMid + dir * 7.8, y: topMid + 1.0 }
    const g2 = { x: xMid - dir * 7.4, y: topMid + 1.0 }
    const shoulder = { x: xMid + dir * 0.2 + scramble * 1.4, y: botMid + 12.2 + env * 2.4 }
    const hip = { x: xMid - dir * 3.4 - scramble * 2.2, y: botMid + 25.8 + env * 2.0 }
    return {
      dir,
      hip,
      shoulder,
      arch: 1.8,
      headAngle: -16 + scramble * 6,
      neckOffsetX: dir * 2.4,
      neckOffsetY: -3.2,
      nearHand: g1,
      farHand: g2,
      nearFoot: { x: hip.x + dir * (4.2 + scramble * 6.4), y: hip.y + 11.4 - Math.abs(scramble) * 3.5 },
      farFoot: { x: hip.x + dir * (-2.6 - scramble * 6.2), y: hip.y + 12.4 - Math.abs(scramble) * 2.8 },
      tailC1: { x: hip.x - dir * 9, y: hip.y + 2 },
      tailC2: { x: hip.x - dir * 18, y: hip.y - 4 + scramble * 4 },
      tailMid: { x: hip.x - dir * 22, y: hip.y - 12 - scramble * 3 },
      tailC3: { x: hip.x - dir * 21, y: hip.y - 20 },
      tailC4: { x: hip.x - dir * 14, y: hip.y - 21 },
      tailTip: { x: hip.x - dir * 12, y: hip.y - 15 },
      handGripTop: { x: g1.x, y: topMid + 0.5, opacity: 1 },
      handGripTop2: { x: g2.x, y: topMid + 0.5, opacity: 1 },
      shadowX: xMid,
      shadowScale: 0.48,
      shadowOpacity: 0.16,
      branchForceX: xMid,
      branchDeflect: 2.6 + env * 1.1,
      leafShake: scramble * 2.6,
      expression: 'worried',
    }
  }

  const tClimb = startUnder ? 0.24 : 0.08
  const tWalk1 = tClimb + 0.22
  const tSlipEnd = isInvertedStance(endStance) ? 0.70 : 0.77
  const poses: CapuPose[] = []

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (i === 0) {
      poses.push({ ...start, expression: 'worried' })
      continue
    }
    if (i === frames) {
      poses.push({ ...end, expression: 'worried' })
      continue
    }
    if (t <= tClimb) {
      const u = easeInOutSine(t / tClimb)
      poses.push(blendWithEdgeBridge(start, sitFrom, u, xFrom, width, dir, startUnder, isInvertedStance(startStance)))
    } else if (t <= tWalk1) {
      const u = easeInOutSine((t - tClimb) / (tWalk1 - tClimb))
      const p = makeBriskStrutPose(u, 2, xFrom, xMid, width, dir, 'worried')
      poses.push(u < 0.24 ? lerpPose(sitFrom, p, smoothstep(u / 0.24)) : p)
    } else if (t <= tSlipEnd) {
      const u = (t - tWalk1) / (tSlipEnd - tWalk1)
      const sp = slipPoseAt(u)
      if (u < 0.48) {
        poses.push(blendWithEdgeBridge(wMid, sp, easeInOutSine(u / 0.48), xMid, width, dir, true, false))
      } else {
        poses.push(sp)
      }
    } else {
      const u = easeInOutSine((t - tSlipEnd) / (1 - tSlipEnd))
      const p = blendWithEdgeBridge(slipPoseAt(1), end, u, xTo, width, dir, !endUnder, isInvertedStance(endStance))
      p.expression = 'worried'
      poses.push(p)
    }
  }
  return { poses, durSec: 3.0 + (startUnder ? 0.35 : 0) + (endUnder ? 0.25 : 0) }
}

/**
 * BAD-3: NERVOUS PACE & FACEPALM ("oh no what did we ship!"): Hurries to mid-branch, brings BOTH
 * paws up to its cheeks in a distressed primate worry clutch while shaking head, then scurries on!
 */
function sampleNervousPaceFacepalm(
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
  const xMid = lerp(xFrom, xTo, 0.5)
  const sitFrom = perchSitPose(xFrom, width, dir)
  const midSit = perchSitPose(xMid, width, dir, 1.0, xMid)
  const sitTo = perchSitPose(xTo, width, dir, 0.8, xTo)

  const facepalmAt = (u: number): CapuPose => {
    const hold = Math.sin(u * Math.PI)
    const shake = Math.sin(u * Math.PI * 5) * 9.5 * hold
    const shiver = Math.sin(u * Math.PI * 7) * 1.1 * hold
    const headX = midSit.shoulder.x + midSit.neckOffsetX
    const headY = midSit.shoulder.y + midSit.neckOffsetY
    return {
      ...midSit,
      shoulder: { x: midSit.shoulder.x - dir * 1.2 * hold + shiver, y: midSit.shoulder.y - 1.4 * hold },
      arch: lerp(midSit.arch, 3.0, hold),
      headAngle: lerp(midSit.headAngle, 6, hold) + shake,
      nearHand: { x: lerp(midSit.nearHand.x, headX + dir * 2.8, hold), y: lerp(midSit.nearHand.y, headY + 1.4, hold) },
      farHand: { x: lerp(midSit.farHand.x, headX + dir * 5.8, hold), y: lerp(midSit.farHand.y, headY - 0.6, hold) },
      branchDeflect: midSit.branchDeflect + Math.abs(shiver) * 0.6,
      leafShake: shake * 0.14,
      expression: 'worried',
    }
  }

  const tStart = startUnder ? 0.22 : 0.08
  const tMidArr = tStart + 0.20
  const tPalmEnd = endUnder ? 0.64 : 0.68
  const tToArr = endUnder ? 0.78 : 0.90
  const poses: CapuPose[] = []

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (i === 0) {
      poses.push({ ...start, expression: 'worried' })
      continue
    }
    if (i === frames) {
      poses.push({ ...end, expression: 'worried' })
      continue
    }
    if (t <= tStart) {
      const u = easeInOutSine(t / tStart)
      poses.push(blendWithEdgeBridge(start, sitFrom, u, xFrom, width, dir, startUnder, isInvertedStance(startStance)))
    } else if (t <= tMidArr) {
      const u = easeInOutSine((t - tStart) / (tMidArr - tStart))
      const p = makeBriskStrutPose(u, 1.5, xFrom, xMid, width, dir, 'worried')
      if (u < 0.24) poses.push(lerpPose(sitFrom, p, smoothstep(u / 0.24)))
      else if (u > 0.76) poses.push(lerpPose(p, midSit, smoothstep((u - 0.76) / 0.24)))
      else poses.push(p)
    } else if (t <= tPalmEnd) {
      const u = (t - tMidArr) / (tPalmEnd - tMidArr)
      poses.push(facepalmAt(u))
    } else if (t <= tToArr) {
      const u = easeInOutSine((t - tPalmEnd) / (tToArr - tPalmEnd))
      const p = makeBriskStrutPose(u, 1.5, xMid, xTo, width, dir, 'worried')
      if (u < 0.24) poses.push(lerpPose(midSit, p, smoothstep(u / 0.24)))
      else if (u > 0.76) poses.push(lerpPose(p, sitTo, smoothstep((u - 0.76) / 0.24)))
      else poses.push(p)
    } else {
      const u = easeInOutSine((t - tToArr) / (1 - tToArr))
      const p = blendWithEdgeBridge(sitTo, end, u, xTo, width, dir, endUnder, isInvertedStance(endStance))
      p.expression = 'worried'
      poses.push(p)
    }
  }
  return { poses, durSec: 2.95 + (startUnder ? 0.35 : 0) + (endUnder ? 0.35 : 0) }
}

/**
 * BAD-4: FRANTIC FIRE DASH: High startled jump-jimp vault over a flare on the branch, cushioned
 * landing with branch bounce, then anxious paw-fanning wave before settling worried!
 */
function sampleFranticFireDash(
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
  const sitFrom = perchSitPose(xFrom, width, dir)
  const sitTo = perchSitPose(xTo, width, dir, 1.8, xTo)

  const jumpAt = (s: number): CapuPose => {
    const cx = lerp(xFrom, xTo, easeInOutSine(s))
    const yG = lerp(topFrom, topTo, s)
    const arcH = 9.5
    const lift = 4 * arcH * s * (1 - s)
    const yAir = yG - lift
    const alarm = Math.sin(Math.PI * s)
    const hip = { x: cx - dir * 7.8, y: Math.max(29, yAir - 8.6) }
    const shoulder = { x: cx + dir * 7.0, y: Math.max(22.5, yAir - 12.2) }
    return {
      dir,
      hip,
      shoulder,
      arch: 1.4 - alarm * 1.8,
      headAngle: -10 + s * 15,
      neckOffsetX: dir * 2.8,
      neckOffsetY: -3.6,
      nearHand: { x: shoulder.x + dir * (10 + alarm * 4), y: Math.max(8, shoulder.y - alarm * 4.2 + (1 - alarm) * 9) },
      farHand: { x: shoulder.x + dir * (7 + alarm * 3), y: Math.max(8, shoulder.y - alarm * 5.2 + (1 - alarm) * 8) },
      nearFoot: { x: hip.x + dir * lerp(-11, 4, s), y: hip.y + lerp(5, 11, s) },
      farFoot: { x: hip.x + dir * lerp(-8, 1, s), y: hip.y + lerp(7, 10, s) },
      tailC1: { x: hip.x - dir * 11, y: Math.max(7, hip.y - 2) },
      tailC2: { x: hip.x - dir * 22, y: Math.max(7, hip.y - 7) },
      tailMid: { x: hip.x - dir * 28, y: Math.max(7, hip.y - 11) },
      tailC3: { x: hip.x - dir * 31, y: Math.max(6.5, hip.y - 14) },
      tailC4: { x: hip.x - dir * 25, y: Math.max(6.5, hip.y - 16) },
      tailTip: { x: hip.x - dir * 21, y: Math.max(7.5, hip.y - 12) },
      shadowX: cx,
      shadowScale: lerp(1.0, 0.48, clamp(lift / arcH, 0, 1)),
      shadowOpacity: lerp(0.4, 0.14, clamp(lift / arcH, 0, 1)),
      branchForceX: cx,
      branchDeflect: s < 0.2 ? 2.2 * Math.sin((s / 0.2) * Math.PI) : 0,
      leafShake: alarm * 2.4 * dir,
      expression: 'worried',
      props: { impactLeafProg: 0, impactLeafX: xTo },
    }
  }

  const tStart = startUnder ? 0.22 : 0.10
  const tLand = endUnder ? 0.56 : 0.62
  const tFanEnd = endUnder ? 0.76 : 0.88
  const poses: CapuPose[] = []

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (i === 0) {
      poses.push({ ...start, expression: 'worried', props: { impactLeafProg: 0, impactLeafX: xTo } })
      continue
    }
    if (i === frames) {
      poses.push({ ...end, expression: 'worried', props: { impactLeafProg: 1, impactLeafX: xTo } })
      continue
    }
    if (t <= tStart) {
      const u = easeInOutSine(t / tStart)
      const p = blendWithEdgeBridge(start, sitFrom, u, xFrom, width, dir, startUnder, isInvertedStance(startStance))
      p.props = { impactLeafProg: 0, impactLeafX: xTo }
      poses.push(p)
    } else if (t <= tLand) {
      const s = (t - tStart) / (tLand - tStart)
      const jp = jumpAt(s)
      if (s < 0.16) poses.push(lerpPose(sitFrom, jp, smoothstep(s / 0.16)))
      else if (s > 0.84) poses.push(lerpPose(jp, sitTo, smoothstep((s - 0.84) / 0.16)))
      else poses.push(jp)
    } else if (t <= tFanEnd) {
      const u = (t - tLand) / (tFanEnd - tLand)
      const fanEnv = Math.sin(u * Math.PI)
      const wave = Math.sin(u * Math.PI * 5.0) * 6.0 * fanEnv
      const p: CapuPose = {
        ...sitTo,
        nearHand: {
          x: lerp(sitTo.nearHand.x, sitTo.shoulder.x + dir * 9.5, fanEnv) + dir * wave * 0.4,
          y: lerp(sitTo.nearHand.y, sitTo.shoulder.y - 3.0, fanEnv) + wave * 0.7,
        },
        headAngle: lerp(sitTo.headAngle, -8, fanEnv) + wave * 0.9,
        branchDeflect: sitTo.branchDeflect + 1.2 * fanEnv * Math.cos(u * Math.PI * 2.0),
        leafShake: 2.4 * fanEnv * Math.cos(u * Math.PI * 2.4),
        expression: 'worried',
        props: { impactLeafProg: clamp(u * 0.85, 0, 1), impactLeafX: xTo },
      }
      poses.push(p)
    } else {
      const u = easeInOutSine((t - tFanEnd) / (1 - tFanEnd))
      const p = blendWithEdgeBridge(sitTo, end, u, xTo, width, dir, endUnder, isInvertedStance(endStance))
      p.expression = 'worried'
      p.props = { impactLeafProg: lerp(0.85, 1, u), impactLeafX: xTo }
      poses.push(p)
    }
  }
  return { poses, durSec: 2.75 + (startUnder ? 0.35 : 0) + (endUnder ? 0.35 : 0) }
}

/**
 * GOOD-1: VICTORY VINE VAULT ("Tarzan trapeze + fist-pump!"): Soaring one-handed canopy liana
 * swing with the free arm thrown high in a triumphant fist-pump, sticking a cool superhero landing!
 */
function sampleVictoryVineVault(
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
  const vineLen = 34
  const startAngle = -dir * 0.72
  const endAngle = dir * 0.72
  const vinePoint = (ang: number, L: number): Vec2 => ({
    x: anchorX + Math.sin(ang) * L,
    y: Math.cos(ang) * L,
  })

  const buildHeroVine = (ang: number, vel: number, s: number): CapuPose => {
    const base = buildVineSwingPose(anchorX, vineLen, ang, vel, s, dir)
    // Free arm throws up in an effortless mid-air victory fist-pump (kept cleanly inside 112px frame)!
    const pump = Math.sin(Math.PI * s)
    base.farHand = {
      x: base.shoulder.x + dir * lerp(4.0, 12.5, pump),
      y: Math.max(8, base.shoulder.y - lerp(2.0, 12.0, pump)),
    }
    base.headAngle = -10 + s * 10
    base.expression = 'cool'
    return base
  }

  const catchPose = buildHeroVine(startAngle, 0, 0)
  const releasePose = buildHeroVine(endAngle, 0, 1)
  const startInv = isInvertedStance(startStance)
  const endInv = isInvertedStance(endStance)
  const tCatch = startInv ? 0.25 : 0.20
  const tRel = endInv ? 0.68 : 0.72
  const poses: CapuPose[] = []

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (i === 0) {
      poses.push({
        ...start,
        expression: 'cool',
        props: {
          vineAnchorX: anchorX,
          vineGrip: vinePoint(startAngle * 0.5, vineLen),
          vineTip: vinePoint(startAngle * 0.5, vineLen + 11),
          vineOpacity: 0,
          impactLeafProg: 0,
          impactLeafX: xTo,
        },
      })
      continue
    }
    if (i === frames) {
      poses.push({
        ...end,
        expression: 'cool',
        props: {
          vineAnchorX: anchorX,
          vineGrip: vinePoint(0, vineLen),
          vineTip: vinePoint(0, vineLen + 11),
          vineOpacity: 0,
          impactLeafProg: 1,
          impactLeafX: xTo,
        },
      })
      continue
    }
    let p: CapuPose
    if (t <= tCatch) {
      const k = easeInOutSine(t / tCatch)
      p = lerpPose(start, catchPose, k)
      const vAng = lerp(startAngle * 0.5, startAngle, k)
      p.props = {
        vineAnchorX: anchorX,
        vineGrip: vinePoint(vAng, vineLen),
        vineTip: vinePoint(vAng, vineLen + 11),
        vineOpacity: smoothstep(t / 0.14),
        impactLeafProg: 0,
        impactLeafX: xTo,
      }
    } else if (t <= tRel) {
      const s = (t - tCatch) / (tRel - tCatch)
      const ang = lerp(startAngle, endAngle, easeInOutSine(s))
      p = buildHeroVine(ang, Math.sin(Math.PI * s), s)
      p.props = { ...p.props, impactLeafProg: 0, impactLeafX: xTo }
    } else {
      const r = (t - tRel) / (1 - tRel)
      const u = easeInOutSine(r)
      p = lerpPose(releasePose, end, u)
      p.branchForceX = xTo
      const landEnv = Math.sin(Math.min(1, r * 3.2) * Math.PI * 0.5)
      p.branchDeflect =
        lerp(0, end.branchDeflect, u) + 2.4 * landEnv * (1 - r) * Math.exp(-r * 3.0) * Math.cos(r * Math.PI * 1.9)
      p.leafShake = 2.8 * landEnv * (1 - r) * Math.exp(-r * 2.8) * Math.cos(r * Math.PI * 2.2)
      const dampAng = endAngle * Math.exp(-r * 2.5) * Math.cos(r * Math.PI * 1.8)
      p.props = {
        vineAnchorX: anchorX,
        vineGrip: vinePoint(dampAng, vineLen),
        vineTip: vinePoint(dampAng * 1.06, vineLen + 11),
        vineOpacity: Math.max(0, 1 - smoothstep(r)),
        impactLeafProg: r,
        impactLeafX: xTo,
      }
    }
    p.expression = 'cool'
    poses.push(p)
  }
  return { poses, durSec: 2.95 + (startInv ? 0.3 : 0) + (endInv ? 0.3 : 0) }
}

/**
 * GOOD-2: HERO DOUBLE SWING SALUTE: Smooth effortless one-arm under-branch trapeze across 2 wide
 * holds, flashing a confident high free-arm salute mid-swing before landing smoothly!
 */
function sampleHeroDoubleSwingSalute(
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
  const holds = [lerp(xFrom, xTo, 0.27), lerp(xFrom, xTo, 0.74)]
  const enterFromTop = !isHangingStance(startStance)
  const exitToTop = !isHangingStance(endStance)
  const startInv = isInvertedStance(startStance)
  const endInv = isInvertedStance(endStance)
  const tEntry = enterFromTop || startInv ? 0.25 : 0.16
  const tExit = exitToTop || endInv ? 0.74 : 0.84
  const b0 = sampleContinuousHoldSequence(holds, 0, width, dir, true)
  const b1 = sampleContinuousHoldSequence(holds, 1, width, dir, true)
  const poses: CapuPose[] = []

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (i === 0) {
      poses.push({ ...start, expression: 'cool' })
      continue
    }
    if (i === frames) {
      poses.push({ ...end, expression: 'cool' })
      continue
    }
    if (t <= tEntry) {
      const u = easeInOutSine(t / tEntry)
      const p = blendWithEdgeBridge(start, b0, u, xFrom, width, dir, enterFromTop, false)
      p.expression = 'cool'
      poses.push(p)
    } else if (t <= tExit) {
      const prog = (t - tEntry) / (tExit - tEntry)
      const p = sampleContinuousHoldSequence(holds, prog, width, dir, true)
      // Confident victory fist-pump on the second sweeping swing arc!
      if (prog > 0.56 && prog < 0.94) {
        const sal = Math.sin(((prog - 0.56) / 0.38) * Math.PI)
        p.farHand = {
          x: lerp(p.farHand.x, p.shoulder.x + dir * 13.0, sal),
          y: lerp(p.farHand.y, p.shoulder.y - 10.5, sal),
        }
      }
      p.expression = 'cool'
      poses.push(p)
    } else {
      const r = easeInOutSine((t - tExit) / (1 - tExit))
      const p = blendWithEdgeBridge(b1, end, r, xTo, width, dir, exitToTop, endInv)
      p.branchForceX = xTo
      p.branchDeflect = lerp(b1.branchDeflect, end.branchDeflect, r) + 1.0 * (1 - r) * Math.cos(r * Math.PI * 1.5)
      p.expression = 'cool'
      poses.push(p)
    }
  }
  return { poses, durSec: 2.95 + (enterFromTop || startInv ? 0.3 : 0) + (exitToTop || endInv ? 0.3 : 0) }
}

/**
 * GOOD-3: SWAG MOONWALK HOP: Rhythmic strut to mid-branch -> high joyful BOTH-ARMS-UP victory
 * cheer leap -> smooth confident landing & stride into endStance!
 */
function sampleSwagMoonwalkHop(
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
  const topMid = branchTopY(xMid, width)
  const sitFrom = perchSitPose(xFrom, width, dir)
  const midSit = perchSitPose(xMid, width, dir, 1.4, xMid)
  const sitTo = perchSitPose(xTo, width, dir, 1.0, xTo)

  const cheerJumpAt = (u: number): CapuPose => {
    const lift = 4 * 5.5 * u * (1 - u)
    const air = Math.sin(u * Math.PI)
    const yAir = topMid - lift
    const hip = { x: xMid - dir * 3.8, y: Math.max(30.5, yAir - 5.4) }
    const shoulder = { x: xMid + dir * 1.6, y: Math.max(22.5, yAir - 14.8) }
    return {
      dir,
      hip,
      shoulder,
      arch: -0.5,
      headAngle: -8 * air,
      neckOffsetX: dir * 2.2,
      neckOffsetY: -3.8,
      // Both arms thrown wide and HIGH in a classic V victory cheer (100% inside 112px frame, gold star >= 4px!)
      nearHand: {
        x: shoulder.x + dir * (10.5 * air + 5.5 * (1 - air)),
        y: Math.max(8, shoulder.y - 8.6 * air + 13 * (1 - air)),
      },
      farHand: {
        x: shoulder.x - dir * (9.0 * air) + dir * (4.0 * (1 - air)),
        y: Math.max(8, shoulder.y - 8.2 * air + 12 * (1 - air)),
      },
      nearFoot: { x: hip.x + dir * 3.5, y: yAir + 0.4 - air * 3.6 },
      farFoot: { x: hip.x - dir * 3.5, y: yAir + 0.2 - air * 3.6 },
      tailC1: { x: hip.x - dir * 9, y: Math.max(7, hip.y + 1) },
      tailC2: { x: hip.x - dir * 18, y: Math.max(7, hip.y - 5) },
      tailMid: { x: hip.x - dir * 21, y: Math.max(7, hip.y - 12) },
      tailC3: { x: hip.x - dir * 18, y: Math.max(6.5, hip.y - 17) },
      tailC4: { x: hip.x - dir * 11, y: Math.max(6.5, hip.y - 17) },
      tailTip: { x: hip.x - dir * 10, y: Math.max(7.5, hip.y - 13) },
      shadowX: xMid,
      shadowScale: lerp(1.0, 0.56, clamp(lift / 6.0, 0, 1)),
      shadowOpacity: lerp(0.42, 0.18, clamp(lift / 6.0, 0, 1)),
      branchForceX: xMid,
      branchDeflect: u < 0.14 ? 2.0 * Math.sin((u / 0.14) * Math.PI) : u > 0.86 ? 2.0 * Math.sin(((u - 0.86) / 0.14) * Math.PI) : 0,
      leafShake: air * 2.2 * dir,
      expression: 'cool',
      props: { impactLeafProg: clamp((u - 0.72) / 0.28, 0, 1) * 0.5, impactLeafX: xMid },
    }
  }

  const tStart = startUnder ? 0.22 : 0.08
  const tMidArr = tStart + 0.17
  const tCheerEnd = endUnder ? 0.57 : 0.65
  const tToArr = endUnder ? 0.73 : 0.89
  const poses: CapuPose[] = []

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (i === 0) {
      poses.push({ ...start, expression: 'cool', props: { impactLeafProg: 0, impactLeafX: xMid } })
      continue
    }
    if (i === frames) {
      poses.push({ ...end, expression: 'cool', props: { impactLeafProg: 1, impactLeafX: xMid } })
      continue
    }
    if (t <= tStart) {
      const u = easeInOutSine(t / tStart)
      const p = blendWithEdgeBridge(start, sitFrom, u, xFrom, width, dir, startUnder, isInvertedStance(startStance))
      p.props = { impactLeafProg: 0, impactLeafX: xMid }
      poses.push(p)
    } else if (t <= tMidArr) {
      const u = easeInOutSine((t - tStart) / (tMidArr - tStart))
      const p = makeBriskStrutPose(u, 1.5, xFrom, xMid, width, dir, 'cool')
      const out = u < 0.24 ? lerpPose(sitFrom, p, smoothstep(u / 0.24)) : u > 0.76 ? lerpPose(p, midSit, smoothstep((u - 0.76) / 0.24)) : p
      out.props = { impactLeafProg: 0, impactLeafX: xMid }
      poses.push(out)
    } else if (t <= tCheerEnd) {
      const u = (t - tMidArr) / (tCheerEnd - tMidArr)
      const cj = cheerJumpAt(u)
      if (u < 0.14) poses.push(lerpPose(midSit, cj, smoothstep(u / 0.14)))
      else if (u > 0.86) poses.push(lerpPose(cj, midSit, smoothstep((u - 0.86) / 0.14)))
      else poses.push(cj)
    } else if (t <= tToArr) {
      const u = easeInOutSine((t - tCheerEnd) / (tToArr - tCheerEnd))
      const p = makeBriskStrutPose(u, 1.5, xMid, xTo, width, dir, 'cool')
      const out = u < 0.24 ? lerpPose(midSit, p, smoothstep(u / 0.24)) : u > 0.76 ? lerpPose(p, sitTo, smoothstep((u - 0.76) / 0.24)) : p
      out.props = { impactLeafProg: lerp(0.5, 0.92, u), impactLeafX: xMid }
      poses.push(out)
    } else {
      const u = easeInOutSine((t - tToArr) / (1 - tToArr))
      const p = blendWithEdgeBridge(sitTo, end, u, xTo, width, dir, endUnder, isInvertedStance(endStance))
      p.expression = 'cool'
      p.props = { impactLeafProg: lerp(0.92, 1, u), impactLeafX: xMid }
      poses.push(p)
    }
  }
  return { poses, durSec: 2.95 + (startUnder ? 0.35 : 0) + (endUnder ? 0.35 : 0) }
}

/**
 * GOOD-4: TAIL TRAPEZE FLOURISH: Graceful high canopy leap -> effortless prehensile tail catch
 * on the branch with a smooth, cool upside-down pendulum victory flourish -> silky settle!
 */
function sampleTailTrapezeFlourish(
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
  const sitFrom = perchSitPose(xFrom, width, dir)
  const sitTo = perchSitPose(xTo, width, dir, 1.4, xTo)
  const topFrom = branchTopY(xFrom, width)
  const topTo = branchTopY(xTo, width)
  const tailHangBase = restingPoseForStance('hang_tail_invert', xTo, width, dir, 1.8, xTo)

  const swingPoseAt = (u: number): CapuPose => {
    const sway = Math.sin(u * Math.PI * 2.0) * 11.0 * Math.sin(u * Math.PI) * dir
    const coolWave = Math.sin(u * Math.PI)
    const shX = tailHangBase.shoulder.x + sway
    const shY = tailHangBase.shoulder.y - Math.abs(sway) * 0.14
    return {
      ...tailHangBase,
      hip: { x: tailHangBase.hip.x + sway * 0.42, y: tailHangBase.hip.y },
      shoulder: { x: shX, y: shY },
      // Blend hands smoothly from exact tailHangBase resting hands so u=0 and u=1 have 0.00px delta!
      nearHand: {
        x: lerp(tailHangBase.nearHand.x, tailHangBase.shoulder.x + dir * 10.5, coolWave) + sway,
        y: lerp(tailHangBase.nearHand.y, tailHangBase.shoulder.y - 1.5, coolWave),
      },
      farHand: {
        x: lerp(tailHangBase.farHand.x, tailHangBase.shoulder.x - dir * 11.0, coolWave) + sway,
        y: lerp(tailHangBase.farHand.y, tailHangBase.shoulder.y - 2.0, coolWave),
      },
      nearFoot: { x: tailHangBase.hip.x + sway * 0.35 - dir * 7.8, y: tailHangBase.hip.y + 4.2 },
      farFoot: { x: tailHangBase.hip.x + sway * 0.35 - dir * 5.0, y: tailHangBase.hip.y + 7.2 },
      branchDeflect: tailHangBase.branchDeflect + Math.abs(sway) * 0.12,
      leafShake: sway * 0.22,
      expression: 'cool',
    }
  }

  const leapAt = (s: number): CapuPose => {
    const cx = lerp(xFrom, xTo, easeInOutSine(s))
    const yG = lerp(topFrom, topTo, s)
    const arcH = 9.5
    const lift = 4 * arcH * s * (1 - s)
    const yAir = yG - lift
    const pitch = lerp(-0.28, 0.24, s) * dir
    const halfLen = 10.2
    const shoulder = {
      x: cx + Math.cos(pitch) * halfLen * dir,
      y: Math.max(22.5, yAir - 10.4 + Math.sin(pitch) * halfLen * dir),
    }
    const hip = {
      x: cx - Math.cos(pitch) * halfLen * dir,
      y: Math.max(26, yAir - 10.4 - Math.sin(pitch) * halfLen * dir),
    }
    return {
      dir,
      hip,
      shoulder,
      arch: lerp(-0.8, 1.4, s),
      headAngle: lerp(-8, 8, s),
      neckOffsetX: dir * 3.0,
      neckOffsetY: -3.4,
      nearHand: { x: shoulder.x + dir * 13.5, y: Math.max(8, shoulder.y + lerp(-3, 9, s)) },
      farHand: { x: shoulder.x + dir * 10.5, y: Math.max(8, shoulder.y + lerp(0, 8, s)) },
      nearFoot: { x: hip.x + dir * lerp(-13, 4, s), y: hip.y + lerp(4, 11, s) },
      farFoot: { x: hip.x + dir * lerp(-10, 1, s), y: hip.y + lerp(6, 10, s) },
      tailC1: { x: hip.x - dir * 11, y: Math.max(7, hip.y + 1) },
      tailC2: { x: hip.x - dir * 21, y: Math.max(7, hip.y - 4) },
      tailMid: { x: hip.x - dir * 27, y: Math.max(7, hip.y - 8) },
      tailC3: { x: hip.x - dir * 30, y: Math.max(6.5, hip.y - 12) },
      tailC4: { x: hip.x - dir * 24, y: Math.max(6.5, hip.y - 14) },
      tailTip: { x: hip.x - dir * 20, y: Math.max(7.5, hip.y - 10) },
      shadowX: cx,
      shadowScale: lerp(1.0, 0.48, clamp(lift / arcH, 0, 1)),
      shadowOpacity: lerp(0.4, 0.14, clamp(lift / arcH, 0, 1)),
      branchForceX: cx,
      branchDeflect: 0,
      leafShake: 0,
      expression: 'cool',
    }
  }

  const startInv = isInvertedStance(startStance)
  const endInv = isInvertedStance(endStance)
  const poses: CapuPose[] = []

  if (startUnder) {
    // Already underneath the branch (inverted OR hanging by arms): glide directly underneath
    // into the coiled tail trapeze flourish with a generous 22-30 frame swing window!
    const tSwingStart = startInv ? 0.24 : 0.30
    const tSwingEnd = endInv ? 0.82 : 0.68
    for (let i = 0; i <= frames; i++) {
      const t = i / frames
      if (i === 0) {
        poses.push({ ...start, expression: 'cool' })
        continue
      }
      if (i === frames) {
        poses.push({ ...end, expression: 'cool' })
        continue
      }
      if (t <= tSwingStart) {
        const u = easeInOutSine(t / tSwingStart)
        const p = lerpPose(start, tailHangBase, u)
        p.expression = 'cool'
        poses.push(p)
      } else if (t <= tSwingEnd) {
        const u = (t - tSwingStart) / (tSwingEnd - tSwingStart)
        poses.push(swingPoseAt(u))
      } else {
        const u = easeInOutSine((t - tSwingEnd) / (1 - tSwingEnd))
        const p = blendWithEdgeBridge(tailHangBase, end, u, xTo, width, dir, !endUnder, !endInv)
        p.expression = 'cool'
        poses.push(p)
      }
    }
    return { poses, durSec: 3.15 + (!endUnder ? 0.35 : 0) }
  }

  const tStart = 0.05
  const tLeapEnd = 0.24
  const tDropEnd = 0.48
  const tSwingEnd = endInv ? 0.84 : 0.72

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (i === 0) {
      poses.push({ ...start, expression: 'cool' })
      continue
    }
    if (i === frames) {
      poses.push({ ...end, expression: 'cool' })
      continue
    }
    if (t <= tStart) {
      const u = easeInOutSine(t / tStart)
      poses.push(lerpPose(start, sitFrom, u))
    } else if (t <= tLeapEnd) {
      const s = (t - tStart) / (tLeapEnd - tStart)
      const lp = leapAt(s)
      if (s < 0.18) poses.push(lerpPose(sitFrom, lp, smoothstep(s / 0.18)))
      else if (s > 0.82) poses.push(lerpPose(lp, sitTo, smoothstep((s - 0.82) / 0.18)))
      else poses.push(lp)
    } else if (t <= tDropEnd) {
      const u = easeInOutSine((t - tLeapEnd) / (tDropEnd - tLeapEnd))
      poses.push(blendWithEdgeBridge(sitTo, tailHangBase, u, xTo, width, dir, true, true))
    } else if (t <= tSwingEnd) {
      const u = (t - tDropEnd) / (tSwingEnd - tDropEnd)
      poses.push(swingPoseAt(u))
    } else {
      const u = easeInOutSine((t - tSwingEnd) / (1 - tSwingEnd))
      const p = blendWithEdgeBridge(tailHangBase, end, u, xTo, width, dir, !endUnder, !endInv)
      p.expression = 'cool'
      poses.push(p)
    }
  }
  return { poses, durSec: 3.3 + (!endUnder ? 0.35 : 0) }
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
    case 'panic_hop_scurry':
      return samplePanicHopScurry(start, end, startStance, endStance, xFrom, xTo, width, moveDir)
    case 'branch_slip_save':
      return sampleBranchSlipSave(start, end, startStance, endStance, xFrom, xTo, width, moveDir)
    case 'nervous_pace_facepalm':
      return sampleNervousPaceFacepalm(start, end, startStance, endStance, xFrom, xTo, width, moveDir)
    case 'frantic_fire_dash':
      return sampleFranticFireDash(start, end, startStance, endStance, xFrom, xTo, width, moveDir)
    case 'victory_vine_vault':
      return sampleVictoryVineVault(start, end, startStance, endStance, xFrom, xTo, width, moveDir)
    case 'hero_double_swing_salute':
      return sampleHeroDoubleSwingSalute(start, end, startStance, endStance, xFrom, xTo, width, moveDir)
    case 'swag_moonwalk_hop':
      return sampleSwagMoonwalkHop(start, end, startStance, endStance, xFrom, xTo, width, moveDir)
    case 'tail_trapeze_flourish':
      return sampleTailTrapezeFlourish(start, end, startStance, endStance, xFrom, xTo, width, moveDir)
  }
}
