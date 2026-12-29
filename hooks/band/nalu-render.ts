// 3-layer realistic Humpback Whale (Megaptera novaeangliae) & translucent sunlit ocean wave
// SVG 1.1 SMIL renderer for Nalu.
//
// Layering:
//   1. Back layer: subtle sunlit caustic shafts, delicate far-edge kelp hints, behind-whale props.
//   2. Whale layer: far pectoral flipper, articulated 5-segment whale body with falcate dorsal fin,
//      ventral throat pleats, notched crescent tail flukes, scalloped white-edged near pectoral
//      flipper, and expressive tubercle-rimmed head with ~6.2s natural blink.
//   3. Front waterline & FX layer: flexing translucent ocean surface wave ribbon, soft seafoam
//      crest, spout mist plume, breach droplets, bubble-net rings, and crisp dev/ocean props.

import {
  HEIGHT,
  computeNaluRig,
  degToRad,
  f1,
  isDeepNaluStance,
  lerp,
  waveBaseY,
  waveYWithSwell,
} from './nalu-types'
import type { NaluExpression, NaluPose, NaluStance, NaluVignette, Vec2 } from './nalu-types'
import { renderNaluVignetteProps, renderStaticNaluRestProp } from './nalu-vignettes'

export function naluSvgDefs(celebratory: boolean): string {
  const dorsalTop = celebratory ? '#4c7ca3' : '#3a6285'
  return (
    `<defs>` +
    `<linearGradient id="nqBody" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="${dorsalTop}"/>` +
    `<stop offset="48%" stop-color="#223c54"/>` +
    `<stop offset="100%" stop-color="#132333"/>` +
    `</linearGradient>` +
    `<linearGradient id="nqBodyBack" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#1b3247"/>` +
    `<stop offset="100%" stop-color="#0f1d2b"/>` +
    `</linearGradient>` +
    `<linearGradient id="nqBelly" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#eaf2f8"/>` +
    `<stop offset="65%" stop-color="#c3d4e3"/>` +
    `<stop offset="100%" stop-color="#8da7bc"/>` +
    `</linearGradient>` +
    `<linearGradient id="nqFinWhite" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0%" stop-color="#eff6fc"/>` +
    `<stop offset="55%" stop-color="#c9dceb"/>` +
    `<stop offset="100%" stop-color="#5d82a0"/>` +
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
    `<stop offset="0%" stop-color="#e0f2fe" stop-opacity="0.8"/>` +
    `<stop offset="100%" stop-color="#bae6fd" stop-opacity="0.08"/>` +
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

function buildWhaleBodyPaths(p: NaluPose): {
  bodyD: string
  bellyD: string
  pleatsD: string
  flukesD: string
  flukeMarkD: string
  nearFinD: string
  farFinD: string
} {
  const rig = computeNaluRig(p)
  const d = p.dir

  // Local dorsal-up unit normals at every spine station (continuous smooth silhouette!)
  const nHead = segNormalUp(rig.shoulder, rig.rostrum, d)
  const nSh = segNormalUp(rig.mid, rig.head, d)
  const nMid = segNormalUp(rig.dorsal, rig.shoulder, d)
  const nDor = segNormalUp(rig.peduncle, rig.mid, d)
  const nPed = segNormalUp(rig.tailBase, rig.dorsal, d)
  const nTail = segNormalUp(rig.flukeTip, rig.peduncle, d)

  const tip = rig.rostrum
  const browTop = offsetPt(rig.head, nHead, 7.2)
  const shTop = offsetPt(rig.shoulder, nSh, 11.8)
  const midTop = offsetPt(rig.mid, nMid, 12.0)
  // Signature Humpback low dorsal hump + small falcate dorsal fin!
  const finFront = offsetPt(rig.dorsal, nDor, 9.8)
  const finPeak: Vec2 = {
    x: rig.dorsal.x + nDor.x * 13.0 - d * nDor.y * 2.8,
    y: rig.dorsal.y + nDor.y * 13.0 + d * nDor.x * 2.8,
  }
  const pedTop = offsetPt(rig.peduncle, nPed, 5.0)
  const tailTop = offsetPt(rig.tailBase, nTail, 2.5)
  const tailBot = offsetPt(rig.tailBase, nTail, -2.4)
  const pedBot = offsetPt(rig.peduncle, nPed, -4.5)
  const dorBot = offsetPt(rig.dorsal, nDor, -7.2)
  const midBot = offsetPt(rig.mid, nMid, -11.2)
  const shBot = offsetPt(rig.shoulder, nSh, -12.4)
  const jawBot = offsetPt(rig.head, nHead, -9.0)
  const chinTip = offsetPt(rig.rostrum, nHead, -1.8)

  // Exact fixed 8-cubic closed topology (M + 8C + Z) for silky Blink SMIL morphing
  const bodyD =
    `M${f1(tip.x)} ${f1(tip.y)}` +
    `C${f1(lerp(tip.x, browTop.x, 0.55))} ${f1(lerp(tip.y, browTop.y, 0.85))} ${f1(browTop.x)} ${f1(browTop.y)} ${f1(shTop.x)} ${f1(shTop.y)}` +
    `C${f1(lerp(shTop.x, midTop.x, 0.55))} ${f1(lerp(shTop.y, midTop.y, 0.65))} ${f1(midTop.x)} ${f1(midTop.y)} ${f1(finFront.x)} ${f1(finFront.y)}` +
    `C${f1(finPeak.x)} ${f1(finPeak.y)} ${f1(lerp(finPeak.x, pedTop.x, 0.45))} ${f1(lerp(finPeak.y, pedTop.y, 0.55))} ${f1(pedTop.x)} ${f1(pedTop.y)}` +
    `C${f1(lerp(pedTop.x, tailTop.x, 0.5))} ${f1(lerp(pedTop.y, tailTop.y, 0.5))} ${f1(tailTop.x)} ${f1(tailTop.y)} ${f1(tailBot.x)} ${f1(tailBot.y)}` +
    `C${f1(lerp(tailBot.x, pedBot.x, 0.5))} ${f1(lerp(tailBot.y, pedBot.y, 0.5))} ${f1(pedBot.x)} ${f1(pedBot.y)} ${f1(dorBot.x)} ${f1(dorBot.y)}` +
    `C${f1(lerp(dorBot.x, midBot.x, 0.55))} ${f1(lerp(dorBot.y, midBot.y, 0.55))} ${f1(midBot.x)} ${f1(midBot.y)} ${f1(shBot.x)} ${f1(shBot.y)}` +
    `C${f1(lerp(shBot.x, jawBot.x, 0.55))} ${f1(lerp(shBot.y, jawBot.y, 0.6))} ${f1(jawBot.x)} ${f1(jawBot.y)} ${f1(chinTip.x)} ${f1(chinTip.y)}` +
    `C${f1(lerp(chinTip.x, tip.x, 0.4))} ${f1(lerp(chinTip.y, tip.y, 0.4))} ${f1(lerp(chinTip.x, tip.x, 0.7))} ${f1(lerp(chinTip.y, tip.y, 0.7))} ${f1(tip.x)} ${f1(tip.y)}Z`

  // Ventral silvery-ivory throat & belly contour (exact 4-cubic closed topology)
  const bStart = offsetPt(rig.rostrum, nHead, -1.3)
  const bJaw = offsetPt(rig.head, nHead, -3.2)
  const bSh = offsetPt(rig.shoulder, nSh, -4.6)
  const bMid = offsetPt(rig.mid, nMid, -4.8)
  const bEnd = offsetPt(rig.dorsal, nDor, -6.2)

  const bellyD =
    `M${f1(bStart.x)} ${f1(bStart.y)}` +
    `C${f1(bJaw.x)} ${f1(bJaw.y)} ${f1(bSh.x)} ${f1(bSh.y)} ${f1(bMid.x)} ${f1(bMid.y)}` +
    `C${f1(lerp(bMid.x, bEnd.x, 0.5))} ${f1(lerp(bMid.y, bEnd.y, 0.5))} ${f1(bEnd.x)} ${f1(bEnd.y)} ${f1(midBot.x)} ${f1(midBot.y)}` +
    `C${f1(lerp(midBot.x, shBot.x, 0.5))} ${f1(lerp(midBot.y, shBot.y, 0.5))} ${f1(shBot.x)} ${f1(shBot.y)} ${f1(jawBot.x)} ${f1(jawBot.y)}` +
    `C${f1(lerp(jawBot.x, chinTip.x, 0.5))} ${f1(lerp(jawBot.y, chinTip.y, 0.5))} ${f1(chinTip.x)} ${f1(chinTip.y)} ${f1(bStart.x)} ${f1(bStart.y)}Z`

  // 3 classic humpback ventral throat pleat grooves in 1 compact combined path (M Q M Q M Q)
  const pleat = (frac: number): string => {
    const p0 = offsetPt(rig.head, nHead, lerp(-3.6, -7.2, frac))
    const pm = offsetPt(rig.shoulder, nSh, lerp(-5.4, -9.8, frac))
    const p1 = offsetPt(rig.mid, nMid, lerp(-5.6, -8.8, frac))
    return `M${f1(p0.x)} ${f1(p0.y)}Q${f1(pm.x)} ${f1(pm.y)} ${f1(p1.x)} ${f1(p1.y)}`
  }
  const pleatsD = pleat(0.22) + pleat(0.52) + pleat(0.80)

  // Iconic scalloped elongated Humpback pectoral flipper (fixed 4-cubic topology)
  const buildFlipper = (base: Vec2, fTip: Vec2, bend: number, wScale: number): string => {
    const fdx = fTip.x - base.x
    const fdy = fTip.y - base.y
    const flen = Math.hypot(fdx, fdy) || 1
    const ux = fdx / flen
    const uy = fdy / flen
    const px = -uy
    const py = ux

    const pt = (along: number, side: number): Vec2 => ({
      x: base.x + ux * (flen * along) + px * (side * wScale + Math.sin(along * Math.PI) * bend * 3.2),
      y: base.y + uy * (flen * along) + py * (side * wScale + Math.sin(along * Math.PI) * bend * 3.2),
    })

    const r0 = pt(0.0, 2.3)
    const l1 = pt(0.34, 3.8)
    const l2 = pt(0.72, 2.7)
    const tEnd = pt(1.0, 0.2)
    const t2 = pt(0.70, -1.8)
    const t1 = pt(0.32, -2.5)
    const r1 = pt(0.0, -2.1)

    return (
      `M${f1(r0.x)} ${f1(r0.y)}` +
      `C${f1(l1.x)} ${f1(l1.y)} ${f1(l2.x)} ${f1(l2.y)} ${f1(tEnd.x)} ${f1(tEnd.y)}` +
      `C${f1(t2.x)} ${f1(t2.y)} ${f1(t1.x)} ${f1(t1.y)} ${f1(r1.x)} ${f1(r1.y)}` +
      `C${f1(pt(-0.08, -1.0).x)} ${f1(pt(-0.08, -1.0).y)} ${f1(pt(-0.08, 1.1).x)} ${f1(pt(-0.08, 1.1).y)} ${f1(r0.x)} ${f1(r0.y)}Z`
    )
  }

  const nearFinD = buildFlipper(rig.nearFinBase, rig.nearFinTip, p.nearFinCurve * d, 1.0)
  const farFinD = buildFlipper(rig.farFinBase, rig.farFinTip, 0.25 * d, 0.85)

  // Signature notched crescent Humpback tail flukes (fixed 4-cubic topology)
  const fdx = rig.flukeTip.x - rig.tailBase.x
  const fdy = rig.flukeTip.y - rig.tailBase.y
  const flen = Math.hypot(fdx, fdy) || 1
  const fux = fdx / flen
  const fuy = fdy / flen
  const fnx = -fuy
  const fny = fux
  const sp = p.flukeSpread

  const fPt = (along: number, side: number): Vec2 => ({
    x: rig.tailBase.x + fux * (flen * along) + fnx * (side * sp),
    y: rig.tailBase.y + fuy * (flen * along) + fny * (side * sp),
  })

  const tb = rig.tailBase
  const upTip = fPt(1.1, 13.4)
  const notch = fPt(0.54, 0.0)
  const dnTip = fPt(1.1, -13.4)

  const flukesD =
    `M${f1(tb.x)} ${f1(tb.y)}` +
    `C${f1(fPt(0.28, 5.2).x)} ${f1(fPt(0.28, 5.2).y)} ${f1(fPt(0.68, 10.6).x)} ${f1(fPt(0.68, 10.6).y)} ${f1(upTip.x)} ${f1(upTip.y)}` +
    `C${f1(fPt(0.84, 6.2).x)} ${f1(fPt(0.84, 6.2).y)} ${f1(fPt(0.66, 2.2).x)} ${f1(fPt(0.66, 2.2).y)} ${f1(notch.x)} ${f1(notch.y)}` +
    `C${f1(fPt(0.66, -2.2).x)} ${f1(fPt(0.66, -2.2).y)} ${f1(fPt(0.84, -6.2).x)} ${f1(fPt(0.84, -6.2).y)} ${f1(dnTip.x)} ${f1(dnTip.y)}` +
    `C${f1(fPt(0.68, -10.6).x)} ${f1(fPt(0.68, -10.6).y)} ${f1(fPt(0.28, -5.2).x)} ${f1(fPt(0.28, -5.2).y)} ${f1(tb.x)} ${f1(tb.y)}Z`

  // Distinctive pale humpback fluke mottling crescent (2-cubic fixed topology)
  const flukeMarkD =
    `M${f1(fPt(0.42, 4.6).x)} ${f1(fPt(0.42, 4.6).y)}` +
    `C${f1(fPt(0.70, 8.6).x)} ${f1(fPt(0.70, 8.6).y)} ${f1(fPt(0.86, 8.0).x)} ${f1(fPt(0.86, 8.0).y)} ${f1(fPt(0.64, 1.8).x)} ${f1(fPt(0.64, 1.8).y)}` +
    `C${f1(fPt(0.64, -1.8).x)} ${f1(fPt(0.64, -1.8).y)} ${f1(fPt(0.86, -8.0).x)} ${f1(fPt(0.86, -8.0).y)} ${f1(fPt(0.42, -4.6).x)} ${f1(fPt(0.42, -4.6).y)}` +
    `Q${f1(fPt(0.48, 0).x)} ${f1(fPt(0.48, 0).y)} ${f1(fPt(0.42, 4.6).x)} ${f1(fPt(0.42, 4.6).y)}Z`

  return { bodyD, bellyD, pleatsD, flukesD, flukeMarkD, nearFinD, farFinD }
}

/**
 * Refined Humpback Whale head features facing RIGHT (flip with scale(-1,1) for left):
 * knobby upper rostrum tubercles, arched baleen smile line, calm blinking eye, subtle mood hint.
 */
function shadedNaluHead(alert: boolean, celebratory: boolean, expr: NaluExpression = 'calm'): string {
  const moodHint = alert
    ? `<g opacity="0.88"><circle cx="8.8" cy="-10.8" r="1.05" fill="#d97706"/><circle cx="11.6" cy="-12.2" r="1.25" fill="#f59e0b"/><circle cx="14.8" cy="-13.0" r="1.45" fill="#fbbf24"/></g>`
    : celebratory
      ? `<polygon points="9.2,-15.0 10.1,-12.5 12.6,-11.6 10.1,-10.7 9.2,-8.2 8.3,-10.7 5.8,-11.6 8.3,-12.5" fill="#eab308" opacity="0.76"/>`
      : ''

  const mouthPath =
    expr === 'happy'
      ? 'M 9.6 0.8 C 5.8 3.2, 1.4 3.4, -3.4 1.6'
      : expr === 'focused'
        ? 'M 9.6 1.2 C 5.8 2.4, 1.4 2.4, -3.2 1.8'
        : 'M 9.6 1.0 C 5.8 2.8, 1.4 3.0, -3.4 1.7'

  return (
    // Iconic humpback knobby head tubercles along the upper rostrum!
    `<circle cx="8.6" cy="-3.4" r="1.15" fill="#5b8db3" opacity="0.9"/>` +
    `<circle cx="5.4" cy="-4.8" r="1.25" fill="#5b8db3" opacity="0.9"/>` +
    `<circle cx="2.0" cy="-5.8" r="1.2" fill="#5b8db3" opacity="0.86"/>` +
    `<circle cx="9.8" cy="-1.4" r="0.95" fill="#5b8db3" opacity="0.82"/>` +
    // Subtle sunlit rostrum ridge highlight & orbital brow contour
    `<path d="M 9.8 -2.4 Q 4.2 -5.8 -3.0 -6.0" fill="none" stroke="#9ecae8" stroke-width="0.95" stroke-linecap="round" opacity="0.58"/>` +
    `<ellipse cx="-0.4" cy="0.2" rx="3.1" ry="2.7" fill="#467294" opacity="0.42"/>` +
    // Curved whale baleen jawline & gentle friendly eye
    `<path d="${mouthPath}" fill="none" stroke="#101d2b" stroke-width="1.15" stroke-linecap="round" opacity="0.85"/>` +
    `<ellipse cx="-0.4" cy="0.2" rx="1.95" ry="2.05" fill="#0d1721">` +
    `<animate attributeName="ry" values="2.05;2.05;0.14;2.05;2.05" keyTimes="0;0.93;0.955;0.98;1" dur="6.2s" repeatCount="indefinite"/>` +
    `</ellipse>` +
    `<circle cx="-0.4" cy="0.4" r="1.0" fill="#38bdf8" opacity="0.38"/>` +
    `<circle cx="0.2" cy="-0.4" r="0.68" fill="#ffffff"/>` +
    `<circle cx="-0.95" cy="0.95" r="0.28" fill="#ffffff" opacity="0.72"/>` +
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
  if (closedFill) {
    return `${d}L${width} ${HEIGHT}L0 ${HEIGHT}Z`
  }
  return d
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

    // Twin misty heart-shaped whale spout plume (strictly opacity 0 at t=0 and t=1)
    if (poses.some(p => p.spoutProg > 0.02)) {
      const spPos = poses.map(p => {
        const rig = computeNaluRig(p)
        return `${f1(rig.blowhole.x)},${f1(rig.blowhole.y)}`
      })
      const spOp = poses.map(p => {
        const g = p.spoutProg
        return g <= 0.01 || g >= 0.99 ? '0' : f1(Math.sin(g * Math.PI) * 0.86)
      })
      const spScale = poses.map(p => {
        const g = p.spoutProg
        const sx = 0.45 + g * 0.85
        const sy = 0.35 + Math.sin(g * Math.PI) * 0.95
        return `${f1(sx)} ${f1(sy)}`
      })
      oceanFx +=
        `<g opacity="0">` +
        `<animate attributeName="opacity" values="${spOp.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<g transform="translate(${spPos[0]})">` +
        `<animateTransform attributeName="transform" type="translate" values="${spPos.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<g><animateTransform attributeName="transform" type="scale" values="${spScale.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<path d="M 0 0 C -1 -12, -8 -20, -13 -16 M 0 0 C 1 -12, 8 -20, 13 -16" fill="none" stroke="url(#nqSpout)" stroke-width="2.4" stroke-linecap="round"/>` +
        `<circle cx="-9" cy="-19" r="2.2" fill="#e0f2fe" opacity="0.62"/>` +
        `<circle cx="9" cy="-19" r="2.2" fill="#e0f2fe" opacity="0.62"/>` +
        `<circle cx="0" cy="-22" r="1.7" fill="#bae6fd" opacity="0.52"/>` +
        `</g></g></g>`
    }

    // Translucent waterline breach / dive splash droplets
    if (poses.some(p => p.splashProg > 0.02)) {
      const sx0 = poses.find(p => p.splashProg > 0.02)?.splashX ?? width * 0.5
      const sy0 = waveBaseY(sx0, width)
      const d1Pos = poses.map(p => {
        const g = p.splashProg
        return `${f1(p.splashX - 8 - g * 12)},${f1(sy0 - Math.sin(g * Math.PI) * 16)}`
      })
      const d2Pos = poses.map(p => {
        const g = p.splashProg
        return `${f1(p.splashX + 8 + g * 12)},${f1(sy0 - Math.sin(g * Math.PI) * 14)}`
      })
      const dOp = poses.map(p => {
        const g = p.splashProg
        return g <= 0.01 || g >= 0.99 ? '0' : f1(Math.sin(g * Math.PI) * 0.8)
      })
      oceanFx +=
        `<g opacity="0">` +
        `<animate attributeName="opacity" values="${dOp.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<g transform="translate(${d1Pos[0]})">` +
        `<animateTransform attributeName="transform" type="translate" values="${d1Pos.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<ellipse cx="0" cy="0" rx="2.6" ry="1.5" fill="#bae6fd" transform="rotate(-28)"/>` +
        `<circle cx="-4" cy="3" r="1.2" fill="#e0f2fe"/>` +
        `</g></g>` +
        `<g opacity="0">` +
        `<animate attributeName="opacity" values="${dOp.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<g transform="translate(${d2Pos[0]})">` +
        `<animateTransform attributeName="transform" type="translate" values="${d2Pos.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<ellipse cx="0" cy="0" rx="2.4" ry="1.4" fill="#bae6fd" transform="rotate(28)"/>` +
        `<circle cx="4" cy="3" r="1.2" fill="#e0f2fe"/>` +
        `</g></g>`
    }

    // Authentic humpback bubble-net rising ring curtain
    if (poses.some(p => p.bubbleProg > 0.02)) {
      const b1 = poses.map(p => {
        const g = p.bubbleProg
        return `${f1(p.bubbleX - 14 + Math.sin(g * Math.PI * 3) * 5)},${f1(lerp(94, 48, g))}`
      })
      const b2 = poses.map(p => {
        const g = p.bubbleProg
        return `${f1(p.bubbleX + 12 + Math.cos(g * Math.PI * 3) * 5)},${f1(lerp(98, 50, g))}`
      })
      const bOp = poses.map(p => {
        const g = p.bubbleProg
        return g <= 0.01 || g >= 0.99 ? '0' : f1(Math.sin(g * Math.PI) * 0.78)
      })
      oceanFx +=
        `<g opacity="0"><animate attributeName="opacity" values="${bOp.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<g transform="translate(${b1[0]})"><animateTransform attributeName="transform" type="translate" values="${b1.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<circle cx="0" cy="0" r="2.6" fill="none" stroke="#bae6fd" stroke-width="0.9"/><circle cx="5" cy="5" r="1.6" fill="none" stroke="#e0f2fe" stroke-width="0.8"/>` +
        `</g></g>` +
        `<g opacity="0"><animate attributeName="opacity" values="${bOp.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<g transform="translate(${b2[0]})"><animateTransform attributeName="transform" type="translate" values="${b2.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<circle cx="0" cy="0" r="2.3" fill="none" stroke="#bae6fd" stroke-width="0.9"/><circle cx="-4" cy="6" r="1.5" fill="none" stroke="#e0f2fe" stroke-width="0.8"/>` +
        `</g></g>`
    }
  }

  const sunTint = celebratory
    ? `<ellipse cx="${Math.round(width * 0.5)}" cy="4" rx="140" ry="12" fill="#facc15" opacity="0.06"/>`
    : ''

  const oceanBack =
    `<g class="ocean-back">` +
    sunTint +
    // Subtle underwater caustic light rays (pure translucent aesthetic, zero harsh box!)
    `<polygon points="${Math.round(width * 0.22)},48 ${Math.round(width * 0.29)},48 ${Math.round(width * 0.34)},112 ${Math.round(width * 0.25)},112" fill="#bae6fd" opacity="0.04"/>` +
    `<polygon points="${Math.round(width * 0.66)},48 ${Math.round(width * 0.72)},48 ${Math.round(width * 0.77)},112 ${Math.round(width * 0.69)},112" fill="#bae6fd" opacity="0.035"/>` +
    // Translucent water volume tint below the flexing surface wave
    `<path d="${staticFill}" fill="url(#nqWaterFill)">${animFill}</path>` +
    // Delicate swaying far-edge kelp ribbons for depth framing
    `<path d="M 28 112 Q 24 94 31 78 Q 35 68 29 58" fill="none" stroke="#2d7a6e" stroke-width="1.6" stroke-linecap="round" opacity="0.34"/>` +
    `<path d="M ${width - 28} 112 Q ${width - 23} 96 ${width - 31} 80 Q ${width - 34} 70 ${width - 28} 60" fill="none" stroke="#2d7a6e" stroke-width="1.5" stroke-linecap="round" opacity="0.30"/>` +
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
    const paths = buildWhaleBodyPaths(p)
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

  const { backProps, frontProps } = isAnim
    ? renderNaluVignetteProps(vignette, poses, xFrom, xTo, width, dir, endStance, dur)
    : { backProps: '', frontProps: renderStaticNaluRestProp(vignette, poses[0]!, xTo, width, dir) }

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

  const rim = 'stroke="#6e9bbd" stroke-width="0.85" stroke-linejoin="round"'
  const backRim = 'stroke="#436580" stroke-width="0.6" stroke-linejoin="round"'

  const whaleLayer =
    `<g class="nalu-actor">` +
    `<path d="${p0.farFinD}" fill="url(#nqBodyBack)" ${backRim}>${animAttr('d', x => x.farFinD)}</path>` +
    `<path d="${p0.flukesD}" fill="url(#nqBody)" ${rim}>${animAttr('d', x => x.flukesD)}</path>` +
    `<path d="${p0.flukeMarkD}" fill="#d6e6f2" opacity="0.52">${animAttr('d', x => x.flukeMarkD)}</path>` +
    `<path d="${p0.bodyD}" fill="url(#nqBody)" ${rim}>${animAttr('d', x => x.bodyD)}</path>` +
    `<path d="${p0.bellyD}" fill="url(#nqBelly)">${animAttr('d', x => x.bellyD)}</path>` +
    `<path d="${p0.pleatsD}" fill="none" stroke="#5b7a94" stroke-width="0.65" stroke-linecap="round" opacity="0.58">${animAttr('d', x => x.pleatsD)}</path>` +
    `<path d="${p0.nearFinD}" fill="url(#nqFinWhite)" stroke="#4c7291" stroke-width="0.75" stroke-linejoin="round">${animAttr('d', x => x.nearFinD)}</path>` +
    headBlock +
    `</g>`

  return { backLayer: backProps, whaleLayer, frontProps }
}

/**
 * Sleeping Nalu when Off (paused):
 * - Deep stances: real humpback vertical/diagonal "whale logging" nap suspended gently underwater!
 * - Surface stances: serene horizontal surface float along the waterline!
 * Mood indicators suppressed; z/Z always rendered upright outside scale(-1,1).
 */
export function renderSleepingNalu(
  px: number,
  width: number,
  dir: 1 | -1,
  stance: NaluStance,
): string {
  const wy = waveBaseY(px, width)
  const deepNap = isDeepNaluStance(stance)
  const sleepPose: NaluPose = deepNap
    ? {
        dir: 1,
        cx: 0,
        cy: 0,
        pitch: -52,
        spineBend: -6,
        tailPhase: 6,
        flukePitch: 4,
        flukeSpread: 0.92,
        nearFinAngle: -8,
        nearFinCurve: 0.25,
        farFinAngle: 6,
        spoutProg: 0,
        splashProg: 0,
        splashX: 0,
        bubbleProg: 0,
        bubbleX: 0,
        waveForceX: 0,
        waveDeflect: 0,
        wavePhase: 0,
      }
    : {
        dir: 1,
        cx: 0,
        cy: 0,
        pitch: -2,
        spineBend: 3,
        tailPhase: 4,
        flukePitch: -2,
        flukeSpread: 0.9,
        nearFinAngle: 8,
        nearFinCurve: 0.25,
        farFinAngle: 14,
        spoutProg: 0,
        splashProg: 0,
        splashX: 0,
        bubbleProg: 0,
        bubbleX: 0,
        waveForceX: 0,
        waveDeflect: 0,
        wavePhase: 0,
      }

  const rig = computeNaluRig(sleepPose)
  const paths = buildWhaleBodyPaths(sleepPose)
  const rim = 'stroke="#6e9bbd" stroke-width="0.82" stroke-linejoin="round"'
  const anchorY = deepNap ? wy + 18.0 : wy + 7.5
  const headRad = degToRad(rig.headAngleDeg)
  const eyeX = rig.head.x - Math.cos(headRad) * 0.4
  const eyeY = rig.head.y - Math.sin(headRad) * 0.4

  const bodyInner =
    `<g>` +
    `<animateTransform attributeName="transform" type="scale" values="1 1; 1.016 0.986; 1 1" dur="4.2s" repeatCount="indefinite"/>` +
    `<path d="${paths.farFinD}" fill="url(#nqBodyBack)" stroke="#436580" stroke-width="0.6"/>` +
    `<path d="${paths.flukesD}" fill="url(#nqBody)" ${rim}/>` +
    `<path d="${paths.flukeMarkD}" fill="#d6e6f2" opacity="0.48"/>` +
    `<path d="${paths.bodyD}" fill="url(#nqBody)" ${rim}/>` +
    `<path d="${paths.bellyD}" fill="url(#nqBelly)"/>` +
    `<path d="${paths.pleatsD}" fill="none" stroke="#5b7a94" stroke-width="0.62" stroke-linecap="round" opacity="0.54"/>` +
    `<path d="${paths.nearFinD}" fill="url(#nqFinWhite)" stroke="#4c7291" stroke-width="0.72"/>` +
    // Peaceful closed sleeping eye arc
    `<g transform="translate(${f1(eyeX)},${f1(eyeY)}) rotate(${f1(rig.headAngleDeg)})">` +
    `<path d="M -2.2 0.2 Q 0.0 1.8 2.2 0.2" fill="none" stroke="#0d1721" stroke-width="1.25" stroke-linecap="round"/>` +
    `</g>` +
    `</g>`

  const oriented = dir === -1 ? `<g transform="scale(-1,1)">${bodyInner}</g>` : bodyInner
  const zx = dir * (deepNap ? 18 : 24)
  const zy = deepNap ? -28 : -16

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
