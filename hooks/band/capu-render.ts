// 3-layer realistic White-Headed Capuchin (Cebus imitator) & tapered organic living-branch
// SVG 1.1 SMIL renderer for Capu v2.
//
// Layering:
//   1. Back layer: distant canopy haze, hanging lianas, behind-branch vignette props.
//   2. Branch layer: dynamic flexing tapered organic bark ribbon, wood highlight, moss, forks & leaves.
//   3. Front layer: Capu's IK rig (sunlit espresso-walnut fur + warm cream mantle + expressive face),
//      foreground prehensile tail coils wrapping OVER the front of the bark, gripping finger pads
//      clasping OVER the top bark ridge, impact leaves & crisp dev/tech props.

import {
  branchBaseY,
  branchBottomY,
  branchHalfThickness,
  branchTopY,
  branchYWithFlex,
  f1,
  isHangingStance,
  lerp,
  solveIK2,
  unitPerp,
} from './capu-types'
import type {
  CapuAnchorOverlay,
  CapuExpression,
  CapuPose,
  CapuScoreTier,
  CapuStance,
  CapuVignette,
  Vec2,
} from './capu-types'
import { renderStaticRestProp, renderVignetteProps } from './capu-vignettes'

/**
 * Smooth tapered anatomical 2-segment primate limb silhouette (fixed 6-Q closed topology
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

  const pawTip = { x: b.x + dir * pawLen, y: b.y + 1.3 }
  const u1Len = Math.hypot(m.x - a.x, m.y - a.y) || 1
  const capCtrl = {
    x: a.x - ((m.x - a.x) / u1Len) * (wA * 1.15),
    y: a.y - ((m.y - a.y) / u1Len) * (wA * 1.15),
  }

  return (
    `M${f1(aL.x)} ${f1(aL.y)}` +
    `Q${f1((aL.x + mL.x) * 0.5)} ${f1((aL.y + mL.y) * 0.5)} ${f1(mL.x)} ${f1(mL.y)}` +
    `Q${f1((mL.x + bL.x) * 0.5)} ${f1((mL.y + bL.y) * 0.5)} ${f1(bL.x)} ${f1(bL.y)}` +
    `Q${f1(pawTip.x)} ${f1(pawTip.y + 1.4)} ${f1(bR.x)} ${f1(bR.y)}` +
    `Q${f1((bR.x + mR.x) * 0.5)} ${f1((bR.y + mR.y) * 0.5)} ${f1(mR.x)} ${f1(mR.y)}` +
    `Q${f1((mR.x + aR.x) * 0.5)} ${f1((mR.y + aR.y) * 0.5)} ${f1(aR.x)} ${f1(aR.y)}` +
    `Q${f1(capCtrl.x)} ${f1(capCtrl.y)} ${f1(aL.x)} ${f1(aL.y)}Z`
  )
}

/**
 * Sculpted arboreal torso & authentic White-Headed Capuchin cream shoulder mantle
 * (fixed 4-cubic topology).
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

  const rump = pt(-0.22, -0.4)
  const back1 = pt(0.18, 7.1 + arch)
  const back2 = pt(0.76, 7.4 + arch * 0.65)
  const neckTop = pt(1.1, 4.3)
  const chestFront = pt(1.2, -3.9)
  const belly2 = pt(0.72, -6.5 + arch * 0.3)
  const belly1 = pt(0.18, -5.9 + arch * 0.3)
  const underHip = pt(-0.14, -4.8)

  const body =
    `M${f1(rump.x)} ${f1(rump.y)}` +
    `C${f1(back1.x)} ${f1(back1.y)} ${f1(back2.x)} ${f1(back2.y)} ${f1(neckTop.x)} ${f1(neckTop.y)}` +
    `C${f1(pt(1.24, 1.7).x)} ${f1(pt(1.24, 1.7).y)} ${f1(pt(1.26, -1.4).x)} ${f1(pt(1.26, -1.4).y)} ${f1(chestFront.x)} ${f1(chestFront.y)}` +
    `C${f1(belly2.x)} ${f1(belly2.y)} ${f1(belly1.x)} ${f1(belly1.y)} ${f1(underHip.x)} ${f1(underHip.y)}` +
    `C${f1(pt(-0.32, -3.5).x)} ${f1(pt(-0.32, -3.5).y)} ${f1(pt(-0.3, -1.4).x)} ${f1(pt(-0.3, -1.4).y)} ${f1(rump.x)} ${f1(rump.y)}Z`

  const mTopBack = pt(0.45, 6.6 + arch * 0.55)
  const mNeck = pt(1.08, 4.1)
  const mChest = pt(1.16, -3.6)
  const mLowFront = pt(0.52, -5.2 + arch * 0.25)

  const mantle =
    `M${f1(mTopBack.x)} ${f1(mTopBack.y)}` +
    `C${f1(pt(0.75, 6.9 + arch * 0.45).x)} ${f1(pt(0.75, 6.9 + arch * 0.45).y)} ${f1(pt(0.96, 5.8).x)} ${f1(pt(0.96, 5.8).y)} ${f1(mNeck.x)} ${f1(mNeck.y)}` +
    `C${f1(pt(1.22, 1.3).x)} ${f1(pt(1.22, 1.3).y)} ${f1(pt(1.22, -1.5).x)} ${f1(pt(1.22, -1.5).y)} ${f1(mChest.x)} ${f1(mChest.y)}` +
    `C${f1(pt(0.90, -5.4).x)} ${f1(pt(0.90, -5.4).y)} ${f1(pt(0.70, -5.6).x)} ${f1(pt(0.70, -5.6).y)} ${f1(mLowFront.x)} ${f1(mLowFront.y)}` +
    `C${f1(pt(0.36, -1.3).x)} ${f1(pt(0.36, -1.3).y)} ${f1(pt(0.35, 3.2).x)} ${f1(pt(0.35, 3.2).y)} ${f1(mTopBack.x)} ${f1(mTopBack.y)}Z`

  return { body, mantle }
}

function buildTailPath(p: CapuPose): string {
  return (
    `M${f1(p.hip.x - p.dir * 2.4)} ${f1(p.hip.y - 0.6)}` +
    `C${f1(p.tailC1.x)} ${f1(p.tailC1.y)} ${f1(p.tailC2.x)} ${f1(p.tailC2.y)} ${f1(p.tailMid.x)} ${f1(p.tailMid.y)}` +
    `C${f1(p.tailC3.x)} ${f1(p.tailC3.y)} ${f1(p.tailC4.x)} ${f1(p.tailC4.y)} ${f1(p.tailTip.x)} ${f1(p.tailTip.y)}`
  )
}

/**
 * Closed organic tapered bark ribbon (thicker on left trunk side, tapering smoothly to right)
 * with fixed L-command topology so it flexes organically under Capu's leaps and hangs!
 */
function buildTaperedBranchRibbon(width: number, forceX: number, deflect: number, pad = 0): string {
  const n = 8
  const topPts: Vec2[] = []
  const botPts: Vec2[] = []
  for (let i = 0; i <= n; i++) {
    const x = (width * i) / n
    const cy = branchYWithFlex(x, width, forceX, deflect)
    const half = branchHalfThickness(x, width) + pad
    topPts.push({ x, y: cy - half })
    botPts.push({ x, y: cy + half })
  }
  let d = `M${f1(topPts[0]!.x)} ${f1(topPts[0]!.y)}`
  for (let i = 1; i <= n; i++) {
    d += `L${f1(topPts[i]!.x)} ${f1(topPts[i]!.y)}`
  }
  for (let i = n; i >= 0; i--) {
    d += `L${f1(botPts[i]!.x)} ${f1(botPts[i]!.y)}`
  }
  return `${d}Z`
}

function buildBranchEdgePath(width: number, forceX: number, deflect: number, topFactor: number): string {
  const n = 8
  let d = ''
  for (let i = 0; i <= n; i++) {
    const x = (width * i) / n
    const cy = branchYWithFlex(x, width, forceX, deflect)
    const half = branchHalfThickness(x, width)
    const y = cy + topFactor * half
    d += i === 0 ? `M${f1(x)} ${f1(y)}` : `L${f1(x)} ${f1(y)}`
  }
  return d
}

/**
 * Shared SVG <defs> gradients tuned for sculptural depth on BOTH dark (#1e1d1b) and light (#f5f4ef) UIs.
 */
export function svgDefs(celebratory: boolean): string {
  const hiStop = celebratory ? '#8b684e' : '#715442'
  return (
    `<defs>` +
    `<linearGradient id="pqFur" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="${hiStop}"/>` +
    `<stop offset="44%" stop-color="#3e2c22"/>` +
    `<stop offset="100%" stop-color="#221712"/>` +
    `</linearGradient>` +
    `<linearGradient id="pqFurBack" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#483429"/>` +
    `<stop offset="100%" stop-color="#1e1510"/>` +
    `</linearGradient>` +
    `<radialGradient id="pqCream" cx="38%" cy="28%" r="72%">` +
    `<stop offset="0%" stop-color="#fbf3e4"/>` +
    `<stop offset="66%" stop-color="#ead7ba"/>` +
    `<stop offset="100%" stop-color="#c9af8b"/>` +
    `</radialGradient>` +
    `<radialGradient id="pqFace" cx="42%" cy="32%" r="70%">` +
    `<stop offset="0%" stop-color="#f3caa9"/>` +
    `<stop offset="70%" stop-color="#dfa983"/>` +
    `<stop offset="100%" stop-color="#c28862"/>` +
    `</radialGradient>` +
    `<linearGradient id="pqBark" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#8b6447"/>` +
    `<stop offset="38%" stop-color="#5e402c"/>` +
    `<stop offset="78%" stop-color="#3d281b"/>` +
    `<stop offset="100%" stop-color="#261810"/>` +
    `</linearGradient>` +
    `<linearGradient id="pqLeaf" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0%" stop-color="#68bd7b"/>` +
    `<stop offset="100%" stop-color="#2c6c3e"/>` +
    `</linearGradient>` +
    `<linearGradient id="pqHammock" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#4da063"/>` +
    `<stop offset="100%" stop-color="#265a35"/>` +
    `</linearGradient>` +
    `<radialGradient id="pqGold" cx="35%" cy="30%" r="70%">` +
    `<stop offset="0%" stop-color="#fef08a"/>` +
    `<stop offset="50%" stop-color="#eab308"/>` +
    `<stop offset="100%" stop-color="#a16207"/>` +
    `</radialGradient>` +
    `</defs>`
  )
}

/**
 * Refined anatomical White-Headed Capuchin head facing RIGHT (flip with scale(-1,1) for left).
 * Natural calm blink every ~6.2s; score-tiered face expressions:
 * - 'bad'  : worried angled inner eyebrows, wide startled eye ring, nervous wavy grimace,
 *            glistening blue sweat drop on temple, subtle amber stress cue (#d97706).
 * - 'okay' : warm expressive primate face (calm / curious / focused / happy).
 * - 'good' : sleek mini dark aviator shades with sky-blue specular glint, confident grin,
 *            warm sunlit glow & gold star sparkle (#eab308).
 */
function shadedCapuHead(
  alert: boolean,
  celebratory: boolean,
  expr: CapuExpression = 'calm',
  tier: CapuScoreTier = 'okay',
): string {
  const isBad = tier === 'bad' || alert || expr === 'worried'
  const isGood = !isBad && (tier === 'good' || celebratory || expr === 'cool')

  // Score-tiered mood accents (no harsh red banners, crisp & readable on dark/light UIs)
  const moodHint = isBad
    ? `<g opacity="0.92">` +
      // Glistening blue worry sweat drop on Capu's temple
      `<path d="M -0.8 -4.4 C -2.2 -2.6, -2.5 -0.8, -0.8 -0.6 C 0.9 -0.8, 0.6 -2.6, -0.8 -4.4 Z" fill="#38bdf8" stroke="#0284c7" stroke-width="0.45"/>` +
      `<circle cx="-1.2" cy="-1.9" r="0.42" fill="#e0f2fe"/>` +
      // Subtle amber worry flicks above forehead
      `<circle cx="10.4" cy="-9.2" r="1.05" fill="#d97706"/>` +
      `<circle cx="13.2" cy="-10.6" r="1.25" fill="#f59e0b"/>` +
      `<circle cx="16.4" cy="-11.4" r="1.45" fill="#fbbf24"/>` +
      `</g>`
    : isGood
      ? `<polygon points="11.4,-13.8 12.3,-11.2 14.9,-10.3 12.3,-9.4 11.4,-6.8 10.5,-9.4 7.9,-10.3 10.5,-11.2" fill="#eab308" opacity="0.82"/>`
      : ''

  const browPath = isBad
    ? 'M 3.2 -4.8 Q 5.2 -3.6, 7.6 -4.6'
    : expr === 'focused'
      ? 'M 3.6 -3.8 Q 5.6 -3.5, 7.6 -4.0'
      : expr === 'curious'
        ? 'M 3.6 -4.4 Q 5.6 -5.4, 7.6 -4.0'
        : 'M 3.6 -4.0 Q 5.6 -4.6, 7.6 -3.7'

  const mouthPath = isBad
    ? 'M 4.4 2.4 Q 5.4 1.4, 6.4 2.3 Q 7.4 3.1, 8.2 2.1'
    : isGood || expr === 'happy'
      ? 'M 4.3 1.6 Q 6.5 3.5, 8.5 1.5'
      : expr === 'focused'
        ? 'M 4.6 2.1 Q 6.2 2.2, 7.8 1.9'
        : 'M 4.6 1.9 Q 6.3 2.8, 7.9 1.8'

  // Expressive eye: unified blinking sclera+pupil when bad, sleek cool mini shades when good, natural eye when okay
  const eyeBlock = isGood
    ? // Natural eye underneath + sleek dark mini sunglasses perched crisply on the bridge!
      `<ellipse cx="5.4" cy="-1.8" rx="1.65" ry="1.8" fill="#18100c">` +
      `<animate attributeName="ry" values="1.8;1.8;0.14;1.8;1.8" keyTimes="0;0.93;0.955;0.98;1" dur="6.2s" repeatCount="indefinite"/>` +
      `</ellipse>` +
      `<g class="capu-shades">` +
      `<line x1="-2.2" y1="-2.6" x2="2.6" y2="-2.2" stroke="#1e293b" stroke-width="0.95" stroke-linecap="round"/>` +
      `<rect x="2.5" y="-3.6" width="6.2" height="3.2" rx="1.2" fill="#0f172a" stroke="#eab308" stroke-width="0.65"/>` +
      `<line x1="3.6" y1="-1.1" x2="5.4" y2="-3.1" stroke="#38bdf8" stroke-width="0.85" stroke-linecap="round" opacity="0.85"/>` +
      `<line x1="5.7" y1="-1.0" x2="6.8" y2="-2.4" stroke="#fef08a" stroke-width="0.6" stroke-linecap="round" opacity="0.72"/>` +
      `</g>`
    : isBad
      ? // Wide worried sclera + startled pupil blink together as one group (zero floating pupil dot!)
        `<g transform="translate(5.4,-1.8)"><g>` +
        `<animateTransform attributeName="transform" type="scale" values="1 1;1 1;1 0.08;1 1;1 1" keyTimes="0;0.93;0.955;0.98;1" dur="6.2s" repeatCount="indefinite"/>` +
        `<ellipse cx="0" cy="0" rx="2.15" ry="2.25" fill="#fffbeb" stroke="#7d4f38" stroke-width="0.45"/>` +
        `<circle cx="0.2" cy="0.1" r="1.15" fill="#18100c"/>` +
        `<circle cx="0.65" cy="-0.4" r="0.45" fill="#ffffff"/>` +
        `</g></g>`
      : `<ellipse cx="5.4" cy="-1.8" rx="1.65" ry="1.8" fill="#18100c">` +
        `<animate attributeName="ry" values="1.8;1.8;0.14;1.8;1.8" keyTimes="0;0.93;0.955;0.98;1" dur="6.2s" repeatCount="indefinite"/>` +
        `</ellipse>` +
        `<circle cx="5.4" cy="-1.5" r="0.9" fill="#6b4423" opacity="0.45"/>` +
        `<circle cx="5.95" cy="-2.35" r="0.58" fill="#ffffff"/>` +
        `<circle cx="4.95" cy="-1.2" r="0.26" fill="#ffffff" opacity="0.68"/>`

  return (
    // Cupped ear nestled into cream ruff
    `<circle cx="-5.4" cy="-2.0" r="3.0" fill="url(#pqCream)" stroke="#9e8569" stroke-width="0.45"/>` +
    `<circle cx="-5.3" cy="-1.9" r="1.5" fill="#cfa07e"/>` +
    // Sleeker oval primate cranium & cream cheek ruff
    `<ellipse cx="0.8" cy="-1.8" rx="8.0" ry="7.3" fill="url(#pqCream)" stroke="#a38a6d" stroke-width="0.45"/>` +
    // Authentic velvet-black Cebus imitator crown cap with forehead V-peak
    `<path d="M -5.8 -5.8 C -1.8 -10.2, 5.4 -9.2, 7.9 -5.0 C 5.2 -4.2, 3.0 -5.2, 1.4 -3.1 C -0.4 -5.2, -3.4 -4.8, -5.8 -5.8 Z" fill="#1d1512"/>` +
    // Softly sculpted peach-tan face & gentle muzzle
    `<ellipse cx="4.5" cy="-0.8" rx="5.1" ry="4.7" fill="url(#pqFace)"/>` +
    `<ellipse cx="3.3" cy="1.1" rx="1.7" ry="0.95" fill="#d9846c" opacity="${isBad ? '0.16' : '0.28'}"/>` +
    eyeBlock +
    `<path d="${browPath}" fill="none" stroke="#8f5f44" stroke-width="${isBad ? '0.92' : '0.72'}" stroke-linecap="round" opacity="${isBad ? '0.9' : '0.7'}"/>` +
    // Delicate primate nose & muzzle line
    `<ellipse cx="8.1" cy="0.2" rx="0.85" ry="0.62" fill="#8b5a40"/>` +
    `<path d="${mouthPath}" fill="none" stroke="#7d4f38" stroke-width="0.98" stroke-linecap="round"/>` +
    moodHint
  )
}

/**
 * Renders the 2-layer tapered organic branch backdrop (distant canopy + dynamic tapered living bark
 * + moss cushions + forked twigs + swaying foliage + falling impact leaves).
 */
export function renderBranchLayer(
  width: number,
  poses: readonly CapuPose[] | null,
  durSec: number,
  celebratory: boolean,
): { canopyBack: string; branchMid: string; impactLeaves: string } {
  const staticRibbon = buildTaperedBranchRibbon(width, width * 0.5, 0, 0)
  const staticShadow = buildBranchEdgePath(width, width * 0.5, 0, 1.08)
  const staticHi = buildBranchEdgePath(width, width * 0.5, 0, -0.72)
  const staticGrain = buildBranchEdgePath(width, width * 0.5, 0, 0.15)

  let animShadow = ''
  let animRibbon = ''
  let animHi = ''
  let animGrain = ''
  let animLeftLeaf = ''
  let animRightLeaf = ''
  let impactLeaves = ''

  if (poses && poses.length > 1) {
    const dur = `${f1(durSec)}s`
    const dShadow = poses.map(p => buildBranchEdgePath(width, p.branchForceX, p.branchDeflect, 1.08)).join(';')
    const dRibbon = poses.map(p => buildTaperedBranchRibbon(width, p.branchForceX, p.branchDeflect, 0)).join(';')
    const dHi = poses.map(p => buildBranchEdgePath(width, p.branchForceX, p.branchDeflect, -0.72)).join(';')
    const dGrain = poses.map(p => buildBranchEdgePath(width, p.branchForceX, p.branchDeflect, 0.15)).join(';')
    animShadow = `<animate attributeName="d" values="${dShadow}" dur="${dur}" fill="freeze" repeatCount="1"/>`
    animRibbon = `<animate attributeName="d" values="${dRibbon}" dur="${dur}" fill="freeze" repeatCount="1"/>`
    animHi = `<animate attributeName="d" values="${dHi}" dur="${dur}" fill="freeze" repeatCount="1"/>`
    animGrain = `<animate attributeName="d" values="${dGrain}" dur="${dur}" fill="freeze" repeatCount="1"/>`

    const shakeVals = poses.map(p => f1(p.leafShake)).join(';')
    const shakeNeg = poses.map(p => f1(-p.leafShake)).join(';')
    animLeftLeaf = `<animateTransform attributeName="transform" type="rotate" values="${shakeVals}" dur="${dur}" fill="freeze" repeatCount="1"/>`
    animRightLeaf = `<animateTransform attributeName="transform" type="rotate" values="${shakeNeg}" dur="${dur}" fill="freeze" repeatCount="1"/>`

    const hasImpact = poses.some(p => (p.props?.impactLeafProg ?? 0) > 0)
    if (hasImpact) {
      const ix = poses.find(p => p.props?.impactLeafX !== undefined)?.props?.impactLeafX ?? width * 0.62
      const iy = branchBottomY(ix, width)
      const leaf1Pos = poses.map(p => {
        const g = p.props?.impactLeafProg ?? 0
        const lx = ix + 14 + Math.sin(g * Math.PI * 2.2) * 8 + g * 10
        const ly = iy + g * 34
        return `${f1(lx)},${f1(ly)}`
      })
      const leaf1Op = poses.map(p => {
        const g = p.props?.impactLeafProg ?? 0
        if (g <= 0.01 || g >= 0.99) return '0'
        return f1(Math.sin(g * Math.PI) * 0.8)
      })
      const leaf2Pos = poses.map(p => {
        const g = p.props?.impactLeafProg ?? 0
        const lx = ix - 13 - Math.sin(g * Math.PI * 1.9) * 7 - g * 8
        const ly = iy + 2 + g * 30
        return `${f1(lx)},${f1(ly)}`
      })
      impactLeaves =
        `<g opacity="0">` +
        `<animateTransform attributeName="transform" type="translate" values="${leaf1Pos.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<animate attributeName="opacity" values="${leaf1Op.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<ellipse cx="0" cy="0" rx="3.4" ry="1.5" fill="#5cb870" transform="rotate(-24)"/>` +
        `</g>` +
        `<g opacity="0">` +
        `<animateTransform attributeName="transform" type="translate" values="${leaf2Pos.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<animate attributeName="opacity" values="${leaf1Op.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<ellipse cx="0" cy="0" rx="2.8" ry="1.3" fill="#429156" transform="rotate(30)"/>` +
        `</g>`
    }
  }

  const yL = branchBaseY(56, width)
  const yR = branchBaseY(width - 58, width)
  const ySub = branchBaseY(width * 0.44, width)
  const sunTint = celebratory ? `<ellipse cx="${Math.round(width * 0.5)}" cy="4" rx="140" ry="12" fill="#facc15" opacity="0.06"/>` : ''

  const canopyBack =
    `<g class="canopy-back">` +
    sunTint +
    `<ellipse cx="${Math.round(width * 0.11)}" cy="3" rx="38" ry="7.5" fill="#2c6b3d" opacity="0.20"/>` +
    `<ellipse cx="${Math.round(width * 0.19)}" cy="2" rx="24" ry="5" fill="#429156" opacity="0.14"/>` +
    `<ellipse cx="${Math.round(width * 0.89)}" cy="3" rx="38" ry="7.5" fill="#2c6b3d" opacity="0.20"/>` +
    `<ellipse cx="${Math.round(width * 0.81)}" cy="2" rx="22" ry="5" fill="#429156" opacity="0.14"/>` +
    // Subtle decorative drooping tendrils on far left & right (gives organic depth below the branch!)
    `<path d="M 32 ${f1(yL + 3)} Q 29 ${f1(yL + 18)} 35 ${f1(yL + 30)}" fill="none" stroke="#367a48" stroke-width="1.4" stroke-linecap="round" opacity="0.55"/>` +
    `<ellipse cx="30.5" cy="${f1(yL + 18)}" rx="3.4" ry="1.5" fill="#4ea364" opacity="0.62" transform="rotate(-35 30.5 ${f1(yL + 18)})"/>` +
    `<ellipse cx="36" cy="${f1(yL + 27)}" rx="3.0" ry="1.3" fill="#2e6f40" opacity="0.58" transform="rotate(28 36 ${f1(yL + 27)})"/>` +
    `<path d="M ${width - 30} ${f1(yR + 2)} Q ${width - 26} ${f1(yR + 15)} ${width - 32} ${f1(yR + 25)}" fill="none" stroke="#367a48" stroke-width="1.25" stroke-linecap="round" opacity="0.48"/>` +
    `<ellipse cx="${width - 27.5}" cy="${f1(yR + 15)}" rx="3.0" ry="1.35" fill="#4ea364" opacity="0.55" transform="rotate(32 ${width - 27.5} ${f1(yR + 15)})"/>` +
    `</g>`

  const branchMid =
    `<g class="living-branch">` +
    // Forked organic sub-twigs
    `<path d="M 36 ${f1(yL)} Q 48 ${f1(yL - 12)} 64 ${f1(yL - 16)}" fill="none" stroke="#472f20" stroke-width="3.0" stroke-linecap="round"/>` +
    `<path d="M ${width - 36} ${f1(yR)} Q ${width - 49} ${f1(yR - 11)} ${width - 66} ${f1(yR - 15)}" fill="none" stroke="#472f20" stroke-width="2.4" stroke-linecap="round"/>` +
    `<path d="M ${f1(width * 0.44)} ${f1(ySub - 2)} Q ${f1(width * 0.455)} ${f1(ySub - 9)} ${f1(width * 0.47)} ${f1(ySub - 10)}" fill="none" stroke="#472f20" stroke-width="1.8" stroke-linecap="round"/>` +
    // Soft underside bark shadow
    `<path d="${staticShadow}" fill="none" stroke="#170f0a" stroke-width="2.6" stroke-linecap="round" opacity="0.62">${animShadow}</path>` +
    // Tapered organic main bark body
    `<path d="${staticRibbon}" fill="url(#pqBark)">${animRibbon}</path>` +
    // Sunlit upper bark ridge & subtle wood grain
    `<path d="${staticHi}" fill="none" stroke="#a67e5e" stroke-width="1.15" stroke-linecap="round" opacity="0.62">${animHi}</path>` +
    `<path d="${staticGrain}" fill="none" stroke="#2a1b12" stroke-width="0.75" stroke-dasharray="18 14 9 16" stroke-linecap="round" opacity="0.48">${animGrain}</path>` +
    // Organic bark knot & soft dappled moss cushions
    `<ellipse cx="${Math.round(width * 0.28)}" cy="${f1(branchBaseY(width * 0.28, width))}" rx="4.2" ry="1.8" fill="#322015" opacity="0.7"/>` +
    `<ellipse cx="${Math.round(width * 0.24)}" cy="${f1(branchTopY(width * 0.24, width) + 0.6)}" rx="15" ry="2.0" fill="#449459" opacity="0.54"/>` +
    `<ellipse cx="${Math.round(width * 0.72)}" cy="${f1(branchTopY(width * 0.72, width) + 0.5)}" rx="13" ry="1.8" fill="#357a47" opacity="0.52"/>` +
    // Small mid-branch sprig
    `<g transform="translate(${f1(width * 0.47)},${f1(ySub - 10)})">` +
    `<ellipse cx="3.8" cy="-1.6" rx="5.2" ry="2.1" fill="url(#pqLeaf)" transform="rotate(-20 3.8 -1.6)"/>` +
    `<ellipse cx="-1.8" cy="-3.6" rx="4.2" ry="1.8" fill="#5cb870" transform="rotate(-52 -1.8 -3.6)"/>` +
    `</g>` +
    // Left swaying foliage cluster
    `<g transform="translate(63,${f1(yL - 16)})"><g>${animLeftLeaf}` +
    `<ellipse cx="7.5" cy="-2" rx="10.2" ry="4.0" fill="url(#pqLeaf)" transform="rotate(-18 7.5 -2)"/>` +
    `<path d="M 0 0 L 14 -4.2" stroke="#85d697" stroke-width="0.6" opacity="0.5"/>` +
    `<ellipse cx="-2.8" cy="-6.4" rx="7.6" ry="3.2" fill="#5cb870" transform="rotate(-48 -2.8 -6.4)"/>` +
    `<ellipse cx="12" cy="2.2" rx="6.4" ry="2.7" fill="#2a683b" transform="rotate(16 12 2.2)"/>` +
    `</g></g>` +
    // Right swaying foliage cluster
    `<g transform="translate(${width - 65},${f1(yR - 15)})"><g>${animRightLeaf}` +
    `<ellipse cx="-7.5" cy="-2" rx="10.2" ry="4.0" fill="url(#pqLeaf)" transform="rotate(18 -7.5 -2)"/>` +
    `<path d="M 0 0 L -14 -4.2" stroke="#85d697" stroke-width="0.6" opacity="0.5"/>` +
    `<ellipse cx="2.8" cy="-6.4" rx="7.6" ry="3.2" fill="#5cb870" transform="rotate(48 2.8 -6.4)"/>` +
    `<ellipse cx="-12" cy="2.2" rx="6.4" ry="2.7" fill="#2a683b" transform="rotate(-16 -12 2.2)"/>` +
    `</g></g>` +
    `</g>`

  return { canopyBack, branchMid, impactLeaves }
}

/**
 * Renders hanging canopy liana vine if active in the maneuver poses.
 */
function renderVineProp(poses: readonly CapuPose[], width: number, dur: string): string {
  const hasVine = poses.some(p => p.props?.vineAnchorX !== undefined && p.props?.vineGrip !== undefined)
  if (!hasVine) return ''
  const vinePaths = poses.map(p => {
    const ax = p.props?.vineAnchorX ?? width * 0.5
    const g = p.props?.vineGrip ?? { x: ax, y: 36 }
    const tip = p.props?.vineTip ?? { x: ax, y: 48 }
    const c1x = (ax + g.x) * 0.5 + (g.x - ax) * 0.08
    const c1y = g.y * 0.52
    return `M${f1(ax)} 0Q${f1(c1x)} ${f1(c1y)} ${f1(g.x)} ${f1(g.y)}Q${f1((g.x + tip.x) * 0.5)} ${f1((g.y + tip.y) * 0.5)} ${f1(tip.x)} ${f1(tip.y)}`
  })
  const vineLeafPos = poses.map(p => {
    const ax = p.props?.vineAnchorX ?? width * 0.5
    const g = p.props?.vineGrip ?? { x: ax, y: 36 }
    return `${f1(lerp(ax, g.x, 0.44))},${f1(g.y * 0.44)}`
  })
  const vineOps = poses.map(p => f1(p.props?.vineOpacity ?? 0)).join(';')
  return (
    `<g opacity="${f1(poses[0]!.props?.vineOpacity ?? 0)}">` +
    `<animate attributeName="opacity" values="${vineOps}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
    `<path d="${vinePaths[0]}" fill="none" stroke="#3f8f54" stroke-width="2.8" stroke-linecap="round">` +
    `<animate attributeName="d" values="${vinePaths.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
    `</path>` +
    `<g transform="translate(${vineLeafPos[0]})">` +
    `<animateTransform attributeName="transform" type="translate" values="${vineLeafPos.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
    `<ellipse cx="-4" cy="0" rx="4.8" ry="2.0" fill="#5cb870" transform="rotate(-32 -4 0)"/>` +
    `<ellipse cx="4.2" cy="3.2" rx="4.2" ry="1.8" fill="#2e7040" transform="rotate(28 4.2 3.2)"/>` +
    `</g>` +
    `</g>`
  )
}

/**
 * Renders foreground 3D prehensile tail wrap coils clasping OVER the front of the bark!
 */
function renderForegroundTailCoil(
  poses: readonly CapuPose[],
  isAnim: boolean,
  dur: string,
): string {
  const hasCoil = poses.some(p => (p.tailCoil?.opacity ?? 0) > 0.02)
  if (!hasCoil) return ''
  const first = poses[0]!.tailCoil ?? { x: poses[0]!.hip.x, y: 50, opacity: 0 }
  const shape =
    `<path d="M -2.4 -4.6 C 3.0 -4.8, 3.6 4.8, -1.8 4.8" fill="none" stroke="#8a6c58" stroke-width="4.8" stroke-linecap="round" opacity="0.62"/>` +
    `<path d="M -2.4 -4.6 C 3.0 -4.8, 3.6 4.8, -1.8 4.8" fill="none" stroke="url(#pqFur)" stroke-width="3.7" stroke-linecap="round"/>`

  if (!isAnim) {
    return `<g opacity="${f1(first.opacity)}" transform="translate(${f1(first.x)},${f1(first.y)})">${shape}</g>`
  }
  const posList = poses
    .map(p => {
      const c = p.tailCoil ?? { x: p.hip.x, y: 50, opacity: 0 }
      return `${f1(c.x)},${f1(c.y)}`
    })
    .join(';')
  const opList = poses.map(p => f1(p.tailCoil?.opacity ?? 0)).join(';')
  return (
    `<g opacity="${f1(first.opacity)}">` +
    `<animate attributeName="opacity" values="${opList}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
    `<g transform="translate(${f1(first.x)},${f1(first.y)})">` +
    `<animateTransform attributeName="transform" type="translate" values="${posList}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
    shape +
    `</g></g>`
  )
}

/**
 * Renders small curved primate fingertips visibly clasping OVER the top bark ridge when hanging by hands!
 */
function renderForegroundHandGrips(
  poses: readonly CapuPose[],
  isAnim: boolean,
  dur: string,
): string {
  const renderOne = (getter: (p: CapuPose) => CapuAnchorOverlay | undefined) => {
    const anyGrip = poses.some(p => (getter(p)?.opacity ?? 0) > 0.02)
    if (!anyGrip) return ''
    const first = getter(poses[0]!) ?? { x: poses[0]!.nearHand.x, y: poses[0]!.nearHand.y, opacity: 0 }
    const pad =
      `<ellipse cx="0" cy="0.6" rx="2.9" ry="1.8" fill="url(#pqFur)" stroke="#8a6c58" stroke-width="0.6"/>` +
      `<line x1="-1.1" y1="-0.3" x2="-1.1" y2="1.5" stroke="#1e1510" stroke-width="0.45"/>` +
      `<line x1="0.3" y1="-0.4" x2="0.3" y2="1.5" stroke="#1e1510" stroke-width="0.45"/>` +
      `<line x1="1.5" y1="-0.2" x2="1.5" y2="1.4" stroke="#1e1510" stroke-width="0.45"/>`
    if (!isAnim) {
      return `<g opacity="${f1(first.opacity)}" transform="translate(${f1(first.x)},${f1(first.y)})">${pad}</g>`
    }
    const posList = poses
      .map(p => {
        const g = getter(p) ?? { x: p.nearHand.x, y: p.nearHand.y, opacity: 0 }
        return `${f1(g.x)},${f1(g.y)}`
      })
      .join(';')
    const opList = poses.map(p => f1(getter(p)?.opacity ?? 0)).join(';')
    return (
      `<g opacity="${f1(first.opacity)}">` +
      `<animate attributeName="opacity" values="${opList}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      `<g transform="translate(${f1(first.x)},${f1(first.y)})">` +
      `<animateTransform attributeName="transform" type="translate" values="${posList}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      pad +
      `</g></g>`
    )
  }
  return renderOne(p => p.handGripTop) + renderOne(p => p.handGripTop2)
}

/**
 * Renders Capu (static calm rest OR full one-shot fill="freeze" physics/IK transition)
 * with 3-layer depth around the tapered branch and smooth zero-pop corner turnarounds.
 */
export function renderCapuScene(
  poses: readonly CapuPose[],
  width: number,
  durSec: number,
  alert: boolean,
  celebratory: boolean,
  vignette: CapuVignette,
  endStance: CapuStance,
  xFrom: number,
  xTo: number,
  tier: CapuScoreTier = 'okay',
): { backLayer: string; frontLayer: string } {
  const L_UA = 9.2
  const L_FA = 9.4
  const L_TH = 9.4
  const L_SH = 9.6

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
    const shadowY = branchTopY(p.shadowX, width, p.branchForceX, p.branchDeflect) + 0.5

    return {
      farLegD: buildLimbPath(p.hip, farKnee, p.farFoot, 3.0, 2.2, 1.6, p.dir, 3.0),
      farArmD: buildLimbPath(p.shoulder, farElbow, p.farHand, 2.5, 2.0, 1.5, p.dir, 2.8),
      nearLegD: buildLimbPath(p.hip, nearKnee, p.nearFoot, 3.2, 2.3, 1.7, p.dir, 3.2),
      nearArmD: buildLimbPath(p.shoulder, nearElbow, p.nearHand, 2.7, 2.1, 1.6, p.dir, 3.0),
      tailD: buildTailPath(p),
      bodyD: body,
      mantleD: mantle,
      neckPos: `${f1(neckX)},${f1(neckY)}`,
      headAng: f1(p.headAngle * p.dir),
      shadowCx: f1(p.shadowX),
      shadowCy: f1(shadowY),
      shadowRx: f1(14.0 * p.shadowScale),
      shadowOp: f1(p.shadowOpacity),
    }
  }

  const partsList = poses.map(buildSinglePoseParts)
  const p0 = partsList[0]!
  const dir = poses[0]!.dir
  const restExpr = poses[poses.length - 1]!.expression ?? 'calm'

  const animAttr = (attr: string, getter: (pt: typeof p0) => string) => {
    if (!isAnim) return ''
    const vals = partsList.map(getter)
    if (vals.every(v => v === vals[0])) return ''
    return `<animate attributeName="${attr}" values="${vals.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>`
  }

  const vineSvg = isAnim ? renderVineProp(poses, width, dur) : ''
  const { backProps, frontProps } = isAnim
    ? renderVignetteProps(vignette, poses, xFrom, xTo, width, dir, endStance, dur)
    : { backProps: '', frontProps: renderStaticRestProp(vignette, poses[0]!, xTo, width, dir, endStance) }

  const headContent =
    dir === 1
      ? shadedCapuHead(alert, celebratory, restExpr, tier)
      : `<g transform="scale(-1,1)">${shadedCapuHead(alert, celebratory, restExpr, tier)}</g>`

  const headBlock = isAnim
    ? `<g transform="translate(${p0.neckPos})">` +
      `<animateTransform attributeName="transform" type="translate" values="${partsList.map(x => x.neckPos).join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      `<g>` +
      `<animateTransform attributeName="transform" type="rotate" values="${partsList.map(x => x.headAng).join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      headContent +
      `</g></g>`
    : `<g transform="translate(${p0.neckPos})"><g transform="rotate(${p0.headAng})">${headContent}</g></g>`

  // Warm chestnut sunlit rim lighting keeps silhouette crisp on BOTH dark & light Claude UIs
  const rim = 'stroke="#8a6c58" stroke-width="0.82" stroke-linejoin="round"'
  const backRim = 'stroke="#634b3d" stroke-width="0.6" stroke-linejoin="round"'

  const tailCoilSvg = renderForegroundTailCoil(poses, isAnim, dur)
  const handGripsSvg = renderForegroundHandGrips(poses, isAnim, dur)

  const capuActorCore =
    `<ellipse cx="${p0.shadowCx}" cy="${p0.shadowCy}" rx="${p0.shadowRx}" ry="2.2" fill="#0b0806" opacity="${p0.shadowOp}">` +
    animAttr('cx', x => x.shadowCx) +
    animAttr('cy', x => x.shadowCy) +
    animAttr('rx', x => x.shadowRx) +
    animAttr('opacity', x => x.shadowOp) +
    `</ellipse>` +
    `<path d="${p0.farLegD}" fill="url(#pqFurBack)" ${backRim}>${animAttr('d', x => x.farLegD)}</path>` +
    `<path d="${p0.farArmD}" fill="url(#pqFurBack)" ${backRim}>${animAttr('d', x => x.farArmD)}</path>` +
    `<path d="${p0.tailD}" fill="none" stroke="#8a6c58" stroke-width="4.9" stroke-linecap="round" opacity="0.58">${animAttr('d', x => x.tailD)}</path>` +
    `<path d="${p0.tailD}" fill="none" stroke="url(#pqFur)" stroke-width="3.7" stroke-linecap="round">${animAttr('d', x => x.tailD)}</path>` +
    `<path d="${p0.bodyD}" fill="url(#pqFur)" ${rim}>${animAttr('d', x => x.bodyD)}</path>` +
    `<path d="${p0.mantleD}" fill="url(#pqCream)">${animAttr('d', x => x.mantleD)}</path>` +
    `<path d="${p0.nearLegD}" fill="url(#pqFur)" ${rim}>${animAttr('d', x => x.nearLegD)}</path>` +
    `<path d="${p0.nearArmD}" fill="url(#pqFur)" ${rim}>${animAttr('d', x => x.nearArmD)}</path>` +
    headBlock +
    tailCoilSvg +
    handGripsSvg

  // Zero flat paper-squash flips: Capu always settles cleanly in its arrival orientation!
  return {
    backLayer: vineSvg + backProps,
    frontLayer: capuActorCore + frontProps,
  }
}

/**
 * Sleeping Capu when Off (paused):
 * - If Capu was on an UNDER-BRANCH hanging stance: naps cozily inside a woven banana-leaf & liana
 *   hammock slung UNDERNEATH the branch!
 * - If Capu was on an ABOVE-BRANCH stance: curls warmly on the bark with its furry tail draped
 *   lazily DOWN underneath the branch!
 * Never teleports and keeps z/Z upright regardless of facing!
 */
export function renderSleepingCapu(px: number, width: number, dir: 1 | -1, stance: CapuStance): string {
  const topY = branchTopY(px, width)
  const botY = branchBottomY(px, width)

  if (isHangingStance(stance)) {
    const slingY = botY + 23
    // Exact cord anchor offset to attach seamlessly to the branch centerline (zero floating gap!)
    const leftTieY = branchBaseY(px - 22 * dir, width) - slingY
    const rightTieY = branchBaseY(px + 22 * dir, width) - slingY
    const sleeperInner =
      `<g>` +
      `<animateTransform attributeName="transform" type="scale" values="1 1; 1.018 0.982; 1 1" dur="4.0s" repeatCount="indefinite"/>` +
      // Cozy banana-leaf hammock slung directly from the tapered branch!
      `<path d="M -22 ${f1(leftTieY)} Q -20 -4, -14 0 Q 0 11, 14 0 Q 20 -4, 22 ${f1(rightTieY)}" fill="none" stroke="#478f58" stroke-width="1.5" stroke-linecap="round"/>` +
      `<path d="M -18 -2 Q 0 13, 18 -2 Q 12 10, 0 11 Q -12 10, -18 -2 Z" fill="url(#pqHammock)" stroke="#204a2b" stroke-width="0.7"/>` +
      // Capu curled snugly inside the hanging hammock
      `<ellipse cx="-2.0" cy="-1.2" rx="12.8" ry="6.2" fill="url(#pqFur)" stroke="#8a6c58" stroke-width="0.7"/>` +
      `<ellipse cx="9.6" cy="-4.0" rx="7.0" ry="6.2" fill="url(#pqCream)"/>` +
      `<path d="M 4.4 -8.4 Q 9.6 -11.4, 14.8 -7.8 Q 10.2 -6.0, 4.4 -8.4 Z" fill="#1d1512"/>` +
      `<ellipse cx="11.6" cy="-3.0" rx="4.5" ry="3.8" fill="url(#pqFace)"/>` +
      `<path d="M 9.8 -3.2 Q 11.7 -1.8, 13.6 -3.2" fill="none" stroke="#18100c" stroke-width="1.2" stroke-linecap="round"/>` +
      // Curled tail peeking gently over the hammock rim
      `<path d="M -13 1 C -19 7, -14 14, -7 12" fill="none" stroke="#8a6c58" stroke-width="4.2" stroke-linecap="round" opacity="0.55"/>` +
      `<path d="M -13 1 C -19 7, -14 14, -7 12" fill="none" stroke="url(#pqFur)" stroke-width="3.2" stroke-linecap="round"/>` +
      `</g>`

    const oriented = dir === -1 ? `<g transform="scale(-1,1)">${sleeperInner}</g>` : sleeperInner
    return (
      `<g transform="translate(${f1(px)},${f1(slingY)})">` +
      oriented +
      `<text x="${dir * 20}" y="-14" text-anchor="middle" fill="#9a9991" font-family="ui-monospace,monospace" font-size="8.5" font-weight="700">z` +
      `<animate attributeName="y" values="-13;-22;-13" dur="3.6s" repeatCount="indefinite"/>` +
      `<animate attributeName="opacity" values="0.16;0.78;0.16" dur="3.6s" repeatCount="indefinite"/>` +
      `</text>` +
      `<text x="${dir * 26}" y="-21" text-anchor="middle" fill="#9a9991" font-family="ui-monospace,monospace" font-size="10.5" font-weight="700">Z` +
      `<animate attributeName="y" values="-19;-30;-19" dur="3.6s" begin="0.7s" repeatCount="indefinite"/>` +
      `<animate attributeName="opacity" values="0.12;0.72;0.12" dur="3.6s" begin="0.7s" repeatCount="indefinite"/>` +
      `</text>` +
      `</g>`
    )
  }

  // Above-branch nap: curled warmly along the bark with prehensile tail draped lazily BELOW the branch!
  const tailDrop = botY - topY + 20
  const bodyInner =
    `<ellipse cx="0" cy="0.5" rx="16.5" ry="2.3" fill="#0b0806" opacity="0.44"/>` +
    `<path d="M -12 -1.2 C -17 7, -14 ${f1(tailDrop * 0.7)}, -9 ${f1(tailDrop)} C -5 ${f1(tailDrop + 5)}, 1 ${f1(tailDrop + 3)}, 0 ${f1(tailDrop - 2)}" fill="none" stroke="#8a6c58" stroke-width="4.4" stroke-linecap="round" opacity="0.55"/>` +
    `<path d="M -12 -1.2 C -17 7, -14 ${f1(tailDrop * 0.7)}, -9 ${f1(tailDrop)} C -5 ${f1(tailDrop + 5)}, 1 ${f1(tailDrop + 3)}, 0 ${f1(tailDrop - 2)}" fill="none" stroke="url(#pqFur)" stroke-width="3.3" stroke-linecap="round"/>` +
    `<g>` +
    `<animateTransform attributeName="transform" type="scale" values="1 1; 1.02 0.98; 1 1" dur="3.9s" repeatCount="indefinite"/>` +
    `<ellipse cx="-2.2" cy="-6.8" rx="14.5" ry="6.8" fill="url(#pqFur)" stroke="#8a6c58" stroke-width="0.72"/>` +
    `<ellipse cx="10.4" cy="-9.8" rx="7.4" ry="6.5" fill="url(#pqCream)"/>` +
    `<path d="M 4.8 -14.4 Q 10.4 -17.6, 16.0 -13.8 Q 11.0 -11.8, 4.8 -14.4 Z" fill="#1d1512"/>` +
    `<ellipse cx="12.5" cy="-8.8" rx="4.7" ry="4.0" fill="url(#pqFace)"/>` +
    `<path d="M 10.6 -9.0 Q 12.6 -7.6, 14.6 -9.0" fill="none" stroke="#18100c" stroke-width="1.25" stroke-linecap="round"/>` +
    `<rect x="4.6" y="-4.0" width="11.6" height="3.4" rx="1.7" fill="url(#pqFur)" stroke="#8a6c58" stroke-width="0.65"/>` +
    `</g>`

  const orientedBody = dir === -1 ? `<g transform="scale(-1,1)">${bodyInner}</g>` : bodyInner
  return (
    `<g transform="translate(${f1(px)},${f1(topY)})">` +
    orientedBody +
    `<text x="${dir * 19}" y="-19" text-anchor="middle" fill="#9a9991" font-family="ui-monospace,monospace" font-size="8.5" font-weight="700">z` +
    `<animate attributeName="y" values="-18;-27;-18" dur="3.5s" repeatCount="indefinite"/>` +
    `<animate attributeName="opacity" values="0.16;0.78;0.16" dur="3.5s" repeatCount="indefinite"/>` +
    `</text>` +
    `<text x="${dir * 25}" y="-26" text-anchor="middle" fill="#9a9991" font-family="ui-monospace,monospace" font-size="10.5" font-weight="700">Z` +
    `<animate attributeName="y" values="-24;-34;-24" dur="3.5s" begin="0.7s" repeatCount="indefinite"/>` +
    `<animate attributeName="opacity" values="0.12;0.72;0.12" dur="3.5s" begin="0.7s" repeatCount="indefinite"/>` +
    `</text>` +
    `</g>`
  )
}

export function renderOffHammockHint(px: number, width: number): string {
  const yL = branchBaseY(px - 22, width)
  const yR = branchBaseY(px + 22, width)
  return `<circle cx="${f1(px - 22)}" cy="${f1(yL)}" r="1.8" fill="#478f58"/><circle cx="${f1(px + 22)}" cy="${f1(yR)}" r="1.8" fill="#478f58"/>`
}
