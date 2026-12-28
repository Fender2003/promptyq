// Pure, zero-dependency 2-bone IK & physics-driven White-Headed Capuchin ("Capu")
// SVG SMIL animation engine for the Claude Desktop AbovePrompt Band.
//
// Design invariants:
// 1. Calm at rest: zero continuous looping distraction. On initial load or after an
//    action completes (fill="freeze", repeatCount="1"), Capu sits peacefully perched
//    on the branch with only a subtle natural blink (~5.5s).
// 2. Spatial continuity: every manual Refresh starts from the EXACT pixel perch and
//    seated pose where Capu already is (prevSpot) and physically moves to curSpot
//    along a natural 6-step ping-pong across 4 canopy perches (zero rushed runs!):
//      0 -> 1 : Foot-locked 2-bone IK arboreal tree-creep right (P1 -> P2)
//      1 -> 2 : Athletic ballistic canopy leap right (P2 -> P3)
//      2 -> 3 : Leafy liana vine grab & pendulum swing right (P3 -> P4, turns left)
//      3 -> 4 : Foot-locked 2-bone IK arboreal tree-creep left (P4 -> P3)
//      4 -> 5 : Athletic ballistic canopy leap left (P3 -> P2)
//      5 -> 0 : Leafy liana vine grab & pendulum swing left (P2 -> P1, turns right)
// 3. Pure SVG 1.1 SMIL (<animate attributeName="d"> + nested pivot <g>), zero JS,
//    zero CSS transform-box quirks, zero additive="sum".

export type CapuPerch = {
  xFrac: number
  facing: 1 | -1
  label: string
}

export type CapuMoodOpts = {
  alert?: boolean
  celebratory?: boolean
}

export const CAPU_SPOTS: readonly CapuPerch[] = [
  { xFrac: 0.15, facing: 1, label: 'perched on the left bough' },
  { xFrac: 0.395, facing: 1, label: 'perched on the left-center branch' },
  { xFrac: 0.65, facing: 1, label: 'perched on the right-center branch' },
  { xFrac: 0.85, facing: -1, label: 'perched on the right fork' },
  { xFrac: 0.65, facing: -1, label: 'perched on the right-center branch' },
  { xFrac: 0.395, facing: -1, label: 'perched on the left-center branch' },
]

export function normalizeCapuSpot(index: number): number {
  const n = CAPU_SPOTS.length
  if (!Number.isFinite(index)) return 0
  return ((Math.floor(index) % n) + n) % n
}

export function nextCapuSpot(current: number): number {
  return normalizeCapuSpot(current + 1)
}

export function capuAltText(spotIndex: number, isOff: boolean): string {
  if (isOff) return 'Capu curled asleep on the branch (paused)'
  const spot = CAPU_SPOTS[normalizeCapuSpot(spotIndex)] ?? CAPU_SPOTS[0]!
  return `Capu ${spot.label}`
}

const HEIGHT = 82
const BRANCH_Y_BASE = 68

type Vec2 = { x: number; y: number }

type CapuPose = {
  dir: 1 | -1
  hip: Vec2
  shoulder: Vec2
  arch: number
  headAngle: number
  neckOffsetX: number
  neckOffsetY: number
  nearHand: Vec2
  farHand: Vec2
  nearFoot: Vec2
  farFoot: Vec2
  tailC1: Vec2
  tailC2: Vec2
  tailMid: Vec2
  tailC3: Vec2
  tailC4: Vec2
  tailTip: Vec2
  shadowX: number
  shadowScale: number
  shadowOpacity: number
  branchForceX: number
  branchDeflect: number
  leafShake: number
  // Optional hanging leafy liana vine physics
  vineAnchorX?: number
  vineGrip?: Vec2
  vineTip?: Vec2
  vineOpacity?: number
  // Optional falling impact leaf particles
  impactLeafProg?: number
  impactLeafX?: number
}

function f1(n: number): string {
  const safe = Number.isFinite(n) ? n : 0
  const r = Math.round(safe * 10) / 10
  return Object.is(r, -0) ? '0' : String(r)
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t
}

function smoothstep(t: number): number {
  const c = clamp(t, 0, 1)
  return c * c * (3 - 2 * c)
}

function easeOutCubic(t: number): number {
  const c = clamp(t, 0, 1)
  return 1 - (1 - c) ** 3
}

function easeInOutSine(t: number): number {
  const c = clamp(t, 0, 1)
  return 0.5 - 0.5 * Math.cos(Math.PI * c)
}

/**
 * Exact organic bark contour Y(x) used by both the branch artwork and Capu's IK paws.
 */
function branchBaseY(x: number, width: number): number {
  const u = clamp(x / width, 0, 1)
  return BRANCH_Y_BASE - 3.2 * Math.sin(u * Math.PI * 2.1 - 0.25) + 1.3 * Math.cos(u * Math.PI * 4.0)
}

function branchYWithFlex(x: number, width: number, forceX: number, deflect: number): number {
  const base = branchBaseY(x, width)
  if (Math.abs(deflect) < 0.01) return base
  const d = (x - forceX) / 72
  return base + deflect * Math.exp(-d * d)
}

function perchX(index: number, width: number): number {
  const spot = CAPU_SPOTS[normalizeCapuSpot(index)] ?? CAPU_SPOTS[0]!
  return Math.round(width * spot.xFrac)
}

/**
 * 2-bone analytical inverse kinematics (Law of Cosines).
 * bendSign: +dir bends elbows backward; -dir bends knees forward (primate anatomy).
 */
function solveIK2(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  L1: number,
  L2: number,
  bendSign: number,
): Vec2 {
  const dx = bx - ax
  const dy = by - ay
  const rawDist = Math.hypot(dx, dy)
  const minD = Math.abs(L1 - L2) + 0.8
  const maxD = L1 + L2 - 0.15
  const dist = clamp(rawDist, minD, maxD)
  const base = Math.atan2(dy, dx)
  const cosA = clamp((L1 * L1 + dist * dist - L2 * L2) / (2 * L1 * dist), -1, 1)
  const angle = base + bendSign * Math.acos(cosA)
  return {
    x: ax + L1 * Math.cos(angle),
    y: ay + L1 * Math.sin(angle),
  }
}

function unitPerp(dx: number, dy: number): Vec2 {
  const len = Math.hypot(dx, dy) || 1
  return { x: -dy / len, y: dx / len }
}

/**
 * Smooth tapered anatomical 2-segment limb silhouette (fixed 6-Q closed topology
 * so Blink SMIL <animate attributeName="d"> morphs cleanly with zero hinge seams).
 */
function buildLimbPath(
  a: Vec2,
  m: Vec2,
  b: Vec2,
  wA: number,
  wM: number,
  wB: number,
  dir: 1 | -1,
  pawLen: number,
): string {
  const n1 = unitPerp(m.x - a.x, m.y - a.y)
  const n2 = unitPerp(b.x - m.x, b.y - m.y)
  const nMx = n1.x + n2.x
  const nMy = n1.y + n2.y
  const nMLen = Math.hypot(nMx, nMy) || 1
  const nm = { x: nMx / nMLen, y: nMy / nMLen }

  const aL = { x: a.x + n1.x * wA, y: a.y + n1.y * wA }
  const aR = { x: a.x - n1.x * wA, y: a.y - n1.y * wA }
  const mL = { x: m.x + nm.x * wM, y: m.y + nm.y * wM }
  const mR = { x: m.x - nm.x * wM, y: m.y - nm.y * wM }
  const bL = { x: b.x + n2.x * wB, y: b.y + n2.y * wB }
  const bR = { x: b.x - n2.x * wB, y: b.y - n2.y * wB }

  const pawTip = { x: b.x + dir * pawLen, y: b.y + 1.4 }
  const u1Len = Math.hypot(m.x - a.x, m.y - a.y) || 1
  const capCtrl = {
    x: a.x - ((m.x - a.x) / u1Len) * (wA * 1.15),
    y: a.y - ((m.y - a.y) / u1Len) * (wA * 1.15),
  }

  return (
    `M ${f1(aL.x)} ${f1(aL.y)} ` +
    `Q ${f1((aL.x + mL.x) * 0.5)} ${f1((aL.y + mL.y) * 0.5)} ${f1(mL.x)} ${f1(mL.y)} ` +
    `Q ${f1((mL.x + bL.x) * 0.5)} ${f1((mL.y + bL.y) * 0.5)} ${f1(bL.x)} ${f1(bL.y)} ` +
    `Q ${f1(pawTip.x)} ${f1(pawTip.y + 1.6)} ${f1(bR.x)} ${f1(bR.y)} ` +
    `Q ${f1((bR.x + mR.x) * 0.5)} ${f1((bR.y + mR.y) * 0.5)} ${f1(mR.x)} ${f1(mR.y)} ` +
    `Q ${f1((mR.x + aR.x) * 0.5)} ${f1((mR.y + aR.y) * 0.5)} ${f1(aR.x)} ${f1(aR.y)} ` +
    `Q ${f1(capCtrl.x)} ${f1(capCtrl.y)} ${f1(aL.x)} ${f1(aL.y)} Z`
  )
}

/**
 * Organic arched torso & signature White-Headed Capuchin cream shoulder mantle,
 * computed dynamically from hip & shoulder coordinates (fixed 4-cubic topology).
 */
function buildTorsoPaths(hip: Vec2, sh: Vec2, dir: 1 | -1, arch: number): { body: string; mantle: string } {
  const dx = sh.x - hip.x
  const dy = sh.y - hip.y
  const len = Math.hypot(dx, dy) || 1
  const ux = dx / len
  const uy = dy / len
  const vx = dir * uy
  const vy = -dir * ux

  const pt = (along: number, dorsal: number): Vec2 => ({
    x: hip.x + ux * (len * along) + vx * dorsal,
    y: hip.y + uy * (len * along) + vy * dorsal,
  })

  const rump = pt(-0.22, -0.5)
  const back1 = pt(0.18, 7.6 + arch)
  const back2 = pt(0.76, 8.0 + arch * 0.7)
  const neckTop = pt(1.12, 4.6)
  const chestFront = pt(1.22, -4.2)
  const belly2 = pt(0.72, -7.0 + arch * 0.35)
  const belly1 = pt(0.18, -6.4 + arch * 0.35)
  const underHip = pt(-0.14, -5.2)

  const body =
    `M ${f1(rump.x)} ${f1(rump.y)} ` +
    `C ${f1(back1.x)} ${f1(back1.y)} ${f1(back2.x)} ${f1(back2.y)} ${f1(neckTop.x)} ${f1(neckTop.y)} ` +
    `C ${f1(pt(1.26, 1.8).x)} ${f1(pt(1.26, 1.8).y)} ${f1(pt(1.28, -1.5).x)} ${f1(pt(1.28, -1.5).y)} ${f1(chestFront.x)} ${f1(chestFront.y)} ` +
    `C ${f1(belly2.x)} ${f1(belly2.y)} ${f1(belly1.x)} ${f1(belly1.y)} ${f1(underHip.x)} ${f1(underHip.y)} ` +
    `C ${f1(pt(-0.34, -3.8).x)} ${f1(pt(-0.34, -3.8).y)} ${f1(pt(-0.32, -1.6).x)} ${f1(pt(-0.32, -1.6).y)} ${f1(rump.x)} ${f1(rump.y)} Z`

  // Signature cream-ivory capuchin shoulder mantle & chest bib
  const mTopBack = pt(0.46, 7.0 + arch * 0.6)
  const mNeck = pt(1.1, 4.4)
  const mChest = pt(1.18, -3.9)
  const mLowFront = pt(0.54, -5.6 + arch * 0.25)

  const mantle =
    `M ${f1(mTopBack.x)} ${f1(mTopBack.y)} ` +
    `C ${f1(pt(0.76, 7.4 + arch * 0.5).x)} ${f1(pt(0.76, 7.4 + arch * 0.5).y)} ${f1(pt(0.98, 6.2).x)} ${f1(pt(0.98, 6.2).y)} ${f1(mNeck.x)} ${f1(mNeck.y)} ` +
    `C ${f1(pt(1.26, 1.4).x)} ${f1(pt(1.26, 1.4).y)} ${f1(pt(1.25, -1.6).x)} ${f1(pt(1.25, -1.6).y)} ${f1(mChest.x)} ${f1(mChest.y)} ` +
    `C ${f1(pt(0.92, -5.8).x)} ${f1(pt(0.92, -5.8).y)} ${f1(pt(0.72, -6.0).x)} ${f1(pt(0.72, -6.0).y)} ${f1(mLowFront.x)} ${f1(mLowFront.y)} ` +
    `C ${f1(pt(0.38, -1.4).x)} ${f1(pt(0.38, -1.4).y)} ${f1(pt(0.36, 3.4).x)} ${f1(pt(0.36, 3.4).y)} ${f1(mTopBack.x)} ${f1(mTopBack.y)} Z`

  return { body, mantle }
}

function buildTailPath(p: CapuPose): string {
  return (
    `M ${f1(p.hip.x - p.dir * 2.6)} ${f1(p.hip.y - 0.8)} ` +
    `C ${f1(p.tailC1.x)} ${f1(p.tailC1.y)} ${f1(p.tailC2.x)} ${f1(p.tailC2.y)} ${f1(p.tailMid.x)} ${f1(p.tailMid.y)} ` +
    `C ${f1(p.tailC3.x)} ${f1(p.tailC3.y)} ${f1(p.tailC4.x)} ${f1(p.tailC4.y)} ${f1(p.tailTip.x)} ${f1(p.tailTip.y)}`
  )
}

/**
 * Sampled branch path (10 segments) that bends dynamically under forceX.
 */
function buildBranchPath(width: number, forceX: number, deflect: number, yOffset = 0): string {
  const n = 10
  const pts: Vec2[] = []
  for (let i = 0; i <= n; i++) {
    const x = (width * i) / n
    pts.push({ x, y: branchYWithFlex(x, width, forceX, deflect) + yOffset })
  }
  let d = `M ${f1(pts[0]!.x)} ${f1(pts[0]!.y)}`
  for (let i = 1; i < pts.length - 1; i++) {
    const cur = pts[i]!
    const next = pts[i + 1]!
    const mx = (cur.x + next.x) * 0.5
    const my = (cur.y + next.y) * 0.5
    d += ` Q ${f1(cur.x)} ${f1(cur.y)} ${f1(mx)} ${f1(my)}`
  }
  const last = pts[pts.length - 1]!
  d += ` L ${f1(last.x)} ${f1(last.y)}`
  return d
}

/**
 * Canonical calm seated Capuchin pose perched cleanly at px.
 * Every refresh transition starts at exact seatedPose(prev) and ends at exact seatedPose(cur).
 */
function seatedPose(px: number, width: number, dir: 1 | -1, deflect = 0, forceX = px): CapuPose {
  const by = branchYWithFlex(px, width, forceX, deflect)
  const hip = { x: px - dir * 6.0, y: by - 6.8 }
  const shoulder = { x: px + dir * 2.8, y: by - 20.6 }
  return {
    dir,
    hip,
    shoulder,
    arch: 2.2,
    headAngle: -3,
    neckOffsetX: dir * 2.6,
    neckOffsetY: -4.4,
    nearHand: { x: px + dir * 8.6, y: by - 0.7 },
    farHand: { x: px + dir * 5.2, y: by - 1.0 },
    nearFoot: { x: px - dir * 0.8, y: by - 0.6 },
    farFoot: { x: px - dir * 4.2, y: by - 1.0 },
    tailC1: { x: hip.x - dir * 12, y: hip.y + 1.8 },
    tailC2: { x: hip.x - dir * 23, y: hip.y - 5.5 },
    tailMid: { x: hip.x - dir * 21, y: hip.y - 16.0 },
    tailC3: { x: hip.x - dir * 18.5, y: hip.y - 24.5 },
    tailC4: { x: hip.x - dir * 10.5, y: hip.y - 24.0 },
    tailTip: { x: hip.x - dir * 11.5, y: hip.y - 17.5 },
    shadowX: px + dir * 0.6,
    shadowScale: 1,
    shadowOpacity: 0.46,
    branchForceX: forceX,
    branchDeflect: deflect,
    leafShake: 0,
  }
}

function lerpVec(a: Vec2, b: Vec2, t: number): Vec2 {
  return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) }
}

function lerpPose(a: CapuPose, b: CapuPose, t: number): CapuPose {
  return {
    dir: t < 0.5 ? a.dir : b.dir,
    hip: lerpVec(a.hip, b.hip, t),
    shoulder: lerpVec(a.shoulder, b.shoulder, t),
    arch: lerp(a.arch, b.arch, t),
    headAngle: lerp(a.headAngle, b.headAngle, t),
    neckOffsetX: lerp(a.neckOffsetX, b.neckOffsetX, t),
    neckOffsetY: lerp(a.neckOffsetY, b.neckOffsetY, t),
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
    shadowX: lerp(a.shadowX, b.shadowX, t),
    shadowScale: lerp(a.shadowScale, b.shadowScale, t),
    shadowOpacity: lerp(a.shadowOpacity, b.shadowOpacity, t),
    branchForceX: lerp(a.branchForceX, b.branchForceX, t),
    branchDeflect: lerp(a.branchDeflect, b.branchDeflect, t),
    leafShake: lerp(a.leafShake, b.leafShake, t),
  }
}

/**
 * Biomechanically proportional foot-locked gait helper:
 * Stride length matches Capu's true ~28px anatomical step span so paws stay PINNED to the bark
 * during stance and lift cleanly with bent elbows/knees during swing (ZERO spider-stretching!).
 */
function stalkPaw(
  walkProg: number,
  strideCount: number,
  phaseOffset: number,
  xFrom: number,
  xTo: number,
  jointX: number,
  width: number,
  liftH: number,
): Vec2 {
  const dist = xTo - xFrom
  const u = walkProg * strideCount + phaseOffset
  const stepIdx = Math.floor(u)
  const frac = u - stepIdx

  const stepStart = clamp(stepIdx / strideCount, 0, 1)
  const stepEnd = clamp((stepIdx + 1) / strideCount, 0, 1)
  const xStart = xFrom + dist * stepStart
  const xEnd = xFrom + dist * stepEnd

  const stanceEnd = 0.56
  let x: number
  let lift = 0
  if (frac < stanceEnd) {
    // Stance: paw stays gripped onto exact bark coordinate
    x = xStart
  } else {
    // Swing: brisk arboreal step arc
    const s = (frac - stanceEnd) / (1 - stanceEnd)
    x = lerp(xStart, xEnd, smoothstep(s))
    lift = liftH * Math.sin(Math.PI * s)
  }
  // Strictly clamp within natural primate limb reach of shoulder/hip (+/- 10.5px)
  const maxReachX = 10.5
  x = clamp(x, jointX - maxReachX, jointX + maxReachX)
  return { x, y: branchBaseY(x, width) - 0.7 - lift }
}

/**
 * Transition 0 -> 1: Nimble, foot-locked 2-bone IK arboreal tree-creeping stalk along the curved branch.
 */
function sampleCreepTransition(xFrom: number, xTo: number, width: number, dir: 1 | -1): CapuPose[] {
  const frames = 32
  const start = seatedPose(xFrom, width, dir)
  const end = seatedPose(xTo, width, dir)
  // Real proportional ~28px strides -> 6 nimble steps across 177px (no hyperextended limbs!)
  const strides = Math.max(4, Math.round(Math.abs(xTo - xFrom) / 28))
  const poses: CapuPose[] = []

  const stalkPoseAt = (w: number): CapuPose => {
    const prog = easeInOutSine(w)
    const cx = lerp(xFrom, xTo, prog)
    const by = branchBaseY(cx, width)
    const cycle = w * strides * Math.PI * 2
    const bob = -1.6 * Math.abs(Math.sin(cycle))
    const hip = { x: cx - dir * 9.8, y: by - 14.4 + bob * 0.65 }
    const shoulder = { x: cx + dir * 8.4, y: by - 15.2 + bob }
    const tailWave = Math.sin(cycle) * 4.5

    return {
      dir,
      hip,
      shoulder,
      arch: 1.0 + Math.sin(cycle) * 1.1,
      headAngle: 2 + Math.sin(cycle) * 2.8,
      neckOffsetX: dir * 3.0,
      neckOffsetY: -3.8,
      // Primate diagonal-sequence arboreal gait: RL -> FL -> RR -> FR
      farFoot: stalkPaw(prog, strides, 0.0, xFrom - dir * 9.5, xTo - dir * 9.5, hip.x, width, 5.4),
      farHand: stalkPaw(prog, strides, 0.25, xFrom + dir * 8.2, xTo + dir * 8.2, shoulder.x, width, 6.0),
      nearFoot: stalkPaw(prog, strides, 0.5, xFrom - dir * 8.8, xTo - dir * 8.8, hip.x, width, 5.4),
      nearHand: stalkPaw(prog, strides, 0.75, xFrom + dir * 8.8, xTo + dir * 8.8, shoulder.x, width, 6.0),
      // Graceful S-curved balance tail undulating smoothly behind
      tailC1: { x: hip.x - dir * 12, y: hip.y - 1 + tailWave * 0.35 },
      tailC2: { x: hip.x - dir * 24, y: hip.y - 7 - tailWave * 0.55 },
      tailMid: { x: hip.x - dir * 29, y: hip.y - 14 + tailWave * 0.45 },
      tailC3: { x: hip.x - dir * 33, y: hip.y - 21 + tailWave * 0.8 },
      tailC4: { x: hip.x - dir * 25, y: hip.y - 25 + tailWave * 0.5 },
      tailTip: { x: hip.x - dir * 23, y: hip.y - 19 + tailWave * 0.35 },
      shadowX: cx,
      shadowScale: 1.16,
      shadowOpacity: 0.42,
      branchForceX: cx,
      branchDeflect: 1.0,
      leafShake: Math.sin(w * Math.PI * 4) * 1.5,
    }
  }

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (t <= 0.13) {
      poses.push(lerpPose(start, stalkPoseAt(0), smoothstep(t / 0.13)))
    } else if (t < 0.85) {
      poses.push(stalkPoseAt((t - 0.13) / 0.72))
    } else {
      poses.push(lerpPose(stalkPoseAt(1), end, smoothstep((t - 0.85) / 0.15)))
    }
  }
  return poses
}

/**
 * Transition 1 -> 2: Athletic ballistic canopy leap with Disney 12 principles:
 * deep anticipation crouch (branch dips 4.6px) -> explosive hindlimb launch -> outstretched
 * gravity parabola flight (reaching forelimbs + trailing hind legs) -> forelimbs-first catch
 * + shock absorption (branch bounces 5.2px + 2 fluttering impact leaves!) -> calm seated settle.
 */
function sampleLeapTransition(xFrom: number, xTo: number, width: number, dir: 1 | -1): CapuPose[] {
  const frames = 30
  const start = seatedPose(xFrom, width, dir)
  const end = seatedPose(xTo, width, dir)
  const yFrom = branchBaseY(xFrom, width)
  const yTo = branchBaseY(xTo, width)
  const poses: CapuPose[] = []

  const crouchY = yFrom + 4.4
  const crouchPose: CapuPose = {
    dir,
    hip: { x: xFrom - dir * 7.8, y: crouchY - 5.2 },
    shoulder: { x: xFrom + dir * 7.0, y: crouchY - 10.6 },
    arch: 4.2,
    headAngle: -12,
    neckOffsetX: dir * 2.8,
    neckOffsetY: -4.2,
    nearHand: { x: xFrom + dir * 9.8, y: crouchY - 0.6 },
    farHand: { x: xFrom + dir * 6.2, y: crouchY - 1.0 },
    nearFoot: { x: xFrom - dir * 4.2, y: crouchY - 0.6 },
    farFoot: { x: xFrom - dir * 7.5, y: crouchY - 1.0 },
    tailC1: { x: xFrom - dir * 16, y: crouchY - 3 },
    tailC2: { x: xFrom - dir * 29, y: crouchY - 1 },
    tailMid: { x: xFrom - dir * 32, y: crouchY - 8 },
    tailC3: { x: xFrom - dir * 35, y: crouchY - 14 },
    tailC4: { x: xFrom - dir * 29, y: crouchY - 17 },
    tailTip: { x: xFrom - dir * 26, y: crouchY - 12 },
    shadowX: xFrom,
    shadowScale: 1.32,
    shadowOpacity: 0.54,
    branchForceX: xFrom,
    branchDeflect: 4.4,
    leafShake: -2.8,
    impactLeafProg: 0,
    impactLeafX: xTo,
  }

  const landY = yTo + 5.2
  const landPose: CapuPose = {
    dir,
    hip: { x: xTo - dir * 7.4, y: landY - 6.6 },
    shoulder: { x: xTo + dir * 6.6, y: landY - 9.8 },
    arch: 3.4,
    headAngle: 9,
    neckOffsetX: dir * 2.8,
    neckOffsetY: -4.0,
    nearHand: { x: xTo + dir * 9.6, y: landY - 0.6 },
    farHand: { x: xTo + dir * 5.8, y: landY - 1.0 },
    nearFoot: { x: xTo - dir * 2.2, y: landY - 0.6 },
    farFoot: { x: xTo - dir * 5.6, y: landY - 1.0 },
    // Tail thrown sharply upward to brake forward angular momentum
    tailC1: { x: xTo - dir * 14, y: landY - 12 },
    tailC2: { x: xTo - dir * 19, y: landY - 26 },
    tailMid: { x: xTo - dir * 13, y: landY - 34 },
    tailC3: { x: xTo - dir * 6, y: landY - 39 },
    tailC4: { x: xTo + dir * 2, y: landY - 34 },
    tailTip: { x: xTo - dir * 2, y: landY - 28 },
    shadowX: xTo,
    shadowScale: 1.38,
    shadowOpacity: 0.56,
    branchForceX: xTo,
    branchDeflect: 5.2,
    leafShake: 5.4,
    impactLeafProg: 0.08,
    impactLeafX: xTo,
  }

  const flightPoseAt = (s: number): CapuPose => {
    const cx = lerp(xFrom, xTo, s)
    const arcH = 30
    const yGround = lerp(yFrom, yTo, s)
    const yAir = yGround - 4 * arcH * s * (1 - s)
    const pitch = lerp(-0.5, 0.42, s) * dir
    const halfLen = 11.4
    const shoulder = {
      x: cx + Math.cos(pitch) * halfLen * dir,
      y: yAir - 12.5 + Math.sin(pitch) * halfLen * dir,
    }
    const hip = {
      x: cx - Math.cos(pitch) * halfLen * dir,
      y: yAir - 12.5 - Math.sin(pitch) * halfLen * dir,
    }

    // Athletic stretched Superman primate leap:
    // Arms reach boldly forward at launch & then down to catch the branch FIRST!
    const reachDown = smoothstep((s - 0.4) / 0.55)
    const nearHand = {
      x: shoulder.x + dir * lerp(16.8, 15.0, reachDown),
      y: shoulder.y + lerp(-3.0, 12.6, reachDown),
    }
    const farHand = {
      x: shoulder.x + dir * lerp(13.8, 12.2, reachDown),
      y: shoulder.y + lerp(0.5, 11.4, reachDown),
    }
    // Hind legs kick explosively straight back on launch, then tuck smoothly under for landing!
    const hindTuck = smoothstep((s - 0.52) / 0.44)
    const nearFoot = {
      x: hip.x + dir * lerp(-17.0, 5.2, hindTuck),
      y: hip.y + lerp(3.8, 13.4, hindTuck),
    }
    const farFoot = {
      x: hip.x + dir * lerp(-14.2, 2.0, hindTuck),
      y: hip.y + lerp(6.6, 12.2, hindTuck),
    }

    const tailLift = lerp(7, -14, s)
    const heightAbove = clamp((yGround - yAir) / arcH, 0, 1)
    const launchRecoil = s < 0.3 ? -2.2 * Math.sin((s / 0.3) * Math.PI) : 0

    return {
      dir,
      hip,
      shoulder,
      arch: lerp(-1.8, 1.6, s),
      headAngle: lerp(-14, 12, s),
      neckOffsetX: dir * 3.2,
      neckOffsetY: -3.6,
      nearHand,
      farHand,
      nearFoot,
      farFoot,
      tailC1: { x: hip.x - dir * 13, y: hip.y + tailLift * 0.35 },
      tailC2: { x: hip.x - dir * 26, y: hip.y + tailLift * 0.7 },
      tailMid: { x: hip.x - dir * 33, y: hip.y + tailLift * 0.9 },
      tailC3: { x: hip.x - dir * 39, y: hip.y + tailLift - 4 },
      tailC4: { x: hip.x - dir * 35, y: hip.y + tailLift - 10 },
      tailTip: { x: hip.x - dir * 30, y: hip.y + tailLift - 7 },
      shadowX: cx,
      shadowScale: lerp(1.05, 0.42, heightAbove),
      shadowOpacity: lerp(0.44, 0.12, heightAbove),
      branchForceX: xFrom,
      branchDeflect: launchRecoil,
      leafShake: s < 0.28 ? 3.2 * Math.sin((s / 0.28) * Math.PI) : 0,
      impactLeafProg: 0,
      impactLeafX: xTo,
    }
  }

  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    if (t <= 0.18) {
      const p = lerpPose(start, crouchPose, smoothstep(t / 0.18))
      p.impactLeafProg = 0
      p.impactLeafX = xTo
      poses.push(p)
    } else if (t <= 0.24) {
      const p = lerpPose(crouchPose, flightPoseAt(0.05), smoothstep((t - 0.18) / 0.06))
      p.impactLeafProg = 0
      p.impactLeafX = xTo
      poses.push(p)
    } else if (t <= 0.64) {
      const s = 0.05 + 0.95 * ((t - 0.24) / 0.4)
      poses.push(flightPoseAt(s))
    } else if (t <= 0.75) {
      const p = lerpPose(flightPoseAt(1), landPose, easeOutCubic((t - 0.64) / 0.11))
      p.impactLeafProg = lerp(0, 0.14, (t - 0.64) / 0.11)
      p.impactLeafX = xTo
      poses.push(p)
    } else {
      const r = (t - 0.75) / 0.25
      const p = lerpPose(landPose, end, smoothstep(r))
      p.branchForceX = xTo
      p.branchDeflect = 5.2 * (1 - r) * Math.exp(-r * 4.2) * Math.cos(r * Math.PI * 2.3)
      p.leafShake = 5.4 * (1 - r) * Math.exp(-r * 3.4) * Math.cos(r * Math.PI * 3.0)
      p.impactLeafProg = lerp(0.14, 1.0, r)
      p.impactLeafX = xTo
      poses.push(p)
    }
  }
  return poses
}

/**
 * Shared outstretched-arm pendulum pose generator used by both 2->3 and 3->0 vine swings!
 * Crucially places shoulders ~16px below the stacked grasping hands so Capu's outstretched
 * overhead arms are unmistakably visible reaching UP to grip the leafy liana (never buried behind the head!).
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
  const gripUpper = vinePoint(ang, vineLen - 4.8)
  const tip = vinePoint(ang - dir * vel * 0.18, vineLen + 11)

  // Shoulders hang 18px below hands -> full iconic outstretched overhead arms visibly gripping the liana!
  const armAng = ang - dir * vel * 0.14
  const shoulder = {
    x: grip.x + Math.sin(armAng) * 18.0,
    y: grip.y + Math.cos(armAng) * 18.0,
  }
  const torsoLag = armAng - dir * vel * 0.2
  const hip = {
    x: shoulder.x + Math.sin(torsoLag) * 14.0,
    y: shoulder.y + Math.cos(torsoLag) * 14.0,
  }
  // Legs tuck & pump forward dynamically through the swing!
  const legPump = lerp(-0.44, 0.68, s) * dir
  const nearFoot = {
    x: hip.x + Math.sin(torsoLag + legPump) * 13.8,
    y: hip.y + Math.cos(torsoLag + legPump) * 12.6,
  }
  const farFoot = {
    x: hip.x + Math.sin(torsoLag + legPump - dir * 0.26) * 12.6,
    y: hip.y + Math.cos(torsoLag + legPump - dir * 0.26) * 11.8,
  }
  const tailWhip = -dir * (13 + vel * 12)

  return {
    dir,
    hip,
    shoulder,
    arch: -1.0,
    headAngle: -8 + s * 14,
    // Head sits cleanly tucked BELOW the raised swinging arms (just like real primate brachiation!)
    // so both outstretched arms and gripping hands remain 100% visible above the crown!
    neckOffsetX: dir * 4.4,
    neckOffsetY: 3.4,
    nearHand: grip,
    farHand: gripUpper,
    nearFoot,
    farFoot,
    tailC1: { x: hip.x + tailWhip * 0.5, y: hip.y + 3.5 },
    tailC2: { x: hip.x + tailWhip * 1.15, y: hip.y - 2.5 },
    tailMid: { x: hip.x + tailWhip * 1.4, y: hip.y - 10 },
    tailC3: { x: hip.x + tailWhip * 1.55, y: hip.y - 17 },
    tailC4: { x: hip.x + tailWhip * 1.05, y: hip.y - 19 },
    tailTip: { x: hip.x + tailWhip * 0.95, y: hip.y - 13 },
    shadowX: hip.x,
    shadowScale: 0.48,
    shadowOpacity: 0.14,
    branchForceX: anchorX,
    branchDeflect: 0,
    leafShake: 0,
    vineAnchorX: anchorX,
    vineGrip: grip,
    vineTip: tip,
    vineOpacity: 1,
  }
}

/**
 * Transition 2 -> 3: Authentic jungle liana vine grab, outstretched-arm gravity pendulum swing & dismount!
 */
function sampleVineSwingTransition(
  xFrom: number,
  xTo: number,
  width: number,
  dir: 1 | -1,
): CapuPose[] {
  const frames = 32
  const start = seatedPose(xFrom, width, dir)
  const endSameDir = seatedPose(xTo, width, dir)
  const yFrom = branchBaseY(xFrom, width)
  const yTo = branchBaseY(xTo, width)

  const anchorX = (xFrom + xTo) * 0.5
  const vineLen = 19
  const startAngle = -dir * 0.84
  const endAngle = dir * 0.82

  const vinePoint = (ang: number, L: number): Vec2 => ({
    x: anchorX + Math.sin(ang) * L,
    y: Math.cos(ang) * L,
  })

  const crouchPose: CapuPose = {
    ...seatedPose(xFrom, width, dir, 3.4, xFrom),
    hip: { x: xFrom - dir * 6.8, y: yFrom - 3.6 },
    shoulder: { x: xFrom + dir * 4.8, y: yFrom - 12.2 },
    arch: 3.0,
    headAngle: -28,
    vineAnchorX: anchorX,
    vineGrip: vinePoint(startAngle * 0.58, vineLen),
    vineTip: vinePoint(startAngle * 0.58, vineLen + 11),
    vineOpacity: 0.95,
  }

  const landY = yTo + 4.4
  const landPose: CapuPose = {
    dir,
    hip: { x: xTo - dir * 6.8, y: landY - 6.2 },
    shoulder: { x: xTo + dir * 5.8, y: landY - 10.2 },
    arch: 3.0,
    headAngle: 7,
    neckOffsetX: dir * 2.8,
    neckOffsetY: -4.0,
    nearHand: { x: xTo + dir * 9.0, y: landY - 0.6 },
    farHand: { x: xTo + dir * 5.6, y: landY - 1.0 },
    nearFoot: { x: xTo - dir * 1.8, y: landY - 0.6 },
    farFoot: { x: xTo - dir * 4.8, y: landY - 1.0 },
    tailC1: { x: xTo - dir * 14, y: landY - 10 },
    tailC2: { x: xTo - dir * 21, y: landY - 22 },
    tailMid: { x: xTo - dir * 16, y: landY - 29 },
    tailC3: { x: xTo - dir * 9, y: landY - 33 },
    tailC4: { x: xTo - dir * 3, y: landY - 29 },
    tailTip: { x: xTo - dir * 7, y: landY - 23 },
    shadowX: xTo,
    shadowScale: 1.3,
    shadowOpacity: 0.52,
    branchForceX: xTo,
    branchDeflect: 4.4,
    leafShake: 4.8,
    impactLeafProg: 0.08,
    impactLeafX: xTo,
  }

  const poses: CapuPose[] = []
  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    let p: CapuPose
    if (t <= 0.14) {
      const k = smoothstep(t / 0.14)
      p = lerpPose(start, crouchPose, k)
      p.vineAnchorX = anchorX
      p.vineGrip = vinePoint(startAngle * 0.58, vineLen)
      p.vineTip = vinePoint(startAngle * 0.58, vineLen + 11)
      p.vineOpacity = k
      p.impactLeafProg = 0
      p.impactLeafX = xTo
    } else if (t <= 0.27) {
      const k = easeOutCubic((t - 0.14) / 0.13)
      const catchPose = buildVineSwingPose(anchorX, vineLen, startAngle, 0, 0, dir)
      p = lerpPose(crouchPose, catchPose, k)
      const vAng = lerp(startAngle * 0.58, startAngle, k)
      p.vineAnchorX = anchorX
      p.vineGrip = vinePoint(vAng, vineLen)
      p.vineTip = vinePoint(vAng, vineLen + 11)
      p.vineOpacity = 1
      p.impactLeafProg = 0
      p.impactLeafX = xTo
    } else if (t <= 0.64) {
      const s = (t - 0.27) / 0.37
      const ang = lerp(startAngle, endAngle, easeInOutSine(s))
      const vel = Math.sin(Math.PI * s)
      p = buildVineSwingPose(anchorX, vineLen, ang, vel, s, dir)
      p.impactLeafProg = 0
      p.impactLeafX = xTo
    } else if (t <= 0.77) {
      const k = smoothstep((t - 0.64) / 0.13)
      const releasePose = buildVineSwingPose(anchorX, vineLen, endAngle, 0, 1, dir)
      p = lerpPose(releasePose, landPose, k)
      const dampAng = endAngle * Math.cos(k * Math.PI * 0.9) * (1 - k * 0.25)
      p.vineAnchorX = anchorX
      p.vineGrip = vinePoint(dampAng, vineLen)
      p.vineTip = vinePoint(dampAng * 1.1, vineLen + 11)
      p.vineOpacity = 1 - k * 0.3
      p.impactLeafProg = lerp(0, 0.16, k)
      p.impactLeafX = xTo
    } else {
      const r = (t - 0.77) / 0.23
      p = lerpPose(landPose, endSameDir, smoothstep(r))
      p.branchForceX = xTo
      p.branchDeflect = 4.4 * (1 - r) * Math.exp(-r * 4.2) * Math.cos(r * Math.PI * 2.1)
      p.leafShake = 4.8 * (1 - r) * Math.exp(-r * 3.4) * Math.cos(r * Math.PI * 2.8)
      const dampAng = -endAngle * 0.55 * Math.exp(-r * 2.4) * Math.cos(r * Math.PI * 2.2)
      p.vineAnchorX = anchorX
      p.vineGrip = vinePoint(dampAng, vineLen)
      p.vineTip = vinePoint(dampAng * 1.1, vineLen + 11)
      p.vineOpacity = Math.max(0, 0.7 * (1 - r))
      p.impactLeafProg = lerp(0.16, 1.0, r)
      p.impactLeafX = xTo
    }
    poses.push(p)
  }
  return poses
}

/**
 * Transition 3 -> 0 (wide reverse return): agile lope -> wide outstretched central vine swing -> graceful landing!
 */
function sampleLongReturnTransition(
  xFrom: number,
  xTo: number,
  width: number,
  dir: 1 | -1,
): CapuPose[] {
  const frames = 36
  const xTakeoff = lerp(xFrom, xTo, 0.26)
  const xTouchdown = lerp(xFrom, xTo, 0.76)
  const anchorX = (xTakeoff + xTouchdown) * 0.5
  const vineLen = 19
  const startAngle = -dir * 0.94
  const endAngle = dir * 0.90

  const vinePoint = (ang: number, L: number): Vec2 => ({
    x: anchorX + Math.sin(ang) * L,
    y: Math.cos(ang) * L,
  })

  const start = seatedPose(xFrom, width, dir)
  const endSameDir = seatedPose(xTo, width, dir)

  const lopePoseAt = (w: number, fromX: number, toX: number): CapuPose => {
    const cx = lerp(fromX, toX, smoothstep(w))
    const by = branchBaseY(cx, width)
    const phase = w * Math.PI * 4
    const hop = Math.abs(Math.sin(phase)) * 4.2
    const hip = { x: cx - dir * 9.8, y: by - 13.8 - hop * 0.7 }
    const shoulder = { x: cx + dir * 8.6, y: by - 14.8 - hop }
    return {
      dir,
      hip,
      shoulder,
      arch: Math.sin(phase) * 1.5,
      headAngle: -3,
      neckOffsetX: dir * 3.0,
      neckOffsetY: -3.8,
      nearHand: { x: shoulder.x + dir * (3.5 + Math.cos(phase) * 6.0), y: by - 0.7 - Math.max(0, Math.sin(phase)) * 6.0 },
      farHand: { x: shoulder.x + dir * (1.5 - Math.cos(phase) * 5.5), y: by - 1.0 - Math.max(0, -Math.sin(phase)) * 6.0 },
      nearFoot: { x: hip.x + dir * (1.2 - Math.cos(phase) * 6.0), y: by - 0.7 - Math.max(0, -Math.sin(phase)) * 5.5 },
      farFoot: { x: hip.x + dir * (-1.2 + Math.cos(phase) * 5.5), y: by - 1.0 - Math.max(0, Math.sin(phase)) * 5.5 },
      tailC1: { x: hip.x - dir * 12, y: hip.y - 2 },
      tailC2: { x: hip.x - dir * 25, y: hip.y - 8 },
      tailMid: { x: hip.x - dir * 31, y: hip.y - 13 },
      tailC3: { x: hip.x - dir * 35, y: hip.y - 19 },
      tailC4: { x: hip.x - dir * 28, y: hip.y - 23 },
      tailTip: { x: hip.x - dir * 25, y: hip.y - 17 },
      shadowX: cx,
      shadowScale: 1.05 - hop * 0.05,
      shadowOpacity: 0.4,
      branchForceX: cx,
      branchDeflect: 1.3,
      leafShake: 0,
    }
  }

  const poses: CapuPose[] = []
  for (let i = 0; i <= frames; i++) {
    const t = i / frames
    let p: CapuPose
    if (t <= 0.09) {
      p = lerpPose(start, lopePoseAt(0, xFrom, xTakeoff), smoothstep(t / 0.09))
      p.vineAnchorX = anchorX
      p.vineGrip = vinePoint(startAngle * 0.55, vineLen)
      p.vineTip = vinePoint(startAngle * 0.55, vineLen + 11)
      p.vineOpacity = t / 0.09
    } else if (t <= 0.27) {
      p = lopePoseAt((t - 0.09) / 0.18, xFrom, xTakeoff)
      p.vineAnchorX = anchorX
      p.vineGrip = vinePoint(startAngle * 0.68, vineLen)
      p.vineTip = vinePoint(startAngle * 0.68, vineLen + 11)
      p.vineOpacity = 1
    } else if (t <= 0.37) {
      const k = easeOutCubic((t - 0.27) / 0.1)
      const catchPose = buildVineSwingPose(anchorX, vineLen, startAngle, 0, 0, dir)
      p = lerpPose(lopePoseAt(1, xFrom, xTakeoff), catchPose, k)
      const vAng = lerp(startAngle * 0.68, startAngle, k)
      p.vineAnchorX = anchorX
      p.vineGrip = vinePoint(vAng, vineLen)
      p.vineTip = vinePoint(vAng, vineLen + 11)
      p.vineOpacity = 1
    } else if (t <= 0.7) {
      const s = (t - 0.37) / 0.33
      const ang = lerp(startAngle, endAngle, easeInOutSine(s))
      const vel = Math.sin(Math.PI * s)
      p = buildVineSwingPose(anchorX, vineLen, ang, vel, s, dir)
    } else if (t <= 0.81) {
      const k = smoothstep((t - 0.7) / 0.11)
      const releasePose = buildVineSwingPose(anchorX, vineLen, endAngle, 0, 1, dir)
      const touchPose = lopePoseAt(0, xTouchdown, xTo)
      touchPose.branchForceX = xTouchdown
      touchPose.branchDeflect = 3.8 * Math.sin(k * Math.PI)
      p = lerpPose(releasePose, touchPose, k)
      const dampAng = endAngle * Math.cos(k * Math.PI * 0.9) * 0.8
      p.vineAnchorX = anchorX
      p.vineGrip = vinePoint(dampAng, vineLen)
      p.vineTip = vinePoint(dampAng * 1.1, vineLen + 11)
      p.vineOpacity = 1 - k * 0.35
    } else if (t <= 0.91) {
      const w = (t - 0.81) / 0.1
      p = lopePoseAt(w, xTouchdown, xTo)
      p.vineAnchorX = anchorX
      const dampAng = -endAngle * 0.45 * Math.cos(w * Math.PI * 1.5)
      p.vineGrip = vinePoint(dampAng, vineLen)
      p.vineTip = vinePoint(dampAng * 1.1, vineLen + 11)
      p.vineOpacity = Math.max(0, 0.65 * (1 - w))
    } else {
      const k = smoothstep((t - 0.91) / 0.09)
      p = lerpPose(lopePoseAt(1, xTouchdown, xTo), endSameDir, k)
      p.branchForceX = xTo
      p.branchDeflect = 1.8 * (1 - k)
      p.vineAnchorX = anchorX
      p.vineGrip = vinePoint(0, vineLen)
      p.vineTip = vinePoint(0, vineLen + 11)
      p.vineOpacity = 0
    }
    poses.push(p)
  }
  return poses
}

/**
 * Shared SVG <defs> gradients with warm sunlit highlights so Capu pops crisply on dark mode UIs.
 */
function svgDefs(): string {
  return (
    `<defs>` +
    `<linearGradient id="pqFur" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#584338"/>` +
    `<stop offset="46%" stop-color="#312520"/>` +
    `<stop offset="100%" stop-color="#1d1613"/>` +
    `</linearGradient>` +
    `<linearGradient id="pqFurBack" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#362923"/>` +
    `<stop offset="100%" stop-color="#191310"/>` +
    `</linearGradient>` +
    `<radialGradient id="pqCream" cx="38%" cy="28%" r="72%">` +
    `<stop offset="0%" stop-color="#fffcf5"/>` +
    `<stop offset="68%" stop-color="#f4e6ce"/>` +
    `<stop offset="100%" stop-color="#d8c3a3"/>` +
    `</radialGradient>` +
    `<radialGradient id="pqFace" cx="42%" cy="34%" r="68%">` +
    `<stop offset="0%" stop-color="#f7d5b9"/>` +
    `<stop offset="72%" stop-color="#e7b691"/>` +
    `<stop offset="100%" stop-color="#ce9670"/>` +
    `</radialGradient>` +
    `<linearGradient id="pqBark" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#7c583f"/>` +
    `<stop offset="45%" stop-color="#543928"/>` +
    `<stop offset="100%" stop-color="#302016"/>` +
    `</linearGradient>` +
    `<linearGradient id="pqLeaf" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0%" stop-color="#62ba76"/>` +
    `<stop offset="100%" stop-color="#2e7040"/>` +
    `</linearGradient>` +
    `</defs>`
  )
}

/**
 * Expressive shaded White-Headed Capuchin head facing RIGHT (flip with scale(-1,1) for left).
 * Natural subtle eye blink every ~5.5s (calm, non-distracting life).
 */
function shadedCapuHead(alert: boolean, celebratory: boolean): string {
  const badge = alert
    ? `<circle cx="12.5" cy="-12.5" r="3.8" fill="#e05246"/><text x="12.5" y="-10.3" text-anchor="middle" fill="#fff" font-family="sans-serif" font-size="6.4" font-weight="800">!</text>`
    : celebratory
      ? `<polygon points="12,-16 13.2,-12.6 16.6,-11.4 13.2,-10.2 12,-6.8 10.8,-10.2 7.4,-11.4 10.8,-12.6" fill="#facc15" opacity="0.92"/>`
      : ''

  return (
    // Soft ear behind cream hood
    `<circle cx="-5.8" cy="-2.6" r="3.4" fill="url(#pqCream)"/>` +
    `<circle cx="-5.7" cy="-2.5" r="1.75" fill="#dba986"/>` +
    // Rounded white-headed capuchin cream hood
    `<ellipse cx="1.2" cy="-2.0" rx="9.1" ry="8.4" fill="url(#pqCream)"/>` +
    // Signature dark widow's-peak crown cap
    `<path d="M -6.0 -6.8 C -1.6 -11.6, 6.5 -10.2, 9.1 -5.6 C 5.4 -4.6, 2.2 -5.8, -0.4 -3.6 C -2.4 -5.8, -4.2 -5.6, -6.0 -6.8 Z" fill="#1b1412"/>` +
    // Warm shaded face mask + subtle cheek blush
    `<ellipse cx="5.2" cy="-0.8" rx="5.9" ry="5.5" fill="url(#pqFace)"/>` +
    `<ellipse cx="4.0" cy="1.3" rx="2.0" ry="1.1" fill="#e28c76" opacity="0.34"/>` +
    // Glossy expressive eye with dual specular catchlights & calm natural blink
    `<ellipse cx="6.2" cy="-1.9" rx="1.8" ry="2.0" fill="#15100e">` +
    `<animate attributeName="ry" values="2.0;2.0;0.16;2.0;2.0" keyTimes="0;0.92;0.95;0.98;1" dur="5.5s" repeatCount="indefinite"/>` +
    `</ellipse>` +
    `<circle cx="6.8" cy="-2.55" r="0.64" fill="#ffffff"/>` +
    `<circle cx="5.7" cy="-1.25" r="0.3" fill="#ffffff" opacity="0.72"/>` +
    // Delicate brow ridge, tiny nose & warm curious smirk
    `<path d="M 4.4 -4.2 Q 6.4 -5.0, 8.3 -3.9" fill="none" stroke="#9e6d50" stroke-width="0.75" stroke-linecap="round" opacity="0.65"/>` +
    `<circle cx="9.2" cy="0.35" r="0.82" fill="#9a674c"/>` +
    `<path d="M 5.4 2.2 Q 7.4 3.4, 9.2 2.0" fill="none" stroke="#8c5a40" stroke-width="1.05" stroke-linecap="round"/>` +
    badge
  )
}

/**
 * Renders the lush organic jungle branch backdrop (static at rest, or flexing smoothly
 * with fluttering impact leaves in sync with Capu's leaps and landings!).
 */
function renderBranchAndCanopy(
  width: number,
  poses: readonly CapuPose[] | null,
  durSec: number,
  keyTimesStr: string,
): string {
  const staticMain = buildBranchPath(width, width * 0.5, 0, 0)
  const staticHi = buildBranchPath(width, width * 0.5, 0, -2.4)
  const staticShadow = buildBranchPath(width, width * 0.5, 0, 1.6)

  let animShadow = ''
  let animMain = ''
  let animHi = ''
  let animLeftLeaf = ''
  let animRightLeaf = ''
  let impactLeavesSvg = ''

  if (poses && poses.length > 1) {
    const dur = `${f1(durSec)}s`
    const dShadow = poses.map(p => buildBranchPath(width, p.branchForceX, p.branchDeflect, 1.6)).join(';')
    const dMain = poses.map(p => buildBranchPath(width, p.branchForceX, p.branchDeflect, 0)).join(';')
    const dHi = poses.map(p => buildBranchPath(width, p.branchForceX, p.branchDeflect, -2.4)).join(';')
    animShadow = `<animate attributeName="d" values="${dShadow}" keyTimes="${keyTimesStr}" dur="${dur}" fill="freeze" repeatCount="1"/>`
    animMain = `<animate attributeName="d" values="${dMain}" keyTimes="${keyTimesStr}" dur="${dur}" fill="freeze" repeatCount="1"/>`
    animHi = `<animate attributeName="d" values="${dHi}" keyTimes="${keyTimesStr}" dur="${dur}" fill="freeze" repeatCount="1"/>`

    const shakeVals = poses.map(p => f1(p.leafShake)).join(';')
    const shakeNeg = poses.map(p => f1(-p.leafShake)).join(';')
    animLeftLeaf = `<animateTransform attributeName="transform" type="rotate" values="${shakeVals}" keyTimes="${keyTimesStr}" dur="${dur}" fill="freeze" repeatCount="1"/>`
    animRightLeaf = `<animateTransform attributeName="transform" type="rotate" values="${shakeNeg}" keyTimes="${keyTimesStr}" dur="${dur}" fill="freeze" repeatCount="1"/>`

    // Subtle fluttering leaf particles shaken loose on heavy landing impact (fade cleanly to 0!)
    const hasImpact = poses.some(p => (p.impactLeafProg ?? 0) > 0)
    if (hasImpact) {
      const ix = poses.find(p => p.impactLeafX !== undefined)?.impactLeafX ?? width * 0.65
      const iy = branchBaseY(ix, width)
      const leaf1Pos = poses.map(p => {
        const g = p.impactLeafProg ?? 0
        const lx = ix + 14 + Math.sin(g * Math.PI * 2.2) * 7 + g * 8
        const ly = iy - 3 + g * 13
        return `${f1(lx)},${f1(ly)}`
      })
      const leaf1Op = poses.map(p => {
        const g = p.impactLeafProg ?? 0
        if (g <= 0.01 || g >= 0.99) return '0'
        return f1(Math.sin(g * Math.PI) * 0.85)
      })
      const leaf2Pos = poses.map(p => {
        const g = p.impactLeafProg ?? 0
        const lx = ix - 12 - Math.sin(g * Math.PI * 1.8) * 6 - g * 6
        const ly = iy - 1 + g * 11
        return `${f1(lx)},${f1(ly)}`
      })
      impactLeavesSvg =
        `<g opacity="0">` +
        `<animateTransform attributeName="transform" type="translate" values="${leaf1Pos.join(';')}" keyTimes="${keyTimesStr}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<animate attributeName="opacity" values="${leaf1Op.join(';')}" keyTimes="${keyTimesStr}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<ellipse cx="0" cy="0" rx="3.4" ry="1.6" fill="#5cb870" transform="rotate(-25)"/>` +
        `</g>` +
        `<g opacity="0">` +
        `<animateTransform attributeName="transform" type="translate" values="${leaf2Pos.join(';')}" keyTimes="${keyTimesStr}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<animate attributeName="opacity" values="${leaf1Op.join(';')}" keyTimes="${keyTimesStr}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<ellipse cx="0" cy="0" rx="2.8" ry="1.3" fill="#469659" transform="rotate(32)"/>` +
        `</g>`
    }
  }

  const yL = branchBaseY(66, width)
  const yR = branchBaseY(width - 66, width)
  const yMidTwig = branchBaseY(width * 0.52, width)

  return (
    `<g class="jungle-backdrop">` +
    // Soft atmospheric canopy leaf silhouettes at top corners
    `<ellipse cx="${Math.round(width * 0.12)}" cy="3" rx="34" ry="7" fill="#2c6b3d" opacity="0.22"/>` +
    `<ellipse cx="${Math.round(width * 0.19)}" cy="2" rx="22" ry="5" fill="#3f8f54" opacity="0.16"/>` +
    `<ellipse cx="${Math.round(width * 0.88)}" cy="3" rx="36" ry="7.5" fill="#2c6b3d" opacity="0.22"/>` +
    `<ellipse cx="${Math.round(width * 0.81)}" cy="2" rx="22" ry="5" fill="#3f8f54" opacity="0.16"/>` +
    // Forked organic side twigs
    `<path d="M 44 ${f1(yL + 1)} Q 56 ${f1(yL - 10)} 72 ${f1(yL - 14)}" fill="none" stroke="#3e291c" stroke-width="3.2" stroke-linecap="round"/>` +
    `<path d="M ${width - 44} ${f1(yR + 1)} Q ${width - 58} ${f1(yR - 11)} ${width - 74} ${f1(yR - 15)}" fill="none" stroke="#3e291c" stroke-width="3.2" stroke-linecap="round"/>` +
    `<path d="M ${f1(width * 0.51)} ${f1(yMidTwig - 1)} Q ${f1(width * 0.525)} ${f1(yMidTwig - 8)} ${f1(width * 0.54)} ${f1(yMidTwig - 9)}" fill="none" stroke="#3e291c" stroke-width="2.0" stroke-linecap="round"/>` +
    // Main organic gnarled bark branch (shadow, rich wood gradient, sunlit top highlight)
    `<path d="${staticShadow}" fill="none" stroke="#1e130c" stroke-width="8.2" stroke-linecap="round" opacity="0.76">${animShadow}</path>` +
    `<path d="${staticMain}" fill="none" stroke="url(#pqBark)" stroke-width="6.4" stroke-linecap="round">${animMain}</path>` +
    `<path d="${staticHi}" fill="none" stroke="#997255" stroke-width="1.35" stroke-linecap="round" opacity="0.68">${animHi}</path>` +
    // Soft mossy bark cushions
    `<ellipse cx="${Math.round(width * 0.27)}" cy="${f1(branchBaseY(width * 0.27, width) - 2.6)}" rx="16" ry="2.4" fill="#429156" opacity="0.58"/>` +
    `<ellipse cx="${Math.round(width * 0.67)}" cy="${f1(branchBaseY(width * 0.67, width) - 2.6)}" rx="14" ry="2.2" fill="#327544" opacity="0.56"/>` +
    // Mid-branch tiny botanical sprout
    `<g transform="translate(${f1(width * 0.54)},${f1(yMidTwig - 9)})">` +
    `<ellipse cx="4" cy="-2" rx="5.8" ry="2.4" fill="url(#pqLeaf)" transform="rotate(-22 4 -2)"/>` +
    `<ellipse cx="-2" cy="-4" rx="4.6" ry="2.0" fill="#5cb870" transform="rotate(-55 -2 -4)"/>` +
    `</g>` +
    // Left leaf cluster with delicate leaf veins
    `<g transform="translate(71,${f1(yL - 14)})"><g>${animLeftLeaf}` +
    `<ellipse cx="8" cy="-2" rx="11" ry="4.4" fill="url(#pqLeaf)" transform="rotate(-18 8 -2)"/>` +
    `<path d="M 0 0 L 15 -4.5" stroke="#85d697" stroke-width="0.65" opacity="0.55"/>` +
    `<ellipse cx="-3" cy="-7" rx="8.2" ry="3.5" fill="#5cb870" transform="rotate(-48 -3 -7)"/>` +
    `<ellipse cx="13" cy="2.5" rx="7.0" ry="3.0" fill="#2a683b" transform="rotate(16 13 2.5)"/>` +
    `</g></g>` +
    // Right leaf cluster + tiny warm wild jungle berries
    `<g transform="translate(${width - 73},${f1(yR - 15)})"><g>${animRightLeaf}` +
    `<ellipse cx="-8" cy="-2" rx="11" ry="4.4" fill="url(#pqLeaf)" transform="rotate(18 -8 -2)"/>` +
    `<path d="M 0 0 L -15 -4.5" stroke="#85d697" stroke-width="0.65" opacity="0.55"/>` +
    `<ellipse cx="3" cy="-7" rx="8.2" ry="3.5" fill="#5cb870" transform="rotate(48 3 -7)"/>` +
    `<ellipse cx="-13" cy="2.5" rx="7.0" ry="3.0" fill="#2a683b" transform="rotate(-16 -13 2.5)"/>` +
    `<circle cx="-4" cy="4.2" r="2.2" fill="#e5953c"/>` +
    `<circle cx="-0.5" cy="5.5" r="1.9" fill="#d97a2b"/>` +
    `<circle cx="-4.6" cy="3.5" r="0.6" fill="#fde3b4" opacity="0.8"/>` +
    `</g></g>` +
    impactLeavesSvg +
    `</g>`
  )
}

/**
 * Renders Capu from a single static pose (calm idle perch) OR a full physics/IK keyframe sequence
 * (smooth one-shot SMIL fill="freeze" transition!).
 */
function renderCapuFromPoses(
  poses: readonly CapuPose[],
  width: number,
  durSec: number,
  keyTimesStr: string,
  alert: boolean,
  celebratory: boolean,
  endFacingFlip?: 1 | -1,
  endPerchX?: number,
): string {
  const L_UA = 9.4
  const L_FA = 9.6
  const L_TH = 9.6
  const L_SH = 9.8

  const isAnim = poses.length > 1
  const dur = `${f1(durSec)}s`

  const buildSinglePoseParts = (p: CapuPose) => {
    const farKnee = solveIK2(p.hip.x, p.hip.y, p.farFoot.x, p.farFoot.y, L_TH, L_SH, -p.dir)
    const nearKnee = solveIK2(p.hip.x, p.hip.y, p.nearFoot.x, p.nearFoot.y, L_TH, L_SH, -p.dir)
    const farElbow = solveIK2(p.shoulder.x, p.shoulder.y, p.farHand.x, p.farHand.y, L_UA, L_FA, p.dir)
    const nearElbow = solveIK2(p.shoulder.x, p.shoulder.y, p.nearHand.x, p.nearHand.y, L_UA, L_FA, p.dir)

    const { body, mantle } = buildTorsoPaths(p.hip, p.shoulder, p.dir, p.arch)
    const neckX = p.shoulder.x + p.neckOffsetX
    const neckY = p.shoulder.y + p.neckOffsetY

    const shadowY = branchYWithFlex(p.shadowX, width, p.branchForceX, p.branchDeflect) - 1.3

    return {
      farLegD: buildLimbPath(p.hip, farKnee, p.farFoot, 3.2, 2.3, 1.7, p.dir, 3.3),
      farArmD: buildLimbPath(p.shoulder, farElbow, p.farHand, 2.7, 2.1, 1.6, p.dir, 3.0),
      nearLegD: buildLimbPath(p.hip, nearKnee, p.nearFoot, 3.4, 2.5, 1.8, p.dir, 3.5),
      nearArmD: buildLimbPath(p.shoulder, nearElbow, p.nearHand, 2.9, 2.2, 1.7, p.dir, 3.2),
      tailD: buildTailPath(p),
      bodyD: body,
      mantleD: mantle,
      neckPos: `${f1(neckX)},${f1(neckY)}`,
      // Multiply by p.dir so negative headAngle always pitches nose UP whether facing right or left
      headAng: f1(p.headAngle * p.dir),
      shadowCx: f1(p.shadowX),
      shadowCy: f1(shadowY),
      shadowRx: f1(15.0 * p.shadowScale),
      shadowOp: f1(p.shadowOpacity),
    }
  }

  const partsList = poses.map(buildSinglePoseParts)
  const p0 = partsList[0]!
  const dir = poses[0]!.dir

  const animAttr = (attr: string, getter: (pt: typeof p0) => string) =>
    isAnim
      ? `<animate attributeName="${attr}" values="${partsList.map(getter).join(';')}" keyTimes="${keyTimesStr}" dur="${dur}" fill="freeze" repeatCount="1"/>`
      : ''

  // Optional leafy hanging liana vine for vine-swing transitions
  let vineSvg = ''
  const hasVine = poses.some(p => p.vineAnchorX !== undefined && p.vineGrip !== undefined)
  if (hasVine && isAnim) {
    const vinePaths = poses.map(p => {
      const ax = p.vineAnchorX ?? width * 0.5
      const g = p.vineGrip ?? { x: ax, y: 22 }
      const tip = p.vineTip ?? { x: ax, y: 33 }
      const c1x = (ax + g.x) * 0.5 + (g.x - ax) * 0.08
      const c1y = g.y * 0.52
      return `M ${f1(ax)} 0 Q ${f1(c1x)} ${f1(c1y)} ${f1(g.x)} ${f1(g.y)} Q ${f1((g.x + tip.x) * 0.5)} ${f1((g.y + tip.y) * 0.5)} ${f1(tip.x)} ${f1(tip.y)}`
    })
    const vineLeafPos = poses.map(p => {
      const ax = p.vineAnchorX ?? width * 0.5
      const g = p.vineGrip ?? { x: ax, y: 22 }
      return `${f1(lerp(ax, g.x, 0.45))},${f1(g.y * 0.45)}`
    })
    const vineOps = poses.map(p => f1(p.vineOpacity ?? 0)).join(';')
    vineSvg =
      `<g opacity="${f1(poses[0]!.vineOpacity ?? 0)}">` +
      `<animate attributeName="opacity" values="${vineOps}" keyTimes="${keyTimesStr}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      `<path d="${vinePaths[0]}" fill="none" stroke="#3f8f54" stroke-width="3.0" stroke-linecap="round">` +
      `<animate attributeName="d" values="${vinePaths.join(';')}" keyTimes="${keyTimesStr}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      `</path>` +
      `<g transform="translate(${vineLeafPos[0]})">` +
      `<animateTransform attributeName="transform" type="translate" values="${vineLeafPos.join(';')}" keyTimes="${keyTimesStr}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      `<ellipse cx="-4" cy="0" rx="5.2" ry="2.2" fill="#5cb870" transform="rotate(-32 -4 0)"/>` +
      `<ellipse cx="4.5" cy="3.5" rx="4.6" ry="2.0" fill="#2e7040" transform="rotate(28 4.5 3.5)"/>` +
      `</g>` +
      `</g>`
  }

  const headContent =
    dir === 1
      ? shadedCapuHead(alert, celebratory)
      : `<g transform="scale(-1,1)">${shadedCapuHead(alert, celebratory)}</g>`

  const headBlock = isAnim
    ? `<g transform="translate(${p0.neckPos})">` +
      `<animateTransform attributeName="transform" type="translate" values="${partsList.map(x => x.neckPos).join(';')}" keyTimes="${keyTimesStr}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      `<g>` +
      `<animateTransform attributeName="transform" type="rotate" values="${partsList.map(x => x.headAng).join(';')}" keyTimes="${keyTimesStr}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      headContent +
      `</g></g>`
    : `<g transform="translate(${p0.neckPos})"><g transform="rotate(${p0.headAng})">${headContent}</g></g>`

  const rim = 'stroke="#6a5244" stroke-width="0.65" stroke-linejoin="round"'

  const capuBody =
    // Ground contact shadow on the bark (anchors Capu solidly to the branch!)
    `<ellipse cx="${p0.shadowCx}" cy="${p0.shadowCy}" rx="${p0.shadowRx}" ry="2.5" fill="#0b0806" opacity="${p0.shadowOp}">` +
    animAttr('cx', x => x.shadowCx) +
    animAttr('cy', x => x.shadowCy) +
    animAttr('rx', x => x.shadowRx) +
    animAttr('opacity', x => x.shadowOp) +
    `</ellipse>` +
    vineSvg +
    // Far limbs (darker depth shade)
    `<path d="${p0.farLegD}" fill="url(#pqFurBack)" stroke="#4c3a30" stroke-width="0.5">${animAttr('d', x => x.farLegD)}</path>` +
    `<path d="${p0.farArmD}" fill="url(#pqFurBack)" stroke="#4c3a30" stroke-width="0.5">${animAttr('d', x => x.farArmD)}</path>` +
    // Curled flexible prehensile tail (rim shadow + warm fur stroke)
    `<path d="${p0.tailD}" fill="none" stroke="#6a5244" stroke-width="4.9" stroke-linecap="round" opacity="0.55">${animAttr('d', x => x.tailD)}</path>` +
    `<path d="${p0.tailD}" fill="none" stroke="url(#pqFur)" stroke-width="3.9" stroke-linecap="round">${animAttr('d', x => x.tailD)}</path>` +
    // Organic spine & torso + signature cream capuchin mantle
    `<path d="${p0.bodyD}" fill="url(#pqFur)" ${rim}>${animAttr('d', x => x.bodyD)}</path>` +
    `<path d="${p0.mantleD}" fill="url(#pqCream)">${animAttr('d', x => x.mantleD)}</path>` +
    // Near limbs with subtle warm rim so silhouette pops on dark mode
    `<path d="${p0.nearLegD}" fill="url(#pqFur)" ${rim}>${animAttr('d', x => x.nearLegD)}</path>` +
    `<path d="${p0.nearArmD}" fill="url(#pqFur)" ${rim}>${animAttr('d', x => x.nearArmD)}</path>` +
    // Expressive shaded capuchin head
    headBlock

  if (isAnim && endFacingFlip && endFacingFlip !== dir) {
    const lastPose = poses[poses.length - 1]!
    const endPx = endPerchX ?? lastPose.shadowX
    const finalSeated = seatedPose(endPx, width, endFacingFlip)
    const flippedStatic = renderCapuFromPoses([finalSeated], width, 0, '0', alert, celebratory)
    return (
      `<g>` +
      `<animate attributeName="visibility" values="visible;hidden" keyTimes="0;0.97" calcMode="discrete" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      capuBody +
      `</g>` +
      `<g visibility="hidden">` +
      `<animate attributeName="visibility" values="hidden;visible" keyTimes="0;0.97" calcMode="discrete" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      flippedStatic +
      `</g>`
    )
  }

  return capuBody
}

/**
 * Sleeping Capu curled up peacefully RIGHT AT its current perch (never teleports!).
 */
function renderSleepingCapu(px: number, width: number, dir: 1 | -1): string {
  const by = branchBaseY(px, width)
  const bodyInner =
    `<ellipse cx="0" cy="-1.2" rx="18" ry="2.6" fill="#0b0806" opacity="0.48"/>` +
    // Draped prehensile tail tucked gently underneath branch
    `<path d="M -13 -2.5 C -19 4, -15 11, -8 10" fill="none" stroke="#6a5244" stroke-width="4.6" stroke-linecap="round" opacity="0.5"/>` +
    `<path d="M -13 -2.5 C -19 4, -15 11, -8 10" fill="none" stroke="url(#pqFur)" stroke-width="3.6" stroke-linecap="round"/>` +
    // Cozy curled sleeping body with calm slow breathing
    `<g>` +
    `<animateTransform attributeName="transform" type="scale" values="1 1; 1.022 0.976; 1 1" dur="3.8s" repeatCount="indefinite"/>` +
    `<ellipse cx="-2.5" cy="-7.6" rx="15.8" ry="7.4" fill="url(#pqFur)" stroke="#6a5244" stroke-width="0.65"/>` +
    `<ellipse cx="11.5" cy="-11.0" rx="8.2" ry="7.2" fill="url(#pqCream)"/>` +
    `<path d="M 5.4 -16.0 Q 11.5 -19.6, 17.6 -15.4 Q 12.2 -13.2, 5.4 -16.0 Z" fill="#1b1412"/>` +
    `<ellipse cx="13.8" cy="-9.8" rx="5.2" ry="4.4" fill="url(#pqFace)"/>` +
    `<path d="M 11.8 -10.0 Q 14.0 -8.4, 16.2 -10.0" fill="none" stroke="#15100e" stroke-width="1.35" stroke-linecap="round"/>` +
    `<rect x="5.2" y="-4.6" width="12.6" height="3.8" rx="1.9" fill="url(#pqFur)" stroke="#6a5244" stroke-width="0.6"/>` +
    `</g>`

  const orientedBody = dir === -1 ? `<g transform="scale(-1,1)">${bodyInner}</g>` : bodyInner

  // Keep z/Z text outside any horizontal scale(-1,1) so letters never mirror when facing left
  return (
    `<g transform="translate(${f1(px)},${f1(by)})">` +
    orientedBody +
    `<text x="${dir * 21}" y="-20" text-anchor="middle" fill="#9a9991" font-family="ui-monospace,monospace" font-size="9" font-weight="700">z` +
    `<animate attributeName="y" values="-19;-29;-19" dur="3.4s" repeatCount="indefinite"/>` +
    `<animate attributeName="opacity" values="0.15;0.82;0.15" dur="3.4s" repeatCount="indefinite"/>` +
    `</text>` +
    `<text x="${dir * 28}" y="-27" text-anchor="middle" fill="#9a9991" font-family="ui-monospace,monospace" font-size="11.5" font-weight="700">Z` +
    `<animate attributeName="y" values="-25;-37;-25" dur="3.4s" begin="0.7s" repeatCount="indefinite"/>` +
    `<animate attributeName="opacity" values="0.12;0.76;0.12" dur="3.4s" begin="0.7s" repeatCount="indefinite"/>` +
    `</text>` +
    `</g>`
  )
}

/**
 * Render Capu's living jungle top rail (720x82, transparent background) directly above the AbovePrompt panel.
 *
 * - Calm at rest: when prevSpot === curSpot (initial load / idle), Capu sits peacefully at curSpot.
 * - On manual Refresh (prevSpot !== curSpot): plays ONE smooth 2.2-2.9s physics/IK transition
 *   from the exact pixel coordinates of prevSpot to curSpot, then freezes calmly at curSpot.
 * - When Off (isOff === true): curls asleep right at curSpot without teleporting.
 */
export function buildCapuRailSvg(
  spotIndex: number,
  prevSpotIndex: number,
  tick: number,
  isOff: boolean,
  width = 720,
  opts?: CapuMoodOpts,
): string {
  const safeW = Number.isFinite(width) && width >= 260 ? Math.round(width) : 720
  const curIdx = normalizeCapuSpot(spotIndex)
  const prevIdx = normalizeCapuSpot(prevSpotIndex)
  const curSpot = CAPU_SPOTS[curIdx] ?? CAPU_SPOTS[0]!
  const curX = perchX(curIdx, safeW)
  const prevX = perchX(prevIdx, safeW)

  const alert = Boolean(opts?.alert) && !isOff
  const celebratory = Boolean(opts?.celebratory) && !isOff
  const defs = svgDefs()

  if (isOff) {
    const backdrop = renderBranchAndCanopy(safeW, null, 0, '0')
    const sleeper = renderSleepingCapu(curX, safeW, curSpot.facing)
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${HEIGHT}" viewBox="0 0 ${safeW} ${HEIGHT}">` +
      defs +
      backdrop +
      sleeper +
      `</svg>`
    )
  }

  const hasTransition = Number.isFinite(tick) && tick > 0 && prevIdx !== curIdx
  if (!hasTransition) {
    const idlePose = seatedPose(curX, safeW, curSpot.facing)
    const backdrop = renderBranchAndCanopy(safeW, null, 0, '0')
    const actor = renderCapuFromPoses([idlePose], safeW, 0, '0', alert, celebratory)
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${HEIGHT}" viewBox="0 0 ${safeW} ${HEIGHT}">` +
      defs +
      backdrop +
      actor +
      `</svg>`
    )
  }

  const moveDir: 1 | -1 = curX >= prevX ? 1 : -1
  let poses: CapuPose[]
  let durSec: number

  if ((prevIdx === 0 && curIdx === 1) || (prevIdx === 3 && curIdx === 4)) {
    poses = sampleCreepTransition(prevX, curX, safeW, moveDir)
    durSec = prevIdx === 3 ? 2.3 : 2.5
  } else if ((prevIdx === 1 && curIdx === 2) || (prevIdx === 4 && curIdx === 5)) {
    poses = sampleLeapTransition(prevX, curX, safeW, moveDir)
    durSec = 2.2
  } else if ((prevIdx === 2 && curIdx === 3) || (prevIdx === 5 && curIdx === 0)) {
    poses = sampleVineSwingTransition(prevX, curX, safeW, moveDir)
    durSec = 2.5
  } else if (Math.abs(curX - prevX) > safeW * 0.45) {
    poses = sampleLongReturnTransition(prevX, curX, safeW, moveDir)
    durSec = 4.2
  } else {
    poses = sampleCreepTransition(prevX, curX, safeW, moveDir)
    durSec = 2.4
  }

  const keyTimesStr = poses
    .map((_, idx) => {
      if (idx === 0) return '0'
      if (idx === poses.length - 1) return '1'
      return String(Math.round((idx / (poses.length - 1)) * 1000) / 1000)
    })
    .join(';')

  const backdrop = renderBranchAndCanopy(safeW, poses, durSec, keyTimesStr)
  const actor = renderCapuFromPoses(
    poses,
    safeW,
    durSec,
    keyTimesStr,
    alert,
    celebratory,
    curSpot.facing,
    curX,
  )

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${HEIGHT}" viewBox="0 0 ${safeW} ${HEIGHT}">` +
    defs +
    backdrop +
    actor +
    `</svg>`
  )
}
