// 19 authentic, realistic marine-life & ocean-nature micro-scenes for Nalu v2 the Humpback Whale.
//
// - 5 calm resting ocean companions (school_silver_minnows, drifting_moon_jelly, coral_sea_turtle,
//   floating_driftwood_tern, biolume_motes_calm) smoothly settle at t=1 and remain serenely at rest.
// - 12 lively marine & atmospheric moments (silver_fish_scatter, tall_mist_rainbow, bubble_ring_chain,
//   seaweed_drift_clear, surface_foam_wake, flying_fish_skim, pelican_flyby, krill_shimmer_cloud,
//   hydrothermal_bubbles, sunbeam_shimmer_rays, nautilus_drift, starfish_current_float) play smoothly
//   during Nalu's swim and fade cleanly to opacity 0 by t=1.
// - 2 minimalist pure-ocean scenes (none_calm_sea, none_gentle_swell).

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
 * Subtle natural choreography enhancements for ocean vignettes while NEVER modifying
 * frame 0 or the final frame (100% spatial & stance continuity!).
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

    if (vignette === 'tall_mist_rainbow' && t >= 0.22 && t <= 0.74) {
      p.spoutProg = Math.max(p.spoutProg, smoothstep((t - 0.22) / 0.52))
      p.expression = 'happy'
    } else if (vignette === 'silver_fish_scatter' && t >= 0.25 && t <= 0.65) {
      p.expression = 'curious'
    } else if (vignette === 'seaweed_drift_clear' && t >= 0.22 && t <= 0.70) {
      const u = (t - 0.22) / 0.48
      p.nearFinAngle += Math.sin(u * Math.PI * 2) * 8 * Math.sin(u * Math.PI)
      p.expression = 'focused'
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
    case 'school_silver_minnows': {
      const fx = clamp(xAt + dir * 68, 42, width - 42)
      const fy = clamp(waveBaseY(fx, width) + 26, 60, 96)
      return { x: fx, y: fy }
    }
    case 'drifting_moon_jelly': {
      const jx = clamp(xAt - dir * 66, 36, width - 36)
      const jy = clamp(waveBaseY(jx, width) + 24, 58, 92)
      return { x: jx, y: jy }
    }
    case 'coral_sea_turtle': {
      const tx = clamp(xAt + dir * 74, 42, width - 42)
      const ty = clamp(waveBaseY(tx, width) + 20, 56, 88)
      return { x: tx, y: ty }
    }
    case 'floating_driftwood_tern': {
      const dx = clamp(xAt + dir * 62, 42, width - 42)
      return { x: dx, y: waveBaseY(dx, width) - 0.8 }
    }
    case 'biolume_motes_calm': {
      const bx = clamp(rig.rostrumTip.x + dir * 18, 34, width - 34)
      const by = clamp(rig.rostrumTip.y + 4, 54, 96)
      return { x: bx, y: by }
    }
    default:
      return { x: xAt, y: waveBaseY(xAt, width) + 20 }
  }
}

function tinyFishSvg(x: number, y: number, s: number, dir: 1 | -1, fill = '#cbd5e1'): string {
  const f = dir === -1 ? ` translate(${f1(x)},${f1(y)}) scale(-${f1(s)},${f1(s)})` : ` translate(${f1(x)},${f1(y)}) scale(${f1(s)})`
  return (
    `<g transform="${f.trim()}">` +
    `<path d="M 4.5 0 C 2.2 -2.1 -1.8 -2.0 -4.2 0 C -1.8 2.0 2.2 2.1 4.5 0 Z" fill="${fill}" stroke="#64748b" stroke-width="0.35"/>` +
    `<polygon points="-3.8,0 -6.4,-1.9 -5.8,0 -6.4,1.9" fill="${fill}" opacity="0.88"/>` +
    `<circle cx="2.5" cy="-0.4" r="0.5" fill="#0f172a"/>` +
    `</g>`
  )
}

function naluRestPropMarkup(vignette: NaluVignette, dir: 1 | -1): string {
  const flip = dir === -1 ? ' transform="scale(-1,1)"' : ''
  switch (vignette) {
    case 'school_silver_minnows':
      return (
        tinyFishSvg(-8, -5, 0.92, dir, '#e2e8f0') +
        tinyFishSvg(3, -8, 0.82, dir, '#cbd5e1') +
        tinyFishSvg(-1, 1, 0.98, dir, '#f1f5f9') +
        tinyFishSvg(10, -2, 0.78, dir, '#cbd5e1') +
        tinyFishSvg(-9, 6, 0.84, dir, '#94a3b8')
      )
    case 'drifting_moon_jelly':
      return (
        `<g opacity="0.84">` +
        `<path d="M -7 0 C -7 -6.8 7 -6.8 7 0 C 4 1.5 -4 1.5 -7 0 Z" fill="#bae6fd" fill-opacity="0.34" stroke="#7dd3fc" stroke-width="0.8"/>` +
        `<ellipse cx="0" cy="-2.2" rx="3.4" ry="1.6" fill="#e0f2fe" opacity="0.45"/>` +
        `<path d="M -3.5 1 Q -5 6 -3 11 M -1 1.2 Q 0.5 7 -1 12.5 M 1.5 1.2 Q 3 6.5 1.5 11.5 M 4 1 Q 5.5 5.5 4 9.5" fill="none" stroke="#93c5fd" stroke-width="0.7" stroke-linecap="round" opacity="0.65"/>` +
        `</g>`
      )
    case 'coral_sea_turtle':
      return (
        `<g${flip} opacity="0.88">` +
        `<ellipse cx="0" cy="0" rx="7.2" ry="4.4" fill="#3d6b57" stroke="#224234" stroke-width="0.65"/>` +
        `<path d="M -3.5 -2.6 L 0 -3.2 L 3.5 -2.2 M -4.2 0.2 L 4.2 0.2" fill="none" stroke="#6aa387" stroke-width="0.55" opacity="0.6"/>` +
        `<ellipse cx="8.6" cy="-0.4" rx="2.6" ry="1.8" fill="#52876e" stroke="#224234" stroke-width="0.5"/>` +
        `<circle cx="9.6" cy="-0.8" r="0.55" fill="#0f172a"/>` +
        `<path d="M 2.8 2.8 Q 6.5 7.2 1.2 7.5 Q -0.5 5.2 0.2 3.2 Z" fill="#52876e" stroke="#224234" stroke-width="0.5"/>` +
        `<path d="M -6.2 1.8 Q -10.0 3.8 -8.5 5.0 Q -6.0 4.0 -5.2 2.4 Z" fill="#46755f"/>` +
        `</g>`
      )
    case 'floating_driftwood_tern':
      return (
        `<g${flip}>` +
        `<path d="M -12 0.6 Q -3 -1.2 12 0.8 Q 6 3.2 -9 2.8 Z" fill="#7c5c43" stroke="#4a3423" stroke-width="0.55"/>` +
        // Tiny peaceful white coastal tern perched on the sunlit driftwood
        `<ellipse cx="1.0" cy="-3.4" rx="4.2" ry="2.4" fill="#f8fafc" stroke="#94a3b8" stroke-width="0.45"/>` +
        `<circle cx="4.8" cy="-5.6" r="1.9" fill="#f8fafc" stroke="#94a3b8" stroke-width="0.4"/>` +
        `<path d="M 3.2 -6.8 Q 5.0 -7.8 6.4 -6.4 Z" fill="#1e293b"/>` +
        `<polygon points="6.6,-5.8 9.2,-5.3 6.6,-4.9" fill="#f59e0b"/>` +
        `<path d="M -3.0 -3.2 L -7.4 -2.2 L -2.6 -1.8 Z" fill="#cbd5e1"/>` +
        `<line x1="0.8" y1="-1.2" x2="0.8" y2="0.4" stroke="#64748b" stroke-width="0.65"/>` +
        `</g>`
      )
    case 'biolume_motes_calm':
      return (
        `<g opacity="0.72">` +
        `<circle cx="-8" cy="-4" r="1.4" fill="#bae6fd"/><circle cx="-8" cy="-4" r="3.4" fill="#38bdf8" opacity="0.22"/>` +
        `<circle cx="4" cy="3" r="1.1" fill="#e0f2fe"/><circle cx="4" cy="3" r="2.8" fill="#7dd3fc" opacity="0.2"/>` +
        `<circle cx="11" cy="-6" r="1.2" fill="#bae6fd"/><circle cx="-2" cy="8" r="0.9" fill="#e0f2fe"/>` +
        `</g>`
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
  ): string =>
    `<g opacity="${opList[0]}">` +
    `<animate attributeName="opacity" values="${opList.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
    `<g transform="translate(${posList[0]})">` +
    `<animateTransform attributeName="transform" type="translate" values="${posList.join(';')}" dur="${dur}" fill="freeze" repeatCount="1"/>` +
    inner +
    `</g></g>`

  switch (vignette) {
    case 'none_calm_sea':
    case 'none_gentle_swell':
      return { backProps, frontProps }

    // --- 5 CALM RESTING OCEAN COMPANIONS ---
    case 'school_silver_minnows':
    case 'drifting_moon_jelly':
    case 'coral_sea_turtle':
    case 'floating_driftwood_tern':
    case 'biolume_motes_calm': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const pt = naluRestPropAnchor(vignette, poses[i]!, xTo, width, dir)
        pos.push(`${f1(pt.x)},${f1(pt.y)}`)
        ops.push(f1(settleFadeIn(t, 0.54, 0.78)))
      }
      const markup = naluRestPropMarkup(vignette, dir)
      if (vignette === 'floating_driftwood_tern') {
        frontProps += animGroup(pos, ops, markup)
      } else {
        backProps += animGroup(pos, ops, markup)
      }
      return { backProps, frontProps }
    }

    // --- 12 LIVELY REALISTIC OCEAN MOMENTS ---
    case 'silver_fish_scatter': {
      // Two lively mini clusters of darting silver fish curving gracefully ahead of Nalu!
      const p1: string[] = []
      const p2: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = easeOutCubic(clamp(t / 0.88, 0, 1))
        const fx1 = clamp(lerp(xMid + dir * 24, xTo + dir * 72, u), 24, width - 24)
        const fy1 = clamp(waveBaseY(fx1, width) + 22 - Math.sin(u * Math.PI) * 10, 52, 98)
        const fx2 = clamp(lerp(xMid + dir * 34, xTo + dir * 82, u), 24, width - 24)
        const fy2 = clamp(waveBaseY(fx2, width) + 32 + Math.sin(u * Math.PI * 1.4) * 6, 56, 102)
        p1.push(`${f1(fx1)},${f1(fy1)}`)
        p2.push(`${f1(fx2)},${f1(fy2)}`)
        ops.push(f1(windowFade(t, 0.06, 0.16, 0.72, 0.90)))
      }
      frontProps += animGroup(
        p1,
        ops,
        tinyFishSvg(-6, -3, 0.92, dir, '#e2e8f0') +
          tinyFishSvg(4, 1, 0.84, dir, '#f1f5f9') +
          tinyFishSvg(-2, 5, 0.78, dir, '#cbd5e1'),
      )
      backProps += animGroup(
        p2,
        ops,
        tinyFishSvg(-4, -2, 0.8, dir, '#cbd5e1') + tinyFishSvg(5, 3, 0.75, dir, '#94a3b8'),
      )
      return { backProps, frontProps }
    }

    case 'tall_mist_rainbow': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const rig = computeNaluRig(poses[i]!)
        pos.push(`${f1(clamp(rig.blowhole.x, 30, width - 30))},${f1(clamp(rig.blowhole.y - 16, 14, 42))}`)
        ops.push(f1(windowFade(t, 0.24, 0.36, 0.68, 0.84) * 0.62))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<path d="M -11 5 A 11 9 0 0 1 11 5" fill="none" stroke="#f87171" stroke-width="1.1" opacity="0.7"/>` +
          `<path d="M -9.8 5 A 9.8 8 0 0 1 9.8 5" fill="none" stroke="#fbbf24" stroke-width="1.1" opacity="0.7"/>` +
          `<path d="M -8.6 5 A 8.6 7 0 0 1 8.6 5" fill="none" stroke="#4ade80" stroke-width="1.1" opacity="0.7"/>` +
          `<path d="M -7.4 5 A 7.4 6 0 0 1 7.4 5" fill="none" stroke="#38bdf8" stroke-width="1.1" opacity="0.7"/>`,
      )
      return { backProps, frontProps }
    }

    case 'bubble_ring_chain': {
      const p1: string[] = []
      const p2: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const rig = computeNaluRig(poses[i]!)
        p1.push(`${f1(lerp(rig.blowhole.x, xMid + dir * 10, t) + Math.sin(t * Math.PI * 3) * 4)},${f1(lerp(86, 48, t))}`)
        p2.push(`${f1(lerp(rig.mid.x, xMid - dir * 14, t) - Math.sin(t * Math.PI * 2.5) * 4)},${f1(lerp(92, 50, t))}`)
        ops.push(f1(windowFade(t, 0.08, 0.20, 0.74, 0.90) * 0.78))
      }
      frontProps += animGroup(p1, ops, `<ellipse cx="0" cy="0" rx="4.6" ry="2.2" fill="none" stroke="#bae6fd" stroke-width="1.05"/><circle cx="6" cy="-5" r="1.4" fill="none" stroke="#e0f2fe" stroke-width="0.8"/>`)
      backProps += animGroup(p2, ops, `<ellipse cx="0" cy="0" rx="3.4" ry="1.6" fill="none" stroke="#7dd3fc" stroke-width="0.9"/><circle cx="-5" cy="-4" r="1.2" fill="none" stroke="#bae6fd" stroke-width="0.75"/>`)
      return { backProps, frontProps }
    }

    case 'seaweed_drift_clear': {
      const k1: string[] = []
      const k2: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = easeOutCubic(clamp((t - 0.18) / 0.66, 0, 1))
        const d1x = clamp(lerp(xMid - dir * 6, xMid + dir * 56, u), 24, width - 24)
        const d1y = waveBaseY(d1x, width) + 20 + u * 24
        const d2x = clamp(lerp(xMid + dir * 8, xMid + dir * 68, u), 24, width - 24)
        const d2y = waveBaseY(d2x, width) + 30 + u * 16
        k1.push(`${f1(d1x)},${f1(d1y)}`)
        k2.push(`${f1(d2x)},${f1(d2y)}`)
        ops.push(f1(windowFade(t, 0.06, 0.16, 0.70, 0.88) * 0.72))
      }
      frontProps += animGroup(k1, ops, `<path d="M -5 4 Q 0 0 5 -4 M -2 -3 Q 2 1 5 4" fill="none" stroke="#4d8b74" stroke-width="1.4" stroke-linecap="round"/>`)
      backProps += animGroup(k2, ops, `<path d="M -4 3 Q 1 -1 4 -4" fill="none" stroke="#6aa387" stroke-width="1.2" stroke-linecap="round"/>`)
      return { backProps, frontProps }
    }

    case 'surface_foam_wake': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const rig = computeNaluRig(poses[i]!)
        const wx = clamp(rig.tailBase.x, 24, width - 24)
        pos.push(`${f1(wx)},${f1(waveBaseY(wx, width) + 1.2)}`)
        ops.push(f1(windowFade(t, 0.10, 0.22, 0.74, 0.90) * 0.68))
      }
      frontProps += animGroup(
        pos,
        ops,
        `<path d="M -14 0 Q -6 -2 2 0 Q 9 1.8 16 -0.4" fill="none" stroke="#e0f2fe" stroke-width="1.4" stroke-dasharray="6 4" stroke-linecap="round"/>`,
      )
      return { backProps, frontProps }
    }

    case 'flying_fish_skim': {
      // Pair of graceful shimmering silver flying fish skimming above the wave crest!
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.10) / 0.76, 0, 1)
        const fx = clamp(lerp(xFrom + dir * 24, xTo + dir * 74, easeOutCubic(u)), 22, width - 22)
        const fy = waveBaseY(fx, width) - 4 - Math.sin(u * Math.PI) * 18
        pos.push(`${f1(fx)},${f1(fy)}`)
        ops.push(f1(windowFade(t, 0.10, 0.18, 0.74, 0.88)))
      }
      const fFlip = dir === -1 ? ' transform="scale(-1,1)"' : ''
      frontProps += animGroup(
        pos,
        ops,
        `<g${fFlip}>` +
          `<path d="M 6 0 C 3 -1.8 -2 -1.6 -5 0 C -2 1.6 3 1.8 6 0 Z" fill="#e2e8f0" stroke="#64748b" stroke-width="0.4"/>` +
          `<path d="M 1 -0.6 L -5 -6.5 L -2 0 Z" fill="#bae6fd" opacity="0.82"/>` +
          `<path d="M -1 0.8 L -6 4.4 L -3 0.5 Z" fill="#93c5fd" opacity="0.7"/>` +
          `<g transform="translate(-10,4) scale(0.76)">` +
          `<path d="M 6 0 C 3 -1.8 -2 -1.6 -5 0 C -2 1.6 3 1.8 6 0 Z" fill="#cbd5e1"/>` +
          `<path d="M 1 -0.6 L -5 -6.0 L -2 0 Z" fill="#bae6fd" opacity="0.75"/>` +
          `</g></g>`,
      )
      return { backProps, frontProps }
    }

    case 'pelican_flyby': {
      // Quiet sunlit seabird gliding gracefully high across the open sky above the waves
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const u = clamp((t - 0.08) / 0.80, 0, 1)
        const bx = clamp(lerp(xTo + dir * 64, xFrom - dir * 56, easeInOutSine(u)), 24, width - 24)
        const by = 14 + Math.sin(u * Math.PI * 2) * 3.5
        pos.push(`${f1(bx)},${f1(by)}`)
        ops.push(f1(windowFade(t, 0.08, 0.20, 0.76, 0.90) * 0.74))
      }
      backProps += animGroup(
        pos,
        ops,
        `<path d="M -10 2 Q -5 -4 0 0 Q 5 -4 10 2" fill="none" stroke="#cbd5e1" stroke-width="1.45" stroke-linecap="round"/>` +
          `<path d="M -5 5 Q -2.5 2 0 4 Q 2.5 2 5 5" fill="none" stroke="#94a3b8" stroke-width="1.0" stroke-linecap="round" opacity="0.7"/>`,
      )
      return { backProps, frontProps }
    }

    case 'krill_shimmer_cloud': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const kx = clamp(lerp(xMid + dir * 24, xMid - dir * 8, t), 30, width - 30)
        const ky = clamp(waveBaseY(kx, width) + 28 + Math.sin(t * Math.PI * 3) * 4, 56, 98)
        pos.push(`${f1(kx)},${f1(ky)}`)
        ops.push(f1(windowFade(t, 0.08, 0.20, 0.70, 0.86) * 0.72))
      }
      backProps += animGroup(
        pos,
        ops,
        `<circle cx="-8" cy="-3" r="1.1" fill="#fda4af"/><circle cx="-2" cy="2" r="1.0" fill="#fed7aa"/>` +
          `<circle cx="4" cy="-4" r="1.2" fill="#fb7185"/><circle cx="9" cy="1" r="0.9" fill="#fed7aa"/>` +
          `<circle cx="-5" cy="6" r="1.0" fill="#fda4af"/><circle cx="2" cy="5" r="1.1" fill="#fb7185"/>`,
      )
      return { backProps, frontProps }
    }

    case 'hydrothermal_bubbles': {
      const sx = xMid
      const sy = waveBaseY(sx, width) + 34
      const pos: string[] = []
      const warmOps: string[] = []
      const coolOps: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        pos.push(`${f1(sx)},${f1(sy - t * 18)}`)
        warmOps.push(f1(windowFade(t, 0.06, 0.16, 0.44, 0.54) * 0.78))
        coolOps.push(f1(windowFade(t, 0.48, 0.58, 0.80, 0.92) * 0.76))
      }
      backProps += animGroup(
        pos,
        warmOps,
        `<circle cx="-3" cy="2" r="2.2" fill="none" stroke="#f59e0b" stroke-width="1.0"/><circle cx="3" cy="-3" r="1.7" fill="#fbbf24" opacity="0.65"/>`,
      )
      backProps += animGroup(
        pos,
        coolOps,
        `<circle cx="-3" cy="2" r="2.2" fill="none" stroke="#7dd3fc" stroke-width="1.0"/><circle cx="3" cy="-3" r="1.7" fill="#bae6fd" opacity="0.72"/>`,
      )
      return { backProps, frontProps }
    }

    case 'sunbeam_shimmer_rays': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        pos.push(`${f1(lerp(xMid - 18, xMid + 18, t))},46`)
        ops.push(f1(windowFade(t, 0.08, 0.24, 0.74, 0.92) * 0.16))
      }
      backProps += animGroup(
        pos,
        ops,
        `<polygon points="-14,0 10,0 28,66 -6,66" fill="#fef08a"/><polygon points="18,0 30,0 44,66 26,66" fill="#bae6fd"/>`,
      )
      return { backProps, frontProps }
    }

    case 'nautilus_drift': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const nx = clamp(lerp(xMid - dir * 18, xMid + dir * 24, t), 28, width - 28)
        const ny = clamp(82 + Math.sin(t * Math.PI * 2) * 5, 62, 98)
        pos.push(`${f1(nx)},${f1(ny)}`)
        ops.push(f1(windowFade(t, 0.10, 0.22, 0.76, 0.90) * 0.82))
      }
      backProps += animGroup(
        pos,
        ops,
        `<circle cx="0" cy="0" r="4.6" fill="#f5e6d3" stroke="#9a7254" stroke-width="0.75"/>` +
          `<path d="M 0 -2.6 A 2.6 2.6 0 1 1 -2.2 1.2 A 1.4 1.4 0 1 1 0.4 -0.4" fill="none" stroke="#b47a4c" stroke-width="0.8" stroke-linecap="round"/>`,
      )
      return { backProps, frontProps }
    }

    case 'starfish_current_float': {
      const pos: string[] = []
      const ops: string[] = []
      for (let i = 0; i < n; i++) {
        const t = i / last
        const sx = clamp(lerp(xMid + dir * 12, xMid - dir * 16, t), 28, width - 28)
        const sy = clamp(92 - Math.sin(t * Math.PI) * 14, 66, 102)
        pos.push(`${f1(sx)},${f1(sy)}`)
        ops.push(f1(windowFade(t, 0.10, 0.22, 0.74, 0.90) * 0.85))
      }
      backProps += animGroup(
        pos,
        ops,
        `<polygon points="0,-4.8 1.4,-1.5 4.8,-1.5 2.0,0.8 3.0,4.4 0,2.2 -3.0,4.4 -2.0,0.8 -4.8,-1.5 -1.4,-1.5" fill="#d97757" stroke="#fed7aa" stroke-width="0.55"/>`,
      )
      return { backProps, frontProps }
    }
  }
}
