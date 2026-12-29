// Kiko — Pure, zero-dependency articulated Great Hornbill (Buceros bicornis)
// ("Canopy Aviator Engineer Companion") SVG 1.1 SMIL engine for Claude Desktop AbovePrompt Band.
//
// Design invariants (1:1 parity with Capu v2 & Nalu):
// 1. Calm at rest: zero continuous looping distraction. On initial load or after a refresh
//    transition completes (fill="freeze", repeatCount="1"), Kiko perches peacefully along the
//    tropical fig bough with only a gentle ~6.2s natural eye blink.
// 2. Full 3D canopy space (720x112, transparent): soaring thermal glides high above the bough,
//    dramatic under-branch swoops, authentic hornbill branch side-hops & wild-fig tosses,
//    hover-inspect landings, and tucked-bill roosting sleep when paused.
// 3. Exact spatial & stance continuity across every Refresh (zero jarring jumps or paper flips).
// 4. 11,172 unique non-repeating scenes (12 patrol edges x 7 maneuvers x 7 stances x 19 vignettes),
//    strictly below Claude Desktop's 128 KiB <Svg> character cap (MAX_KIKO_SVG_CHARS = 120_000).

import {
  HEIGHT,
  KIKO_MANEUVERS,
  KIKO_PATROL,
  KIKO_PERCHES,
  KIKO_SPOTS,
  KIKO_STANCES,
  KIKO_VARIETY_PERIOD,
  KIKO_VIGNETTES,
  kikoPerchX,
} from './kiko-types'
import type {
  KikoManeuver,
  KikoMoodOpts,
  KikoPerch,
  KikoScenePlan,
  KikoStance,
  KikoVignette,
} from './kiko-types'
import { kikoStanceDescription, restingPoseForKikoStance } from './kiko-stances'
import { sampleKikoManeuver } from './kiko-maneuvers'
import { applyKikoVignetteChoreography } from './kiko-vignettes'
import {
  kikoSvgDefs,
  renderFigBoughLayer,
  renderKikoScene,
  renderSleepingKiko,
} from './kiko-render'

export type {
  KikoManeuver,
  KikoMoodOpts,
  KikoPerch,
  KikoScenePlan,
  KikoStance,
  KikoVignette,
}

export {
  KIKO_MANEUVERS,
  KIKO_PATROL,
  KIKO_PERCHES,
  KIKO_SPOTS,
  KIKO_STANCES,
  KIKO_VARIETY_PERIOD,
  KIKO_VIGNETTES,
}

export const MAX_KIKO_SVG_CHARS = 120_000

export function normalizeKikoSpot(index: number): number {
  const n = KIKO_SPOTS.length
  if (!Number.isFinite(index)) return 0
  return ((Math.floor(index) % n) + n) % n
}

export function nextKikoSpot(current: number): number {
  return normalizeKikoSpot(current + 1)
}

function safeNonNegTick(tick: number): number {
  if (!Number.isFinite(tick) || tick <= 0) return 0
  return Math.floor(tick)
}

export function selectKikoStance(tick: number): KikoStance {
  const n = KIKO_STANCES.length
  const t = safeNonNegTick(tick)
  if (t === 0) return KIKO_STANCES[0]!
  const blockShift = Math.floor((t - 1) / KIKO_MANEUVERS.length)
  return KIKO_STANCES[(t + blockShift) % n] ?? KIKO_STANCES[0]!
}

export function selectKikoManeuver(tick: number): KikoManeuver {
  const n = KIKO_MANEUVERS.length
  const t = safeNonNegTick(tick)
  if (t < 1) return KIKO_MANEUVERS[0]!
  return KIKO_MANEUVERS[(t - 1) % n] ?? KIKO_MANEUVERS[0]!
}

export function selectKikoVignette(tick: number, opts?: KikoMoodOpts): KikoVignette {
  const n = KIKO_VIGNETTES.length
  const t = safeNonNegTick(tick)
  if (t < 1) return 'none_pure_canopy'
  if (opts?.alert && t % 4 === 0) {
    return t % 8 === 0 ? 'hotfix_ember_catch' : 'context_feather_sweep'
  }
  return KIKO_VIGNETTES[(t - 1) % n] ?? 'none_pure_canopy'
}

export function selectKikoScene(
  spotIndex: number,
  prevSpotIndex: number,
  tick: number,
  opts?: KikoMoodOpts,
): KikoScenePlan {
  const toSpot = normalizeKikoSpot(spotIndex)
  const fromSpot = normalizeKikoSpot(prevSpotIndex)
  const safeTick = safeNonNegTick(tick)
  const startStance = selectKikoStance(Math.max(0, safeTick - 1))
  const endStance = selectKikoStance(safeTick)
  const maneuver = selectKikoManeuver(safeTick)
  const vignette = selectKikoVignette(safeTick, opts)
  return {
    tick: safeTick,
    fromSpot,
    toSpot,
    startStance,
    endStance,
    maneuver,
    vignette,
  }
}

export function kikoAltText(spotIndex: number, isOff: boolean, tick = 0): string {
  if (isOff) {
    return 'Kiko roosting asleep with its golden bill tucked on the fig bough (paused)'
  }
  const stance = selectKikoStance(tick)
  const spot = KIKO_SPOTS[normalizeKikoSpot(spotIndex)] ?? KIKO_SPOTS[0]!
  return `Kiko ${kikoStanceDescription(stance)} ${spot.label}`
}

export function buildKikoRailSvg(
  spotIndex: number,
  prevSpotIndex: number,
  tick: number,
  isOff: boolean,
  width = 720,
  opts?: KikoMoodOpts,
): string {
  const safeW = Number.isFinite(width) && width >= 260 ? Math.round(width) : 720
  const curIdx = normalizeKikoSpot(spotIndex)
  const prevIdx = normalizeKikoSpot(prevSpotIndex)
  const curSpot = KIKO_SPOTS[curIdx] ?? KIKO_SPOTS[0]!
  const curX = kikoPerchX(curIdx, safeW)
  const prevX = kikoPerchX(prevIdx, safeW)

  const alert = (Boolean(opts?.alert) || opts?.threadStatus === 'polluted') && !isOff
  const celebratory = (Boolean(opts?.celebratory) || (opts?.overallScore ?? 0) >= 80) && !isOff
  const defs = kikoSvgDefs(celebratory)
  const curStance = selectKikoStance(tick)
  const restFacing: 1 | -1 = curIdx === 0 && safeNonNegTick(tick) > 0 ? -1 : curSpot.facing

  if (isOff) {
    const { canopyBack, boughMid } = renderFigBoughLayer(safeW, null, 0, false)
    const sleeper = renderSleepingKiko(curX, safeW, restFacing)
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${HEIGHT}" viewBox="0 0 ${safeW} ${HEIGHT}">` +
      defs +
      canopyBack +
      boughMid +
      sleeper +
      `</svg>`
    )
  }

  const renderIdleSvg = (): string => {
    const idlePose = restingPoseForKikoStance(curStance, curX, safeW, restFacing)
    const idleVignette = tick > 0 ? selectKikoVignette(tick, opts) : 'none_pure_canopy'
    const { canopyBack, boughMid } = renderFigBoughLayer(safeW, null, 0, celebratory)
    const { backLayer, frontLayer } = renderKikoScene(
      [idlePose],
      safeW,
      0,
      alert,
      celebratory,
      idleVignette,
      curStance,
      curX,
      curX,
    )
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${HEIGHT}" viewBox="0 0 ${safeW} ${HEIGHT}">` +
      defs +
      canopyBack +
      backLayer +
      boughMid +
      frontLayer +
      `</svg>`
    )
  }

  const hasTransition = Number.isFinite(tick) && tick > 0 && prevIdx !== curIdx
  if (!hasTransition) {
    return renderIdleSvg()
  }

  const plan = selectKikoScene(curIdx, prevIdx, tick, opts)
  const moveDir: 1 | -1 = curX >= prevX ? 1 : -1
  const { poses, durSec } = sampleKikoManeuver(
    plan.maneuver,
    plan.startStance,
    plan.endStance,
    prevX,
    curX,
    safeW,
    moveDir,
  )

  applyKikoVignetteChoreography(poses, plan.vignette)

  const { canopyBack, boughMid, figTossLayer } = renderFigBoughLayer(
    safeW,
    poses,
    durSec,
    celebratory,
  )
  const { backLayer, frontLayer } = renderKikoScene(
    poses,
    safeW,
    durSec,
    alert,
    celebratory,
    plan.vignette,
    plan.endStance,
    prevX,
    curX,
  )

  const animatedSvg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${HEIGHT}" viewBox="0 0 ${safeW} ${HEIGHT}">` +
    defs +
    canopyBack +
    backLayer +
    boughMid +
    frontLayer +
    figTossLayer +
    `</svg>`

  if (animatedSvg.length > MAX_KIKO_SVG_CHARS) {
    return renderIdleSvg()
  }
  return animatedSvg
}
