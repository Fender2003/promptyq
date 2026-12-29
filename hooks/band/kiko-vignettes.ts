// 19 authentic tropical rainforest micro-scenes for Kiko v2 the Great Hornbill.
//
// - 5 calm resting forest details (ripe_wild_figs, canopy_orchid_bloom, resting_blue_morpho,
//   moss_fern_tuft, sunlit_dewdrop_twig) settle smoothly and stay serenely at rest (pixel-exact match!).
// - 12 lively natural rainforest interactions (fig_pluck_catch, jungle_beetle_snatch,
//   morpho_butterfly_escort, morning_mist_wisp, drifting_canopy_leaves, forest_dragonfly_zip,
//   falling_fig_petals, sunbeam_canopy_shafts, gentle_rain_drizzle, songbird_silhouette,
//   ripe_berry_arc, firefly_dusk_motes) fade cleanly to opacity 0 by t=1.
// - 2 minimalist pure-canopy scenes (none_calm_canopy, none_warm_breeze).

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

export function applyKikoVignetteChoreography(
  poses: KikoPose[],
  vignette: KikoVignette,
): void {
  const last = poses.length - 1
  if (last < 4) return

  for (let i = 1; i < last; i++) {
    const t = i / last
    const p = poses[i]!

    if (vignette === 'fig_pluck_catch' && t >= 0.34 && t <= 0.66) {
      const k = Math.sin(((t - 0.34) / 0.32) * Math.PI)
      p.headAngle -= 14 * k
      p.expression = 'happy'
    } else if (vignette === 'morpho_butterfly_escort' && t >= 0.20 && t <= 0.72) {
      p.expression = 'curious'
    } else if (vignette === 'morning_mist_wisp' && t >= 0.24 && t <= 0.68) {
      p.expression = 'focused'
    }
  }
}

function kikoRestPropAnchor(
  vignette: KikoVignette,
  xAt: number,
  width: number,
  dir: 1 | -1,
): Vec2 {
  switch (vignette) {
    case 'ripe_wild_figs': {
      const fx = clamp(xAt + dir * 24, 34, width - 34)
      return { x: fx, y: boughTopY(fx, width) - 2.4 }
    }
    case 'canopy_orchid_bloom': {
      const ox = clamp(xAt - dir * 30, 34, width - 34)
      return { x: ox, y: boughTopY(ox, width) - 2.2 }
    }
    case 'resting_blue_morpho': {
      const mx = clamp(xAt + dir * 32, 36, width - 36)
      return { x: mx, y: boughTopY(mx, width) - 3.6 }
    }
    case 'moss_fern_tuft': {
      const tx = clamp(xAt - dir * 26, 32, width - 32)
      return { x: tx, y: boughTopY(tx, width) - 0.6 }
    }
    case 'sunlit_dewdrop_twig': {
      const dx = clamp(xAt + dir * 28, 34, width - 34)
      return { x: dx, y: boughTopY(dx, width) - 1.2 }
    }
    default:
      return { x: xAt, y: boughTopY(xAt, width) }
  }
}

function kikoRestPropMarkup(vignette: KikoVignette, dir: 1 | -1): string {
  const flip = dir === -1 ? ' transform="scale(-1,1)"' : ''
  switch (vignette) {
    case 'ripe_wild_figs':
      return (
        `<g${flip}>` +
        `<ellipse cx="-2.6" cy="0" rx="3.4" ry="2.8" fill="#c96442" stroke="#7c2d12" stroke-width="0.55"/>` +
        `<ellipse cx="2.6" cy="0.4" rx="3.1" ry="2.6" fill="#d97757" stroke="#7c2d12" stroke-width="0.55"/>` +
        `<path d="M -2.6 -2.8 Q -1.2 -5.0 1.0 -4.4" fill="none" stroke="#4da063" stroke-width="0.95" stroke-linecap="round"/>` +
        `<ellipse cx="2.4" cy="-4.0" rx="2.6" ry="1.15" fill="#5cb870" transform="rotate(-18 2.4 -4.0)"/>` +
        `</g>`
      )
    case 'canopy_orchid_bloom':
      return (
        `<g${flip}>` +
        `<path d="M 0 2 Q -2 -4 1 -8" fill="none" stroke="#3f8f54" stroke-width="1.05" stroke-linecap="round"/>` +
        `<ellipse cx="-1.8" cy="-8.2" rx="3.0" ry="1.8" fill="#fef3c7" stroke="#d97706" stroke-width="0.4" transform="rotate(-24 -1.8 -8.2)"/>` +
        `<ellipse cx="3.2" cy="-7.6" rx="2.8" ry="1.7" fill="#fffbeb" stroke="#d97706" stroke-width="0.4" transform="rotate(20 3.2 -7.6)"/>` +
        `<circle cx="0.8" cy="-7.8" r="1.35" fill="#f59e0b"/>` +
        `</g>`
      )
    case 'resting_blue_morpho':
      return (
        `<g${flip}>` +
        `<path d="M 0 0 C -3 -6.2 -7.8 -5.4 -5.2 -0.6 Z" fill="#38bdf8" stroke="#0c4a6e" stroke-width="0.6"/>` +
        `<path d="M 0 0 C 2.4 -5.8 6.4 -4.8 4.2 -0.4 Z" fill="#0ea5e9" stroke="#0c4a6e" stroke-width="0.55"/>` +
        `<line x1="-0.4" y1="-2.2" x2="-0.2" y2="2.0" stroke="#1e293b" stroke-width="0.9" stroke-linecap="round"/>` +
        `</g>`
      )
    case 'moss_fern_tuft':
      return (
        `<g${flip}>` +
        `<ellipse cx="0" cy="0.5" rx="7.5" ry="1.8" fill="#3c8a50" opacity="0.82"/>` +
        `<path d="M -3 0 Q -5 -5 -1.5 -6.5 Q 0.4 -6.8 0 -4.8" fill="none" stroke="#5cb870" stroke-width="1.15" stroke-linecap="round"/>` +
        `<path d="M 2 0 Q 4 -4.5 1.8 -6.0" fill="none" stroke="#479c5d" stroke-width="0.95" stroke-linecap="round"/>` +
        `</g>`
      )
    case 'sunlit_dewdrop_twig':
      return (
        `<g${flip}>` +
        `<path d="M -4 0 Q 2 -5 8 -3" fill="none" stroke="#478f58" stroke-width="1.1" stroke-linecap="round"/>` +
        `<ellipse cx="4.5" cy="-4.2" rx="4.2" ry="1.8" fill="#5cb870" transform="rotate(-14 4.5 -4.2)"/>` +
        `<path d="M 7.8 -2.2 C 6.2 0.2 6.6 2.6 7.8 2.6 C 9.0 2.6 9.4 0.2 7.8 -2.2 Z" fill="#bae6fd" stroke="#7dd3fc" stroke-width="0.45"/>` +
        `</g>`
      )
    default:
      return ''
  }
}

export function renderStaticKikoRestProp(
  vignette: KikoVignette,
  _pose: KikoPose,
  xAt: number,
  width: number,
  dir: 1 | -1,
): string {
  if (!isCalmKikoRestPropVignette(vignette)) return ''
  const pt = kikoRestPropAnchor(vignette, xAt, width, dir)
  return `<g transform="translate(${f1(pt.x)},${f1(pt.y)})">${kikoRestPropMarkup(vignette, dir)}</g>`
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
  ): string =>
    `<g opacity="${opList[0]}">` +
    `<animate attributeName="opacity" values="${opList.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
    `<g transform="translate(${posList[0]})">` +
    `<animateTransform attributeName="transform" type="translate" values="${posList.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
    inner +
    `</g></g>`

  switch (vignette) {
    case 'none_calm_canopy':
    case 'none_warm_breeze':
      return { backProps, frontProps }

    // --- 5 CALM RESTING FOREST DETAILS ---
    case 'ripe_wild_figs':
    case 'canopy_orchid_bloom':
    case 'resting_blue_morpho':
    case 'moss_fern_tuft':
    case 'sunlit_dewdrop_twig': {
      const pt = kikoRestPropAnchor(vignette, xTo, width, dir)
      const pos = Array.from({ length: n }, () => `${f1(pt.x)},${f1(pt.y)}`)
      const ops = Array.from({ length: n }, (_, i) => f1(settleFadeIn(i / last, 0.54, 0.78)))
      frontProps += animGroup(pos, ops, kikoRestPropMarkup(vignette, dir))
      return { backProps, frontProps }
    }

    // --- 12 LIVELY NATURAL RAINFOREST INTERACTIONS ---
    case 'fig_pluck_catch': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.24) / 0.46, 0, 1)
        const rig = computeKikoRig(poses[i]!)
        const fx = clamp(rig.billTip.x + dir * Math.sin(u * Math.PI) * 3.5, 16, width - 16)
        const fy = clamp(rig.billTip.y - Math.sin(u * Math.PI) * 20, 8, 96)
        pos.push(`${f1(fx)},${f1(fy)}`)
        ops.push(f1(windowFade(t, 0.22, 0.28, 0.66, 0.74)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<circle cx="0" cy="0" r="3.2" fill="#d97757" stroke="#92400e" stroke-width="0.6"/>` +
          `<circle cx="-0.9" cy="-0.9" r="0.9" fill="#fed7aa" opacity="0.85"/>`,
      )
      return { backProps, frontProps }
    }

    case 'jungle_beetle_snatch': {
      const bxTarget = lerp(xFrom, xTo, 0.62)
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const bx = lerp(bxTarget - dir * 16, bxTarget + dir * 14, clamp(t / 0.64, 0, 1))
        const by = boughTopY(bx, width) - 2.3
        pos.push(`${f1(bx)},${f1(by)}`)
        ops.push(f1(windowFade(t, 0.04, 0.14, 0.56, 0.68)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<ellipse cx="0" cy="0" rx="4.0" ry="2.4" fill="#22c55e" stroke="#14532d" stroke-width="0.65"/>` +
          `<circle cx="${dir * 3.6}" cy="-0.3" r="1.4" fill="#15803d"/>` +
          `<path d="M ${dir * 4.4} -1.2 L ${dir * 6.4} -3.0" stroke="#86efac" stroke-width="0.65" stroke-linecap="round"/>`,
      )
      return { backProps, frontProps }
    }

    case 'morpho_butterfly_escort': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.06) / 0.80, 0, 1)
        const bx = clamp(lerp(xFrom + dir * 24, xTo + dir * 56, easeInOutSine(u)), 22, width - 22)
        const by = clamp(24 + Math.sin(u * Math.PI * 3.5) * 9, 10, 52)
        pos.push(`${f1(bx)},${f1(by)}`)
        ops.push(f1(windowFade(t, 0.06, 0.16, 0.74, 0.90)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<path d="M 0 0 C -4 -5 -8 -3 -5 1 Z" fill="#38bdf8" stroke="#0369a1" stroke-width="0.55"/>` +
          `<path d="M 0 0 C 4 -5 8 -3 5 1 Z" fill="#7dd3fc" stroke="#0369a1" stroke-width="0.55"/>` +
          `<circle cx="0" cy="0" r="0.9" fill="#0f172a"/>`,
      )
      return { backProps, frontProps }
    }

    case 'drifting_canopy_leaves': {
      const p1: string[] = []
      const p2: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        p1.push(`${f1(lerp(xMid - dir * 32, xMid + dir * 40, t) + Math.sin(t * Math.PI * 2.5) * 6)},${f1(lerp(10, 96, t))}`)
        p2.push(`${f1(lerp(xMid + dir * 24, xMid - dir * 26, t) + Math.cos(t * Math.PI * 2) * 5)},${f1(lerp(16, 100, t))}`)
        ops.push(f1(windowFade(t, 0.08, 0.22, 0.76, 0.94) * 0.68))
      }
      backProps += animGroup(p1, ops, `<ellipse cx="0" cy="0" rx="4.0" ry="1.6" fill="#5cb870" transform="rotate(-24)"/>`)
      backProps += animGroup(p2, ops, `<ellipse cx="0" cy="0" rx="3.4" ry="1.4" fill="#d97757" transform="rotate(28)"/>`)
      return { backProps, frontProps }
    }

    case 'morning_mist_wisp': {
      const m1: string[] = []
      const m2: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = easeOutCubic(clamp((t - 0.16) / 0.68, 0, 1))
        m1.push(`${f1(clamp(lerp(xMid - dir * 8, xMid + dir * 56, u), 24, width - 24))},${f1(boughTopY(xMid, width) - 16 - u * 8)}`)
        m2.push(`${f1(clamp(lerp(xMid + dir * 6, xMid + dir * 68, u), 24, width - 24))},${f1(boughTopY(xMid, width) - 8 - u * 6)}`)
        ops.push(f1(windowFade(t, 0.06, 0.18, 0.68, 0.86) * 0.48))
      }
      backProps += animGroup(m1, ops, `<path d="M -10 0 Q -2 -3 8 0 Q 14 2 20 -1" fill="none" stroke="#cbd5e1" stroke-width="2.2" stroke-linecap="round"/>`)
      backProps += animGroup(m2, ops, `<path d="M -8 0 Q 0 -2 10 0" fill="none" stroke="#e2e8f0" stroke-width="1.8" stroke-linecap="round"/>`)
      return { backProps, frontProps }
    }

    case 'forest_dragonfly_zip': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.08) / 0.76, 0, 1)
        const dx = clamp(lerp(xTo + dir * 58, xFrom - dir * 42, easeOutCubic(u)), 22, width - 22)
        const dy = 20 + Math.sin(u * Math.PI * 3) * 6
        pos.push(`${f1(dx)},${f1(dy)}`)
        ops.push(f1(windowFade(t, 0.08, 0.16, 0.74, 0.88)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<line x1="-6" y1="0" x2="5" y2="0" stroke="#2dd4bf" stroke-width="1.35" stroke-linecap="round"/>` +
          `<ellipse cx="0" cy="-3.2" rx="4.2" ry="1.1" fill="#bae6fd" opacity="0.72" transform="rotate(-12 0 -3.2)"/>` +
          `<ellipse cx="0" cy="2.8" rx="3.8" ry="1.0" fill="#bae6fd" opacity="0.62" transform="rotate(12 0 2.8)"/>`,
      )
      return { backProps, frontProps }
    }

    case 'falling_fig_petals': {
      const p1: string[] = []
      const p2: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        p1.push(`${f1(lerp(xMid - 18, xMid + 22, t) + Math.sin(t * Math.PI * 3) * 6)},${f1(lerp(12, 92, t))}`)
        p2.push(`${f1(lerp(xMid + 14, xMid - 16, t) + Math.cos(t * Math.PI * 2.4) * 5)},${f1(lerp(18, 96, t))}`)
        ops.push(f1(windowFade(t, 0.08, 0.22, 0.74, 0.92) * 0.78))
      }
      frontProps += animGroup(p1, ops, `<ellipse cx="0" cy="0" rx="2.6" ry="1.4" fill="#fef3c7" transform="rotate(-32)"/>`)
      backProps += animGroup(p2, ops, `<ellipse cx="0" cy="0" rx="2.2" ry="1.2" fill="#fde68a" transform="rotate(24)"/>`)
      return { backProps, frontProps }
    }

    case 'sunbeam_canopy_shafts': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        pos.push(`${f1(lerp(xMid - 16, xMid + 16, t))},0`)
        ops.push(f1(windowFade(t, 0.08, 0.24, 0.74, 0.92) * 0.12))
      }
      backProps += animGroup(
        pos,
        ops,
        `<polygon points="-14,0 10,0 32,112 2,112" fill="#fef08a"/><polygon points="20,0 34,0 52,112 34,112" fill="#fde68a"/>`,
      )
      return { backProps, frontProps }
    }

    case 'gentle_rain_drizzle': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        pos.push(`${f1(xMid - t * 14)},${f1(lerp(8, 52, t))}`)
        ops.push(f1(windowFade(t, 0.06, 0.18, 0.62, 0.80) * 0.56))
      }
      backProps += animGroup(
        pos,
        ops,
        `<line x1="-18" y1="0" x2="-21" y2="9" stroke="#bae6fd" stroke-width="0.95" stroke-linecap="round"/>` +
          `<line x1="0" y1="6" x2="-3" y2="15" stroke="#bae6fd" stroke-width="0.95" stroke-linecap="round"/>` +
          `<line x1="18" y1="-2" x2="15" y2="7" stroke="#bae6fd" stroke-width="0.95" stroke-linecap="round"/>`,
      )
      return { backProps, frontProps }
    }

    case 'songbird_silhouette': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.10) / 0.76, 0, 1)
        const sx = clamp(lerp(xTo + dir * 60, xFrom - dir * 50, easeInOutSine(u)), 22, width - 22)
        const sy = 14 + Math.sin(u * Math.PI * 4) * 3.2
        pos.push(`${f1(sx)},${f1(sy)}`)
        ops.push(f1(windowFade(t, 0.10, 0.22, 0.74, 0.88) * 0.68))
      }
      backProps += animGroup(
        pos,
        ops,
        `<path d="M -7 2 Q -3.5 -3 0 0 Q 3.5 -3 7 2" fill="none" stroke="#94a3b8" stroke-width="1.35" stroke-linecap="round"/>`,
      )
      return { backProps, frontProps }
    }

    case 'ripe_berry_arc': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.16) / 0.56, 0, 1)
        const bx = lerp(xFrom + dir * 10, xTo, u)
        const by = lerp(boughTopY(xFrom, width) - 20, boughTopY(xTo, width) - 20, u) - 4 * 24 * u * (1 - u)
        pos.push(`${f1(bx)},${f1(clamp(by, 8, 98))}`)
        ops.push(f1(windowFade(t, 0.14, 0.22, 0.70, 0.80)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<circle cx="0" cy="0" r="3.0" fill="#dc2626" stroke="#7f1d1d" stroke-width="0.55"/>` +
          `<circle cx="-0.9" cy="-0.9" r="0.9" fill="#fca5a5" opacity="0.85"/>`,
      )
      return { backProps, frontProps }
    }

    case 'firefly_dusk_motes': {
      const p1: string[] = []
      const p2: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        p1.push(`${f1(xMid - 18 + Math.sin(t * Math.PI * 2) * 14)},${f1(34 + Math.cos(t * Math.PI * 3) * 8)}`)
        p2.push(`${f1(xMid + 22 + Math.cos(t * Math.PI * 2) * 12)},${f1(44 + Math.sin(t * Math.PI * 2.5) * 7)}`)
        ops.push(f1(windowFade(t, 0.08, 0.22, 0.76, 0.92) * 0.82))
      }
      frontProps += animGroup(p1, ops, `<circle cx="0" cy="0" r="3.4" fill="#fde047" opacity="0.24"/><circle cx="0" cy="0" r="1.3" fill="#fef08a"/>`)
      backProps += animGroup(p2, ops, `<circle cx="0" cy="0" r="2.8" fill="#fde047" opacity="0.2"/><circle cx="0" cy="0" r="1.1" fill="#fef08a"/>`)
      return { backProps, frontProps }
    }
  }
}
