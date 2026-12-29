// 3-layer naturalist-reference Great Hornbill (Buceros bicornis) & tropical canopy fig bough
// SVG 1.1 SMIL renderer for Kiko v2.
//
// Anatomical accuracy directly grounded in Buceros bicornis reference:
// - Concave saddle-topped golden-yellow casque ("bicornis" two-horned silhouette) with crisp black rim
// - Massive smooth banana-curved yellow bill warming to orange-amber tip + pale lower jaw base
// - Vivid ruby-crimson eye framed inside velvet-black facial mask (~6.2s natural blink)
// - Butter-yellow / warm cream neck & throat meeting glossy deep-black chest + stark white lower belly/thighs
// - True 2-JOINT ARTICULATED WINGS (shoulder -> carpal wrist -> broad splayed white-tipped primary fingers):
//   folds sleekly along the flank when perched, arches wide & forward on downstroke, lifts & tucks wrists on upstroke!
// - Long sweeping white tail with ONE bold black subterminal band (fanned wide as airbrake on landing flare!)

import {
  boughBaseY,
  boughBottomY,
  boughHalfThickness,
  boughTopY,
  boughYWithFlex,
  clamp,
  computeKikoRig,
  degToRad,
  f1,
  lerp,
} from './kiko-types'
import type { KikoExpression, KikoPose, KikoStance, KikoVignette, Vec2 } from './kiko-types'
import { renderKikoVignetteProps, renderStaticKikoRestProp } from './kiko-vignettes'

export function kikoSvgDefs(celebratory: boolean): string {
  const sheen = celebratory ? '#46423d' : '#353330'
  return (
    `<defs>` +
    `<linearGradient id="kqObsidian" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="${sheen}"/>` +
    `<stop offset="46%" stop-color="#1c1b1a"/>` +
    `<stop offset="100%" stop-color="#0e0d0c"/>` +
    `</linearGradient>` +
    `<linearGradient id="kqObsidianBack" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#2c2a27"/>` +
    `<stop offset="100%" stop-color="#121110"/>` +
    `</linearGradient>` +
    `<linearGradient id="kqCreamNeck" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#fdf4cf"/>` +
    `<stop offset="58%" stop-color="#f2d583"/>` +
    `<stop offset="100%" stop-color="#d4ad55"/>` +
    `</linearGradient>` +
    `<linearGradient id="kqBill" x1="0" y1="0" x2="1" y2="0.55">` +
    `<stop offset="0%" stop-color="#fef08a"/>` +
    `<stop offset="55%" stop-color="#f5b82e"/>` +
    `<stop offset="100%" stop-color="#ea580c"/>` +
    `</linearGradient>` +
    `<linearGradient id="kqLowerBill" x1="0" y1="0" x2="1" y2="0.4">` +
    `<stop offset="0%" stop-color="#f5eed8"/>` +
    `<stop offset="65%" stop-color="#f2c45a"/>` +
    `<stop offset="100%" stop-color="#d97706"/>` +
    `</linearGradient>` +
    `<linearGradient id="kqWhiteFeather" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#fcfaf4"/>` +
    `<stop offset="100%" stop-color="#ded8c8"/>` +
    `</linearGradient>` +
    `<linearGradient id="kqFigBark" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#876348"/>` +
    `<stop offset="42%" stop-color="#583d2a"/>` +
    `<stop offset="82%" stop-color="#3a2619"/>` +
    `<stop offset="100%" stop-color="#24160e"/>` +
    `</linearGradient>` +
    `<linearGradient id="kqFigLeaf" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0%" stop-color="#60b874"/>` +
    `<stop offset="100%" stop-color="#266137"/>` +
    `</linearGradient>` +
    `</defs>`
  )
}

function buildFigBoughRibbon(width: number, forceX: number, deflect: number): string {
  const n = 8
  const topPts: Vec2[] = []
  const botPts: Vec2[] = []
  for (let i = 0; i <= n; i++) {
    const x = (width * i) / n
    const cy = boughYWithFlex(x, width, forceX, deflect)
    const half = boughHalfThickness(x, width)
    topPts.push({ x, y: cy - half })
    botPts.push({ x, y: cy + half })
  }
  let d = `M${f1(topPts[0]!.x)} ${f1(topPts[0]!.y)}`
  for (let i = 1; i <= n; i++) d += `L${f1(topPts[i]!.x)} ${f1(topPts[i]!.y)}`
  for (let i = n; i >= 0; i--) d += `L${f1(botPts[i]!.x)} ${f1(botPts[i]!.y)}`
  return `${d}Z`
}

function buildFigBoughEdge(width: number, forceX: number, deflect: number, topFactor: number): string {
  const n = 8
  let d = ''
  for (let i = 0; i <= n; i++) {
    const x = (width * i) / n
    const cy = boughYWithFlex(x, width, forceX, deflect)
    const half = boughHalfThickness(x, width)
    const y = cy + topFactor * half
    d += i === 0 ? `M${f1(x)} ${f1(y)}` : `L${f1(x)} ${f1(y)}`
  }
  return d
}

/**
 * True 3D-PROJECTED 2-JOINT ARTICULATED GREAT HORNBILL WING (shoulder -> carpal wrist -> broad primaries!)
 * Projects a strictly convex naturalist hornbill wing planform (lx = chord, lz = span) rotated around
 * the shoulder hinge by stroke angle `phi` with real avian stroke-plane sweep and carpal wrist fold:
 * - Mathematically GUARANTEED zero bowtie self-intersection at every stroke phase (affine projection of convex foil)!
 * - Downstroke (lift=-1): huge broad curved wing sweeping DOWN & FORWARD under chest (ref_hornbill_v2 top-right).
 * - High Upstroke (lift=+1): towering broad black-and-white wing sweeping HIGH UP above back (ref bottom-left).
 * - Landing Flare (near + far high): heroic open V-wing flare with fanned primaries (ref bottom-right).
 * - Soaring Glide (near tilted gently out, far soaring high): unmistakable 3D soaring silhouette!
 */
function buildTwoJointWing(
  shoulder: Vec2,
  bodyAngleDeg: number,
  spread: number,
  lift: number,
  fold: number,
  dir: 1 | -1,
  scale = 1.0,
  isFar = false,
): { wingD: string; barD: string; edgeD: string } {
  const bRad = degToRad(bodyAngleDeg)
  const local = (lx: number, ly: number): Vec2 => ({
    x: shoulder.x + dir * (Math.cos(bRad) * lx - Math.sin(bRad) * ly) * scale,
    y: shoulder.y + (Math.sin(bRad) * lx + Math.cos(bRad) * ly) * scale,
  })

  // Folded perched wing landmarks (matching ref_hornbill_v2 top-left!)
  const fRoot = local(2.6, -2.2)
  const fWrist = local(-4.0, -3.8)
  const fTip1 = local(-19.5, 0.4)
  const fTip2 = local(-18.2, 4.2)
  const fTip3 = local(-15.5, 6.4)
  const fTrail = local(-10.8, 7.8)
  const fBase = local(-2.4, 6.2)

  // True 3D flap elevation angle phi:
  // lift = -1 -> phi = +71 deg (deep power downstroke); lift = +1 -> phi = -73 deg (high upstroke!)
  const clift = clamp(lift, -1, 1)
  const phi = -clift * 1.25
  const sinPhi = Math.sin(phi)
  // Real avian inclined stroke plane: downstroke sweeps forward (+), upstroke sweeps back (-);
  // far wing gets natural 3/4 forward-azimuth offset so upstroke & flare form an iconic open V!
  const sweepX = isFar ? 0.34 + 0.14 * sinPhi : -0.34 + 0.44 * sinPhi

  // Project any point (lx = chord, lz = span) on the strictly convex 3D hornbill wing planform into 2D!
  // Outer hand-wing (lz > 12.5) articulates at the carpal wrist with `fold` during upstroke recovery.
  const proj = (lx: number, lz: number): Vec2 => {
    const outer = Math.max(0, lz - 12.0)
    const effZ = lz <= 12.0 ? lz : 12.0 + outer * (1 - fold * 0.22)
    const effX = lx - outer * fold * 0.24
    return {
      x: shoulder.x + dir * (effX + sweepX * effZ) * scale,
      y: shoulder.y + (-0.24 * effX + sinPhi * effZ) * scale,
    }
  }

  // Strictly convex naturalist Great Hornbill wing planform (broad rounded primaries & secondaries!)
  const oRoot = proj(3.0, 0.0)
  const oWrist = proj(4.8, 12.0)
  const oTip1 = proj(3.6, 26.5)
  const oTip2 = proj(-3.2, 26.2)
  const oTip3 = proj(-9.8, 21.8)
  const oTrail = proj(-13.2, 11.8)
  const oBase = proj(-10.2, 0.0)

  const pRoot = { x: lerp(fRoot.x, oRoot.x, spread), y: lerp(fRoot.y, oRoot.y, spread) }
  const pWrist = { x: lerp(fWrist.x, oWrist.x, spread), y: lerp(fWrist.y, oWrist.y, spread) }
  const pTip1 = { x: lerp(fTip1.x, oTip1.x, spread), y: lerp(fTip1.y, oTip1.y, spread) }
  const pTip2 = { x: lerp(fTip2.x, oTip2.x, spread), y: lerp(fTip2.y, oTip2.y, spread) }
  const pTip3 = { x: lerp(fTip3.x, oTip3.x, spread), y: lerp(fTip3.y, oTip3.y, spread) }
  const pTrail = { x: lerp(fTrail.x, oTrail.x, spread), y: lerp(fTrail.y, oTrail.y, spread) }
  const pBase = { x: lerp(fBase.x, oBase.x, spread), y: lerp(fBase.y, oBase.y, spread) }

  // Fixed 6-cubic closed wing silhouette (M + 6C + Z) with realistic broad fan & scalloped primary tips!
  const wingD =
    `M${f1(pRoot.x)} ${f1(pRoot.y)}` +
    `C${f1(lerp(pRoot.x, pWrist.x, 0.55))} ${f1(lerp(pRoot.y, pWrist.y, 0.65))} ${f1(pWrist.x)} ${f1(pWrist.y)} ${f1(pTip1.x)} ${f1(pTip1.y)}` +
    `C${f1(lerp(pTip1.x, pTip2.x, 0.45))} ${f1(lerp(pTip1.y, pTip2.y, 0.55))} ${f1(lerp(pTip1.x, pTip2.x, 0.72))} ${f1(lerp(pTip1.y, pTip2.y, 0.78))} ${f1(pTip2.x)} ${f1(pTip2.y)}` +
    `C${f1(lerp(pTip2.x, pTip3.x, 0.48))} ${f1(lerp(pTip2.y, pTip3.y, 0.55))} ${f1(lerp(pTip2.x, pTip3.x, 0.75))} ${f1(lerp(pTip2.y, pTip3.y, 0.80))} ${f1(pTip3.x)} ${f1(pTip3.y)}` +
    `C${f1(lerp(pTip3.x, pTrail.x, 0.5))} ${f1(lerp(pTip3.y, pTrail.y, 0.5))} ${f1(pTrail.x)} ${f1(pTrail.y)} ${f1(pBase.x)} ${f1(pBase.y)}` +
    `C${f1(lerp(pBase.x, pRoot.x, 0.45))} ${f1(lerp(pBase.y, pRoot.y, 0.45))} ${f1(lerp(pBase.x, pRoot.x, 0.78))} ${f1(lerp(pBase.y, pRoot.y, 0.78))} ${f1(pRoot.x)} ${f1(pRoot.y)}Z`

  // Bold Great Hornbill white median wing-bar arcing smoothly from upper coverts across the broad wing!
  const b0 = { x: lerp(pRoot.x, pBase.x, 0.46), y: lerp(pRoot.y, pBase.y, 0.46) }
  const bMid = { x: lerp(pWrist.x, pTrail.x, 0.42), y: lerp(pWrist.y, pTrail.y, 0.42) }
  const b1 = { x: lerp(pWrist.x, pTip1.x, 0.48), y: lerp(pWrist.y, pTip1.y, 0.48) }
  const b2 = { x: lerp(pWrist.x, pTip2.x, 0.56), y: lerp(pWrist.y, pTip2.y, 0.56) }
  const barD =
    `M${f1(b0.x)} ${f1(b0.y)}` +
    `Q${f1(bMid.x)} ${f1(bMid.y)} ${f1(b1.x)} ${f1(b1.y)}` +
    `L${f1(b2.x)} ${f1(b2.y)}` +
    `Q${f1(lerp(bMid.x, pTrail.x, 0.28))} ${f1(lerp(bMid.y, pTrail.y, 0.28))} ${f1(lerp(pRoot.x, pBase.x, 0.70))} ${f1(lerp(pRoot.y, pBase.y, 0.70))}Z`

  // Crisp white scalloped trailing edge & primary feather tips (ref_hornbill_v2 signature!)
  const e0 = { x: lerp(pBase.x, pTrail.x, 0.22), y: lerp(pBase.y, pTrail.y, 0.22) }
  const e1 = { x: lerp(pTip2.x, pTip1.x, 0.45), y: lerp(pTip2.y, pTip1.y, 0.45) }
  const eIn1 = { x: lerp(e1.x, pWrist.x, 0.22), y: lerp(e1.y, pWrist.y, 0.22) }
  const eIn0 = { x: lerp(e0.x, pRoot.x, 0.22), y: lerp(e0.y, pRoot.y, 0.22) }
  const edgeD =
    `M${f1(e0.x)} ${f1(e0.y)}` +
    `Q${f1(pTip3.x)} ${f1(pTip3.y)} ${f1(e1.x)} ${f1(e1.y)}` +
    `L${f1(eIn1.x)} ${f1(eIn1.y)}` +
    `Q${f1(lerp(pTip3.x, pWrist.x, 0.22))} ${f1(lerp(pTip3.y, pWrist.y, 0.22))} ${f1(eIn0.x)} ${f1(eIn0.y)}Z`

  return { wingD, barD, edgeD }
}

function buildKikoBodyAndTail(p: KikoPose): {
  bodyD: string
  bellyWhiteD: string
  neckD: string
  tailD: string
  tailBandD: string
  legsD: string
  nearWingD: string
  nearBarD: string
  nearEdgeD: string
  farWingD: string
  farBarD: string
  farEdgeD: string
} {
  const rig = computeKikoRig(p)
  const d = p.dir
  const bRad = degToRad(p.bodyAngle)
  const fwd = (len: number): Vec2 => ({ x: d * Math.cos(bRad) * len, y: Math.sin(bRad) * len })
  const up = (len: number): Vec2 => ({ x: d * Math.sin(bRad) * len, y: -Math.cos(bRad) * len })
  const pt = (along: number, dorsal: number): Vec2 => ({
    x: p.cx + fwd(along).x + up(dorsal).x,
    y: p.cy + fwd(along).y + up(dorsal).y,
  })

  // Sleek deep-chested Great Hornbill torso (fixed 4-cubic closed silhouette)
  const chest = pt(11.0, -0.4)
  const backTop = pt(2.4, 8.2)
  const rumpTop = pt(-11.2, 3.8)
  const rumpBot = pt(-10.8, -3.6)
  const belly = pt(0.2, -8.4)

  const bodyD =
    `M${f1(chest.x)} ${f1(chest.y)}` +
    `C${f1(pt(9.8, 6.2).x)} ${f1(pt(9.8, 6.2).y)} ${f1(backTop.x)} ${f1(backTop.y)} ${f1(rumpTop.x)} ${f1(rumpTop.y)}` +
    `C${f1(pt(-12.6, 1.4).x)} ${f1(pt(-12.6, 1.4).y)} ${f1(pt(-12.4, -1.6).x)} ${f1(pt(-12.4, -1.6).y)} ${f1(rumpBot.x)} ${f1(rumpBot.y)}` +
    `C${f1(pt(-5.6, -7.6).x)} ${f1(pt(-5.6, -7.6).y)} ${f1(belly.x)} ${f1(belly.y)} ${f1(pt(8.6, -6.2).x)} ${f1(pt(8.6, -6.2).y)}` +
    `C${f1(pt(11.8, -4.2).x)} ${f1(pt(11.8, -4.2).y)} ${f1(pt(12.0, -2.0).x)} ${f1(pt(12.0, -2.0).y)} ${f1(chest.x)} ${f1(chest.y)}Z`

  // Authentic stark-white lower belly & thigh coverts (visible in ALL 4 views of ref_hornbill_v2!)
  const w0 = pt(-1.2, -4.8)
  const w1 = pt(-10.2, -2.6)
  const w2 = pt(-8.8, -6.2)
  const w3 = pt(-1.8, -8.2)
  const bellyWhiteD =
    `M${f1(w0.x)} ${f1(w0.y)}` +
    `Q${f1(pt(-6.0, -3.2).x)} ${f1(pt(-6.0, -3.2).y)} ${f1(w1.x)} ${f1(w1.y)}` +
    `Q${f1(pt(-11.2, -4.8).x)} ${f1(pt(-11.2, -4.8).y)} ${f1(w2.x)} ${f1(w2.y)}` +
    `Q${f1(pt(-5.2, -7.8).x)} ${f1(pt(-5.2, -7.8).y)} ${f1(w3.x)} ${f1(w3.y)}` +
    `Q${f1(pt(0.0, -6.6).x)} ${f1(pt(0.0, -6.6).y)} ${f1(w0.x)} ${f1(w0.y)}Z`

  // Warm butter-yellow / cream hornbill neck connecting chest & nape smoothly to the head (fixed 2-cubic)
  const nBaseF = pt(10.0, -3.0)
  const nBaseB = pt(4.6, 6.2)
  const nTopF: Vec2 = { x: rig.head.x + d * 4.0, y: rig.head.y + 3.4 }
  const nTopB: Vec2 = { x: rig.head.x - d * 4.2, y: rig.head.y - 1.2 }
  const neckD =
    `M${f1(nBaseF.x)} ${f1(nBaseF.y)}` +
    `C${f1(lerp(nBaseF.x, nTopF.x, 0.5) + d * 1.6)} ${f1(lerp(nBaseF.y, nTopF.y, 0.5))} ${f1(nTopF.x)} ${f1(nTopF.y)} ${f1(nTopB.x)} ${f1(nTopB.y)}` +
    `C${f1(lerp(nTopB.x, nBaseB.x, 0.5) - d * 1.4)} ${f1(lerp(nTopB.y, nBaseB.y, 0.5))} ${f1(nBaseB.x)} ${f1(nBaseB.y)} ${f1(nBaseF.x)} ${f1(nBaseF.y)}Z`

  // Iconic long graduated white Great Hornbill tail (~29px!) with bold black subterminal crossband!
  const tdx = rig.tailEnd.x - rig.rump.x
  const tdy = rig.tailEnd.y - rig.rump.y
  const tlen = Math.hypot(tdx, tdy) || 1
  const tux = tdx / tlen
  const tuy = tdy / tlen
  const tnx = -tuy
  const tny = tux
  const fan = p.tailFan

  const tPt = (along: number, side: number): Vec2 => ({
    x: rig.rump.x + tux * (tlen * along) + tnx * (side * fan),
    y: rig.rump.y + tuy * (tlen * along) + tny * (side * fan),
  })

  const tailD =
    `M${f1(tPt(0.0, 2.4).x)} ${f1(tPt(0.0, 2.4).y)}` +
    `L${f1(tPt(0.94, 5.2).x)} ${f1(tPt(0.94, 5.2).y)}` +
    `Q${f1(tPt(1.06, 0.0).x)} ${f1(tPt(1.06, 0.0).y)} ${f1(tPt(0.94, -5.2).x)} ${f1(tPt(0.94, -5.2).y)}` +
    `L${f1(tPt(0.0, -2.4).x)} ${f1(tPt(0.0, -2.4).y)}Z`

  // Bold black subterminal crossband across 58%..81% of the white tail
  const tailBandD =
    `M${f1(tPt(0.58, 4.1).x)} ${f1(tPt(0.58, 4.1).y)}` +
    `L${f1(tPt(0.81, 4.8).x)} ${f1(tPt(0.81, 4.8).y)}` +
    `Q${f1(tPt(0.85, 0.0).x)} ${f1(tPt(0.85, 0.0).y)} ${f1(tPt(0.81, -4.8).x)} ${f1(tPt(0.81, -4.8).y)}` +
    `L${f1(tPt(0.58, -4.1).x)} ${f1(tPt(0.58, -4.1).y)}` +
    `Q${f1(tPt(0.62, 0.0).x)} ${f1(tPt(0.62, 0.0).y)} ${f1(tPt(0.58, 4.1).x)} ${f1(tPt(0.58, 4.1).y)}Z`

  // Zygodactyl slate-grey legs & grasping talons (single compact path)
  const hipNear = pt(-2.2, -6.2)
  const hipFar = pt(1.0, -6.2)
  const footNear = rig.footAnchor
  const footFar: Vec2 = { x: rig.footAnchor.x + d * 3.2, y: rig.footAnchor.y - 0.5 }
  const legsD =
    `M${f1(hipFar.x)} ${f1(hipFar.y)}L${f1(footFar.x)} ${f1(footFar.y)}` +
    `M${f1(hipNear.x)} ${f1(hipNear.y)}L${f1(footNear.x)} ${f1(footNear.y)}` +
    `M${f1(footNear.x - d * 3.0)} ${f1(footNear.y + 0.4)}Q${f1(footNear.x + d * 1.4)} ${f1(footNear.y - 1.3)} ${f1(footNear.x + d * 4.6)} ${f1(footNear.y + 0.9)}`

  const nearW = buildTwoJointWing(rig.shoulder, p.bodyAngle, p.wingSpread, p.wingLift, p.wingFold, d, 1.0, false)
  const farShoulder: Vec2 = { x: rig.shoulder.x + d * 2.6, y: rig.shoulder.y - 1.4 }
  const farW = buildTwoJointWing(farShoulder, p.bodyAngle, p.wingSpread * 0.96, p.farWingLift, p.farWingFold, d, 0.90, true)

  return {
    bodyD,
    bellyWhiteD,
    neckD,
    tailD,
    tailBandD,
    legsD,
    nearWingD: nearW.wingD,
    nearBarD: nearW.barD,
    nearEdgeD: nearW.edgeD,
    farWingD: farW.wingD,
    farBarD: farW.barD,
    farEdgeD: farW.edgeD,
  }
}

/**
 * Naturalist-reference Great Hornbill head facing RIGHT (mirrored with scale(-1,1) for left):
 * - Concave saddle-topped yellow "bicornis" casque with crisp black front horn & lower margin
 * - Massive smooth banana-curved yellow-to-orange upper bill + pale cream lower mandible base
 * - Velvet-black facial mask framing vivid crimson-ruby eye with ~6.2s natural blink
 */
function shadedKikoHead(alert: boolean, celebratory: boolean, expr: KikoExpression = 'calm'): string {
  const moodHint = alert
    ? `<g opacity="0.88"><circle cx="11.0" cy="-12.2" r="1.05" fill="#d97706"/><circle cx="13.8" cy="-13.6" r="1.25" fill="#f59e0b"/><circle cx="17.0" cy="-14.4" r="1.45" fill="#fbbf24"/></g>`
    : celebratory
      ? `<polygon points="11.6,-16.6 12.5,-14.1 15.0,-13.2 12.5,-12.3 11.6,-9.8 10.7,-12.3 8.2,-13.2 10.7,-14.1" fill="#eab308" opacity="0.74"/>`
      : ''

  const commissure =
    expr === 'happy'
      ? 'M 4.4 0.9 Q 12.4 1.6 20.4 3.4'
      : 'M 4.4 1.1 Q 12.4 1.2 20.4 3.4'

  return (
    // Creamy-yellow crown & nape ruff
    `<ellipse cx="-0.8" cy="-0.4" rx="6.2" ry="5.5" fill="url(#kqCreamNeck)" stroke="#a88a44" stroke-width="0.45"/>` +
    // Velvet-black Great Hornbill facial mask covering cheek, lores & chin
    `<path d="M -1.2 -4.8 C 2.6 -5.0, 5.6 -2.8, 5.4 1.8 C 3.8 3.8, 0.2 3.8, -1.2 1.8 C -2.2 -0.2, -2.2 -3.0, -1.2 -4.8 Z" fill="#171615"/>` +
    // Lower mandible (pale cream base blending to golden tip)
    `<path d="M 4.4 0.9 C 10.8 0.9, 16.4 1.6, 20.6 3.5 C 15.6 3.6, 9.8 3.3, 4.4 2.8 Z" fill="url(#kqLowerBill)" stroke="#92400e" stroke-width="0.45"/>` +
    // Massive banana-curved upper golden-amber bill warming to orange tip!
    `<path d="M 4.2 -3.8 C 11.2 -4.4, 17.6 -1.4, 20.8 3.5 C 16.0 1.7, 10.6 1.0, 4.2 1.0 Z" fill="url(#kqBill)" stroke="#92400e" stroke-width="0.52" stroke-linejoin="round"/>` +
    // Iconic CONCAVE SADDLE-TOPPED "bicornis" yellow casque with sharp black front-horn rim & base trim!
    `<path d="M -0.6 -5.0 C 1.0 -8.2, 4.6 -7.8, 7.6 -7.5 C 9.8 -7.3, 11.6 -8.4, 12.6 -6.2 C 11.4 -4.2, 7.6 -3.5, 3.6 -3.8 Z" fill="url(#kqBill)" stroke="#171615" stroke-width="0.72" stroke-linejoin="round"/>` +
    `<path d="M -0.2 -5.4 Q 5.4 -7.4 12.2 -6.4" fill="none" stroke="#171615" stroke-width="1.05" stroke-linecap="round"/>` +
    `<path d="M 10.8 -7.5 L 12.6 -6.2 L 10.2 -4.4" fill="none" stroke="#171615" stroke-width="0.95" stroke-linecap="round" stroke-linejoin="round"/>` +
    // Bill serrated smile line & sunlit upper bill highlight
    `<path d="${commissure}" fill="none" stroke="#78350f" stroke-width="0.85" stroke-linecap="round"/>` +
    `<path d="M 6.0 -2.6 Q 13.0 -2.2 18.4 1.6" fill="none" stroke="#fef9c3" stroke-width="0.75" stroke-linecap="round" opacity="0.68"/>` +
    // Vivid crimson-ruby eye with crisp catchlight & ~6.2s natural blink!
    `<ellipse cx="1.8" cy="-0.8" rx="1.7" ry="1.75" fill="#b91c1c">` +
    `<animate attributeName="ry" values="1.75;1.75;0.14;1.75;1.75" keyTimes="0;0.93;0.955;0.98;1" dur="6.2s" repeatCount="indefinite"/>` +
    `</ellipse>` +
    `<circle cx="1.9" cy="-0.8" r="0.95" fill="#140c0a"/>` +
    `<circle cx="2.35" cy="-1.3" r="0.52" fill="#ffffff"/>` +
    `<path d="M 0.5 -2.5 Q 1.8 -3.1 3.1 -2.4" fill="none" stroke="#f8fafc" stroke-width="0.6" stroke-linecap="round" opacity="0.72"/>` +
    moodHint
  )
}

export function renderFigBoughLayer(
  width: number,
  poses: readonly KikoPose[] | null,
  durSec: number,
  celebratory: boolean,
): { canopyBack: string; boughMid: string; figTossLayer: string } {
  const staticRibbon = buildFigBoughRibbon(width, width * 0.5, 0)
  const staticShadow = buildFigBoughEdge(width, width * 0.5, 0, 1.08)
  const staticHi = buildFigBoughEdge(width, width * 0.5, 0, -0.72)

  let animRibbon = ''
  let animShadow = ''
  let animHi = ''
  let animLeftLeaf = ''
  let animRightLeaf = ''
  let figTossLayer = ''

  if (poses && poses.length > 1) {
    const dur = `${f1(durSec)}s`
    const dRibbon = poses.map(p => buildFigBoughRibbon(width, p.boughForceX, p.boughDeflect)).join(';')
    const dShadow = poses.map(p => buildFigBoughEdge(width, p.boughForceX, p.boughDeflect, 1.08)).join(';')
    const dHi = poses.map(p => buildFigBoughEdge(width, p.boughForceX, p.boughDeflect, -0.72)).join(';')
    animRibbon = `<animate attributeName="d" values="${dRibbon}" dur="${dur}" fill="freeze" repeatCount="1"/>`
    animShadow = `<animate attributeName="d" values="${dShadow}" dur="${dur}" fill="freeze" repeatCount="1"/>`
    animHi = `<animate attributeName="d" values="${dHi}" dur="${dur}" fill="freeze" repeatCount="1"/>`

    const shakeVals = poses.map(p => f1(p.leafShake)).join(';')
    const shakeNeg = poses.map(p => f1(-p.leafShake)).join(';')
    animLeftLeaf = `<animateTransform attributeName="transform" type="rotate" values="${shakeVals}" dur="${dur}" fill="freeze" repeatCount="1"/>`
    animRightLeaf = `<animateTransform attributeName="transform" type="rotate" values="${shakeNeg}" dur="${dur}" fill="freeze" repeatCount="1"/>`

    // Authentic Great Hornbill mid-hop wild golden-red fig toss & catch!
    if (poses.some(p => p.figTossProg > 0.02)) {
      const fPos = poses.map(p => {
        const g = p.figTossProg
        const rig = computeKikoRig(p)
        const fx = clamp(rig.billTip.x + p.dir * Math.sin(g * Math.PI) * 4, 16, width - 16)
        const fy = clamp(rig.billTip.y - Math.sin(g * Math.PI) * 24, 8, 96)
        return `${f1(fx)},${f1(fy)}`
      })
      const fOp = poses.map(p => {
        const g = p.figTossProg
        return g <= 0.01 || g >= 0.99 ? '0' : f1(Math.sin(g * Math.PI) * 0.95)
      })
      figTossLayer =
        `<g opacity="0"><animate attributeName="opacity" values="${fOp.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<g transform="translate(${fPos[0]})"><animateTransform attributeName="transform" type="translate" values="${fPos.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<circle cx="0" cy="0" r="3.4" fill="#d97757" stroke="#92400e" stroke-width="0.6"/>` +
        `<circle cx="-1.0" cy="-1.0" r="1.0" fill="#fed7aa" opacity="0.82"/>` +
        `</g></g>`
    }
  }

  const yL = boughBaseY(52, width)
  const yR = boughBaseY(width - 54, width)
  const yFig = boughBottomY(width * 0.74, width)
  const sunTint = celebratory
    ? `<ellipse cx="${Math.round(width * 0.5)}" cy="4" rx="140" ry="12" fill="#facc15" opacity="0.06"/>`
    : ''

  const canopyBack =
    `<g class="rainforest-back">` +
    sunTint +
    `<ellipse cx="${Math.round(width * 0.09)}" cy="3" rx="34" ry="7" fill="#2c6b3d" opacity="0.18"/>` +
    `<ellipse cx="${Math.round(width * 0.91)}" cy="3" rx="34" ry="7" fill="#2c6b3d" opacity="0.18"/>` +
    `<g transform="translate(${Math.round(width * 0.74)},${f1(yFig)})" opacity="0.86">` +
    `<path d="M 0 0 Q -2 6 -4 11 M 0 0 Q 3 7 5 12" fill="none" stroke="#472f20" stroke-width="1.1"/>` +
    `<circle cx="-4.5" cy="12.5" r="3.1" fill="#c96442" stroke="#7c2d12" stroke-width="0.55"/>` +
    `<circle cx="5.2" cy="13.5" r="2.8" fill="#d97757" stroke="#7c2d12" stroke-width="0.55"/>` +
    `</g>` +
    `</g>`

  const boughMid =
    `<g class="fig-bough">` +
    `<path d="M 32 ${f1(yL)} Q 45 ${f1(yL - 11)} 62 ${f1(yL - 14)}" fill="none" stroke="#472f20" stroke-width="2.6" stroke-linecap="round"/>` +
    `<path d="M ${width - 32} ${f1(yR)} Q ${width - 45} ${f1(yR - 10)} ${width - 62} ${f1(yR - 13)}" fill="none" stroke="#472f20" stroke-width="2.2" stroke-linecap="round"/>` +
    `<path d="${staticShadow}" fill="none" stroke="#160e09" stroke-width="2.4" stroke-linecap="round" opacity="0.6">${animShadow}</path>` +
    `<path d="${staticRibbon}" fill="url(#kqFigBark)">${animRibbon}</path>` +
    `<path d="${staticHi}" fill="none" stroke="#a67e5e" stroke-width="1.1" stroke-linecap="round" opacity="0.6">${animHi}</path>` +
    `<ellipse cx="${Math.round(width * 0.25)}" cy="${f1(boughTopY(width * 0.25, width) + 0.5)}" rx="13" ry="1.7" fill="#449459" opacity="0.52"/>` +
    `<ellipse cx="${Math.round(width * 0.71)}" cy="${f1(boughTopY(width * 0.71, width) + 0.5)}" rx="11" ry="1.6" fill="#357a47" opacity="0.48"/>` +
    `<g transform="translate(61,${f1(yL - 14)})"><g>${animLeftLeaf}` +
    `<ellipse cx="7.5" cy="-2" rx="10.0" ry="4.2" fill="url(#kqFigLeaf)" transform="rotate(-16 7.5 -2)"/>` +
    `<ellipse cx="-2.4" cy="-6.2" rx="7.2" ry="3.2" fill="#5cb870" transform="rotate(-48 -2.4 -6.2)"/>` +
    `</g></g>` +
    `<g transform="translate(${width - 61},${f1(yR - 13)})"><g>${animRightLeaf}` +
    `<ellipse cx="-7.5" cy="-2" rx="10.0" ry="4.2" fill="url(#kqFigLeaf)" transform="rotate(16 -7.5 -2)"/>` +
    `<ellipse cx="2.4" cy="-6.2" rx="7.2" ry="3.2" fill="#5cb870" transform="rotate(48 2.4 -6.2)"/>` +
    `</g></g>` +
    `</g>`

  return { canopyBack, boughMid, figTossLayer }
}

export function renderKikoScene(
  poses: readonly KikoPose[],
  width: number,
  durSec: number,
  alert: boolean,
  celebratory: boolean,
  vignette: KikoVignette,
  endStance: KikoStance,
  xFrom: number,
  xTo: number,
): { backLayer: string; frontLayer: string } {
  const isAnim = poses.length > 1
  const dur = `${f1(durSec)}s`

  const partsList = poses.map(p => {
    const rig = computeKikoRig(p)
    const parts = buildKikoBodyAndTail(p)
    const shY = boughTopY(p.shadowX, width, p.boughForceX, p.boughDeflect) + 0.5
    return {
      ...parts,
      headPos: `${f1(rig.head.x)},${f1(rig.head.y)}`,
      headAng: f1(p.headAngle * p.dir),
      shadowCx: f1(p.shadowX),
      shadowCy: f1(shY),
      shadowRx: f1(13.0 * p.shadowScale),
      shadowOp: f1(p.shadowOpacity),
    }
  })

  const p0 = partsList[0]!
  const dir = poses[0]!.dir
  const restExpr = poses[poses.length - 1]!.expression ?? 'calm'

  const animAttr = (attr: string, getter: (pt: typeof p0) => string) => {
    if (!isAnim) return ''
    const vals = partsList.map(getter)
    if (vals.every(v => v === vals[0])) return ''
    return `<animate attributeName="${attr}" values="${vals.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>`
  }

  const { backProps, frontProps } = isAnim
    ? renderKikoVignetteProps(vignette, poses, xFrom, xTo, width, dir, endStance, dur)
    : { backProps: '', frontProps: renderStaticKikoRestProp(vignette, poses[0]!, xTo, width, dir) }

  const headContent =
    dir === 1
      ? shadedKikoHead(alert, celebratory, restExpr)
      : `<g transform="scale(-1,1)">${shadedKikoHead(alert, celebratory, restExpr)}</g>`

  const headBlock = isAnim
    ? `<g transform="translate(${p0.headPos})">` +
      `<animateTransform attributeName="transform" type="translate" values="${partsList.map(x => x.headPos).join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      `<g>` +
      `<animateTransform attributeName="transform" type="rotate" values="${partsList.map(x => x.headAng).join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      headContent +
      `</g></g>`
    : `<g transform="translate(${p0.headPos})"><g transform="rotate(${p0.headAng})">${headContent}</g></g>`

  const rim = 'stroke="#6f6b64" stroke-width="0.76" stroke-linejoin="round"'
  const backRim = 'stroke="#4f4c47" stroke-width="0.58" stroke-linejoin="round"'

  const kikoCore =
    `<g class="kiko-actor">` +
    `<ellipse cx="${p0.shadowCx}" cy="${p0.shadowCy}" rx="${p0.shadowRx}" ry="2.0" fill="#0b0806" opacity="${p0.shadowOp}">` +
    animAttr('cx', x => x.shadowCx) +
    animAttr('cy', x => x.shadowCy) +
    animAttr('rx', x => x.shadowRx) +
    animAttr('opacity', x => x.shadowOp) +
    `</ellipse>` +
    `<path d="${p0.farWingD}" fill="url(#kqObsidianBack)" ${backRim}>${animAttr('d', x => x.farWingD)}</path>` +
    `<path d="${p0.farBarD}" fill="url(#kqWhiteFeather)" opacity="0.75">${animAttr('d', x => x.farBarD)}</path>` +
    `<path d="${p0.farEdgeD}" fill="url(#kqWhiteFeather)" opacity="0.82">${animAttr('d', x => x.farEdgeD)}</path>` +
    `<path d="${p0.tailD}" fill="url(#kqWhiteFeather)" stroke="#8b8579" stroke-width="0.55">${animAttr('d', x => x.tailD)}</path>` +
    `<path d="${p0.tailBandD}" fill="#171615">${animAttr('d', x => x.tailBandD)}</path>` +
    `<path d="${p0.legsD}" fill="none" stroke="#6b7280" stroke-width="1.65" stroke-linecap="round">${animAttr('d', x => x.legsD)}</path>` +
    `<path d="${p0.bodyD}" fill="url(#kqObsidian)" ${rim}>${animAttr('d', x => x.bodyD)}</path>` +
    `<path d="${p0.bellyWhiteD}" fill="url(#kqWhiteFeather)">${animAttr('d', x => x.bellyWhiteD)}</path>` +
    `<path d="${p0.neckD}" fill="url(#kqCreamNeck)" stroke="#a88a44" stroke-width="0.45">${animAttr('d', x => x.neckD)}</path>` +
    `<path d="${p0.nearWingD}" fill="url(#kqObsidian)" ${rim}>${animAttr('d', x => x.nearWingD)}</path>` +
    `<path d="${p0.nearBarD}" fill="url(#kqWhiteFeather)">${animAttr('d', x => x.nearBarD)}</path>` +
    `<path d="${p0.nearEdgeD}" fill="url(#kqWhiteFeather)">${animAttr('d', x => x.nearEdgeD)}</path>` +
    headBlock +
    `</g>`

  return {
    backLayer: backProps,
    frontLayer: kikoCore + frontProps,
  }
}

/**
 * Sleeping Kiko when Off (paused):
 * Cozy roosting Great Hornbill fluffed low on the fig bough, long white-and-black banded tail
 * curving gently below, head curved warmly back with golden bill tucked into shoulder feathers.
 */
export function renderSleepingKiko(px: number, width: number, dir: 1 | -1): string {
  const topY = boughTopY(px, width)
  const roostInner =
    `<ellipse cx="0" cy="0.6" rx="14.0" ry="2.1" fill="#0b0806" opacity="0.42"/>` +
    `<path d="M -9.5 -3.5 Q -13.5 9.0 -15.5 22.5 Q -12.4 26.8 -8.6 23.0 Q -7.0 10.0 -5.5 -2.0 Z" fill="url(#kqWhiteFeather)" stroke="#8b8579" stroke-width="0.55"/>` +
    `<path d="M -13.2 11.4 L -14.8 18.4 Q -12.0 19.8 -9.6 18.6 L -8.8 11.8 Z" fill="#171615"/>` +
    `<g>` +
    `<animateTransform attributeName="transform" type="scale" values="1 1; 1.02 0.982; 1 1" dur="4.0s" repeatCount="indefinite"/>` +
    `<ellipse cx="-1.8" cy="-8.4" rx="12.6" ry="7.4" fill="url(#kqObsidian)" stroke="#6f6b64" stroke-width="0.72"/>` +
    `<ellipse cx="-4.0" cy="-2.8" rx="6.2" ry="3.2" fill="url(#kqWhiteFeather)"/>` +
    `<path d="M -10.5 -8.4 Q -3.0 -11.6 3.6 -8.0 L 1.8 -5.8 Q -3.4 -8.4 -9.8 -6.4 Z" fill="url(#kqWhiteFeather)"/>` +
    `<ellipse cx="6.2" cy="-13.0" rx="6.4" ry="5.4" fill="url(#kqCreamNeck)" stroke="#a88a44" stroke-width="0.45"/>` +
    `<path d="M 3.0 -12.8 C -0.4 -12.2, -5.6 -9.8, -7.4 -7.2 C -4.2 -6.4, 0.8 -7.4, 4.2 -9.4 Z" fill="url(#kqBill)" stroke="#92400e" stroke-width="0.55"/>` +
    `<path d="M 5.4 -15.6 C 3.2 -17.0, -0.6 -15.8, -1.8 -13.4 C 0.4 -12.4, 3.0 -12.8, 5.0 -13.6 Z" fill="url(#kqBill)" stroke="#171615" stroke-width="0.65"/>` +
    `<path d="M 5.6 -13.0 Q 7.4 -11.6 9.2 -13.0" fill="none" stroke="#171615" stroke-width="1.2" stroke-linecap="round"/>` +
    `</g>`

  const oriented = dir === -1 ? `<g transform="scale(-1,1)">${roostInner}</g>` : roostInner
  return (
    `<g class="kiko-sleep" transform="translate(${f1(px)},${f1(topY)})">` +
    oriented +
    `<text x="${dir * 17}" y="-21" text-anchor="middle" fill="#9a9991" font-family="ui-monospace,monospace" font-size="8.5" font-weight="700">z` +
    `<animate attributeName="y" values="-20;-29;-20" dur="3.6s" repeatCount="indefinite"/>` +
    `<animate attributeName="opacity" values="0.16;0.78;0.16" dur="3.6s" repeatCount="indefinite"/>` +
    `</text>` +
    `<text x="${dir * 23}" y="-28" text-anchor="middle" fill="#9a9991" font-family="ui-monospace,monospace" font-size="10.5" font-weight="700">Z` +
    `<animate attributeName="y" values="-26;-36;-26" dur="3.6s" begin="0.7s" repeatCount="indefinite"/>` +
    `<animate attributeName="opacity" values="0.12;0.72;0.12" dur="3.6s" begin="0.7s" repeatCount="indefinite"/>` +
    `</text>` +
    `</g>`
  )
}
