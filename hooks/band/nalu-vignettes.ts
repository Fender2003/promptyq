// 19 creative developer/tech & pure-ocean micro-scene vignettes for Nalu the Humpback Whale.
//
// - 5 calm resting-prop vignettes (sonar_ping_scope, docker_cargo_float, message_bottle_pr,
//   submarine_periscope, abyssal_lantern_pearl) smoothly settle at t=1 and persist calmly at rest
//   (zero looping motion, pixel-exact match between transition freeze and static idle!).
// - 12 punchy action dev/ocean vignettes (bug_jelly_boop, git_stream_merge, cache_pearl_bubble,
//   context_kelp_clear, vim_wave_wq, paper_boat_deploy, stack_bubble_rings, ping_sonar_pulse,
//   hotfix_biolume_flash, lgtm_spout, coffee_thermos_bob, starfish_highfive) deliver a crisp
//   visual gag during the swim and fade cleanly to opacity 0 by t=1.
// - 2 calm pure-ocean scenes (none_pure_ocean, none_sunbeam_drift) keep Nalu grounded.

import {
  clamp,
  computeNaluRig,
  easeInOutSine,
  easeOutCubic,
  f1,
  isCalmNaluRestPropVignette,
  lerp,
  smoothstep,
  waveBaseY,
} from './nalu-types'
import type { NaluPose, NaluStance, NaluVignette, Vec2 } from './nalu-types'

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
 * Gently choreographs Nalu's pectoral fin / head expression during interactive mid-swim beats
 * while NEVER modifying frame 0 or the final frame (100% spatial & stance continuity!).
 */
export function applyNaluVignetteChoreography(
  poses: NaluPose[],
  vignette: NaluVignette,
): void {
  const last = poses.length - 1
  if (last < 4) return

  for (let i = 1; i < last; i++) {
    const t = i / last
    const p = poses[i]!

    if (vignette === 'starfish_highfive' && t >= 0.42 && t <= 0.78) {
      const k = Math.sin(((t - 0.42) / 0.36) * Math.PI)
      p.nearFinAngle = lerp(p.nearFinAngle, -52, k * 0.55)
      p.expression = 'happy'
    } else if (vignette === 'context_kelp_clear' && t >= 0.25 && t <= 0.76) {
      const u = (t - 0.25) / 0.51
      p.nearFinAngle += Math.sin(u * Math.PI * 3) * 14 * Math.sin(u * Math.PI)
      p.expression = 'focused'
    } else if (vignette === 'sonar_ping_scope' && t >= 0.68 && t <= 0.94) {
      const k = Math.sin(((t - 0.68) / 0.26) * Math.PI)
      p.pitch += -4 * k
      p.expression = 'curious'
    } else if (vignette === 'docker_cargo_float' && t >= 0.68 && t <= 0.94) {
      p.expression = 'happy'
    } else if (vignette === 'lgtm_spout' && t >= 0.24 && t <= 0.80) {
      p.spoutProg = Math.max(p.spoutProg, smoothstep((t - 0.24) / 0.56))
      p.expression = 'happy'
    }
  }
}

function naluRestPropAnchor(
  vignette: NaluVignette,
  pose: NaluPose,
  xAt: number,
  width: number,
  dir: 1 | -1,
): Vec2 {
  const rig = computeNaluRig(pose)
  switch (vignette) {
    case 'docker_cargo_float': {
      // Miniature container barge floating right on the waterline slightly ahead of Nalu!
      const bx = clamp(xAt + dir * 32, 36, width - 36)
      return { x: bx, y: waveBaseY(bx, width) - 1.5 }
    }
    case 'message_bottle_pr': {
      const bx = clamp(xAt + dir * 29, 34, width - 34)
      return { x: bx, y: waveBaseY(bx, width) - 0.6 }
    }
    case 'submarine_periscope': {
      const bx = clamp(xAt - dir * 30, 32, width - 32)
      return { x: bx, y: waveBaseY(bx, width) + 1.0 }
    }
    case 'sonar_ping_scope': {
      const sx = clamp(rig.rostrum.x + dir * 13, 28, width - 28)
      const sy = clamp(rig.rostrum.y - 4, 18, 96)
      return { x: sx, y: sy }
    }
    case 'abyssal_lantern_pearl': {
      const lx = clamp(rig.head.x + dir * 14, 26, width - 26)
      const ly = clamp(rig.head.y - 10, 16, 94)
      return { x: lx, y: ly }
    }
    default:
      return { x: xAt, y: waveBaseY(xAt, width) }
  }
}

function naluRestPropMarkup(vignette: NaluVignette, dir: 1 | -1): string {
  const flip = dir === -1 ? ' transform="scale(-1,1)"' : ''
  switch (vignette) {
    case 'docker_cargo_float':
      // Classic whale + stacked containers dev gag!
      return (
        `<g${flip}>` +
        `<path d="M -11 0 L 11 0 L 8.5 3.6 L -8.5 3.6 Z" fill="#475569" stroke="#94a3b8" stroke-width="0.55"/>` +
        `<rect x="-8.2" y="-4.4" width="5.2" height="4.2" rx="0.6" fill="#38bdf8" stroke="#0c4a6e" stroke-width="0.5"/>` +
        `<rect x="-2.4" y="-4.4" width="5.2" height="4.2" rx="0.6" fill="#d97757" stroke="#7c2d12" stroke-width="0.5"/>` +
        `<rect x="3.4" y="-4.4" width="5.2" height="4.2" rx="0.6" fill="#56a882" stroke="#14532d" stroke-width="0.5"/>` +
        `<rect x="-5.2" y="-8.6" width="5.2" height="4.0" rx="0.6" fill="#fbbf24" stroke="#78350f" stroke-width="0.5"/>` +
        `<rect x="0.6" y="-8.6" width="5.2" height="4.0" rx="0.6" fill="#38bdf8" stroke="#0c4a6e" stroke-width="0.5"/>` +
        `</g>`
      )
    case 'message_bottle_pr':
      return (
        `<g transform="rotate(${dir * -18})">` +
        `<rect x="-5.6" y="-2.8" width="9.8" height="5.6" rx="2.4" fill="#bae6fd" fill-opacity="0.38" stroke="#7dd3fc" stroke-width="0.8"/>` +
        `<rect x="4.0" y="-1.4" width="3.0" height="2.8" rx="0.6" fill="#bae6fd" fill-opacity="0.45" stroke="#7dd3fc" stroke-width="0.65"/>` +
        `<rect x="6.5" y="-1.6" width="2.1" height="3.2" rx="0.5" fill="#b47a3c"/>` +
        `<rect x="-3.4" y="-1.1" width="5.8" height="2.2" rx="0.7" fill="#fef3c7" stroke="#4ade80" stroke-width="0.55"/>` +
        `</g>`
      )
    case 'submarine_periscope':
      return (
        `<g${flip}>` +
        `<path d="M 0 5 L 0 -9.5 Q 0 -12.5 3.5 -12.5 L 6.8 -12.5" fill="none" stroke="#d49b54" stroke-width="2.4" stroke-linecap="round"/>` +
        `<ellipse cx="7.4" cy="-12.5" rx="1.6" ry="2.2" fill="#38bdf8" stroke="#f5d08a" stroke-width="0.6"/>` +
        `<ellipse cx="0" cy="0.4" rx="5.2" ry="1.3" fill="none" stroke="#93c5fd" stroke-width="0.7" opacity="0.6"/>` +
        `</g>`
      )
    case 'sonar_ping_scope':
      return (
        `<circle cx="0" cy="0" r="6.0" fill="#0f172a" fill-opacity="0.82" stroke="#d49b54" stroke-width="1.2"/>` +
        `<circle cx="0" cy="0" r="3.4" fill="none" stroke="#38bdf8" stroke-width="0.6" opacity="0.65"/>` +
        `<line x1="0" y1="0" x2="${dir * 4.0}" y2="-2.4" stroke="#4ade80" stroke-width="1.0" stroke-linecap="round"/>` +
        `<circle cx="${dir * 2.2}" cy="-1.6" r="1.0" fill="#86efac"/>`
      )
    case 'abyssal_lantern_pearl':
      return (
        `<circle cx="0" cy="0" r="6.4" fill="#38bdf8" opacity="0.16"/>` +
        `<circle cx="0" cy="0" r="3.6" fill="#e0f2fe" stroke="#7dd3fc" stroke-width="0.85"/>` +
        `<circle cx="-1.1" cy="-1.1" r="1.2" fill="#ffffff" opacity="0.9"/>`
      )
    default:
      return ''
  }
}

export function renderStaticNaluRestProp(
  vignette: NaluVignette,
  pose: NaluPose,
  xAt: number,
  width: number,
  dir: 1 | -1,
): string {
  if (!isCalmNaluRestPropVignette(vignette)) return ''
  const pt = naluRestPropAnchor(vignette, pose, xAt, width, dir)
  return `<g transform="translate(${f1(pt.x)},${f1(pt.y)})">${naluRestPropMarkup(vignette, dir)}</g>`
}

export function renderNaluVignetteProps(
  vignette: NaluVignette,
  poses: readonly NaluPose[],
  xFrom: number,
  xTo: number,
  width: number,
  dir: 1 | -1,
  _endStance: NaluStance,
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
    case 'none_pure_ocean':
      return { backProps, frontProps }

    case 'none_sunbeam_drift': {
      const p1: string[] = []
      const p2: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        p1.push(`${f1(lerp(xMid - 24, xMid + 18, t))},${f1(lerp(94, 52, t))}`)
        p2.push(`${f1(lerp(xMid + 22, xMid - 12, t))},${f1(lerp(88, 50, t))}`)
        ops.push(f1(windowFade(t, 0.08, 0.22, 0.78, 0.96) * 0.6))
      }
      backProps += animGroup(p1, ops, `<circle cx="0" cy="0" r="2.2" fill="none" stroke="#bae6fd" stroke-width="0.9"/>`)
      backProps += animGroup(p2, ops, `<circle cx="0" cy="0" r="1.6" fill="#e0f2fe" opacity="0.7"/>`)
      return { backProps, frontProps }
    }

    // --- 5 CALM RESTING-PROP VIGNETTES ---
    case 'docker_cargo_float':
    case 'message_bottle_pr':
    case 'submarine_periscope':
    case 'sonar_ping_scope':
    case 'abyssal_lantern_pearl': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const pt = naluRestPropAnchor(vignette, poses[i]!, xTo, width, dir)
        pos.push(`${f1(pt.x)},${f1(pt.y)}`)
        ops.push(f1(settleFadeIn(t, 0.58, 0.78)))
      }
      frontProps += animGroup(pos, ops, naluRestPropMarkup(vignette, dir))
      return { backProps, frontProps }
    }

    // --- 12 CRISP DEV/OCEAN ACTION VIGNETTES ---
    case 'paper_boat_deploy': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.08) / 0.82, 0, 1)
        const bx = clamp(lerp(xFrom + dir * 14, xTo + dir * 48, easeOutCubic(u)), 22, width - 22)
        const by = waveBaseY(bx, width) - 1.4 - Math.sin(u * Math.PI * 3) * 1.6
        pos.push(`${f1(bx)},${f1(by)}`)
        ops.push(f1(windowFade(t, 0.08, 0.18, 0.78, 0.94)))
      }
      const bFlip = dir === -1 ? ' transform="scale(-1,1)"' : ''
      frontProps += animGroup(
        pos,
        ops,
        `<g${bFlip}>` +
          `<polygon points="-9,0 9,0 6,3.5 -6,3.5" fill="#e2e8f0" stroke="#64748b" stroke-width="0.6"/>` +
          `<polygon points="-4,0 0,-8.5 5,0" fill="#f8fafc" stroke="#94a3b8" stroke-width="0.55"/>` +
          `<line x1="-11" y1="2.2" x2="-19" y2="2.8" stroke="#93c5fd" stroke-width="0.9" stroke-dasharray="2 2" opacity="0.7"/>` +
          `</g>`,
      )
      return { backProps, frontProps }
    }

    case 'bug_jelly_boop': {
      const bxTarget = lerp(xFrom, xTo, 0.6)
      const bugPos: string[] = []
      const bugOps: string[] = []
      const okPos: string[] = []
      const okOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const bx = lerp(bxTarget - dir * 12, bxTarget + dir * 14, clamp(t / 0.6, 0, 1))
        const by = waveBaseY(bx, width) + 20 + Math.sin(t * Math.PI * 5) * 4
        bugPos.push(`${f1(bx)},${f1(by)}`)
        bugOps.push(f1(windowFade(t, 0.04, 0.12, 0.54, 0.62)))
        const okY = by - 6 - clamp((t - 0.56) / 0.36, 0, 1) * 18
        okPos.push(`${f1(bxTarget + dir * 14)},${f1(okY)}`)
        okOps.push(f1(windowFade(t, 0.56, 0.64, 0.84, 0.96)))
      }
      frontProps += animGroup(
        bugPos,
        bugOps,
        `<path d="M -4.8 0 A 4.8 4.4 0 0 1 4.8 0 Z" fill="#22c55e" fill-opacity="0.78" stroke="#86efac" stroke-width="0.75"/>` +
          `<path d="M -2.6 0 L -3.2 4.8 M 0 0 L 0 5.4 M 2.6 0 L 3.2 4.8" stroke="#4ade80" stroke-width="0.8" stroke-linecap="round"/>`,
      )
      frontProps += animGroup(
        okPos,
        okOps,
        `<circle cx="0" cy="0" r="4.8" fill="#16a34a" fill-opacity="0.26" stroke="#4ade80" stroke-width="0.85"/>` +
          `<path d="M -2.2 0.2 L -0.4 1.9 L 2.5 -1.7" fill="none" stroke="#86efac" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"/>`,
      )
      return { backProps, frontProps }
    }

    case 'git_stream_merge': {
      const gx = xMid
      const gy = waveBaseY(gx, width) - 10
      const pos: string[] = []
      const conflictOps: string[] = []
      const mergedOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        pos.push(`${f1(gx)},${f1(gy)}`)
        conflictOps.push(f1(windowFade(t, 0.06, 0.16, 0.48, 0.56)))
        mergedOps.push(f1(windowFade(t, 0.52, 0.60, 0.86, 0.96)))
      }
      frontProps += animGroup(
        pos,
        conflictOps,
        `<path d="M -14 0 C -5 0, -2 -10, 10 -10 M -14 0 C -2 0, 2 -3, 14 0" fill="none" stroke="#f59e0b" stroke-width="2.0" stroke-linecap="round"/>` +
          `<circle cx="-13" cy="0" r="2.4" fill="#fbbf24"/>` +
          `<circle cx="10" cy="-10" r="2.8" fill="#ef4444" stroke="#fef2f2" stroke-width="0.7"/>` +
          `<circle cx="14" cy="0" r="2.4" fill="#fbbf24"/>`,
      )
      frontProps += animGroup(
        pos,
        mergedOps,
        `<path d="M -14 0 L 14 0" fill="none" stroke="#4ade80" stroke-width="2.3" stroke-linecap="round"/>` +
          `<circle cx="-12" cy="0" r="2.4" fill="#4ade80"/>` +
          `<circle cx="0" cy="0" r="3.5" fill="#16a34a" stroke="#bbf7d0" stroke-width="1.0"/>` +
          `<circle cx="12" cy="0" r="2.4" fill="#4ade80"/>`,
      )
      return { backProps, frontProps }
    }

    case 'cache_pearl_bubble': {
      const pos: string[] = []
      const ops: string[] = []
      const scales: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const rig = computeNaluRig(poses[i]!)
        if (t < 0.52) {
          const cx = lerp(xMid + dir * 20, xMid, easeInOutSine(t / 0.52))
          const cy = lerp(94, 58, t / 0.52)
          pos.push(`${f1(cx)},${f1(cy)}`)
          scales.push('1 1')
        } else {
          const u = (t - 0.52) / 0.48
          pos.push(`${f1(rig.nearFinTip.x)},${f1(rig.nearFinTip.y)}`)
          const s = clamp(1 - u * 0.65, 0.3, 1)
          scales.push(`${f1(s)} ${f1(s)}`)
        }
        ops.push(f1(windowFade(t, 0.06, 0.16, 0.78, 0.92)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<circle cx="0" cy="0" r="5.2" fill="#38bdf8" fill-opacity="0.28" stroke="#bae6fd" stroke-width="0.9"/>` +
          `<polygon points="0,-3.2 2.4,0 0,3.2 -2.4,0" fill="#e0f2fe"/>`,
        scales,
      )
      return { backProps, frontProps }
    }

    case 'context_kelp_clear': {
      const k1: string[] = []
      const k2: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.32) / 0.56, 0, 1)
        const d1x = lerp(xMid - dir * 6, xMid + dir * 50, easeOutCubic(u))
        const d1y = waveBaseY(d1x, width) + 18 + u * 24
        const d2x = lerp(xMid + dir * 10, xMid + dir * 64, easeOutCubic(u))
        const d2y = waveBaseY(d2x, width) + 28 + u * 18
        k1.push(`${f1(d1x)},${f1(d1y)}`)
        k2.push(`${f1(d2x)},${f1(d2y)}`)
        ops.push(f1(windowFade(t, 0.06, 0.16, 0.74, 0.90) * 0.75))
      }
      frontProps += animGroup(
        k1,
        ops,
        `<path d="M -4 4 Q 0 0 4 -4 M -2 -3 Q 2 1 5 4" fill="none" stroke="#94a3b8" stroke-width="1.5" stroke-linecap="round"/>`,
      )
      frontProps += animGroup(
        k2,
        ops,
        `<circle cx="0" cy="0" r="2.1" fill="#94a3b8"/><circle cx="4" cy="-2" r="1.4" fill="#cbd5e1"/>`,
      )
      return { backProps, frontProps }
    }

    case 'vim_wave_wq': {
      const vx = clamp(xMid + dir * 8, 44, width - 44)
      const vy = clamp(waveBaseY(vx, width) - 16, 16, 36)
      const pos: string[] = []
      const boxOps: string[] = []
      const okOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const lift = t > 0.64 ? (t - 0.64) * 16 : 0
        pos.push(`${f1(vx)},${f1(vy - lift)}`)
        boxOps.push(f1(windowFade(t, 0.12, 0.22, 0.66, 0.76)))
        okOps.push(f1(windowFade(t, 0.64, 0.72, 0.88, 0.96)))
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

    case 'lgtm_spout': {
      const lx = clamp(xMid, 44, width - 44)
      const ly = clamp(waveBaseY(lx, width) - 20, 14, 34)
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const floatY = ly - smoothstep(clamp((t - 0.35) / 0.55, 0, 1)) * 6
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

    case 'stack_bubble_rings': {
      const glyphs = ['{', '&#x03BB;', '}'] as const
      const colors = ['#38bdf8', '#c084fc', '#4ade80'] as const
      for (let g = 0; g < 3; g++) {
        const pos: string[] = []
        const ops: string[] = []
        for (let i = 0; i < n; i++) {
          const t = i / last
          const rig = computeNaluRig(poses[i]!)
          const ang = t * Math.PI * 2.8 + (g * Math.PI * 2) / 3
          const gx = clamp(rig.head.x + Math.cos(ang) * 14, 14, width - 14)
          const gy = clamp(rig.head.y - 14 - t * 14 + Math.sin(ang) * 6, 10, 100)
          pos.push(`${f1(gx)},${f1(gy)}`)
          ops.push(f1(windowFade(t, 0.16, 0.26, 0.78, 0.92)))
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

    case 'ping_sonar_pulse': {
      const pos: string[] = []
      const ops: string[] = []
      const scales: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.10) / 0.76, 0, 1)
        const rig = computeNaluRig(poses[i]!)
        const ox = lerp(rig.rostrum.x, rig.rostrum.x + dir * 28, easeOutCubic(u))
        const oy = clamp(rig.rostrum.y, 16, 96)
        pos.push(`${f1(ox)},${f1(oy)}`)
        const sc = 0.55 + u * 1.15
        scales.push(`${f1(sc)} ${f1(sc)}`)
        ops.push(f1(windowFade(t, 0.10, 0.20, 0.72, 0.88)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<circle cx="0" cy="0" r="6.0" fill="none" stroke="#38bdf8" stroke-width="1.15" opacity="0.85"/>` +
          `<circle cx="0" cy="0" r="3.2" fill="none" stroke="#bae6fd" stroke-width="0.8" opacity="0.75"/>`,
        scales,
      )
      return { backProps, frontProps }
    }

    case 'hotfix_biolume_flash': {
      const sx = xMid
      const sy = waveBaseY(sx, width) + 22
      const pos: string[] = []
      const hotOps: string[] = []
      const coolOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        pos.push(`${f1(sx)},${f1(sy)}`)
        const flicker = 0.74 + 0.26 * Math.sin(t * Math.PI * 14)
        hotOps.push(f1(windowFade(t, 0.04, 0.14, 0.48, 0.56) * flicker))
        coolOps.push(f1(windowFade(t, 0.54, 0.62, 0.84, 0.95)))
      }
      frontProps += animGroup(
        pos,
        hotOps,
        `<circle cx="0" cy="0" r="5.2" fill="#f97316" opacity="0.35"/>` +
          `<polygon points="0,-5.4 4.2,0 0,5.4 -4.2,0" fill="#fb923c" stroke="#fde047" stroke-width="0.75"/>`,
      )
      frontProps += animGroup(
        pos,
        coolOps,
        `<circle cx="0" cy="0" r="4.6" fill="#4ade80" opacity="0.32"/>` +
          `<circle cx="0" cy="0" r="2.1" fill="#bbf7d0"/>`,
      )
      return { backProps, frontProps }
    }

    case 'coffee_thermos_bob': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.12) / 0.72, 0, 1)
        const bx = lerp(xFrom + dir * 12, xTo + dir * 12, u)
        const by = waveBaseY(bx, width) - 2.6 - Math.sin(u * Math.PI * 3) * 2.4
        pos.push(`${f1(bx)},${f1(by)}`)
        ops.push(f1(windowFade(t, 0.10, 0.20, 0.78, 0.90)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<rect x="-3.0" y="-5.2" width="6.0" height="8.6" rx="1.4" fill="#cbd5e1" stroke="#475569" stroke-width="0.7"/>` +
          `<rect x="-2.6" y="-7.0" width="5.2" height="2.2" rx="0.8" fill="#d97757"/>` +
          `<rect x="-2.2" y="-1.4" width="4.4" height="2.2" rx="0.4" fill="#334155"/>`,
      )
      return { backProps, frontProps }
    }

    case 'starfish_highfive': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const rig = computeNaluRig(poses[i]!)
        const sx = lerp(xMid + dir * 14, rig.nearFinTip.x + dir * 2, smoothstep(clamp(t / 0.6, 0, 1)))
        const sy = lerp(96, clamp(rig.nearFinTip.y + 3, 24, 96), smoothstep(clamp(t / 0.6, 0, 1)))
        pos.push(`${f1(sx)},${f1(sy)}`)
        ops.push(f1(windowFade(t, 0.12, 0.24, 0.76, 0.90)))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<polygon points="0,-5.2 1.5,-1.6 5.2,-1.6 2.2,0.8 3.3,4.6 0,2.3 -3.3,4.6 -2.2,0.8 -5.2,-1.6 -1.5,-1.6" fill="#d97757" stroke="#fed7aa" stroke-width="0.65"/>`,
      )
      return { backProps, frontProps }
    }
  }
}
