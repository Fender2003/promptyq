// Nalu — Pure, zero-dependency articulated Humpback Whale (Megaptera novaeangliae)
// ("Oceanic Engineer Companion") SVG 1.1 SMIL engine for Claude Desktop AbovePrompt Band.
//
// Design invariants (1:1 parity with Capu v2):
// 1. Calm at rest: zero continuous looping distraction. On initial load or after a refresh
//    transition completes (fill="freeze", repeatCount="1"), Nalu rests peacefully above or
//    beneath the translucent waterline with only a gentle ~6.2s eye blink.
// 2. Full 3D ocean space (720x112, transparent): sunlit breaches above the wave crest,
//    curious spyhops, fluke-balance tail sails, deep sinusoidal glides, bubble-net sweeps,
//    and peaceful vertical "whale logging" naps when paused.
// 3. Exact spatial & stance continuity: every manual Refresh starts from Nalu's exact current
//    spot and resting stance (prevSpot, stance(tick - 1)) and swims smoothly to (curSpot, stance(tick)).
// 4. 11,172 unique non-repeating scenes (12 patrol edges x 7 maneuvers x 7 stances x 19 vignettes),
//    strictly under Claude Desktop's 128 KiB <Svg> character ceiling (MAX_NALU_SVG_CHARS = 120_000).

import {
  HEIGHT,
  NALU_MANEUVERS,
  NALU_PATROL,
  NALU_PERCHES,
  NALU_SPOTS,
  NALU_STANCES,
  NALU_VARIETY_PERIOD,
  NALU_VIGNETTES,
  isDeepNaluStance,
  naluSpotX,
} from './nalu-types'
import type {
  NaluManeuver,
  NaluMoodOpts,
  NaluScenePlan,
  NaluSpot,
  NaluStance,
  NaluVignette,
} from './nalu-types'
import { naluStanceDescription, restingPoseForNaluStance } from './nalu-stances'
import { sampleNaluManeuver } from './nalu-maneuvers'
import { applyNaluVignetteChoreography } from './nalu-vignettes'
import {
  naluSvgDefs,
  renderNaluScene,
  renderOceanLayer,
  renderSleepingNalu,
} from './nalu-render'

export type {
  NaluManeuver,
  NaluMoodOpts,
  NaluScenePlan,
  NaluSpot,
  NaluStance,
  NaluVignette,
}

export {
  NALU_MANEUVERS,
  NALU_PATROL,
  NALU_PERCHES,
  NALU_SPOTS,
  NALU_STANCES,
  NALU_VARIETY_PERIOD,
  NALU_VIGNETTES,
}

export const MAX_NALU_SVG_CHARS = 120_000

export function normalizeNaluSpot(index: number): number {
  const n = NALU_SPOTS.length
  if (!Number.isFinite(index)) return 0
  return ((Math.floor(index) % n) + n) % n
}

export function nextNaluSpot(current: number): number {
  return normalizeNaluSpot(current + 1)
}

function safeNonNegTick(tick: number): number {
  if (!Number.isFinite(tick) || tick <= 0) return 0
  return Math.floor(tick)
}

export function selectNaluStance(tick: number): NaluStance {
  const n = NALU_STANCES.length
  const t = safeNonNegTick(tick)
  if (t === 0) return NALU_STANCES[0]!
  const blockShift = Math.floor((t - 1) / NALU_MANEUVERS.length)
  return NALU_STANCES[(t + blockShift) % n] ?? NALU_STANCES[0]!
}

export function selectNaluManeuver(tick: number): NaluManeuver {
  const n = NALU_MANEUVERS.length
  const t = safeNonNegTick(tick)
  if (t < 1) return NALU_MANEUVERS[0]!
  return NALU_MANEUVERS[(t - 1) % n] ?? NALU_MANEUVERS[0]!
}

export function selectNaluVignette(tick: number, opts?: NaluMoodOpts): NaluVignette {
  const n = NALU_VIGNETTES.length
  const t = safeNonNegTick(tick)
  if (t < 1) return 'none_pure_ocean'
  if (opts?.alert && t % 4 === 0) {
    return t % 8 === 0 ? 'hotfix_biolume_flash' : 'context_kelp_clear'
  }
  return NALU_VIGNETTES[(t - 1) % n] ?? 'none_pure_ocean'
}

export function selectNaluScene(
  spotIndex: number,
  prevSpotIndex: number,
  tick: number,
  opts?: NaluMoodOpts,
): NaluScenePlan {
  const toSpot = normalizeNaluSpot(spotIndex)
  const fromSpot = normalizeNaluSpot(prevSpotIndex)
  const safeTick = safeNonNegTick(tick)
  const startStance = selectNaluStance(Math.max(0, safeTick - 1))
  const endStance = selectNaluStance(safeTick)
  const maneuver = selectNaluManeuver(safeTick)
  const vignette = selectNaluVignette(safeTick, opts)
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

export function naluAltText(spotIndex: number, isOff: boolean, tick = 0): string {
  const stance = selectNaluStance(tick)
  if (isOff) {
    return isDeepNaluStance(stance)
      ? 'Nalu drifting vertically asleep beneath the waves (paused)'
      : 'Nalu logging peacefully asleep at the waterline (paused)'
  }
  const spot = NALU_SPOTS[normalizeNaluSpot(spotIndex)] ?? NALU_SPOTS[0]!
  return `Nalu ${naluStanceDescription(stance)} ${spot.label}`
}

export function buildNaluRailSvg(
  spotIndex: number,
  prevSpotIndex: number,
  tick: number,
  isOff: boolean,
  width = 720,
  opts?: NaluMoodOpts,
): string {
  const safeW = Number.isFinite(width) && width >= 260 ? Math.round(width) : 720
  const curIdx = normalizeNaluSpot(spotIndex)
  const prevIdx = normalizeNaluSpot(prevSpotIndex)
  const curSpot = NALU_SPOTS[curIdx] ?? NALU_SPOTS[0]!
  const curX = naluSpotX(curIdx, safeW)
  const prevX = naluSpotX(prevIdx, safeW)

  const alert = (Boolean(opts?.alert) || opts?.threadStatus === 'polluted') && !isOff
  const celebratory = (Boolean(opts?.celebratory) || (opts?.overallScore ?? 0) >= 80) && !isOff
  const defs = naluSvgDefs(celebratory)
  const curStance = selectNaluStance(tick)
  const restFacing: 1 | -1 = curIdx === 0 && safeNonNegTick(tick) > 0 ? -1 : curSpot.facing

  if (isOff) {
    const { oceanBack, waveFront } = renderOceanLayer(safeW, null, 0, false)
    const sleeper = renderSleepingNalu(curX, safeW, restFacing, curStance)
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${HEIGHT}" viewBox="0 0 ${safeW} ${HEIGHT}">` +
      defs +
      oceanBack +
      sleeper +
      waveFront +
      `</svg>`
    )
  }

  const renderIdleSvg = (): string => {
    const idlePose = restingPoseForNaluStance(curStance, curX, safeW, restFacing)
    const idleVignette = tick > 0 ? selectNaluVignette(tick, opts) : 'none_pure_ocean'
    const { oceanBack, waveFront } = renderOceanLayer(safeW, null, 0, celebratory)
    const { backLayer, whaleLayer, frontProps } = renderNaluScene(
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
      oceanBack +
      backLayer +
      whaleLayer +
      waveFront +
      frontProps +
      `</svg>`
    )
  }

  const hasTransition = Number.isFinite(tick) && tick > 0 && prevIdx !== curIdx
  if (!hasTransition) {
    return renderIdleSvg()
  }

  const plan = selectNaluScene(curIdx, prevIdx, tick, opts)
  const moveDir: 1 | -1 = curX >= prevX ? 1 : -1
  const { poses, durSec } = sampleNaluManeuver(
    plan.maneuver,
    plan.startStance,
    plan.endStance,
    prevX,
    curX,
    safeW,
    moveDir,
  )

  applyNaluVignetteChoreography(poses, plan.vignette)

  const { oceanBack, waveFront, oceanFx } = renderOceanLayer(safeW, poses, durSec, celebratory)
  const { backLayer, whaleLayer, frontProps } = renderNaluScene(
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
    oceanBack +
    backLayer +
    whaleLayer +
    waveFront +
    oceanFx +
    frontProps +
    `</svg>`

  if (animatedSvg.length > MAX_NALU_SVG_CHARS) {
    return renderIdleSvg()
  }
  return animatedSvg
}
