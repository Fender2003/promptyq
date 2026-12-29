// 3-layer realistic Great Hornbill (Buceros bicornis) & sunlit tropical fig bough
// SVG 1.1 SMIL renderer for Kiko.
//
// Layering:
//   1. Back layer: distant rainforest canopy silhouette, hanging fig clusters, behind-bird props.
//   2. Bough layer: dynamic flexing tapered tropical fig branch with bark highlight & swaying leaves.
//   3. Front layer: far wing, iconic long white tail with bold black subterminal band, glossy
//      obsidian body & warm cream-gold neck, zygodactyl legs & talons, articulated white-barred
//      near wing, and iconic curved golden-amber bill + double-ridged casque + ruby eye (~6.2s blink).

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
  const sheen = celebratory ? '#46423d' : '#343230'
  return (
    `<defs>` +
    `<linearGradient id="kqObsidian" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="${sheen}"/>` +
    `<stop offset="48%" stop-color="#1b1a19"/>` +
    `<stop offset="100%" stop-color="#0e0d0c"/>` +
    `</linearGradient>` +
    `<linearGradient id="kqObsidianBack" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#272523"/>` +
    `<stop offset="100%" stop-color="#11100f"/>` +
    `</linearGradient>` +
    `<linearGradient id="kqCreamNeck" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#fdf4d7"/>` +
    `<stop offset="65%" stop-color="#edd186"/>` +
    `<stop offset="100%" stop-color="#cda652"/>` +
    `</linearGradient>` +
    `<linearGradient id="kqBill" x1="0" y1="0" x2="1" y2="0.6">` +
    `<stop offset="0%" stop-color="#fde047"/>` +
    `<stop offset="52%" stop-color="#f59e0b"/>` +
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
 * Builds invariant-topology avian wing paths (folded sleek resting wing -> broad arched soaring
 * hornbill wing with bold white median wing-bar & crisp white scalloped trailing flight feathers!).
 */
function buildWingPaths(
  shoulder: Vec2,
  bodyAngleDeg: number,
  spread: number,
  flap: number,
  dir: 1 | -1,
  scale = 1.0,
): { wingD: string; barD: string; edgeD: string } {
  const bRad = degToRad(bodyAngleDeg)
  // Folded rest coordinates (in local forward-right space around shoulder)
  const fx = (lx: number, ly: number): Vec2 => ({
    x: shoulder.x + dir * (Math.cos(bRad) * lx - Math.sin(bRad) * ly) * scale,
    y: shoulder.y + (Math.sin(bRad) * lx + Math.cos(bRad) * ly) * scale,
  })

  const foldRoot = fx(2.0, -1.5)
  const foldLead = fx(-5.2, -3.4)
  const foldTip = fx(-17.8, 1.4)
  const foldTrail = fx(-11.2, 6.2)
  const foldBase = fx(-2.4, 5.4)

  // Unfurled soaring wing coordinates driven smoothly by flap [-1..+1]
  const tipX = shoulder.x - dir * (22.0 + (1 - Math.abs(flap)) * 8.5) * scale
  const tipY = shoulder.y - (flap * 22.0 + 3.0) * scale
  const leadX = lerp(shoulder.x, tipX, 0.48) + dir * 2.5 * scale
  const leadY = lerp(shoulder.y, tipY, 0.56) - (7.5 + flap * 4.0) * scale
  const trailX = lerp(shoulder.x, tipX, 0.55) - dir * 3.5 * scale
  const trailY = lerp(shoulder.y, tipY, 0.46) + (8.2 - flap * 2.5) * scale
  const openBase: Vec2 = { x: shoulder.x - dir * 4.5 * scale, y: shoulder.y + 4.8 * scale }

  const pRoot: Vec2 = { x: lerp(foldRoot.x, shoulder.x + dir * 1.6 * scale, spread), y: lerp(foldRoot.y, shoulder.y - 1.2 * scale, spread) }
  const pLead: Vec2 = { x: lerp(foldLead.x, leadX, spread), y: lerp(foldLead.y, leadY, spread) }
  const pTip: Vec2 = { x: lerp(foldTip.x, tipX, spread), y: lerp(foldTip.y, tipY, spread) }
  const pTrail: Vec2 = { x: lerp(foldTrail.x, trailX, spread), y: lerp(foldTrail.y, trailY, spread) }
  const pBase: Vec2 = { x: lerp(foldBase.x, openBase.x, spread), y: lerp(foldBase.y, openBase.y, spread) }

  // Fixed 4-cubic closed wing silhouette (M + 4C + Z)
  const wingD =
    `M${f1(pRoot.x)} ${f1(pRoot.y)}` +
    `C${f1(lerp(pRoot.x, pLead.x, 0.6))} ${f1(lerp(pRoot.y, pLead.y, 0.7))} ${f1(pLead.x)} ${f1(pLead.y)} ${f1(pTip.x)} ${f1(pTip.y)}` +
    `C${f1(lerp(pTip.x, pTrail.x, 0.45))} ${f1(lerp(pTip.y, pTrail.y, 0.45))} ${f1(pTrail.x)} ${f1(pTrail.y)} ${f1(pBase.x)} ${f1(pBase.y)}` +
    `C${f1(lerp(pBase.x, pRoot.x, 0.4))} ${f1(lerp(pBase.y, pRoot.y, 0.4))} ${f1(lerp(pBase.x, pRoot.x, 0.75))} ${f1(lerp(pBase.y, pRoot.y, 0.75))} ${f1(pRoot.x)} ${f1(pRoot.y)}Z`

  // Signature Great Hornbill cream-white median wing-bar across the upper coverts (M + 2Q + Z)
  const b0: Vec2 = { x: lerp(pRoot.x, pBase.x, 0.46), y: lerp(pRoot.y, pBase.y, 0.46) }
  const bm: Vec2 = { x: lerp(pLead.x, pTrail.x, 0.42), y: lerp(pLead.y, pTrail.y, 0.42) }
  const b1: Vec2 = { x: lerp(pLead.x, pTip.x, 0.56), y: lerp(pLead.y, pTip.y, 0.56) }
  const b2: Vec2 = { x: lerp(pTrail.x, pTip.x, 0.48), y: lerp(pTrail.y, pTip.y, 0.48) }
  const barD =
    `M${f1(b0.x)} ${f1(b0.y)}` +
    `Q${f1(bm.x)} ${f1(bm.y)} ${f1(b1.x)} ${f1(b1.y)}` +
    `L${f1(b2.x)} ${f1(b2.y)}` +
    `Q${f1(lerp(bm.x, pTrail.x, 0.32))} ${f1(lerp(bm.y, pTrail.y, 0.32))} ${f1(lerp(pRoot.x, pBase.x, 0.68))} ${f1(lerp(pRoot.y, pBase.y, 0.68))}Z`

  // Crisp white scalloped trailing edge flight feathers (M + Q + L + Q + Z)
  const e0: Vec2 = { x: lerp(pBase.x, pTrail.x, 0.28), y: lerp(pBase.y, pTrail.y, 0.28) }
  const e1: Vec2 = { x: lerp(pTrail.x, pTip.x, 0.88), y: lerp(pTrail.y, pTip.y, 0.88) }
  const eIn1: Vec2 = { x: lerp(e1.x, pLead.x, 0.22), y: lerp(e1.y, pLead.y, 0.22) }
  const eIn0: Vec2 = { x: lerp(e0.x, pRoot.x, 0.24), y: lerp(e0.y, pRoot.y, 0.24) }
  const edgeD =
    `M${f1(e0.x)} ${f1(e0.y)}` +
    `Q${f1(pTrail.x)} ${f1(pTrail.y)} ${f1(e1.x)} ${f1(e1.y)}` +
    `L${f1(eIn1.x)} ${f1(eIn1.y)}` +
    `Q${f1(lerp(pTrail.x, pLead.x, 0.24))} ${f1(lerp(pTrail.y, pLead.y, 0.24))} ${f1(eIn0.x)} ${f1(eIn0.y)}Z`

  return { wingD, barD, edgeD }
}

function buildKikoBodyAndTail(p: KikoPose): {
  bodyD: string
  neckD: string
  tailD: string
  tailBandD: string
  legsD: string
  nearWingD: string
  nearBarD: string
  nearEdgeD: string
  farWingD: string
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

  // Glossy obsidian hornbill torso (fixed 4-cubic closed silhouette)
  const chest = pt(9.8, -0.5)
  const backTop = pt(2.2, 7.6)
  const rumpTop = pt(-9.6, 3.6)
  const rumpBot = pt(-9.2, -3.2)
  const belly = pt(0.5, -7.8)

  const bodyD =
    `M${f1(chest.x)} ${f1(chest.y)}` +
    `C${f1(pt(8.8, 5.8).x)} ${f1(pt(8.8, 5.8).y)} ${f1(backTop.x)} ${f1(backTop.y)} ${f1(rumpTop.x)} ${f1(rumpTop.y)}` +
    `C${f1(pt(-11.2, 1.4).x)} ${f1(pt(-11.2, 1.4).y)} ${f1(pt(-11.0, -1.6).x)} ${f1(pt(-11.0, -1.6).y)} ${f1(rumpBot.x)} ${f1(rumpBot.y)}` +
    `C${f1(pt(-4.8, -6.8).x)} ${f1(pt(-4.8, -6.8).y)} ${f1(belly.x)} ${f1(belly.y)} ${f1(pt(7.8, -5.6).x)} ${f1(pt(7.8, -5.6).y)}` +
    `C${f1(pt(10.6, -4.0).x)} ${f1(pt(10.6, -4.0).y)} ${f1(pt(10.8, -2.0).x)} ${f1(pt(10.8, -2.0).y)} ${f1(chest.x)} ${f1(chest.y)}Z`

  // Authentic saffron-cream Great Hornbill neck & throat connecting shoulder -> head smoothly (fixed 4-cubic)
  const nBaseF = pt(9.0, -2.4)
  const nBaseB = pt(4.0, 5.4)
  const nTopF: Vec2 = { x: rig.head.x + d * 3.8, y: rig.head.y + 3.2 }
  const nTopB: Vec2 = { x: rig.head.x - d * 3.8, y: rig.head.y - 1.2 }
  const neckD =
    `M${f1(nBaseF.x)} ${f1(nBaseF.y)}` +
    `C${f1(lerp(nBaseF.x, nTopF.x, 0.5) + d * 1.4)} ${f1(lerp(nBaseF.y, nTopF.y, 0.5))} ${f1(nTopF.x)} ${f1(nTopF.y)} ${f1(nTopB.x)} ${f1(nTopB.y)}` +
    `C${f1(lerp(nTopB.x, nBaseB.x, 0.5) - d * 1.2)} ${f1(lerp(nTopB.y, nBaseB.y, 0.5))} ${f1(nBaseB.x)} ${f1(nBaseB.y)} ${f1(nBaseF.x)} ${f1(nBaseF.y)}Z`

  // Iconic long white Great Hornbill tail with bold black subterminal band!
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

  const tL0 = tPt(0.0, 2.2)
  const tL1 = tPt(0.95, 4.4)
  const tTip = tPt(1.06, 0.0)
  const tR1 = tPt(0.95, -4.4)
  const tR0 = tPt(0.0, -2.2)

  const tailD =
    `M${f1(tL0.x)} ${f1(tL0.y)}` +
    `L${f1(tL1.x)} ${f1(tL1.y)}` +
    `Q${f1(tTip.x)} ${f1(tTip.y)} ${f1(tR1.x)} ${f1(tR1.y)}` +
    `L${f1(tR0.x)} ${f1(tR0.y)}Z`

  // Bold velvet-black subterminal crossband across 58%..82% of the white tail!
  const bL0 = tPt(0.56, 3.5)
  const bL1 = tPt(0.80, 4.1)
  const bR1 = tPt(0.80, -4.1)
  const bR0 = tPt(0.56, -3.5)
  const tailBandD =
    `M${f1(bL0.x)} ${f1(bL0.y)}` +
    `L${f1(bL1.x)} ${f1(bL1.y)}` +
    `Q${f1(tPt(0.83, 0).x)} ${f1(tPt(0.83, 0).y)} ${f1(bR1.x)} ${f1(bR1.y)}` +
    `L${f1(bR0.x)} ${f1(bR0.y)}` +
    `Q${f1(tPt(0.59, 0).x)} ${f1(tPt(0.59, 0).y)} ${f1(bL0.x)} ${f1(bL0.y)}Z`

  // Zygodactyl legs & grasping talons (single compact path M L M L M Q)
  const hipNear = pt(-1.6, -5.6)
  const hipFar = pt(1.2, -5.6)
  const footNear = rig.footAnchor
  const footFar: Vec2 = { x: rig.footAnchor.x + d * 3.0, y: rig.footAnchor.y - 0.5 }
  const legsD =
    `M${f1(hipFar.x)} ${f1(hipFar.y)}L${f1(footFar.x)} ${f1(footFar.y)}` +
    `M${f1(hipNear.x)} ${f1(hipNear.y)}L${f1(footNear.x)} ${f1(footNear.y)}` +
    `M${f1(footNear.x - d * 2.8)} ${f1(footNear.y + 0.4)}Q${f1(footNear.x + d * 1.4)} ${f1(footNear.y - 1.2)} ${f1(footNear.x + d * 4.4)} ${f1(footNear.y + 0.8)}`

  const nearW = buildWingPaths(rig.shoulder, p.bodyAngle, p.wingSpread, p.wingFlap, d, 1.0)
  const farShoulder: Vec2 = { x: rig.shoulder.x + d * 2.2, y: rig.shoulder.y - 1.2 }
  const farW = buildWingPaths(farShoulder, p.bodyAngle, p.wingSpread * 0.92, p.farWingFlap, d, 0.88)

  return {
    bodyD,
    neckD,
    tailD,
    tailBandD,
    legsD,
    nearWingD: nearW.wingD,
    nearBarD: nearW.barD,
    nearEdgeD: nearW.edgeD,
    farWingD: farW.wingD,
    farEdgeD: farW.edgeD,
  }
}

/**
 * Iconic Great Hornbill (Buceros bicornis) head facing RIGHT (flip with scale(-1,1) for left):
 * warm cream-gold crown & cheek, velvet-black facial mask, massive curved golden-amber bill,
 * sculpted flat-topped casque with signature black rim, and ruby-amber eye with ~6.2s blink!
 */
function shadedKikoHead(alert: boolean, celebratory: boolean, expr: KikoExpression = 'calm'): string {
  const moodHint = alert
    ? `<g opacity="0.88"><circle cx="10.4" cy="-11.0" r="1.05" fill="#d97706"/><circle cx="13.2" cy="-12.4" r="1.25" fill="#f59e0b"/><circle cx="16.4" cy="-13.2" r="1.45" fill="#fbbf24"/></g>`
    : celebratory
      ? `<polygon points="10.8,-15.4 11.7,-12.9 14.2,-12.0 11.7,-11.1 10.8,-8.6 9.9,-11.1 7.4,-12.0 9.9,-12.9" fill="#eab308" opacity="0.76"/>`
      : ''

  const billSmile =
    expr === 'happy'
      ? 'M 4.4 0.8 Q 10.6 2.2 15.8 1.5'
      : 'M 4.4 1.0 Q 10.4 1.5 15.8 1.5'

  return (
    // Warm cream-gold hornbill head & fluffy nape
    `<ellipse cx="-0.4" cy="-0.4" rx="5.8" ry="5.2" fill="url(#kqCreamNeck)" stroke="#a88a44" stroke-width="0.45"/>` +
    // Signature Great Hornbill velvet-black facial mask around eye & bill base
    `<path d="M -0.8 -4.4 C 2.4 -4.6, 5.2 -2.6, 5.0 1.4 C 3.4 3.4, 0.2 3.2, -1.0 1.2 C -1.8 -0.6, -1.8 -2.8, -0.8 -4.4 Z" fill="#171615"/>` +
    // Massive curved golden-amber Great Hornbill bill!
    `<path d="M 3.8 -3.4 C 9.2 -3.6, 14.2 -1.2, 16.4 1.6 C 13.6 3.0, 8.6 3.2, 3.8 2.4 Z" fill="url(#kqBill)" stroke="#92400e" stroke-width="0.55" stroke-linejoin="round"/>` +
    // Iconic flat-topped double-ridged yellow casque perched atop the upper bill with black rim!
    `<path d="M 0.6 -4.6 C 2.6 -7.6, 8.6 -7.8, 10.8 -5.4 C 9.4 -3.6, 6.2 -3.0, 3.2 -3.2 Z" fill="url(#kqBill)" stroke="#171615" stroke-width="0.7" stroke-linejoin="round"/>` +
    `<path d="M 1.2 -5.0 Q 5.8 -7.8 10.4 -5.4" fill="none" stroke="#171615" stroke-width="1.05" stroke-linecap="round"/>` +
    // Bill curved tomia line & subtle sunlit sheen
    `<path d="${billSmile}" fill="none" stroke="#78350f" stroke-width="0.85" stroke-linecap="round"/>` +
    `<path d="M 5.6 -2.2 Q 10.6 -1.6 14.4 0.5" fill="none" stroke="#fef08a" stroke-width="0.75" stroke-linecap="round" opacity="0.65"/>` +
    // Lively ruby-amber hornbill eye with delicate white eyelashes & natural ~6.2s blink!
    `<ellipse cx="1.8" cy="-0.6" rx="1.65" ry="1.75" fill="#991b1b">` +
    `<animate attributeName="ry" values="1.75;1.75;0.14;1.75;1.75" keyTimes="0;0.93;0.955;0.98;1" dur="6.2s" repeatCount="indefinite"/>` +
    `</ellipse>` +
    `<circle cx="1.9" cy="-0.6" r="0.95" fill="#140c0a"/>` +
    `<circle cx="2.35" cy="-1.1" r="0.52" fill="#ffffff"/>` +
    `<path d="M 0.6 -2.3 Q 1.8 -2.9 3.0 -2.2" fill="none" stroke="#f8fafc" stroke-width="0.65" stroke-linecap="round" opacity="0.75"/>` +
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

    // Iconic Great Hornbill mid-hop wild golden-fig toss!
    if (poses.some(p => p.figTossProg > 0.02)) {
      const fPos = poses.map(p => {
        const g = p.figTossProg
        const rig = computeKikoRig(p)
        const fx = lerp(rig.billTip.x, rig.billTip.x + p.dir * 4, Math.sin(g * Math.PI))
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
        `<circle cx="0" cy="0" r="3.4" fill="#d97757" stroke="#92400e" stroke-width="0.65"/>` +
        `<circle cx="-1.0" cy="-1.0" r="1.0" fill="#fed7aa" opacity="0.8"/>` +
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
    // Subtle hanging wild fig cluster beneath right bough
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
    // Left swaying tropical fig leaves
    `<g transform="translate(61,${f1(yL - 14)})"><g>${animLeftLeaf}` +
    `<ellipse cx="7.5" cy="-2" rx="10.0" ry="4.2" fill="url(#kqFigLeaf)" transform="rotate(-16 7.5 -2)"/>` +
    `<ellipse cx="-2.4" cy="-6.2" rx="7.2" ry="3.2" fill="#5cb870" transform="rotate(-48 -2.4 -6.2)"/>` +
    `</g></g>` +
    // Right swaying tropical fig leaves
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
      shadowRx: f1(12.5 * p.shadowScale),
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

  const rim = 'stroke="#6f6b64" stroke-width="0.78" stroke-linejoin="round"'
  const backRim = 'stroke="#4f4c47" stroke-width="0.6" stroke-linejoin="round"'

  const kikoCore =
    `<g class="kiko-actor">` +
    `<ellipse cx="${p0.shadowCx}" cy="${p0.shadowCy}" rx="${p0.shadowRx}" ry="2.0" fill="#0b0806" opacity="${p0.shadowOp}">` +
    animAttr('cx', x => x.shadowCx) +
    animAttr('cy', x => x.shadowCy) +
    animAttr('rx', x => x.shadowRx) +
    animAttr('opacity', x => x.shadowOp) +
    `</ellipse>` +
    `<path d="${p0.farWingD}" fill="url(#kqObsidianBack)" ${backRim}>${animAttr('d', x => x.farWingD)}</path>` +
    `<path d="${p0.farEdgeD}" fill="url(#kqWhiteFeather)" opacity="0.82">${animAttr('d', x => x.farEdgeD)}</path>` +
    `<path d="${p0.tailD}" fill="url(#kqWhiteFeather)" stroke="#8b8579" stroke-width="0.55">${animAttr('d', x => x.tailD)}</path>` +
    `<path d="${p0.tailBandD}" fill="#171615">${animAttr('d', x => x.tailBandD)}</path>` +
    `<path d="${p0.legsD}" fill="none" stroke="#6b7280" stroke-width="1.65" stroke-linecap="round">${animAttr('d', x => x.legsD)}</path>` +
    `<path d="${p0.bodyD}" fill="url(#kqObsidian)" ${rim}>${animAttr('d', x => x.bodyD)}</path>` +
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
 * Authentic roosting hornbill posture — fluffed low over its talons on the fig bough, long white
 * banded tail hanging peacefully below, head curved gently back with golden bill tucked snugly
 * against its glossy black shoulder feathers! Upright z/Z outside scale(-1,1), mood suppressed.
 */
export function renderSleepingKiko(px: number, width: number, dir: 1 | -1): string {
  const topY = boughTopY(px, width)
  const roostInner =
    `<ellipse cx="0" cy="0.6" rx="13.5" ry="2.1" fill="#0b0806" opacity="0.42"/>` +
    // Long white tail with iconic black subterminal band curving softly beneath the bough
    `<path d="M -9.5 -3.5 Q -13.5 9.0 -15.5 22.0 Q -12.6 26.2 -8.8 22.8 Q -7.2 10.0 -5.5 -2.0 Z" fill="url(#kqWhiteFeather)" stroke="#8b8579" stroke-width="0.55"/>` +
    `<path d="M -13.2 11.2 L -14.8 18.2 Q -12.0 19.6 -9.8 18.4 L -8.9 11.6 Z" fill="#171615"/>` +
    `<g>` +
    `<animateTransform attributeName="transform" type="scale" values="1 1; 1.02 0.982; 1 1" dur="4.0s" repeatCount="indefinite"/>` +
    // Cozy fluffed obsidian body + folded wing with crisp white wing-bar
    `<ellipse cx="-1.8" cy="-8.2" rx="12.2" ry="7.2" fill="url(#kqObsidian)" stroke="#6f6b64" stroke-width="0.72"/>` +
    `<path d="M -10.2 -8.2 Q -3.0 -11.4 3.4 -7.8 L 1.6 -5.6 Q -3.4 -8.2 -9.6 -6.2 Z" fill="url(#kqWhiteFeather)"/>` +
    // Cream-gold head tucked warmly over shoulder + peaceful closed eye + nestled golden bill & casque
    `<ellipse cx="6.2" cy="-12.8" rx="6.2" ry="5.4" fill="url(#kqCreamNeck)" stroke="#a88a44" stroke-width="0.45"/>` +
    `<path d="M 3.2 -12.6 C 0.2 -12.0, -4.6 -9.8, -6.2 -7.4 C -3.4 -6.6, 1.0 -7.6, 4.2 -9.4 Z" fill="url(#kqBill)" stroke="#92400e" stroke-width="0.55"/>` +
    `<path d="M 5.4 -15.4 C 3.2 -16.8, -0.4 -15.6, -1.6 -13.2 C 0.6 -12.2, 3.0 -12.6, 5.0 -13.4 Z" fill="url(#kqBill)" stroke="#171615" stroke-width="0.65"/>` +
    `<path d="M 5.6 -12.8 Q 7.4 -11.4 9.2 -12.8" fill="none" stroke="#171615" stroke-width="1.2" stroke-linecap="round"/>` +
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
