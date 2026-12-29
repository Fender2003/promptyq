// 19 creative developer/tech & pure-nature micro-scene vignettes for Capu v2.
//
// - 5 calm resting-prop vignettes (diff_magnifier, mini_laptop_ship, espresso_sip,
//   rubber_duck_debug, lofi_headphones) smoothly settle at t=1 and persist calmly at rest
//   (zero looping motion, pixel-exact match between transition freeze and static idle!).
// - 12 punchy action vignettes (bug_squash, git_branch_rebase, cache_crystal_snatch,
//   context_broom_sweep, vim_escape, paper_plane_deploy, stack_brackets_juggle,
//   ping_orb_chase, hotfix_spark, lgtm_stamp, hex_acorn_snack, coffee_bean_toss)
//   deliver a crisp visual gag during the move and fade cleanly to opacity 0 by t=1.
// - 2 calm pure-nature scenes (none_pure_nature, none_breeze_dapple) keep Capu grounded.

import {
  branchBottomY,
  branchTopY,
  branchYWithFlex,
  clamp,
  easeInOutSine,
  easeOutCubic,
  f1,
  isCalmRestPropVignette,
  isInvertedStance,
  lerp,
  smoothstep,
} from './capu-types'
import type { CapuPose, CapuStance, CapuVignette, Vec2 } from './capu-types'

function headCenterOf(p: CapuPose): Vec2 {
  return {
    x: p.shoulder.x + p.neckOffsetX,
    y: p.shoulder.y + p.neckOffsetY,
  }
}

/**
 * Picks Capu's FREE hand for handheld props (never the hand currently gripping the branch!).
 */
function freeHandOf(p: CapuPose, stance: CapuStance): Vec2 {
  if (stance === 'hang_one_arm') return p.farHand
  return p.nearHand
}

/**
 * Computes a clean fade envelope [0..1] that is strictly 0 at t=0 and t=1.
 */
function windowFade(t: number, tIn0: number, tIn1: number, tOut0: number, tOut1: number): number {
  if (t <= tIn0 || t >= tOut1) return 0
  if (t < tIn1) return smoothstep((t - tIn0) / Math.max(0.001, tIn1 - tIn0))
  if (t > tOut0) return smoothstep(1 - (t - tOut0) / Math.max(0.001, tOut1 - tOut0))
  return 1
}

/**
 * Computes a smooth fade-in [0..1] that stays calmly at 1 at t=1 (for resting-prop vignettes).
 */
function settleFadeIn(t: number, tIn0: number, tIn1: number): number {
  if (t <= tIn0) return 0
  if (t >= tIn1) return 1
  return smoothstep((t - tIn0) / Math.max(0.001, tIn1 - tIn0))
}

/**
 * Subtly choreographs Capu's free paw/head during middle/arrival beats for interactive vignettes
 * while NEVER modifying frame 0 or the final frame (100% spatial continuity!).
 */
export function applyVignetteChoreography(
  poses: CapuPose[],
  vignette: CapuVignette,
  endStance: CapuStance,
  xTo: number,
  width: number,
): void {
  const last = poses.length - 1
  if (last < 4) return
  const invertedEnd = isInvertedStance(endStance)
  const bothHandsBusy = endStance === 'hang_two_arm'

  for (let i = 1; i < last; i++) {
    const t = i / last
    const p = poses[i]!

    if (vignette === 'espresso_sip' && !bothHandsBusy && t >= 0.72 && t <= 0.94) {
      const k = Math.sin(((t - 0.72) / 0.22) * Math.PI)
      const hc = headCenterOf(p)
      const target = {
        x: hc.x + p.dir * (invertedEnd ? -4.8 : 5.4),
        y: hc.y + (invertedEnd ? -1.4 : 2.0),
      }
      if (endStance === 'hang_one_arm') {
        p.farHand = { x: lerp(p.farHand.x, target.x, k * 0.55), y: lerp(p.farHand.y, target.y, k * 0.55) }
      } else {
        p.nearHand = { x: lerp(p.nearHand.x, target.x, k * 0.55), y: lerp(p.nearHand.y, target.y, k * 0.55) }
      }
      p.headAngle += (invertedEnd ? -4 : -5) * k
      p.expression = 'happy'
    } else if (vignette === 'diff_magnifier' && !bothHandsBusy && t >= 0.72 && t <= 0.94) {
      const k = Math.sin(((t - 0.72) / 0.22) * Math.PI)
      p.headAngle += (invertedEnd ? -5 : 8) * k
      p.expression = 'curious'
    } else if (vignette === 'mini_laptop_ship' && !bothHandsBusy && !invertedEnd && endStance !== 'hang_one_arm' && t >= 0.70 && t <= 0.94) {
      const u = (t - 0.70) / 0.24
      const k = Math.sin(u * Math.PI)
      const tap = Math.sin(u * Math.PI * 6) * 1.0
      const lapX = clamp(xTo + p.dir * 14.5, 32, width - 32)
      const lapY = branchTopY(lapX, width) - 1.2
      p.nearHand = { x: lerp(p.nearHand.x, lapX - p.dir * 2.5, k * 0.55), y: lerp(p.nearHand.y, lapY + tap, k * 0.55) }
      p.headAngle += 7 * k
      p.expression = 'focused'
    } else if (vignette === 'lofi_headphones' && t >= 0.72 && t <= 0.95) {
      const u = (t - 0.72) / 0.23
      p.headAngle += Math.sin(u * Math.PI * 3) * 4.5 * Math.sin(u * Math.PI)
      p.expression = 'happy'
    } else if (vignette === 'hex_acorn_snack' && !bothHandsBusy && t >= 0.72 && t <= 0.94) {
      const u = (t - 0.72) / 0.22
      const k = Math.sin(u * Math.PI)
      const chew = Math.sin(u * Math.PI * 4) * 1.1
      const hc = headCenterOf(p)
      const target = { x: hc.x + p.dir * (invertedEnd ? -5.0 : 5.8), y: hc.y + 1.8 + chew }
      if (endStance === 'hang_one_arm') {
        p.farHand = { x: lerp(p.farHand.x, target.x, k * 0.55), y: lerp(p.farHand.y, target.y, k * 0.55) }
      } else {
        p.nearHand = { x: lerp(p.nearHand.x, target.x, k * 0.55), y: lerp(p.nearHand.y, target.y, k * 0.55) }
      }
      p.headAngle += chew * 1.8
      p.expression = 'happy'
    } else if (vignette === 'rubber_duck_debug' && t >= 0.70 && t <= 0.94) {
      const u = (t - 0.70) / 0.24
      p.headAngle += Math.sin(u * Math.PI * 2) * 5.5 * Math.sin(u * Math.PI)
      p.expression = u > 0.55 ? 'happy' : 'curious'
    } else if (vignette === 'context_broom_sweep' && t >= 0.28 && t <= 0.80) {
      const u = (t - 0.28) / 0.52
      const sweep = Math.sin(u * Math.PI * 4) * 2.8 * Math.sin(u * Math.PI)
      p.nearHand = { x: p.nearHand.x + sweep * p.dir, y: p.nearHand.y + Math.abs(sweep) * 0.25 }
      p.expression = 'focused'
    }
  }
}

function restPropAnchor(
  vignette: CapuVignette,
  p: CapuPose,
  xAt: number,
  width: number,
  dir: 1 | -1,
  stance: CapuStance,
): Vec2 {
  const inverted = isInvertedStance(stance)
  const bothBusy = stance === 'hang_two_arm'
  const hc = headCenterOf(p)
  const hand = freeHandOf(p, stance)

  switch (vignette) {
    case 'diff_magnifier':
      if (bothBusy) return { x: clamp(xAt + dir * 18, 28, width - 28), y: branchBottomY(xAt, width) + 18 }
      return { x: hand.x + dir * (inverted ? -5.6 : 4.2), y: hand.y + (inverted ? 5.6 : 3.4) }
    case 'espresso_sip':
      if (bothBusy) return { x: clamp(xAt + dir * 19, 28, width - 28), y: branchTopY(xAt + dir * 19, width) - 3.6 }
      return { x: hand.x + dir * (inverted ? -4.2 : 3.2), y: hand.y + (inverted ? 1.5 : -1.0) }
    case 'mini_laptop_ship': {
      // Always grounded physically on top of the wooden branch (never floating upside-down in mid-air!)
      const offset = stance === 'hang_one_arm' || bothBusy || inverted ? 20 : 15.5
      const bx = clamp(xAt + dir * offset, 32, width - 32)
      return { x: bx, y: branchTopY(bx, width) - 1.0 }
    }
    case 'rubber_duck_debug': {
      const dx = clamp(xAt + dir * 22, 32, width - 32)
      return { x: dx, y: branchTopY(dx, width) - 3.6 }
    }
    case 'lofi_headphones':
      return hc
    default:
      return hc
  }
}

function restPropMarkup(vignette: CapuVignette, dir: 1 | -1, stance: CapuStance, headDeg?: number): string {
  const inverted = isInvertedStance(stance)
  const flip = dir === -1 ? ' transform="scale(-1,1)"' : ''

  switch (vignette) {
    case 'diff_magnifier':
      return (
        `<line x1="0" y1="0" x2="${dir * -4.2}" y2="-4.2" stroke="#b47a3c" stroke-width="1.65" stroke-linecap="round"/>` +
        `<circle cx="${dir * 2.4}" cy="2.8" r="5.2" fill="#38bdf8" fill-opacity="0.22" stroke="#d49b54" stroke-width="1.55"/>` +
        `<path d="M ${dir * 0.4} 0.4 A 3.2 3.2 0 0 1 ${dir * 4.4} 1.4" fill="none" stroke="#ffffff" stroke-width="0.95" stroke-linecap="round" opacity="0.8"/>`
      )
    case 'espresso_sip': {
      const lid = inverted
        ? `<rect x="-4.5" y="-4.7" width="9.0" height="2.0" rx="0.9" fill="#334155"/>`
        : `<path d="M -1.5 -5.8 Q -2.6 -8.4 -1.0 -10.6 M 1.4 -5.4 Q 2.4 -7.8 1.2 -9.8" fill="none" stroke="#cbd5e1" stroke-width="0.95" stroke-linecap="round" opacity="0.7"/>`
      return (
        `<rect x="-4.0" y="-3.3" width="8.0" height="7.2" rx="1.6" fill="#e7e0d2" stroke="#8b7355" stroke-width="0.75"/>` +
        `<path d="M 4.0 -1.8 Q 6.6 -1.8 6.6 0.4 Q 6.6 2.5 4.0 2.5" fill="none" stroke="#d4c7b4" stroke-width="1.25"/>` +
        `<rect x="-2.5" y="-1.4" width="5.0" height="1.2" rx="0.5" fill="#6f4e37"/>` +
        lid
      )
    }
    case 'mini_laptop_ship':
      return (
        `<g${flip}>` +
        `<rect x="-8.0" y="-1.3" width="15.4" height="2.5" rx="0.9" fill="#94a3b8" stroke="#334155" stroke-width="0.6"/>` +
        `<path d="M 3.2 -1.3 L 7.4 -11.2 L 5.4 -11.6 L 1.4 -1.3 Z" fill="#64748b" stroke="#1e293b" stroke-width="0.55"/>` +
        `<line x1="3.0" y1="-3.0" x2="5.6" y2="-9.4" stroke="#38bdf8" stroke-width="1.3" stroke-linecap="round" opacity="0.92"/>` +
        `<line x1="1.6" y1="-4.8" x2="-3.8" y2="-6.8" stroke="#4ade80" stroke-width="0.85" stroke-dasharray="1.8 1.4" opacity="0.68"/>` +
        `</g>`
      )
    case 'rubber_duck_debug': {
      const dFlip = dir === 1 ? ' transform="scale(-1,1)"' : ''
      return (
        `<g${dFlip}>` +
        `<ellipse cx="0" cy="1.2" rx="4.8" ry="3.1" fill="#facc15" stroke="#a16207" stroke-width="0.6"/>` +
        `<circle cx="3.3" cy="-2.3" r="2.7" fill="#fde047" stroke="#a16207" stroke-width="0.55"/>` +
        `<polygon points="5.6,-2.5 8.1,-1.8 5.6,-1.0" fill="#f97316"/>` +
        `<circle cx="4.1" cy="-2.7" r="0.65" fill="#1e293b"/>` +
        `</g>`
      )
    }
    case 'lofi_headphones': {
      const ang = headDeg !== undefined ? headDeg : 0
      const inner =
        `<g${flip}>` +
        `<path d="M -7.6 -1.4 A 8.4 8.4 0 0 1 7.4 -2.4" fill="none" stroke="#64748b" stroke-width="1.9" stroke-linecap="round"/>` +
        `<rect x="-8.9" y="-3.8" width="3.4" height="5.6" rx="1.5" fill="#1e293b" stroke="#94a3b8" stroke-width="0.65"/>` +
        `<path d="M -11.6 -2.6 Q -13.2 -0.8 -11.6 1.0 M -13.8 -4.0 Q -16.0 -0.8 -13.8 2.4" fill="none" stroke="#38bdf8" stroke-width="0.85" stroke-linecap="round" opacity="0.68"/>` +
        `</g>`
      return ang !== 0 ? `<g transform="rotate(${f1(ang)})">${inner}</g>` : inner
    }
    default:
      return ''
  }
}

/**
 * Renders the static, completely calm resting prop at idle rest (zero loops, matches t=1 freeze!).
 */
export function renderStaticRestProp(
  vignette: CapuVignette,
  pose: CapuPose,
  xAt: number,
  width: number,
  dir: 1 | -1,
  stance: CapuStance,
): string {
  if (!isCalmRestPropVignette(vignette)) return ''
  const pt = restPropAnchor(vignette, pose, xAt, width, dir, stance)
  return `<g transform="translate(${f1(pt.x)},${f1(pt.y)})">${restPropMarkup(vignette, dir, stance, pose.headAngle * dir)}</g>`
}

/**
 * Renders the crisp vector props for the chosen vignette (both backProps behind Capu
 * and frontProps in front of Capu). Every animated value aligns 1:1 with `poses`.
 */
export function renderVignetteProps(
  vignette: CapuVignette,
  poses: readonly CapuPose[],
  xFrom: number,
  xTo: number,
  width: number,
  dir: 1 | -1,
  endStance: CapuStance,
  dur: string,
): { backProps: string; frontProps: string } {
  const n = poses.length
  if (n < 2) return { backProps: '', frontProps: '' }
  const last = n - 1
  const invertedEnd = isInvertedStance(endStance)
  const xMid = (xFrom + xTo) * 0.5

  let backProps = ''
  let frontProps = ''

  const animGroup = (
    posList: readonly string[],
    opList: readonly string[],
    inner: string,
    scaleList?: readonly string[],
  ): string => {
    const sc = scaleList
      ? `<g><animateTransform attributeName="transform" type="scale" values="${scaleList.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>${inner}</g>`
      : inner
    return (
      `<g opacity="${opList[0]}">` +
      `<animate attributeName="opacity" values="${opList.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      `<g transform="translate(${posList[0]})">` +
      `<animateTransform attributeName="transform" type="translate" values="${posList.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
      sc +
      `</g></g>`
    )
  }

  switch (vignette) {
    case 'none_pure_nature':
      return { backProps, frontProps }

    case 'none_breeze_dapple': {
      const p1: string[] = []
      const p2: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const lx1 = lerp(xMid - dir * 32, xMid + dir * 44, t) + Math.sin(t * Math.PI * 2.5) * 6
        const ly1 = lerp(12, 88, t) + Math.cos(t * Math.PI * 3) * 4
        const lx2 = lerp(xMid + dir * 22, xMid - dir * 28, t) + Math.cos(t * Math.PI * 2) * 5
        const ly2 = lerp(18, 94, t)
        p1.push(`${f1(lx1)},${f1(ly1)}`)
        p2.push(`${f1(lx2)},${f1(ly2)}`)
        ops.push(f1(windowFade(t, 0.08, 0.22, 0.78, 0.96) * 0.65))
      }
      backProps += animGroup(p1, ops, `<ellipse cx="0" cy="0" rx="3.8" ry="1.6" fill="#5cb870" transform="rotate(-24)"/>`)
      backProps += animGroup(p2, ops, `<ellipse cx="0" cy="0" rx="3.1" ry="1.4" fill="#3f8f54" transform="rotate(28)"/>`)
      return { backProps, frontProps }
    }

    // --- 5 CALM RESTING-PROP VIGNETTES (fade in smoothly & stay calmly at rest at t=1!) ---
    case 'diff_magnifier':
    case 'espresso_sip': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const pt = restPropAnchor(vignette, poses[i]!, xTo, width, dir, endStance)
        pos.push(`${f1(pt.x)},${f1(pt.y)}`)
        ops.push(f1(settleFadeIn(t, 0.62, 0.80)))
      }
      frontProps += animGroup(pos, ops, restPropMarkup(vignette, dir, endStance))
      return { backProps, frontProps }
    }

    case 'lofi_headphones': {
      // Head-locked headphones: rotate dynamically with Capu's exact headAngle on every single frame!
      const pos: string[] = []
      const ops: string[] = []
      const rots: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const p = poses[i]!
        const pt = restPropAnchor('lofi_headphones', p, xTo, width, dir, endStance)
        pos.push(`${f1(pt.x)},${f1(pt.y)}`)
        ops.push(f1(settleFadeIn(t, 0.62, 0.80)))
        rots.push(f1(p.headAngle * dir))
      }
      const rotWrapped =
        `<g>` +
        `<animateTransform attributeName="transform" type="rotate" values="${rots.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        restPropMarkup('lofi_headphones', dir, endStance, 0) +
        `</g>`
      frontProps += animGroup(pos, ops, rotWrapped)
      return { backProps, frontProps }
    }

    case 'mini_laptop_ship': {
      const pos: string[] = []
      const ops: string[] = []
      const passOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const pt = restPropAnchor('mini_laptop_ship', poses[i]!, xTo, width, dir, endStance)
        pos.push(`${f1(pt.x)},${f1(pt.y)}`)
        ops.push(f1(settleFadeIn(t, 0.54, 0.66)))
        passOps.push(f1(windowFade(t, 0.76, 0.82, 0.92, 0.99)))
      }
      frontProps += animGroup(pos, ops, restPropMarkup('mini_laptop_ship', dir, endStance))
      frontProps += animGroup(
        pos,
        passOps,
        `<g transform="translate(0,-15)">` +
          `<circle cx="0" cy="0" r="4.4" fill="#15803d" stroke="#86efac" stroke-width="0.75"/>` +
          `<path d="M -2.0 0.1 L -0.4 1.6 L 2.2 -1.6" fill="none" stroke="#f0fdf4" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"/>` +
          `</g>`,
      )
      return { backProps, frontProps }
    }

    case 'rubber_duck_debug': {
      const basePt = restPropAnchor('rubber_duck_debug', poses[last]!, xTo, width, dir, endStance)
      const duckPos: string[] = []
      const duckOps: string[] = []
      const sparkPos: string[] = []
      const sparkOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const bob = t > 0.72 && t < 0.95 ? Math.sin((t - 0.72) * Math.PI * 8) * 1.4 : 0
        duckPos.push(`${f1(basePt.x)},${f1(basePt.y + bob)}`)
        duckOps.push(f1(settleFadeIn(t, 0.24, 0.36)))
        const hc = headCenterOf(poses[i]!)
        sparkPos.push(`${f1(hc.x)},${f1(hc.y + (invertedEnd ? 13 : -13))}`)
        sparkOps.push(f1(windowFade(t, 0.74, 0.80, 0.90, 0.97)))
      }
      frontProps += animGroup(duckPos, duckOps, restPropMarkup('rubber_duck_debug', dir, endStance))
      frontProps += animGroup(
        sparkPos,
        sparkOps,
        `<circle cx="0" cy="0" r="3.2" fill="#fef08a" fill-opacity="0.35"/>` +
          `<path d="M 0 -4.8 L 0 -2.4 M 0 2.4 L 0 4.8 M -4.8 0 L -2.4 0 M 2.4 0 L 4.8 0 M -3.2 -3.2 L -1.6 -1.6 M 3.2 -3.2 L 1.6 -1.6" stroke="#fde047" stroke-width="1.0" stroke-linecap="round"/>`,
      )
      return { backProps, frontProps }
    }

    // --- 12 PUNCHY ACTION VIGNETTES (cleanly fade out to 0 by t=1) ---
    case 'bug_squash': {
      const bxTarget = lerp(xFrom, xTo, 0.62)
      const bugPos: string[] = []
      const bugOps: string[] = []
      const okPos: string[] = []
      const okOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const bx = lerp(bxTarget - dir * 18, bxTarget + dir * 12, clamp(t / 0.62, 0, 1))
        const by = branchTopY(bx, width) - 2.4
        bugPos.push(`${f1(bx)},${f1(by)}`)
        bugOps.push(f1(windowFade(t, 0.04, 0.12, 0.56, 0.64)))
        const okY = by - 5 - clamp((t - 0.58) / 0.34, 0, 1) * 14
        okPos.push(`${f1(bxTarget + dir * 12)},${f1(okY)}`)
        okOps.push(f1(windowFade(t, 0.58, 0.64, 0.85, 0.96)))
      }
      frontProps += animGroup(
        bugPos,
        bugOps,
        `<ellipse cx="0" cy="0" rx="4.4" ry="2.7" fill="#22c55e" stroke="#14532d" stroke-width="0.7"/>` +
          `<line x1="-1.5" y1="-2.2" x2="-1.5" y2="2.2" stroke="#14532d" stroke-width="0.6"/>` +
          `<circle cx="${dir * 4.0}" cy="-0.4" r="1.55" fill="#15803d"/>` +
          `<path d="M ${dir * 4.8} -1.4 L ${dir * 7.0} -3.6 M ${dir * 4.8} -0.2 L ${dir * 7.2} -1.0" stroke="#86efac" stroke-width="0.7" stroke-linecap="round"/>`,
      )
      frontProps += animGroup(
        okPos,
        okOps,
        `<circle cx="0" cy="0" r="4.8" fill="#16a34a" fill-opacity="0.24" stroke="#4ade80" stroke-width="0.85"/>` +
          `<path d="M -2.2 0.2 L -0.4 1.9 L 2.5 -1.7" fill="none" stroke="#86efac" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>`,
      )
      return { backProps, frontProps }
    }

    case 'git_branch_rebase': {
      // Crisp amber/red divergent git conflict branch -> Capu untangles it into a clean merged emerald line!
      const gx = xMid
      const gy = branchTopY(gx, width) - 2.0
      const pos: string[] = []
      const conflictOps: string[] = []
      const mergedOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        pos.push(`${f1(gx)},${f1(gy)}`)
        conflictOps.push(f1(windowFade(t, 0.04, 0.13, 0.48, 0.56)))
        mergedOps.push(f1(windowFade(t, 0.52, 0.60, 0.87, 0.97)))
      }
      frontProps += animGroup(
        pos,
        conflictOps,
        `<path d="M -14 0 C -5 0, -2 -12, 10 -12 M -14 0 C -2 0, 2 -4, 14 0" fill="none" stroke="#f59e0b" stroke-width="2.0" stroke-linecap="round"/>` +
          `<circle cx="-13" cy="0" r="2.6" fill="#fbbf24"/>` +
          `<circle cx="10" cy="-12" r="2.9" fill="#ef4444" stroke="#fef2f2" stroke-width="0.7"/>` +
          `<circle cx="14" cy="0" r="2.6" fill="#fbbf24"/>`,
      )
      frontProps += animGroup(
        pos,
        mergedOps,
        `<path d="M -14 0 L 14 0" fill="none" stroke="#4ade80" stroke-width="2.3" stroke-linecap="round"/>` +
          `<circle cx="-12" cy="0" r="2.5" fill="#4ade80"/>` +
          `<circle cx="0" cy="0" r="3.6" fill="#16a34a" stroke="#bbf7d0" stroke-width="1.0"/>` +
          `<circle cx="12" cy="0" r="2.5" fill="#4ade80"/>`,
      )
      return { backProps, frontProps }
    }

    case 'cache_crystal_snatch': {
      const pos: string[] = []
      const ops: string[] = []
      const scales: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const hand = freeHandOf(poses[i]!, endStance)
        if (t < 0.52) {
          const cx = lerp(xMid + dir * 24, xMid, easeInOutSine(t / 0.52))
          const cy = branchBottomY(cx, width) + 18 + Math.sin(t * Math.PI * 4) * 4
          pos.push(`${f1(cx)},${f1(cy)}`)
          scales.push('1 1')
        } else {
          const u = (t - 0.52) / 0.48
          pos.push(`${f1(hand.x)},${f1(hand.y)}`)
          const s = clamp(1 - u * 0.7, 0.25, 1)
          scales.push(`${f1(s)} ${f1(s)}`)
        }
        ops.push(f1(windowFade(t, 0.06, 0.16, 0.76, 0.90)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<polygon points="0,-5.8 4.4,0 0,5.8 -4.4,0" fill="#38bdf8" fill-opacity="0.86" stroke="#bae6fd" stroke-width="0.95"/>` +
          `<polygon points="0,-3.0 1.9,0 0,3.0 -1.9,0" fill="#e0f2fe" opacity="0.85"/>`,
        scales,
      )
      return { backProps, frontProps }
    }

    case 'context_broom_sweep': {
      const broomPos: string[] = []
      const broomOps: string[] = []
      const dust1Pos: string[] = []
      const dust2Pos: string[] = []
      const dustOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const p = poses[i]!
        broomPos.push(`${f1(p.nearHand.x + dir * 4)},${f1(p.nearHand.y + 1)}`)
        broomOps.push(f1(windowFade(t, 0.18, 0.28, 0.78, 0.88)))
        const sweepU = clamp((t - 0.35) / 0.5, 0, 1)
        const d1x = lerp(xMid - dir * 8, xMid + dir * 48, easeOutCubic(sweepU))
        const d1y = branchTopY(d1x, width) - 4 + sweepU * 26
        const d2x = lerp(xMid + dir * 10, xMid + dir * 64, easeOutCubic(sweepU))
        const d2y = branchTopY(d2x, width) - 7 + sweepU * 32
        dust1Pos.push(`${f1(d1x)},${f1(d1y)}`)
        dust2Pos.push(`${f1(d2x)},${f1(d2y)}`)
        dustOps.push(f1(windowFade(t, 0.05, 0.16, 0.74, 0.90) * 0.74))
      }
      frontProps += animGroup(
        broomPos,
        broomOps,
        `<line x1="${dir * -5}" y1="-6" x2="${dir * 5}" y2="4" stroke="#8b6240" stroke-width="1.4" stroke-linecap="round"/>` +
          `<path d="M ${dir * 3} 2 L ${dir * 8} 6 M ${dir * 4} 1 L ${dir * 9} 4 M ${dir * 2} 3 L ${dir * 6} 7" stroke="#5cb870" stroke-width="1.25" stroke-linecap="round"/>`,
      )
      frontProps += animGroup(dust1Pos, dustOps, `<circle cx="0" cy="0" r="2.2" fill="#94a3b8"/><circle cx="4" cy="-2" r="1.4" fill="#cbd5e1"/>`)
      frontProps += animGroup(dust2Pos, dustOps, `<circle cx="0" cy="0" r="1.8" fill="#94a3b8"/><circle cx="-3" cy="2" r="1.3" fill="#cbd5e1"/>`)
      return { backProps, frontProps }
    }

    case 'vim_escape': {
      // Capu actually escapes Vim! Tiny dark terminal chip types `:wq` -> pops emerald exit cleanly!
      const vx = clamp(xMid + dir * 10, 44, width - 44)
      const vy = clamp(branchTopY(vx, width) - 18, 16, 40)
      const pos: string[] = []
      const boxOps: string[] = []
      const okOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const lift = t > 0.65 ? (t - 0.65) * 18 : 0
        pos.push(`${f1(vx)},${f1(vy - lift)}`)
        boxOps.push(f1(windowFade(t, 0.14, 0.24, 0.68, 0.78)))
        okOps.push(f1(windowFade(t, 0.66, 0.73, 0.88, 0.96)))
      }
      frontProps += animGroup(
        pos,
        boxOps,
        `<rect x="-13" y="-6.5" width="26" height="13" rx="2.5" fill="#0f172a" stroke="#475569" stroke-width="0.8"/>` +
          `<text x="0" y="2.5" text-anchor="middle" fill="#4ade80" font-family="ui-monospace,monospace" font-size="7.2" font-weight="700">:wq</text>`,
      )
      frontProps += animGroup(
        pos,
        okOps,
        `<circle cx="0" cy="0" r="4.6" fill="#15803d" stroke="#86efac" stroke-width="0.8"/>` +
          `<path d="M -2.0 0.2 L -0.4 1.7 L 2.2 -1.6" fill="none" stroke="#f0fdf4" stroke-width="1.25" stroke-linecap="round"/>`,
      )
      return { backProps, frontProps }
    }

    case 'lgtm_stamp': {
      // Crisp tiny code-review card gets stamped with an emerald LGTM approval pill!
      const lx = clamp(xMid, 44, width - 44)
      const ly = clamp(branchBottomY(lx, width) + 22, 68, 96)
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const floatY = ly - smoothstep(clamp((t - 0.5) / 0.45, 0, 1)) * 7
        pos.push(`${f1(lx)},${f1(floatY)}`)
        ops.push(f1(windowFade(t, 0.22, 0.34, 0.82, 0.95)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<rect x="-15" y="-6.5" width="30" height="13" rx="3" fill="#052e16" fill-opacity="0.86" stroke="#4ade80" stroke-width="0.85"/>` +
          `<text x="0" y="2.4" text-anchor="middle" fill="#86efac" font-family="ui-monospace,monospace" font-size="6.8" font-weight="700">LGTM</text>`,
      )
      return { backProps, frontProps }
    }

    case 'paper_plane_deploy': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.12) / 0.78, 0, 1)
        const px = lerp(xFrom + dir * 10, xTo + dir * 56, easeOutCubic(u))
        const py = lerp(26, 12, u) - Math.sin(u * Math.PI * 1.4) * 8
        pos.push(`${f1(px)},${f1(py)}`)
        ops.push(f1(windowFade(t, 0.10, 0.18, 0.78, 0.94)))
      }
      const pFlip = dir === -1 ? ' transform="scale(-1,1)"' : ''
      frontProps += animGroup(
        pos,
        ops,
        `<g${pFlip}>` +
          `<polygon points="-7,2 8,-2 -4,5" fill="#e2e8f0" stroke="#64748b" stroke-width="0.6"/>` +
          `<polygon points="-7,2 8,-2 -3,-1" fill="#f8fafc" stroke="#94a3b8" stroke-width="0.5"/>` +
          `<line x1="-10" y1="3.5" x2="-19" y2="6.2" stroke="#94a3b8" stroke-width="0.9" stroke-dasharray="2 2.2" opacity="0.65"/>` +
          `</g>`,
      )
      return { backProps, frontProps }
    }

    case 'stack_brackets_juggle': {
      const glyphs = ['{', '&#x03BB;', '}'] as const
      const colors = ['#38bdf8', '#c084fc', '#4ade80'] as const
      for (let g = 0; g < 3; g++) {
        const pos: string[] = []
        const ops: string[] = []
        for (let i = 0; i < n; i++) {
          const t = i / last
          const p = poses[i]!
          const ang = t * Math.PI * 3.2 + (g * Math.PI * 2) / 3
          const cx = (p.shoulder.x + p.nearHand.x) * 0.5 + dir * 4
          const cy = Math.min(p.shoulder.y, p.nearHand.y) - 10
          const gx = cx + Math.cos(ang) * 11.5
          const gy = clamp(cy + Math.sin(ang) * 8.0, 9, 102)
          pos.push(`${f1(gx)},${f1(gy)}`)
          ops.push(f1(windowFade(t, 0.20, 0.30, 0.78, 0.90)))
        }
        frontProps += animGroup(
          pos,
          ops,
          `<circle cx="0" cy="0" r="4.6" fill="#0f172a" fill-opacity="0.78" stroke="${colors[g]}" stroke-width="0.85"/>` +
            `<text x="0" y="2.2" text-anchor="middle" fill="${colors[g]}" font-family="ui-monospace,monospace" font-size="6.4" font-weight="700">${glyphs[g]}</text>`,
        )
      }
      return { backProps, frontProps }
    }

    case 'ping_orb_chase': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.08) / 0.78, 0, 1)
        const ox = lerp(xFrom + dir * 16, xTo + dir * 6, easeInOutSine(u))
        const bounce = Math.abs(Math.sin(u * Math.PI * 3)) * 14
        const oy = branchTopY(ox, width) - 3.5 - bounce
        pos.push(`${f1(ox)},${f1(oy)}`)
        ops.push(f1(windowFade(t, 0.06, 0.14, 0.80, 0.92)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<circle cx="0" cy="0" r="4.5" fill="#38bdf8" opacity="0.24"/>` +
          `<circle cx="0" cy="0" r="2.7" fill="#38bdf8" stroke="#e0f2fe" stroke-width="0.75"/>`,
      )
      return { backProps, frontProps }
    }

    case 'hotfix_spark': {
      const sx = xMid
      const sy = branchTopY(sx, width) - 3.0
      const pos: string[] = []
      const fireOps: string[] = []
      const coolOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        pos.push(`${f1(sx)},${f1(sy)}`)
        const flicker = 0.72 + 0.28 * Math.sin(t * Math.PI * 16)
        fireOps.push(f1(windowFade(t, 0.04, 0.14, 0.48, 0.56) * flicker))
        coolOps.push(f1(windowFade(t, 0.54, 0.62, 0.82, 0.94)))
      }
      frontProps += animGroup(
        pos,
        fireOps,
        `<path d="M 0 2 C -3.8 0, -3.4 -5.6, 0 -8.2 C 3.4 -5.6, 3.8 0, 0 2 Z" fill="#f97316"/>` +
          `<path d="M 0 1 C -1.8 -0.4, -1.6 -3.4, 0 -5.0 C 1.6 -3.4, 1.8 -0.4, 0 1 Z" fill="#fde047"/>`,
      )
      frontProps += animGroup(
        pos,
        coolOps,
        `<circle cx="0" cy="-3" r="3.4" fill="#4ade80" opacity="0.35"/>` +
          `<circle cx="0" cy="-3" r="1.6" fill="#bbf7d0"/>`,
      )
      return { backProps, frontProps }
    }

    case 'hex_acorn_snack': {
      const twigX = xMid
      const hangY = branchBottomY(twigX, width) + 12
      const pos: string[] = []
      const ops: string[] = []
      const scales: string[] = []
      const stemOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const hand = freeHandOf(poses[i]!, endStance)
        stemOps.push(f1(windowFade(t, 0.04, 0.14, 0.46, 0.56)))
        if (t < 0.5) {
          pos.push(`${f1(twigX)},${f1(hangY)}`)
          scales.push('1 1')
        } else {
          const eatU = clamp((t - 0.66) / 0.26, 0, 1)
          pos.push(`${f1(hand.x + dir * 1.4)},${f1(hand.y)}`)
          const s = clamp(1 - eatU * 0.85, 0.15, 1)
          scales.push(`${f1(s)} ${f1(s)}`)
        }
        ops.push(f1(windowFade(t, 0.04, 0.14, 0.84, 0.94)))
      }
      backProps +=
        `<g opacity="${stemOps[0]}">` +
        `<animate attributeName="opacity" values="${stemOps.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        `<line x1="${f1(twigX)}" y1="${f1(branchYWithFlex(twigX, width, twigX, 0))}" x2="${f1(twigX)}" y2="${f1(hangY - 3)}" stroke="#4e8f5c" stroke-width="1.4" stroke-linecap="round"/>` +
        `</g>`
      frontProps += animGroup(
        pos,
        ops,
        `<polygon points="0,-4.4 3.8,-2.2 3.8,2.2 0,4.4 -3.8,2.2 -3.8,-2.2" fill="url(#pqGold)" stroke="#92400e" stroke-width="0.65"/>` +
          `<circle cx="-1.0" cy="-1.0" r="1.0" fill="#fef9c3" opacity="0.85"/>`,
        scales,
      )
      return { backProps, frontProps }
    }

    case 'coffee_bean_toss': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.18) / 0.56, 0, 1)
        const bx = lerp(xFrom + dir * 10, xTo, u)
        const by = lerp(branchTopY(xFrom, width) - 10, branchTopY(xTo, width) - 10, u) - 4 * 26 * u * (1 - u)
        pos.push(`${f1(bx)},${f1(clamp(by, 7, 104))}`)
        ops.push(f1(windowFade(t, 0.16, 0.22, 0.72, 0.80)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<ellipse cx="0" cy="0" rx="3.5" ry="2.5" fill="#6f4e37" stroke="#3b2618" stroke-width="0.6" transform="rotate(-24)"/>` +
          `<path d="M -2.2 -0.6 Q 0 0.8 2.2 -0.6" fill="none" stroke="#2c1a0e" stroke-width="0.7" stroke-linecap="round"/>`,
      )
      return { backProps, frontProps }
    }

    // --- 3 SCORE-TIERED 'BAD' VIGNETTES (prod fire, panic sweat + 500 blip, wobbling error stack!) ---
    case 'prod_fire_extinguish': {
      const fx = clamp(xMid, 44, width - 44)
      const fy = branchTopY(fx, width) - 2.0
      const pos: string[] = []
      const fireOps: string[] = []
      const puffPos: string[] = []
      const puffOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        pos.push(`${f1(fx)},${f1(fy)}`)
        const flicker = 0.72 + 0.28 * Math.sin(t * Math.PI * 18)
        fireOps.push(f1(windowFade(t, 0.04, 0.14, 0.62, 0.74) * flicker))
        const pu = clamp((t - 0.56) / 0.36, 0, 1)
        puffPos.push(`${f1(fx + dir * pu * 8)},${f1(fy - 5 - pu * 16)}`)
        puffOps.push(f1(windowFade(t, 0.56, 0.66, 0.84, 0.96) * 0.78))
      }
      frontProps += animGroup(
        pos,
        fireOps,
        `<path d="M -5 2 C -9 -2, -7 -9, -2 -12 C -1 -8, 1 -15, 4 -11 C 9 -8, 9 -1, 5 2 Z" fill="#ef4444"/>` +
          `<path d="M -3 1.5 C -5 -1, -4 -6, 0 -9.2 C 4 -6, 5 -1, 3 1.5 Z" fill="#f97316"/>` +
          `<path d="M -1.5 1 C -2.5 -1, -2 -3.8, 0 -5.6 C 2 -3.8, 2.5 -1, 1.5 1 Z" fill="#fef08a"/>`,
      )
      frontProps += animGroup(
        puffPos,
        puffOps,
        `<circle cx="-3" cy="0" r="3.4" fill="#cbd5e1"/>` +
          `<circle cx="2.5" cy="-1.6" r="4.0" fill="#e2e8f0"/>` +
          `<circle cx="6.2" cy="0.6" r="2.6" fill="#94a3b8"/>`,
      )
      return { backProps, frontProps }
    }

    case 'sweat_panic_drops': {
      // Crisp arcing blue sweat droplets flying off Capu's brow + subtle amber 500 error chip
      for (let dIdx = 0; dIdx < 2; dIdx++) {
        const pos: string[] = []
        const ops: string[] = []
        const tA = dIdx === 0 ? 0.16 : 0.48
        const tB = dIdx === 0 ? 0.54 : 0.86
        for (let i = 0; i < n; i++) {
          const t = i / last
          const hc = headCenterOf(poses[i]!)
          const u = clamp((t - tA) / (tB - tA), 0, 1)
          const dx = -dir * (8 + u * 18) + (dIdx === 1 ? dir * 4 : 0)
          const dy = -10 - Math.sin(u * Math.PI) * 10 + u * 14
          pos.push(`${f1(clamp(hc.x + dx, 12, width - 12))},${f1(clamp(hc.y + dy, 8, 102))}`)
          ops.push(f1(windowFade(t, tA, tA + 0.06, tB - 0.08, tB)))
        }
        frontProps += animGroup(
          pos,
          ops,
          `<path d="M 0 -3.2 C -2.0 -1.2, -2.2 1.2, 0 1.6 C 2.2 1.2, 2.0 -1.2, 0 -3.2 Z" fill="#38bdf8" stroke="#0284c7" stroke-width="0.5"/>`,
        )
      }
      const chipPos: string[] = []
      const chipOps: string[] = []
      const cx = clamp(xMid, 44, width - 44)
      const cy = clamp(branchTopY(cx, width) - 22, 16, 36)
      for (let i = 0; i < n; i++) {
        const t = i / last
        chipPos.push(`${f1(cx)},${f1(cy - Math.sin(t * Math.PI) * 4)}`)
        chipOps.push(f1(windowFade(t, 0.18, 0.28, 0.78, 0.90)))
      }
      frontProps += animGroup(
        chipPos,
        chipOps,
        `<rect x="-13" y="-6" width="26" height="12" rx="2.8" fill="#451a03" fill-opacity="0.88" stroke="#f59e0b" stroke-width="0.8"/>` +
          `<text x="0" y="2.4" text-anchor="middle" fill="#fcd34d" font-family="ui-monospace,monospace" font-size="6.8" font-weight="700">500</text>`,
      )
      return { backProps, frontProps }
    }

    case 'stack_overflow_pile': {
      // Teetering stack of coral/amber error tiles on the branch wobbling and sliding as Capu scurries by!
      const sx = clamp(xMid, 44, width - 44)
      const sy = branchTopY(sx, width) - 1.5
      const colors = ['#f59e0b', '#f97316', '#ef4444'] as const
      for (let b = 0; b < 3; b++) {
        const pos: string[] = []
        const ops: string[] = []
        for (let i = 0; i < n; i++) {
          const t = i / last
          const wobble = t < 0.52 ? Math.sin(t * Math.PI * 10 + b) * (1.2 + b * 0.9) : 0
          const fallU = clamp((t - 0.52) / 0.34, 0, 1)
          const fx = sx + wobble + dir * fallU * (8 + b * 7)
          const fy = sy - b * 4.2 + fallU * fallU * (22 + b * 6)
          pos.push(`${f1(clamp(fx, 14, width - 14))},${f1(clamp(fy, 10, 104))}`)
          ops.push(f1(windowFade(t, 0.06, 0.16, 0.78, 0.92)))
        }
        frontProps += animGroup(
          pos,
          ops,
          `<rect x="-6.5" y="-2.1" width="13" height="4.2" rx="1.1" fill="${colors[b]}" stroke="#450a0a" stroke-width="0.55"/>`,
        )
      }
      return { backProps, frontProps }
    }

    // --- 3 SCORE-TIERED 'GOOD' VIGNETTES (ship rocket launch, golden trophy hoist, confetti ship!) ---
    case 'ship_rocket_launch': {
      const rx = clamp(xMid, 44, width - 44)
      const ry0 = branchTopY(rx, width) - 4.0
      const topTarget = 12.5 // nose cone reaches origin - 9.5 = 3.0px (cleanly inside 112px frame, zero stall!)
      const travelY = Math.max(14, ry0 - topTarget)
      const pos: string[] = []
      const ops: string[] = []
      const flameOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const launchU = clamp((t - 0.24) / 0.68, 0, 1)
        const rise = launchU * launchU * travelY
        const shake = t > 0.14 && t < 0.28 ? Math.sin(t * Math.PI * 26) * 0.9 : 0
        pos.push(`${f1(rx + shake)},${f1(clamp(ry0 - rise, topTarget, 98))}`)
        ops.push(f1(windowFade(t, 0.08, 0.18, 0.78, 0.93)))
        flameOps.push(f1(windowFade(t, 0.20, 0.28, 0.78, 0.91)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<path d="M 0 -9.5 C 3.4 -5.8, 3.6 -1.0, 2.8 3.6 L -2.8 3.6 C -3.6 -1.0, -3.4 -5.8, 0 -9.5 Z" fill="#f8fafc" stroke="#475569" stroke-width="0.65"/>` +
          `<polygon points="-2.8,0.5 -5.8,4.6 -2.6,3.8" fill="#d97757"/>` +
          `<polygon points="2.8,0.5 5.8,4.6 2.6,3.8" fill="#d97757"/>` +
          `<circle cx="0" cy="-2.8" r="1.5" fill="#38bdf8" stroke="#0f172a" stroke-width="0.45"/>`,
      )
      frontProps += animGroup(
        pos,
        flameOps,
        `<path d="M -2.0 3.8 Q 0 11.5 2.0 3.8 Z" fill="#f59e0b"/>` +
          `<path d="M -1.1 3.8 Q 0 8.2 1.1 3.8 Z" fill="#fef08a"/>`,
      )
      return { backProps, frontProps }
    }

    case 'golden_trophy_hoist': {
      const tx = clamp(xTo + dir * 16, 32, width - 32)
      const tyBase = branchTopY(tx, width) - 5.0
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const lift = Math.sin(clamp((t - 0.30) / 0.60, 0, 1) * Math.PI) * 12
        pos.push(`${f1(tx)},${f1(clamp(tyBase - lift, 12, 98))}`)
        ops.push(f1(windowFade(t, 0.24, 0.36, 0.84, 0.96)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<path d="M -4.2 -5.0 L 4.2 -5.0 L 3.2 0.2 C 2.4 2.4, -2.4 2.4, -3.2 0.2 Z" fill="url(#pqGold)" stroke="#92400e" stroke-width="0.6"/>` +
          `<path d="M -4.0 -4.0 Q -6.8 -3.5 -6.0 -1.2 Q -5.2 0.4 -3.2 0.0 M 4.0 -4.0 Q 6.8 -3.5 6.0 -1.2 Q 5.2 0.4 3.2 0.0" fill="none" stroke="#eab308" stroke-width="0.95"/>` +
          `<rect x="-1.1" y="1.8" width="2.2" height="2.4" fill="#ca8a04"/>` +
          `<rect x="-3.4" y="4.0" width="6.8" height="1.8" rx="0.6" fill="#a16207"/>` +
          `<polygon points="0,-10.2 0.8,-8.4 2.6,-7.6 0.8,-6.8 0,-5.0 -0.8,-6.8 -2.6,-7.6 -0.8,-8.4" fill="#fef08a"/>`,
      )
      return { backProps, frontProps }
    }

    case 'confetti_burst_ship': {
      // 5 crisp celebratory confetti sparks fanning smoothly out in gravity arcs above xTo!
      const cx = clamp(xTo, 48, width - 48)
      const cy = clamp(branchTopY(cx, width) - 18, 16, 44)
      const specs = [
        { vx: -22, vy: -18, c: '#facc15', r: -28 },
        { vx: -10, vy: -24, c: '#4ade80', r: 18 },
        { vx: 2, vy: -26, c: '#38bdf8', r: -14 },
        { vx: 14, vy: -22, c: '#f97316', r: 32 },
        { vx: 24, vy: -16, c: '#c084fc', r: -22 },
      ] as const
      for (const sp of specs) {
        const pos: string[] = []
        const ops: string[] = []
        for (let i = 0; i < n; i++) {
          const t = i / last
          const u = clamp((t - 0.36) / 0.56, 0, 1)
          const px = cx + sp.vx * easeOutCubic(u)
          const py = cy + sp.vy * u + 34 * u * u
          pos.push(`${f1(clamp(px, 10, width - 10))},${f1(clamp(py, 6, 104))}`)
          ops.push(f1(windowFade(t, 0.36, 0.44, 0.82, 0.95)))
        }
        frontProps += animGroup(
          pos,
          ops,
          `<rect x="-2.4" y="-1.2" width="4.8" height="2.4" rx="0.6" fill="${sp.c}" transform="rotate(${sp.r})"/>`,
        )
      }
      return { backProps, frontProps }
    }
  }
}
