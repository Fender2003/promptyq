// 19 creative developer/tech & pure-rainforest micro-scene vignettes for Kiko the Great Hornbill.
//
// - 5 calm resting-prop vignettes (fig_snack_perch, brass_monocle_review, mini_terminal_branch,
//   espresso_cup_nest, lofi_earmuffs) smoothly settle at t=1 and persist calmly at rest
//   (zero looping motion, pixel-exact match between transition freeze and static idle!).
// - 12 punchy action dev/rainforest vignettes (bug_beetle_snatch, git_twig_merge, cache_amber_catch,
//   context_feather_sweep, vim_chirp_wq, paper_plane_escort, bracket_toss, rubber_duck_chat,
//   hotfix_ember_catch, lgtm_feather_stamp, pr_scroll_delivery, coffee_berry_toss) deliver a crisp
//   visual gag during the move and fade cleanly to opacity 0 by t=1.
// - 2 calm pure-canopy scenes (none_pure_canopy, none_sun_dapple) keep Kiko grounded.

import {
  boughTopY,
  clamp,
  computeKikoRig,
  easeInOutSine,
  easeOutCubic,
  f1,
  isCalmKikoRestPropVignette,
  lerp,
  smoothstep,
} from './kiko-types'
import type { KikoPose, KikoStance, KikoVignette, Vec2 } from './kiko-types'

function windowFade(t: number, tIn0: number, tIn1: number, tOut0: number, tOut1: number): number {
  if (t <= tIn0 || t >= tOut1) return 0
  if (t < tIn1) return smoothstep((t - tIn0) / Math.max(0.001, tIn1 - tIn0))
  if (t > tOut0) return smoothstep(1 - (t - tOut0) / Math.max(0.001, tOut1 - tOut0))
  return 1
}

function settleFadeIn(t: number, tIn0: number, tIn1: number): number {
  if (t <= tIn0) return 0
  if (t >= tIn1) return 1
  return smoothstep((t - tIn0) / Math.max(0.001, tIn1 - tIn0))
}

/**
 * Gently choreographs Kiko's head/wing beats for interactive mid-move vignettes
 * while NEVER modifying frame 0 or the final frame (100% spatial & stance continuity!).
 */
export function applyKikoVignetteChoreography(
  poses: KikoPose[],
  vignette: KikoVignette,
): void {
  const last = poses.length - 1
  if (last < 4) return

  for (let i = 1; i < last; i++) {
    const t = i / last
    const p = poses[i]!

    if (vignette === 'brass_monocle_review' && t >= 0.70 && t <= 0.94) {
      const k = Math.sin(((t - 0.70) / 0.24) * Math.PI)
      p.headAngle += 6 * k
      p.expression = 'curious'
    } else if (vignette === 'lofi_earmuffs' && t >= 0.70 && t <= 0.94) {
      const u = (t - 0.70) / 0.24
      p.headAngle += Math.sin(u * Math.PI * 3) * 4.5 * Math.sin(u * Math.PI)
      p.expression = 'happy'
    } else if (vignette === 'espresso_cup_nest' && t >= 0.70 && t <= 0.94) {
      const k = Math.sin(((t - 0.70) / 0.24) * Math.PI)
      p.headAngle += 9 * k
      p.expression = 'happy'
    } else if (vignette === 'context_feather_sweep' && t >= 0.26 && t <= 0.78) {
      const u = (t - 0.26) / 0.52
      p.wingSpread = Math.max(p.wingSpread, Math.sin(u * Math.PI) * 0.65)
      p.wingFlap += Math.sin(u * Math.PI * 4) * 0.35 * Math.sin(u * Math.PI)
      p.expression = 'focused'
    } else if (vignette === 'pr_scroll_delivery' && t >= 0.14 && t <= 0.72) {
      p.expression = 'happy'
    }
  }
}

function kikoRestPropAnchor(
  vignette: KikoVignette,
  pose: KikoPose,
  xAt: number,
  width: number,
  dir: 1 | -1,
): Vec2 {
  const rig = computeKikoRig(pose)
  switch (vignette) {
    case 'brass_monocle_review':
    case 'lofi_earmuffs':
      return rig.head
    case 'fig_snack_perch': {
      const fx = clamp(xAt + dir * 20, 30, width - 30)
      return { x: fx, y: boughTopY(fx, width) - 2.6 }
    }
    case 'mini_terminal_branch': {
      const tx = clamp(xAt + dir * 21, 34, width - 34)
      return { x: tx, y: boughTopY(tx, width) - 1.0 }
    }
    case 'espresso_cup_nest': {
      const ex = clamp(xAt + dir * 19, 32, width - 32)
      return { x: ex, y: boughTopY(ex, width) - 3.6 }
    }
    default:
      return { x: xAt, y: boughTopY(xAt, width) }
  }
}

function kikoRestPropMarkup(vignette: KikoVignette, dir: 1 | -1, headDeg = 0): string {
  const flip = dir === -1 ? ' transform="scale(-1,1)"' : ''
  switch (vignette) {
    case 'fig_snack_perch':
      return (
        `<g${flip}>` +
        `<ellipse cx="-2.4" cy="0" rx="3.4" ry="2.8" fill="#c96442" stroke="#7c2d12" stroke-width="0.6"/>` +
        `<ellipse cx="2.6" cy="0.4" rx="3.1" ry="2.6" fill="#d97757" stroke="#7c2d12" stroke-width="0.6"/>` +
        `<path d="M -2.4 -2.8 Q -1.2 -5.0 0.8 -4.4" fill="none" stroke="#4da063" stroke-width="0.95" stroke-linecap="round"/>` +
        `<ellipse cx="2.4" cy="-4.0" rx="2.4" ry="1.1" fill="#5cb870" transform="rotate(-18 2.4 -4.0)"/>` +
        `</g>`
      )
    case 'brass_monocle_review': {
      const inner =
        `<g${flip}>` +
        `<circle cx="1.8" cy="-0.6" r="3.4" fill="#38bdf8" fill-opacity="0.16" stroke="#d49b54" stroke-width="1.1"/>` +
        `<path d="M -1.2 1.2 Q -3.0 4.6 -1.4 7.6" fill="none" stroke="#d49b54" stroke-width="0.7" stroke-linecap="round" opacity="0.82"/>` +
        `</g>`
      return headDeg !== 0 ? `<g transform="rotate(${f1(headDeg)})">${inner}</g>` : inner
    }
    case 'lofi_earmuffs': {
      const inner =
        `<g${flip}>` +
        `<path d="M -5.8 -2.8 A 6.6 6.6 0 0 1 4.2 -5.2" fill="none" stroke="#64748b" stroke-width="1.65" stroke-linecap="round"/>` +
        `<rect x="-6.6" y="-3.2" width="3.0" height="5.0" rx="1.3" fill="#1e293b" stroke="#94a3b8" stroke-width="0.6"/>` +
        `<path d="M -9.2 -2.2 Q -10.8 -0.6 -9.2 1.0 M -11.4 -3.4 Q -13.4 -0.6 -11.4 2.2" fill="none" stroke="#38bdf8" stroke-width="0.8" stroke-linecap="round" opacity="0.7"/>` +
        `</g>`
      return headDeg !== 0 ? `<g transform="rotate(${f1(headDeg)})">${inner}</g>` : inner
    }
    case 'mini_terminal_branch':
      return (
        `<g${flip}>` +
        `<rect x="-8.0" y="-1.3" width="15.4" height="2.5" rx="0.9" fill="#94a3b8" stroke="#334155" stroke-width="0.6"/>` +
        `<path d="M 3.2 -1.3 L 7.4 -11.2 L 5.4 -11.6 L 1.4 -1.3 Z" fill="#64748b" stroke="#1e293b" stroke-width="0.55"/>` +
        `<line x1="3.0" y1="-3.0" x2="5.6" y2="-9.4" stroke="#38bdf8" stroke-width="1.3" stroke-linecap="round" opacity="0.92"/>` +
        `<line x1="1.6" y1="-4.8" x2="-3.8" y2="-6.8" stroke="#4ade80" stroke-width="0.85" stroke-dasharray="1.8 1.4" opacity="0.68"/>` +
        `</g>`
      )
    case 'espresso_cup_nest':
      return (
        `<rect x="-3.8" y="-3.2" width="7.6" height="6.8" rx="1.5" fill="#e7e0d2" stroke="#8b7355" stroke-width="0.75"/>` +
        `<path d="M 3.8 -1.6 Q 6.2 -1.6 6.2 0.4 Q 6.2 2.4 3.8 2.4" fill="none" stroke="#d4c7b4" stroke-width="1.2"/>` +
        `<rect x="-2.4" y="-1.3" width="4.8" height="1.1" rx="0.5" fill="#6f4e37"/>` +
        `<path d="M -1.4 -5.4 Q -2.4 -8.0 -0.8 -10.0 M 1.4 -5.0 Q 2.4 -7.4 1.2 -9.4" fill="none" stroke="#cbd5e1" stroke-width="0.9" stroke-linecap="round" opacity="0.7"/>`
      )
    default:
      return ''
  }
}

export function renderStaticKikoRestProp(
  vignette: KikoVignette,
  pose: KikoPose,
  xAt: number,
  width: number,
  dir: 1 | -1,
): string {
  if (!isCalmKikoRestPropVignette(vignette)) return ''
  const pt = kikoRestPropAnchor(vignette, pose, xAt, width, dir)
  const headDeg =
    vignette === 'brass_monocle_review' || vignette === 'lofi_earmuffs' ? pose.headAngle * dir : 0
  return `<g transform="translate(${f1(pt.x)},${f1(pt.y)})">${kikoRestPropMarkup(vignette, dir, headDeg)}</g>`
}

export function renderKikoVignetteProps(
  vignette: KikoVignette,
  poses: readonly KikoPose[],
  xFrom: number,
  xTo: number,
  width: number,
  dir: 1 | -1,
  _endStance: KikoStance,
  dur: string,
): { backProps: string; frontProps: string } {
  const n = poses.length
  if (n < 2) return { backProps: '', frontProps: '' }
  const last = n - 1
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
    case 'none_pure_canopy':
      return { backProps, frontProps }

    case 'none_sun_dapple': {
      const p1: string[] = []
      const p2: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        p1.push(`${f1(lerp(xMid - dir * 30, xMid + dir * 42, t) + Math.sin(t * Math.PI * 2.5) * 6)},${f1(lerp(12, 92, t))}`)
        p2.push(`${f1(lerp(xMid + dir * 24, xMid - dir * 26, t) + Math.cos(t * Math.PI * 2) * 5)},${f1(lerp(18, 96, t))}`)
        ops.push(f1(windowFade(t, 0.08, 0.22, 0.78, 0.96) * 0.65))
      }
      backProps += animGroup(p1, ops, `<ellipse cx="0" cy="0" rx="3.8" ry="1.6" fill="#5cb870" transform="rotate(-24)"/>`)
      backProps += animGroup(p2, ops, `<ellipse cx="0" cy="0" rx="3.1" ry="1.4" fill="#3f8f54" transform="rotate(28)"/>`)
      return { backProps, frontProps }
    }

    // --- 5 CALM RESTING-PROP VIGNETTES ---
    case 'brass_monocle_review':
    case 'lofi_earmuffs': {
      // Head-locked props rotate cleanly with Kiko's headAngle on every frame!
      const pos: string[] = []
      const ops: string[] = []
      const rots: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const p = poses[i]!
        const pt = kikoRestPropAnchor(vignette, p, xTo, width, dir)
        pos.push(`${f1(pt.x)},${f1(pt.y)}`)
        ops.push(f1(settleFadeIn(t, 0.60, 0.80)))
        rots.push(f1(p.headAngle * dir))
      }
      const rotInner =
        `<g>` +
        `<animateTransform attributeName="transform" type="rotate" values="${rots.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
        kikoRestPropMarkup(vignette, dir, 0) +
        `</g>`
      frontProps += animGroup(pos, ops, rotInner)
      return { backProps, frontProps }
    }

    case 'fig_snack_perch':
    case 'mini_terminal_branch':
    case 'espresso_cup_nest': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const pt = kikoRestPropAnchor(vignette, poses[i]!, xTo, width, dir)
        pos.push(`${f1(pt.x)},${f1(pt.y)}`)
        ops.push(f1(settleFadeIn(t, 0.56, 0.76)))
      }
      frontProps += animGroup(pos, ops, kikoRestPropMarkup(vignette, dir, 0))
      return { backProps, frontProps }
    }

    // --- 12 CRISP DEV/RAINFOREST ACTION VIGNETTES ---
    case 'pr_scroll_delivery': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const rig = computeKikoRig(poses[i]!)
        const tx = clamp(rig.billTip.x, 16, width - 16)
        const ty = clamp(rig.billTip.y + 1.4, 10, 102)
        pos.push(`${f1(tx)},${f1(ty)}`)
        ops.push(f1(windowFade(t, 0.08, 0.18, 0.76, 0.90)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<rect x="-5.5" y="-2.4" width="11.0" height="4.8" rx="1.6" fill="#fef3c7" stroke="#b47a3c" stroke-width="0.65"/>` +
          `<rect x="-1.2" y="-2.6" width="2.4" height="5.2" fill="#4ade80"/>`,
      )
      return { backProps, frontProps }
    }

    case 'bug_beetle_snatch': {
      const bxTarget = lerp(xFrom, xTo, 0.60)
      const bugPos: string[] = []
      const bugOps: string[] = []
      const okPos: string[] = []
      const okOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const bx = lerp(bxTarget - dir * 16, bxTarget + dir * 12, clamp(t / 0.60, 0, 1))
        const by = boughTopY(bx, width) - 2.4
        bugPos.push(`${f1(bx)},${f1(by)}`)
        bugOps.push(f1(windowFade(t, 0.04, 0.12, 0.56, 0.64)))
        const okY = by - 6 - clamp((t - 0.58) / 0.34, 0, 1) * 16
        okPos.push(`${f1(bxTarget + dir * 12)},${f1(okY)}`)
        okOps.push(f1(windowFade(t, 0.58, 0.64, 0.85, 0.96)))
      }
      frontProps += animGroup(
        bugPos,
        bugOps,
        `<ellipse cx="0" cy="0" rx="4.4" ry="2.7" fill="#22c55e" stroke="#14532d" stroke-width="0.7"/>` +
          `<circle cx="${dir * 4.0}" cy="-0.4" r="1.5" fill="#15803d"/>`,
      )
      frontProps += animGroup(
        okPos,
        okOps,
        `<circle cx="0" cy="0" r="4.8" fill="#16a34a" fill-opacity="0.24" stroke="#4ade80" stroke-width="0.85"/>` +
          `<path d="M -2.2 0.2 L -0.4 1.9 L 2.5 -1.7" fill="none" stroke="#86efac" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>`,
      )
      return { backProps, frontProps }
    }

    case 'git_twig_merge': {
      const gx = xMid
      const gy = boughTopY(gx, width) - 2.2
      const pos: string[] = []
      const conflictOps: string[] = []
      const mergedOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        pos.push(`${f1(gx)},${f1(gy)}`)
        conflictOps.push(f1(windowFade(t, 0.04, 0.14, 0.48, 0.56)))
        mergedOps.push(f1(windowFade(t, 0.52, 0.60, 0.87, 0.97)))
      }
      frontProps += animGroup(
        pos,
        conflictOps,
        `<path d="M -14 0 C -5 0, -2 -12, 10 -12 M -14 0 C -2 0, 2 -4, 14 0" fill="none" stroke="#f59e0b" stroke-width="2.0" stroke-linecap="round"/>` +
          `<circle cx="-13" cy="0" r="2.5" fill="#fbbf24"/>` +
          `<circle cx="10" cy="-12" r="2.8" fill="#ef4444" stroke="#fef2f2" stroke-width="0.7"/>` +
          `<circle cx="14" cy="0" r="2.5" fill="#fbbf24"/>`,
      )
      frontProps += animGroup(
        pos,
        mergedOps,
        `<path d="M -14 0 L 14 0" fill="none" stroke="#4ade80" stroke-width="2.3" stroke-linecap="round"/>` +
          `<circle cx="-12" cy="0" r="2.4" fill="#4ade80"/>` +
          `<circle cx="0" cy="0" r="3.6" fill="#16a34a" stroke="#bbf7d0" stroke-width="1.0"/>` +
          `<circle cx="12" cy="0" r="2.4" fill="#4ade80"/>`,
      )
      return { backProps, frontProps }
    }

    case 'cache_amber_catch': {
      const pos: string[] = []
      const ops: string[] = []
      const scales: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const rig = computeKikoRig(poses[i]!)
        if (t < 0.52) {
          const cx = lerp(xMid + dir * 20, xMid, easeInOutSine(t / 0.52))
          const cy = clamp(24 + Math.sin(t * Math.PI * 3.5) * 6, 12, 48)
          pos.push(`${f1(cx)},${f1(cy)}`)
          scales.push('1 1')
        } else {
          const u = (t - 0.52) / 0.48
          pos.push(`${f1(rig.billTip.x)},${f1(rig.billTip.y)}`)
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

    case 'context_feather_sweep': {
      const d1: string[] = []
      const d2: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.30) / 0.54, 0, 1)
        const x1 = lerp(xMid - dir * 8, xMid + dir * 50, easeOutCubic(u))
        const y1 = boughTopY(x1, width) - 5 + u * 26
        const x2 = lerp(xMid + dir * 8, xMid + dir * 64, easeOutCubic(u))
        const y2 = boughTopY(x2, width) - 9 + u * 30
        d1.push(`${f1(x1)},${f1(y1)}`)
        d2.push(`${f1(x2)},${f1(y2)}`)
        ops.push(f1(windowFade(t, 0.05, 0.16, 0.74, 0.90) * 0.74))
      }
      frontProps += animGroup(d1, ops, `<circle cx="0" cy="0" r="2.2" fill="#94a3b8"/><circle cx="4" cy="-2" r="1.4" fill="#cbd5e1"/>`)
      frontProps += animGroup(d2, ops, `<circle cx="0" cy="0" r="1.8" fill="#94a3b8"/><circle cx="-3" cy="2" r="1.3" fill="#cbd5e1"/>`)
      return { backProps, frontProps }
    }

    case 'vim_chirp_wq': {
      const vx = clamp(xMid + dir * 10, 44, width - 44)
      const vy = clamp(boughTopY(vx, width) - 24, 16, 42)
      const pos: string[] = []
      const boxOps: string[] = []
      const okOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const lift = t > 0.65 ? (t - 0.65) * 16 : 0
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

    case 'paper_plane_escort': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.10) / 0.80, 0, 1)
        const px = lerp(xFrom + dir * 16, xTo + dir * 56, easeOutCubic(u))
        const py = lerp(24, 12, u) - Math.sin(u * Math.PI * 1.4) * 6
        pos.push(`${f1(px)},${f1(py)}`)
        ops.push(f1(windowFade(t, 0.08, 0.18, 0.78, 0.94)))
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

    case 'bracket_toss': {
      const glyphs = ['{', '&#x03BB;', '}'] as const
      const colors = ['#38bdf8', '#c084fc', '#4ade80'] as const
      for (let g = 0; g < 3; g++) {
        const pos: string[] = []
        const ops: string[] = []
        for (let i = 0; i < n; i++) {
          const t = i / last
          const rig = computeKikoRig(poses[i]!)
          const ang = t * Math.PI * 3.0 + (g * Math.PI * 2) / 3
          const gx = clamp(rig.head.x + dir * 8 + Math.cos(ang) * 12, 14, width - 14)
          const gy = clamp(rig.head.y - 12 + Math.sin(ang) * 8, 9, 98)
          pos.push(`${f1(gx)},${f1(gy)}`)
          ops.push(f1(windowFade(t, 0.18, 0.28, 0.78, 0.92)))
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

    case 'rubber_duck_chat': {
      const dx = clamp(xTo + dir * 24, 34, width - 34)
      const dy = boughTopY(dx, width) - 3.4
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const bob = t > 0.55 && t < 0.88 ? Math.sin((t - 0.55) * Math.PI * 6) * 1.3 : 0
        pos.push(`${f1(dx)},${f1(dy + bob)}`)
        ops.push(f1(windowFade(t, 0.20, 0.34, 0.82, 0.94)))
      }
      const dFlip = dir === 1 ? ' transform="scale(-1,1)"' : ''
      frontProps += animGroup(
        pos,
        ops,
        `<g${dFlip}>` +
          `<ellipse cx="0" cy="1.2" rx="4.6" ry="3.0" fill="#facc15" stroke="#a16207" stroke-width="0.6"/>` +
          `<circle cx="3.2" cy="-2.2" r="2.6" fill="#fde047" stroke="#a16207" stroke-width="0.55"/>` +
          `<polygon points="5.4,-2.4 7.9,-1.7 5.4,-0.9" fill="#f97316"/>` +
          `<circle cx="4.0" cy="-2.6" r="0.65" fill="#1e293b"/>` +
          `</g>`,
      )
      return { backProps, frontProps }
    }

    case 'hotfix_ember_catch': {
      const sx = xMid
      const sy = boughTopY(sx, width) - 3.2
      const pos: string[] = []
      const fireOps: string[] = []
      const coolOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        pos.push(`${f1(sx)},${f1(sy)}`)
        const flicker = 0.72 + 0.28 * Math.sin(t * Math.PI * 16)
        fireOps.push(f1(windowFade(t, 0.04, 0.14, 0.48, 0.56) * flicker))
        coolOps.push(f1(windowFade(t, 0.54, 0.62, 0.84, 0.95)))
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

    case 'lgtm_feather_stamp': {
      const lx = clamp(xMid, 44, width - 44)
      const ly = clamp(boughTopY(lx, width) - 24, 14, 40)
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const floatY = ly - smoothstep(clamp((t - 0.45) / 0.48, 0, 1)) * 6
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

    case 'coffee_berry_toss': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.16) / 0.60, 0, 1)
        const bx = lerp(xFrom + dir * 10, xTo, u)
        const by = lerp(boughTopY(xFrom, width) - 18, boughTopY(xTo, width) - 18, u) - 4 * 24 * u * (1 - u)
        pos.push(`${f1(bx)},${f1(clamp(by, 8, 100))}`)
        ops.push(f1(windowFade(t, 0.14, 0.22, 0.74, 0.84)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<circle cx="0" cy="0" r="3.1" fill="#b91c1c" stroke="#7f1d1d" stroke-width="0.6"/>` +
          `<circle cx="-1.0" cy="-1.0" r="0.9" fill="#fca5a5" opacity="0.8"/>`,
      )
      return { backProps, frontProps }
    }
  }
}
