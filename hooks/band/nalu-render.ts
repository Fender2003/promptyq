// 3-layer naturalist-reference Humpback Whale (Megaptera novaeangliae) & sunlit ocean wave
// SVG 1.1 SMIL renderer for Nalu v2.
//
// Anatomical accuracy directly grounded in Megaptera novaeangliae reference:
// - Broad, heavy, flat-topped head with prominent rostrum & chin tubercles
// - Articulated hinged lower jaw & expanding grooved ventral throat pleats for real lunge-feeding!
// - Authentic low-set whale eye right above the rear corner of the long sweeping mouthline (~6.2s blink)
// - Long scalloped white-edged pectoral flippers (~1/3 total body length) + far inner-white pectoral flipper
// - Small falcate dorsal fin sitting on a low dorsal hump 2/3 along the back
// - TRUE HORIZONTAL 3/4-perspective notched crescent tail flukes sweeping backward & undulating vertically!
// - Lively darting school of small silver fish during lunge-feeding + billowing twin V-shaped blowhole spout!

import {
  HEIGHT,
  computeNaluRig,
  f1,
  isDeepNaluStance,
  lerp,
  waveBaseY,
  waveYWithSwell,
} from './nalu-types'
import type { NaluExpression, NaluPose, NaluStance, NaluVignette, Vec2 } from './nalu-types'
import { renderNaluVignetteProps, renderStaticNaluRestProp } from './nalu-vignettes'

export function naluSvgDefs(celebratory: boolean): string {
  const dorsalTop = celebratory ? '#5a768a' : '#4a6273'
  return (
    `<defs>` +
    `<linearGradient id="nqBody" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="${dorsalTop}"/>` +
    `<stop offset="44%" stop-color="#2c3d4b"/>` +
    `<stop offset="100%" stop-color="#17222b"/>` +
    `</linearGradient>` +
    `<linearGradient id="nqBodyBack" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#dce7f0"/>` +
    `<stop offset="68%" stop-color="#9cb2c4"/>` +
    `<stop offset="100%" stop-color="#3c5263"/>` +
    `</linearGradient>` +
    `<linearGradient id="nqBelly" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#f2f6fa"/>` +
    `<stop offset="62%" stop-color="#cfdce6"/>` +
    `<stop offset="100%" stop-color="#8ca3b5"/>` +
    `</linearGradient>` +
    `<linearGradient id="nqFinTop" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0%" stop-color="#384c5c"/>` +
    `<stop offset="55%" stop-color="#243340"/>` +
    `<stop offset="100%" stop-color="#16212b"/>` +
    `</linearGradient>` +
    `<linearGradient id="nqFinEdge" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#f4f8fb"/>` +
    `<stop offset="100%" stop-color="#c3d5e3"/>` +
    `</linearGradient>` +
    `<linearGradient id="nqBaleen" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#47333a"/>` +
    `<stop offset="100%" stop-color="#23191e"/>` +
    `</linearGradient>` +
    `<linearGradient id="nqWaterFill" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#38bdf8" stop-opacity="0.14"/>` +
    `<stop offset="55%" stop-color="#0ea5e9" stop-opacity="0.06"/>` +
    `<stop offset="100%" stop-color="#0369a1" stop-opacity="0.01"/>` +
    `</linearGradient>` +
    `<linearGradient id="nqWaveLine" x1="0" y1="0" x2="1" y2="0">` +
    `<stop offset="0%" stop-color="#7dd3fc" stop-opacity="0.18"/>` +
    `<stop offset="22%" stop-color="#bae6fd" stop-opacity="0.72"/>` +
    `<stop offset="50%" stop-color="#7dd3fc" stop-opacity="0.82"/>` +
    `<stop offset="78%" stop-color="#bae6fd" stop-opacity="0.72"/>` +
    `<stop offset="100%" stop-color="#7dd3fc" stop-opacity="0.18"/>` +
    `</linearGradient>` +
    `<linearGradient id="nqSpout" x1="0" y1="1" x2="0" y2="0">` +
    `<stop offset="0%" stop-color="#e0f2fe" stop-opacity="0.84"/>` +
    `<stop offset="60%" stop-color="#bae6fd" stop-opacity="0.46"/>` +
    `<stop offset="100%" stop-color="#f0f9ff" stop-opacity="0.04"/>` +
    `</linearGradient>` +
    `</defs>`
  )
}

function segNormalUp(from: Vec2, to: Vec2, dir: 1 | -1): Vec2 {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const len = Math.hypot(dx, dy) || 1
  return { x: (dir * dy) / len, y: (-dir * dx) / len }
}

function offsetPt(base: Vec2, n: Vec2, amt: number): Vec2 {
  return { x: base.x + n.x * amt, y: base.y + n.y * amt }
}

function buildWhalePaths(p: NaluPose): {
  bodyD: string
  baleenD: string
  bellyD: string
  pleatsD: string
  farFlukeD: string
  nearFlukeD: string
  nearFinD: string
  nearFinWhiteD: string
  farFinD: string
} {
  const rig = computeNaluRig(p)
  const d = p.dir
  const jaw = p.jawOpen

  const nHead = segNormalUp(rig.shoulder, rig.rostrumTip, d)
  const nSh = segNormalUp(rig.mid, rig.head, d)
  const nMid = segNormalUp(rig.dorsal, rig.shoulder, d)
  const nDor = segNormalUp(rig.peduncle, rig.mid, d)
  const nPed = segNormalUp(rig.tailBase, rig.dorsal, d)
  const nJaw = segNormalUp(rig.head, rig.jawTip, d)

  // Upper rostrum & flat-topped knobby whale head -> broad convex back -> small falcate dorsal fin -> muscular peduncle
  const tip = rig.rostrumTip
  const browTop = offsetPt(rig.head, nHead, 7.0)
  const shTop = offsetPt(rig.shoulder, nSh, 11.4)
  const midTop = offsetPt(rig.mid, nMid, 11.6)
  // Signature Humpback dorsal hump + small falcate curved dorsal fin at 2/3 length!
  const finFront = offsetPt(rig.dorsal, nDor, 9.6)
  const finPeak: Vec2 = {
    x: rig.dorsal.x + nDor.x * 13.0 - d * nDor.y * 2.8,
    y: rig.dorsal.y + nDor.y * 13.0 + d * nDor.x * 2.8,
  }
  const pedTop = offsetPt(rig.peduncle, nPed, 4.6)
  const tailTop = offsetPt(rig.tailBase, nPed, 2.0)
  const tailBot = offsetPt(rig.tailBase, nPed, -1.9)
  const pedBot = offsetPt(rig.peduncle, nPed, -4.0)
  const dorBot = offsetPt(rig.dorsal, nDor, -6.2)
  const midBot = offsetPt(rig.mid, nMid, -10.2 - jaw * 2.6)
  const shBot = offsetPt(rig.shoulder, nSh, -11.6 - jaw * 6.4)
  const jawBot = offsetPt(rig.head, nJaw, -8.4 - jaw * 6.2)
  const chinKnob = offsetPt(rig.jawTip, nJaw, -2.6)
  const mouthCorner = offsetPt(rig.head, nHead, -1.6)

  // Full whale body silhouette with articulated opening jaw when lunge-feeding (fixed M + 9C + Z topology!)
  const bodyD =
    `M${f1(tip.x)} ${f1(tip.y)}` +
    `C${f1(lerp(tip.x, browTop.x, 0.52))} ${f1(lerp(tip.y, browTop.y, 0.78))} ${f1(browTop.x)} ${f1(browTop.y)} ${f1(shTop.x)} ${f1(shTop.y)}` +
    `C${f1(lerp(shTop.x, midTop.x, 0.5))} ${f1(lerp(shTop.y, midTop.y, 0.6))} ${f1(midTop.x)} ${f1(midTop.y)} ${f1(finFront.x)} ${f1(finFront.y)}` +
    `C${f1(finPeak.x)} ${f1(finPeak.y)} ${f1(lerp(finPeak.x, pedTop.x, 0.42))} ${f1(lerp(finPeak.y, pedTop.y, 0.52))} ${f1(pedTop.x)} ${f1(pedTop.y)}` +
    `C${f1(lerp(pedTop.x, tailTop.x, 0.5))} ${f1(lerp(pedTop.y, tailTop.y, 0.5))} ${f1(tailTop.x)} ${f1(tailTop.y)} ${f1(tailBot.x)} ${f1(tailBot.y)}` +
    `C${f1(lerp(tailBot.x, pedBot.x, 0.5))} ${f1(lerp(tailBot.y, pedBot.y, 0.5))} ${f1(pedBot.x)} ${f1(pedBot.y)} ${f1(dorBot.x)} ${f1(dorBot.y)}` +
    `C${f1(lerp(dorBot.x, midBot.x, 0.55))} ${f1(lerp(dorBot.y, midBot.y, 0.55))} ${f1(midBot.x)} ${f1(midBot.y)} ${f1(shBot.x)} ${f1(shBot.y)}` +
    `C${f1(lerp(shBot.x, jawBot.x, 0.52))} ${f1(lerp(shBot.y, jawBot.y, 0.58))} ${f1(jawBot.x)} ${f1(jawBot.y)} ${f1(chinKnob.x)} ${f1(chinKnob.y)}` +
    `C${f1(lerp(chinKnob.x, rig.jawTip.x, 0.7))} ${f1(lerp(chinKnob.y, rig.jawTip.y, 0.7))} ${f1(lerp(rig.jawTip.x, mouthCorner.x, 0.35))} ${f1(lerp(rig.jawTip.y, mouthCorner.y, 0.35))} ${f1(mouthCorner.x)} ${f1(mouthCorner.y)}` +
    `C${f1(lerp(mouthCorner.x, tip.x, 0.45))} ${f1(lerp(mouthCorner.y, tip.y, 0.45))} ${f1(lerp(mouthCorner.x, tip.x, 0.8))} ${f1(lerp(mouthCorner.y, tip.y, 0.8))} ${f1(tip.x)} ${f1(tip.y)}Z`

  // Dusky baleen interior wedge visible when jawOpen > 0 (collapses cleanly into mouthline when closed; M + 2Q + Z)
  const baleenD =
    `M${f1(mouthCorner.x)} ${f1(mouthCorner.y)}` +
    `Q${f1(lerp(mouthCorner.x, tip.x, 0.55))} ${f1(lerp(mouthCorner.y, tip.y, 0.55))} ${f1(lerp(mouthCorner.x, tip.x, 0.88))} ${f1(lerp(mouthCorner.y, tip.y, 0.88))}` +
    `Q${f1(lerp(tip.x, rig.jawTip.x, 0.5))} ${f1(lerp(tip.y, rig.jawTip.y, 0.5))} ${f1(lerp(mouthCorner.x, rig.jawTip.x, 0.86))} ${f1(lerp(mouthCorner.y, rig.jawTip.y, 0.86))}Z`

  // Creamy-white pleated ventral throat & lower belly (ballooning gracefully when lunge-feeding! Fixed M + 4C + Z)
  const bStart = offsetPt(rig.jawTip, nJaw, -0.5)
  const bHead = offsetPt(rig.head, nJaw, -3.2 - jaw * 1.4)
  const bSh = offsetPt(rig.shoulder, nSh, -4.6 - jaw * 1.6)
  const bMid = offsetPt(rig.mid, nMid, -5.6)
  const bDor = offsetPt(rig.dorsal, nDor, -6.0)

  const bellyD =
    `M${f1(bStart.x)} ${f1(bStart.y)}` +
    `C${f1(bHead.x)} ${f1(bHead.y)} ${f1(bSh.x)} ${f1(bSh.y)} ${f1(bMid.x)} ${f1(bMid.y)}` +
    `C${f1(lerp(bMid.x, bDor.x, 0.5))} ${f1(lerp(bMid.y, bDor.y, 0.5))} ${f1(bDor.x)} ${f1(bDor.y)} ${f1(midBot.x)} ${f1(midBot.y)}` +
    `C${f1(lerp(midBot.x, shBot.x, 0.5))} ${f1(lerp(midBot.y, shBot.y, 0.5))} ${f1(shBot.x)} ${f1(shBot.y)} ${f1(jawBot.x)} ${f1(jawBot.y)}` +
    `C${f1(lerp(jawBot.x, chinKnob.x, 0.5))} ${f1(lerp(jawBot.y, chinKnob.y, 0.5))} ${f1(chinKnob.x)} ${f1(chinKnob.y)} ${f1(bStart.x)} ${f1(bStart.y)}Z`

  // 4 realistic humpback ventral throat pleat grooves combined into 1 compact path (M C M C M C M C)
  const pleat = (frac: number): string => {
    const p0 = offsetPt(rig.jawTip, nJaw, lerp(-1.2, -2.5, frac))
    const p1 = offsetPt(rig.head, nJaw, lerp(-4.2 - jaw * 2.2, -7.8 - jaw * 5.2, frac))
    const p2 = offsetPt(rig.shoulder, nSh, lerp(-5.8 - jaw * 2.2, -10.8 - jaw * 5.4, frac))
    const p3 = offsetPt(rig.mid, nMid, lerp(-6.2, -9.4 - jaw * 1.8, frac))
    return `M${f1(p0.x)} ${f1(p0.y)}C${f1(p1.x)} ${f1(p1.y)} ${f1(p2.x)} ${f1(p2.y)} ${f1(p3.x)} ${f1(p3.y)}`
  }
  const pleatsD = pleat(0.18) + pleat(0.42) + pleat(0.66) + pleat(0.88)

  // TRUE HORIZONTAL 3/4-PERSPECTIVE HUMPBACK TAIL FLUKES (matching ref_whale top-left & bottom-left!)
  // Both broad scalloped lobes sweep BACKWARD in horizontal perspective (NOT a vertical shark tail!)
  const fAng = rig.flukeAngleRad
  const sp = p.flukePerspective
  const fBack = (len: number): Vec2 => ({ x: -d * Math.cos(fAng) * len, y: -Math.sin(fAng) * len })
  const fUp = (len: number): Vec2 => ({ x: d * Math.sin(fAng) * len, y: -Math.cos(fAng) * len })
  const fPt = (back: number, vert: number): Vec2 => ({
    x: rig.tailBase.x + fBack(back).x + fUp(vert * sp).x,
    y: rig.tailBase.y + fBack(back).y + fUp(vert * sp).y,
  })

  // Far fluke lobe peeking gracefully behind & slightly upward/back in 3/4 perspective (M + 3C + Z)
  const fRoot = fPt(0.5, 0.8)
  const fLead = fPt(7.5, 5.8)
  const fTip = fPt(15.5, 4.6)
  const fNotch = fPt(9.2, 0.2)
  const farFlukeD =
    `M${f1(fRoot.x)} ${f1(fRoot.y)}` +
    `C${f1(fLead.x)} ${f1(fLead.y)} ${f1(fPt(12.2, 6.2).x)} ${f1(fPt(12.2, 6.2).y)} ${f1(fTip.x)} ${f1(fTip.y)}` +
    `C${f1(fPt(13.2, 2.2).x)} ${f1(fPt(13.2, 2.2).y)} ${f1(fPt(11.0, 0.6).x)} ${f1(fPt(11.0, 0.6).y)} ${f1(fNotch.x)} ${f1(fNotch.y)}` +
    `C${f1(fPt(6.0, -0.4).x)} ${f1(fPt(6.0, -0.4).y)} ${f1(fPt(2.6, 0.0).x)} ${f1(fPt(2.6, 0.0).y)} ${f1(fRoot.x)} ${f1(fRoot.y)}Z`

  // Near fluke lobe sweeping gracefully backward & downward in rich 3/4 perspective with scalloped concave margin (M + 3C + Z)
  const nRoot = fPt(0.0, 0.4)
  const nTip = fPt(19.5, -8.8)
  const nTrail = fPt(11.2, -3.2)
  const nearFlukeD =
    `M${f1(nRoot.x)} ${f1(nRoot.y)}` +
    `C${f1(fPt(5.5, -1.0).x)} ${f1(fPt(5.5, -1.0).y)} ${f1(fPt(13.5, -3.4).x)} ${f1(fPt(13.5, -3.4).y)} ${f1(nTip.x)} ${f1(nTip.y)}` +
    `C${f1(fPt(15.2, -6.2).x)} ${f1(fPt(15.2, -6.2).y)} ${f1(nTrail.x)} ${f1(nTrail.y)} ${f1(fNotch.x)} ${f1(fNotch.y)}` +
    `C${f1(fPt(5.8, -0.8).x)} ${f1(fPt(5.8, -0.8).y)} ${f1(fPt(2.4, -0.6).x)} ${f1(fPt(2.4, -0.6).y)} ${f1(nRoot.x)} ${f1(nRoot.y)}Z`

  // Iconic long scalloped Humpback pectoral flipper (~30.5px = 1/3 total length!) with white leading-edge tubercles!
  const buildFlipper = (
    base: Vec2,
    fTip: Vec2,
    curve: number,
    wScale: number,
  ): { fullD: string; edgeD: string } => {
    const fdx = fTip.x - base.x
    const fdy = fTip.y - base.y
    const flen = Math.hypot(fdx, fdy) || 1
    const ux = fdx / flen
    const uy = fdy / flen
    // Perpendicular pointing toward the forward/leading edge of the flipper
    const lx = d * uy
    const ly = -d * ux

    const pt = (along: number, side: number): Vec2 => ({
      x: base.x + ux * (flen * along) + lx * (side * wScale + Math.sin(along * Math.PI) * curve * 3.8),
      y: base.y + uy * (flen * along) + ly * (side * wScale + Math.sin(along * Math.PI) * curve * 3.8),
    })

    const rLead = pt(0.0, 2.8)
    const l1 = pt(0.32, 4.4)
    const l2 = pt(0.70, 3.2)
    const tEnd = pt(1.0, 0.2)
    const t2 = pt(0.72, -2.0)
    const t1 = pt(0.32, -2.8)
    const rTrail = pt(0.0, -2.4)

    const fullD =
      `M${f1(rLead.x)} ${f1(rLead.y)}` +
      `C${f1(l1.x)} ${f1(l1.y)} ${f1(l2.x)} ${f1(l2.y)} ${f1(tEnd.x)} ${f1(tEnd.y)}` +
      `C${f1(t2.x)} ${f1(t2.y)} ${f1(t1.x)} ${f1(t1.y)} ${f1(rTrail.x)} ${f1(rTrail.y)}` +
      `C${f1(pt(-0.08, -1.2).x)} ${f1(pt(-0.08, -1.2).y)} ${f1(pt(-0.08, 1.4).x)} ${f1(pt(-0.08, 1.4).y)} ${f1(rLead.x)} ${f1(rLead.y)}Z`

    // Bright scalloped white leading edge strip characteristic of humpback flippers (M + 2C + Z)
    const edgeD =
      `M${f1(pt(0.06, 2.7).x)} ${f1(pt(0.06, 2.7).y)}` +
      `C${f1(pt(0.34, 4.5).x)} ${f1(pt(0.34, 4.5).y)} ${f1(pt(0.72, 3.3).x)} ${f1(pt(0.72, 3.3).y)} ${f1(tEnd.x)} ${f1(tEnd.y)}` +
      `C${f1(pt(0.70, 1.2).x)} ${f1(pt(0.70, 1.2).y)} ${f1(pt(0.32, 1.8).x)} ${f1(pt(0.32, 1.8).y)} ${f1(pt(0.06, 2.7).x)} ${f1(pt(0.06, 2.7).y)}Z`

    return { fullD, edgeD }
  }

  const nearF = buildFlipper(rig.nearFinBase, rig.nearFinTip, p.nearFinCurve, 1.0)
  const farF = buildFlipper(rig.farFinBase, rig.farFinTip, 0.2, 0.88)

  return {
    bodyD,
    baleenD,
    bellyD,
    pleatsD,
    farFlukeD,
    nearFlukeD,
    nearFinD: nearF.fullD,
    nearFinWhiteD: nearF.edgeD,
    farFinD: farF.fullD,
  }
}

/**
 * Refined naturalist Humpback head features facing RIGHT (mirrored with scale(-1,1) for left):
 * - Prominent upper-rostrum & chin tubercles
 * - Low-set calm ocean eye right above the rear mouth corner (~6.2s natural blink)
 * - Subtle optional mood hint (quiet amber thought bubbles on alert, refined gold sparkle on >=80)
 */
function shadedNaluHead(alert: boolean, celebratory: boolean, expr: NaluExpression = 'calm'): string {
  const moodHint = alert
    ? `<g opacity="0.88"><circle cx="11.0" cy="-11.0" r="1.05" fill="#d97706"/><circle cx="13.8" cy="-12.4" r="1.25" fill="#f59e0b"/><circle cx="17.0" cy="-13.2" r="1.45" fill="#fbbf24"/></g>`
    : celebratory
      ? `<polygon points="11.4,-14.8 12.3,-12.4 14.7,-11.5 12.3,-10.6 11.4,-8.2 10.5,-10.6 8.1,-11.5 10.5,-12.4" fill="#eab308" opacity="0.72"/>`
      : ''

  const lidPath =
    expr === 'happy'
      ? 'M -3.8 -1.2 Q -1.8 -2.4 0.4 -1.0'
      : 'M -3.8 -1.4 Q -1.8 -2.0 0.4 -1.2'

  return (
    // Iconic rows of sensory humpback tubercles along the broad flat rostrum!
    `<circle cx="15.2" cy="-1.8" r="1.15" fill="#647f94" opacity="0.9"/>` +
    `<circle cx="11.6" cy="-3.2" r="1.2" fill="#647f94" opacity="0.9"/>` +
    `<circle cx="7.8" cy="-4.4" r="1.2" fill="#647f94" opacity="0.88"/>` +
    `<circle cx="3.8" cy="-5.2" r="1.1" fill="#647f94" opacity="0.84"/>` +
    `<circle cx="13.4" cy="-0.4" r="0.9" fill="#526c80" opacity="0.82"/>` +
    `<circle cx="9.4" cy="-1.8" r="0.9" fill="#526c80" opacity="0.82"/>` +
    // Subtle sunlit highlight along the upper rostrum brow ridge
    `<path d="M 15.8 -1.6 Q 8.4 -5.4 -1.4 -6.0" fill="none" stroke="#9db8cc" stroke-width="0.85" stroke-linecap="round" opacity="0.52"/>` +
    // Authentic low-set whale eye tucked right above the rear corner of the mouthline
    `<ellipse cx="-1.8" cy="0.6" rx="2.9" ry="2.2" fill="#3a4f60" opacity="0.58"/>` +
    `<ellipse cx="-1.8" cy="0.6" rx="1.65" ry="1.65" fill="#0c141c">` +
    `<animate attributeName="ry" values="1.65;1.65;0.14;1.65;1.65" keyTimes="0;0.93;0.955;0.98;1" dur="6.2s" repeatCount="indefinite"/>` +
    `</ellipse>` +
    `<circle cx="-1.3" cy="0.1" r="0.56" fill="#ffffff"/>` +
    `<path d="${lidPath}" fill="none" stroke="#7c98ad" stroke-width="0.6" stroke-linecap="round" opacity="0.62"/>` +
    moodHint
  )
}

function buildWaveRibbonPath(
  width: number,
  forceX: number,
  deflect: number,
  phase: number,
  closedFill: boolean,
): string {
  const n = 10
  let d = ''
  for (let i = 0; i <= n; i++) {
    const x = (width * i) / n
    const y = waveYWithSwell(x, width, forceX, deflect, phase)
    d += i === 0 ? `M${f1(x)} ${f1(y)}` : `L${f1(x)} ${f1(y)}`
  }
  return closedFill ? `${d}L${width} ${HEIGHT}L0 ${HEIGHT}Z` : d
}

export function renderOceanLayer(
  width: number,
  poses: readonly NaluPose[] | null,
  durSec: number,
  celebratory: boolean,
): { oceanBack: string; waveFront: string; oceanFx: string } {
  const staticFill = buildWaveRibbonPath(width, width * 0.5, 0, 0, true)
  const staticCrest = buildWaveRibbonPath(width, width * 0.5, 0, 0, false)
  const staticSub = buildWaveRibbonPath(width, width * 0.5, 0, 0.9, false)

  let animFill = ''
  let animCrest = ''
  let animSub = ''
  let oceanFx = ''

  if (poses && poses.length > 1) {
    const dur = `${f1(durSec)}s`
    const dFill = poses.map(p => buildWaveRibbonPath(width, p.waveForceX, p.waveDeflect, p.wavePhase, true)).join(';')
    const dCrest = poses.map(p => buildWaveRibbonPath(width, p.waveForceX, p.waveDeflect, p.wavePhase, false)).join(';')
    const dSub = poses.map(p => buildWaveRibbonPath(width, p.waveForceX, p.waveDeflect * 0.6, p.wavePhase + 0.9, false)).join(';')
    animFill = `<animate attributeName="d" values="${dFill}" dur="${dur}" fill="freeze" repeatCount="1"/>`
    animCrest = `<animate attributeName="d" values="${dCrest}" dur="${dur}" fill="freeze" repeatCount="1"/>`
    animSub = `<animate attributeName="d" values="${dSub}" dur="${dur}" fill="freeze" repeatCount="1"/>`

    // Lush heart-shaped billowing V-spout mist rising from Nalu's blowhole (matching ref_whale bottom-right!)
    if (poses.some(p => p.spoutProg > 0.02)) {
      const spPos = poses.map(p => {
        const rig = computeNaluRig(p)
        return `${f1(rig.blowhole.x)},${f1(rig.blowhole.y)}`
      })
      const spOp = poses.map(p => {
        const g = p.spoutProg
        return g <= 0.01 || g >= 0.99 ? '0' : f1(Math.sin(g * Math.PI) * 0.88)
      })
      const spScale = poses.map(p => {
        const g = p.spoutProg
        const sx = 0.35 + g * 1.05
        const sy = 0.28 + Math.sin(g * Math.PI) * 1.15
        return `${f1(sx)} ${f1(sy)}`
      })
      oceanFx +=
        `<g opacity="0">` +
        `<animate attributeName="opacity" values="${spOp.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<g transform="translate(${spPos[0]})">` +
        `<animateTransform attributeName="transform" type="translate" values="${spPos.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<g><animateTransform attributeName="transform" type="scale" values="${spScale.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<path d="M 0 0 C -1 -14 -7 -26 -14 -24 C -10 -15 -3 -8 0 0 Z" fill="url(#nqSpout)"/>` +
        `<path d="M 0 0 C 1 -14 7 -26 14 -24 C 10 -15 3 -8 0 0 Z" fill="url(#nqSpout)"/>` +
        `<path d="M 0 0 C -1 -14 -7 -24 -13 -21 M 0 0 C 1 -14 7 -24 13 -21" fill="none" stroke="#e0f2fe" stroke-width="1.6" stroke-linecap="round" opacity="0.72"/>` +
        `<circle cx="-9" cy="-24" r="3.4" fill="#e0f2fe" opacity="0.38"/>` +
        `<circle cx="9" cy="-24" r="3.4" fill="#e0f2fe" opacity="0.38"/>` +
        `<circle cx="0" cy="-26" r="2.8" fill="#f0f9ff" opacity="0.34"/>` +
        `</g></g></g>`
    }

    // Lively darting school of tiny silver fish during lunge-feeding & bubble-netting (matching ref_whale bottom-left!)
    if (poses.some(p => p.fishFeedProg > 0.02)) {
      const dir = poses[0]!.dir
      const fFlip = dir === -1 ? ' transform="scale(-1,1)"' : ''
      const fishPos = poses.map(p => {
        const g = p.fishFeedProg
        const rig = computeNaluRig(p)
        // School swims ahead of Nalu, then funnels smoothly right into the open engulfment mouth!
        const startX = p.fishFeedX + dir * 24
        const startY = waveBaseY(startX, width) + 18
        const gather = Math.min(1, g * 1.45)
        const fx = lerp(startX, rig.rostrumTip.x + dir * 4, gather * 0.72)
        const fy = lerp(startY, (rig.rostrumTip.y + rig.jawTip.y) * 0.5, gather * 0.72) + Math.sin(g * Math.PI * 5) * 3.0
        return `${f1(fx)},${f1(fy)}`
      })
      const fishOp = poses.map(p => {
        const g = p.fishFeedProg
        if (g <= 0.01 || g >= 0.99) return '0'
        // Fade cleanly as Nalu smoothly scoops & closes its jaw!
        const envIn = Math.min(1, g / 0.16)
        const envOut = g > 0.58 ? Math.max(0, 1 - (g - 0.58) / 0.24) : 1
        return f1(envIn * envOut * 0.94)
      })
      const fishShape = (x: number, y: number, sc: number, col: string) =>
        `<g transform="translate(${x},${y}) scale(${sc})">` +
        `<path d="M 4 0 C 2 -1.8 -1.8 -1.7 -4 0 C -1.8 1.7 2 1.8 4 0 Z" fill="${col}" stroke="#64748b" stroke-width="0.35"/>` +
        `<polygon points="-3.6,0 -6.0,-1.8 -5.4,0 -6.0,1.8" fill="${col}"/>` +
        `<circle cx="2.2" cy="-0.4" r="0.45" fill="#0f172a"/>` +
        `</g>`

      oceanFx +=
        `<g opacity="0">` +
        `<animate attributeName="opacity" values="${fishOp.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<g transform="translate(${fishPos[0]})">` +
        `<animateTransform attributeName="transform" type="translate" values="${fishPos.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<g${fFlip}>` +
        fishShape(-8, -7, 0.95, '#e2e8f0') +
        fishShape(4, -9, 0.85, '#f8fafc') +
        fishShape(-2, -1, 1.0, '#f1f5f9') +
        fishShape(10, -3, 0.85, '#cbd5e1') +
        fishShape(-9, 5, 0.88, '#e2e8f0') +
        fishShape(3, 6, 0.9, '#f1f5f9') +
        fishShape(12, 4, 0.78, '#cbd5e1') +
        `</g></g></g>`
    }

    // Translucent ocean breach & re-entry cascading water splash droplets
    if (poses.some(p => p.splashProg > 0.02)) {
      const sx0 = poses.find(p => p.splashProg > 0.02)?.splashX ?? width * 0.5
      const sy0 = waveBaseY(sx0, width)
      const d1Pos = poses.map(p => {
        const g = p.splashProg
        return `${f1(p.splashX - 10 - g * 16)},${f1(sy0 - Math.sin(g * Math.PI) * 18)}`
      })
      const d2Pos = poses.map(p => {
        const g = p.splashProg
        return `${f1(p.splashX + 10 + g * 16)},${f1(sy0 - Math.sin(g * Math.PI) * 16)}`
      })
      const dOp = poses.map(p => {
        const g = p.splashProg
        return g <= 0.01 || g >= 0.99 ? '0' : f1(Math.sin(g * Math.PI) * 0.82)
      })
      oceanFx +=
        `<g opacity="0"><animate attributeName="opacity" values="${dOp.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<g transform="translate(${d1Pos[0]})"><animateTransform attributeName="transform" type="translate" values="${d1Pos.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<ellipse cx="0" cy="0" rx="3.0" ry="1.6" fill="#bae6fd" transform="rotate(-26)"/><circle cx="-5" cy="4" r="1.4" fill="#e0f2fe"/>` +
        `</g></g>` +
        `<g opacity="0"><animate attributeName="opacity" values="${dOp.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<g transform="translate(${d2Pos[0]})"><animateTransform attributeName="transform" type="translate" values="${d2Pos.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<ellipse cx="0" cy="0" rx="2.8" ry="1.5" fill="#bae6fd" transform="rotate(26)"/><circle cx="5" cy="4" r="1.4" fill="#e0f2fe"/>` +
        `</g></g>`
    }

    // Authentic humpback bubble-net rising spiral curtain
    if (poses.some(p => p.bubbleProg > 0.02)) {
      const b1 = poses.map(p => {
        const g = p.bubbleProg
        return `${f1(p.bubbleX - 16 + Math.sin(g * Math.PI * 3) * 6)},${f1(lerp(96, 46, g))}`
      })
      const b2 = poses.map(p => {
        const g = p.bubbleProg
        return `${f1(p.bubbleX + 14 + Math.cos(g * Math.PI * 3) * 6)},${f1(lerp(98, 48, g))}`
      })
      const bOp = poses.map(p => {
        const g = p.bubbleProg
        return g <= 0.01 || g >= 0.99 ? '0' : f1(Math.sin(g * Math.PI) * 0.8)
      })
      oceanFx +=
        `<g opacity="0"><animate attributeName="opacity" values="${bOp.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<g transform="translate(${b1[0]})"><animateTransform attributeName="transform" type="translate" values="${b1.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<circle cx="0" cy="0" r="2.6" fill="none" stroke="#bae6fd" stroke-width="0.95"/><circle cx="6" cy="6" r="1.7" fill="none" stroke="#e0f2fe" stroke-width="0.8"/>` +
        `</g></g>` +
        `<g opacity="0"><animate attributeName="opacity" values="${bOp.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<g transform="translate(${b2[0]})"><animateTransform attributeName="transform" type="translate" values="${b2.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<circle cx="0" cy="0" r="2.3" fill="none" stroke="#bae6fd" stroke-width="0.95"/><circle cx="-5" cy="6" r="1.5" fill="none" stroke="#e0f2fe" stroke-width="0.8"/>` +
        `</g></g>`
    }
  }

  const sunTint = celebratory
    ? `<ellipse cx="${Math.round(width * 0.5)}" cy="4" rx="140" ry="12" fill="#facc15" opacity="0.06"/>`
    : ''

  const oceanBack =
    `<g class="ocean-back">` +
    sunTint +
    `<polygon points="${Math.round(width * 0.22)},46 ${Math.round(width * 0.29)},46 ${Math.round(width * 0.34)},112 ${Math.round(width * 0.25)},112" fill="#bae6fd" opacity="0.04"/>` +
    `<polygon points="${Math.round(width * 0.66)},46 ${Math.round(width * 0.72)},46 ${Math.round(width * 0.77)},112 ${Math.round(width * 0.69)},112" fill="#bae6fd" opacity="0.035"/>` +
    `<path d="${staticFill}" fill="url(#nqWaterFill)">${animFill}</path>` +
    `<path d="M 26 112 Q 22 94 29 78 Q 33 68 27 58" fill="none" stroke="#2d7a6e" stroke-width="1.5" stroke-linecap="round" opacity="0.32"/>` +
    `<path d="M ${width - 26} 112 Q ${width - 21} 96 ${width - 29} 80 Q ${width - 32} 70 ${width - 26} 60" fill="none" stroke="#2d7a6e" stroke-width="1.4" stroke-linecap="round" opacity="0.28"/>` +
    `</g>`

  const waveFront =
    `<g class="ocean-surface">` +
    `<path d="${staticCrest}" fill="none" stroke="url(#nqWaveLine)" stroke-width="2.1" stroke-linecap="round">${animCrest}</path>` +
    `<g transform="translate(0,3.6)" opacity="0.34">` +
    `<path d="${staticSub}" fill="none" stroke="#7dd3fc" stroke-width="1.05" stroke-dasharray="22 18 12 20" stroke-linecap="round">${animSub}</path>` +
    `</g>` +
    `</g>`

  return { oceanBack, waveFront, oceanFx }
}

export function renderNaluScene(
  poses: readonly NaluPose[],
  width: number,
  durSec: number,
  alert: boolean,
  celebratory: boolean,
  vignette: NaluVignette,
  endStance: NaluStance,
  xFrom: number,
  xTo: number,
): { backLayer: string; whaleLayer: string; frontProps: string } {
  const isAnim = poses.length > 1
  const dur = `${f1(durSec)}s`

  const partsList = poses.map(p => {
    const rig = computeNaluRig(p)
    const paths = buildWhalePaths(p)
    return {
      ...paths,
      headPos: `${f1(rig.head.x)},${f1(rig.head.y)}`,
      headAng: f1(rig.headAngleDeg * p.dir),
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

  const staticRestProp = isAnim ? '' : renderStaticNaluRestProp(vignette, poses[0]!, xTo, width, dir)
  const { backProps, frontProps } = isAnim
    ? renderNaluVignetteProps(vignette, poses, xFrom, xTo, width, dir, endStance, dur)
    : vignette === 'floating_driftwood_tern'
      ? { backProps: '', frontProps: staticRestProp }
      : { backProps: staticRestProp, frontProps: '' }

  const headContent =
    dir === 1
      ? shadedNaluHead(alert, celebratory, restExpr)
      : `<g transform="scale(-1,1)">${shadedNaluHead(alert, celebratory, restExpr)}</g>`

  const headBlock = isAnim
    ? `<g transform="translate(${p0.headPos})">` +
      `<animateTransform attributeName="transform" type="translate" values="${partsList.map(x => x.headPos).join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      `<g>` +
      `<animateTransform attributeName="transform" type="rotate" values="${partsList.map(x => x.headAng).join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      headContent +
      `</g></g>`
    : `<g transform="translate(${p0.headPos})"><g transform="rotate(${p0.headAng})">${headContent}</g></g>`

  const rim = 'stroke="#789ab3" stroke-width="0.78" stroke-linejoin="round"'
  const backRim = 'stroke="#557085" stroke-width="0.55" stroke-linejoin="round"'

  const whaleLayer =
    `<g class="nalu-actor">` +
    `<path d="${p0.farFinD}" fill="url(#nqBodyBack)" ${backRim}>${animAttr('d', x => x.farFinD)}</path>` +
    `<path d="${p0.farFlukeD}" fill="#22303c" ${backRim}>${animAttr('d', x => x.farFlukeD)}</path>` +
    `<path d="${p0.baleenD}" fill="url(#nqBaleen)">${animAttr('d', x => x.baleenD)}</path>` +
    `<path d="${p0.bodyD}" fill="url(#nqBody)" ${rim}>${animAttr('d', x => x.bodyD)}</path>` +
    `<path d="${p0.bellyD}" fill="url(#nqBelly)">${animAttr('d', x => x.bellyD)}</path>` +
    `<path d="${p0.pleatsD}" fill="none" stroke="#647c91" stroke-width="0.6" stroke-linecap="round" opacity="0.58">${animAttr('d', x => x.pleatsD)}</path>` +
    `<path d="${p0.nearFlukeD}" fill="url(#nqBody)" ${rim}>${animAttr('d', x => x.nearFlukeD)}</path>` +
    `<path d="${p0.nearFinD}" fill="url(#nqFinTop)" ${rim}>${animAttr('d', x => x.nearFinD)}</path>` +
    `<path d="${p0.nearFinWhiteD}" fill="url(#nqFinEdge)">${animAttr('d', x => x.nearFinWhiteD)}</path>` +
    headBlock +
    `</g>`

  return { backLayer: backProps, whaleLayer, frontProps }
}

/**
 * Sleeping Nalu when Off (paused):
 * Peaceful buoyant horizontal "logging" nap at or just beneath the sunlit waterline,
 * calm closed eye, gentle slow 4.4s breathing scale pulse, upright z/Z outside scale(-1,1),
 * and mood hints suppressed.
 */
export function renderSleepingNalu(
  px: number,
  width: number,
  dir: 1 | -1,
  stance: NaluStance,
): string {
  const wy = waveBaseY(px, width)
  const deepNap = isDeepNaluStance(stance)
  const sleepPose: NaluPose = {
    dir: 1,
    cx: 0,
    cy: 0,
    pitch: deepNap ? -6 : -1,
    spineBend: 4,
    jawOpen: 0,
    tailPhase: 6,
    flukePitch: -4,
    flukePerspective: 0.92,
    nearFinAngle: 6,
    nearFinCurve: 0.25,
    farFinAngle: 10,
    spoutProg: 0,
    splashProg: 0,
    splashX: 0,
    bubbleProg: 0,
    bubbleX: 0,
    fishFeedProg: 0,
    fishFeedX: 0,
    waveForceX: 0,
    waveDeflect: 0,
    wavePhase: 0,
  }

  const rig = computeNaluRig(sleepPose)
  const paths = buildWhalePaths(sleepPose)
  const rim = 'stroke="#789ab3" stroke-width="0.75" stroke-linejoin="round"'
  const anchorY = deepNap ? wy + 26.5 : wy + 9.5
  const eyeX = rig.eyePos.x
  const eyeY = rig.eyePos.y

  const bodyInner =
    `<g>` +
    `<animateTransform attributeName="transform" type="scale" values="1 1; 1.014 0.988; 1 1" dur="4.4s" repeatCount="indefinite"/>` +
    `<path d="${paths.farFinD}" fill="url(#nqBodyBack)" stroke="#557085" stroke-width="0.55"/>` +
    `<path d="${paths.farFlukeD}" fill="#22303c" stroke="#557085" stroke-width="0.55"/>` +
    `<path d="${paths.bodyD}" fill="url(#nqBody)" ${rim}/>` +
    `<path d="${paths.bellyD}" fill="url(#nqBelly)"/>` +
    `<path d="${paths.pleatsD}" fill="none" stroke="#647c91" stroke-width="0.58" stroke-linecap="round" opacity="0.52"/>` +
    `<path d="${paths.nearFlukeD}" fill="url(#nqBody)" ${rim}/>` +
    `<path d="${paths.nearFinD}" fill="url(#nqFinTop)" ${rim}/>` +
    `<path d="${paths.nearFinWhiteD}" fill="url(#nqFinEdge)"/>` +
    `<g transform="translate(${f1(eyeX)},${f1(eyeY)}) rotate(${f1(rig.headAngleDeg)})">` +
    `<path d="M -2.2 0.2 Q 0.0 1.8 2.2 0.2" fill="none" stroke="#0c141c" stroke-width="1.2" stroke-linecap="round"/>` +
    `</g>` +
    `</g>`

  const oriented = dir === -1 ? `<g transform="scale(-1,1)">${bodyInner}</g>` : bodyInner
  const zx = dir * 28
  const zy = deepNap ? -26 : -17

  return (
    `<g class="nalu-sleep" transform="translate(${f1(px)},${f1(anchorY)})">` +
    oriented +
    `<text x="${f1(zx)}" y="${f1(zy)}" text-anchor="middle" fill="#9a9991" font-family="ui-monospace,monospace" font-size="8.5" font-weight="700">z` +
    `<animate attributeName="y" values="${f1(zy)};${f1(zy - 9)};${f1(zy)}" dur="3.8s" repeatCount="indefinite"/>` +
    `<animate attributeName="opacity" values="0.16;0.78;0.16" dur="3.8s" repeatCount="indefinite"/>` +
    `</text>` +
    `<text x="${f1(zx + dir * 6)}" y="${f1(zy - 7)}" text-anchor="middle" fill="#9a9991" font-family="ui-monospace,monospace" font-size="10.5" font-weight="700">Z` +
    `<animate attributeName="y" values="${f1(zy - 6)};${f1(zy - 16)};${f1(zy - 6)}" dur="3.8s" begin="0.75s" repeatCount="indefinite"/>` +
    `<animate attributeName="opacity" values="0.12;0.72;0.12" dur="3.8s" begin="0.75s" repeatCount="indefinite"/>` +
    `</text>` +
    `</g>`
  )
}
