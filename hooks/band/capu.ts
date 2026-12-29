// Capu v2 — Pure, zero-dependency 2-bone IK & physics-driven White-Headed Capuchin
// ("Arboreal Engineer Companion") SVG 1.1 SMIL engine for Claude Desktop AbovePrompt Band.
//
// Design invariants:
// 1. Calm at rest: zero continuous looping distraction. On initial load or after a refresh
//    transition completes (fill="freeze", repeatCount="1"), Capu rests peacefully in its
//    current above-branch OR under-branch hanging stance with only a gentle ~6.2s eye blink.
// 2. Full 3D arboreal space around the tapered branch (720x112, transparent): Capu perches on
//    top, drapes lazily with legs/tail dangling below, hangs upside-down by its prehensile
//    tail coiled over the front of the bark, brachiates hand-over-hand beneath the limb,
//    crawls inverted underneath, and naps in an under-branch leaf hammock when paused.
// 3. Exact spatial & stance continuity: every manual Refresh starts from the EXACT pixel perch
//    and resting stance where Capu already is (prevSpot, stance(tick - 1)) and smoothly moves
//    to (curSpot, stance(tick)) with zero jarring snap-flips.
// 4. Massive non-repeating combinatorial variety built for tech people:
//    12 smooth ping-pong patrol edges x 49 de-correlated (7 realistic over/under maneuvers
//    x 7 above/hanging resting stances) x 19 dev/tech & nature micro-scene vignettes =
//    11,172 unique refreshes before the exact same scene ever repeats!

import {
  CAPU_BAD_MANEUVERS,
  CAPU_BAD_VIGNETTES,
  CAPU_GOOD_MANEUVERS,
  CAPU_GOOD_VIGNETTES,
  CAPU_MANEUVERS,
  CAPU_PATROL,
  CAPU_PERCHES,
  CAPU_SPOTS,
  CAPU_STANCES,
  CAPU_VARIETY_PERIOD,
  CAPU_VIGNETTES,
  HEIGHT,
  isHangingStance,
  perchX,
  resolveCapuTier,
} from './capu-types'
import type {
  CapuBadManeuver,
  CapuGoodManeuver,
  CapuManeuver,
  CapuMoodOpts,
  CapuNormalManeuver,
  CapuPerch,
  CapuScenePlan,
  CapuScoreTier,
  CapuStance,
  CapuVignette,
} from './capu-types'
import { restingPoseForStance, stanceDescription } from './capu-stances'
import { sampleManeuver } from './capu-maneuvers'
import { applyVignetteChoreography } from './capu-vignettes'
import {
  renderBranchLayer,
  renderCapuScene,
  renderOffHammockHint,
  renderSleepingCapu,
  svgDefs,
} from './capu-render'

export type {
  CapuBadManeuver,
  CapuGoodManeuver,
  CapuManeuver,
  CapuMoodOpts,
  CapuNormalManeuver,
  CapuPerch,
  CapuScenePlan,
  CapuScoreTier,
  CapuStance,
  CapuVignette,
}
export type CapuActionKind = CapuManeuver

export {
  CAPU_BAD_MANEUVERS,
  CAPU_BAD_VIGNETTES,
  CAPU_GOOD_MANEUVERS,
  CAPU_GOOD_VIGNETTES,
  CAPU_MANEUVERS,
  CAPU_PATROL,
  CAPU_PERCHES,
  CAPU_SPOTS,
  CAPU_STANCES,
  CAPU_VARIETY_PERIOD,
  CAPU_VIGNETTES,
  resolveCapuTier,
}
export const CAPU_ACTIONS: readonly CapuNormalManeuver[] = CAPU_MANEUVERS

// Claude Desktop's AbovePrompt <Svg> validator rejects source strings > 131,072 chars (128 KiB).
// Keep an explicit safety ceiling strictly below that limit so Capu can never cause AbovePrompt to fail closed.
export const MAX_CAPU_SVG_CHARS = 120_000

export function normalizeCapuSpot(index: number): number {
  const n = CAPU_SPOTS.length
  if (!Number.isFinite(index)) return 0
  return ((Math.floor(index) % n) + n) % n
}

export function nextCapuSpot(current: number): number {
  return normalizeCapuSpot(current + 1)
}

function safeNonNegTick(tick: number): number {
  if (!Number.isFinite(tick) || tick <= 0) return 0
  return Math.floor(tick)
}

/**
 * Deterministic resting stance for refresh tick `tick` (0 => perched with tail draped below,
 * 1 => hanging upside-down by tail). Shifts by +1 every 7 ticks so all 49 (maneuver x stance)
 * pairs occur cleanly with zero consecutive repeats on any dimension!
 */
export function selectCapuStance(tick: number): CapuStance {
  const n = CAPU_STANCES.length
  const t = safeNonNegTick(tick)
  if (t === 0) return CAPU_STANCES[0]!
  const blockShift = Math.floor((t - 1) / CAPU_MANEUVERS.length)
  return CAPU_STANCES[(t + blockShift) % n] ?? CAPU_STANCES[0]!
}

/**
 * Score-tiered locomotion maneuver for refresh tick `tick >= 1`:
 * - 'bad'  (score < 55 or polluted/alert): panicked jump-jimps, branch slip saves, facepalms & fire dashes!
 * - 'okay' (score 55..79 or no data yet): 7 normal arboreal moves (period 7 -> 11,172 unique scenes).
 * - 'good' (score >= 80 or celebratory): cool vine vaults, trapeze salutes, victory cheer hops & tail trapeze!
 */
export function selectCapuManeuver(tick: number, opts?: CapuMoodOpts): CapuManeuver {
  const tier = resolveCapuTier(opts)
  const t = safeNonNegTick(tick)
  if (tier === 'bad') {
    if (t < 1) return CAPU_BAD_MANEUVERS[0]!
    const lapShift = Math.floor((t - 1) / CAPU_SPOTS.length)
    return CAPU_BAD_MANEUVERS[(t - 1 + lapShift) % CAPU_BAD_MANEUVERS.length] ?? CAPU_BAD_MANEUVERS[0]!
  }
  if (tier === 'good') {
    if (t < 1) return CAPU_GOOD_MANEUVERS[0]!
    const lapShift = Math.floor((t - 1) / CAPU_SPOTS.length)
    return CAPU_GOOD_MANEUVERS[(t - 1 + lapShift) % CAPU_GOOD_MANEUVERS.length] ?? CAPU_GOOD_MANEUVERS[0]!
  }
  const n = CAPU_MANEUVERS.length
  if (t < 1) return CAPU_MANEUVERS[0]!
  return CAPU_MANEUVERS[(t - 1) % n] ?? CAPU_MANEUVERS[0]!
}

export const selectCapuAction = selectCapuManeuver

const CAPU_BAD_BASE_VIGNETTES: readonly CapuVignette[] = [
  'prod_fire_extinguish',
  'sweat_panic_drops',
  'stack_overflow_pile',
  'git_branch_rebase',
  'bug_squash',
]

/**
 * Score-tiered dev/tech & nature vignette for refresh tick `tick >= 1`:
 * - 'bad'  : prod fires, panic sweat + 500 chips, wobbling error stacks, broom sweeps & hotfix sparks (zero consecutive repeats).
 * - 'good' : rocket launches, golden trophies, confetti bursts, LGTM stamps, deploys & chill lo-fi vibes.
 * - 'okay' : all 19 balanced dev/tech & nature vignettes (coprime period 19 => 11,172 unique scenes).
 */
export function selectCapuVignette(tick: number, opts?: CapuMoodOpts): CapuVignette {
  const t = safeNonNegTick(tick)
  if (t < 1) return 'none_pure_nature'
  const tier = resolveCapuTier(opts)
  if (tier === 'bad') {
    if (t % 4 === 0) {
      return t % 8 === 0 ? 'hotfix_spark' : 'context_broom_sweep'
    }
    // Non-multiple-of-4 ordinal ensures all 5 base bad vignettes cycle evenly with zero consecutive repeats across t%4===0!
    const nonAlertIdx = t - 1 - Math.floor((t - 1) / 4)
    return CAPU_BAD_BASE_VIGNETTES[nonAlertIdx % CAPU_BAD_BASE_VIGNETTES.length] ?? 'prod_fire_extinguish'
  }
  if (tier === 'good') {
    return CAPU_GOOD_VIGNETTES[(t - 1) % CAPU_GOOD_VIGNETTES.length] ?? 'ship_rocket_launch'
  }
  const n = CAPU_VIGNETTES.length
  return CAPU_VIGNETTES[(t - 1) % n] ?? 'none_pure_nature'
}

export function selectCapuScene(
  spotIndex: number,
  prevSpotIndex: number,
  tick: number,
  opts?: CapuMoodOpts,
): CapuScenePlan {
  const toSpot = normalizeCapuSpot(spotIndex)
  const fromSpot = normalizeCapuSpot(prevSpotIndex)
  const safeTick = safeNonNegTick(tick)
  const tier = resolveCapuTier(opts)
  const startStance = selectCapuStance(Math.max(0, safeTick - 1))
  const endStance = selectCapuStance(safeTick)
  const maneuver = selectCapuManeuver(safeTick, opts)
  const vignette = selectCapuVignette(safeTick, opts)
  return {
    tick: safeTick,
    fromSpot,
    toSpot,
    startStance,
    endStance,
    maneuver,
    vignette,
    tier,
  }
}

export function capuAltText(spotIndex: number, isOff: boolean, tick = 0, opts?: CapuMoodOpts): string {
  const stance = selectCapuStance(tick)
  if (isOff) {
    return isHangingStance(stance)
      ? 'Capu napping in a leaf hammock beneath the branch (paused)'
      : 'Capu curled asleep on the branch with tail draped below (paused)'
  }
  const spot = CAPU_SPOTS[normalizeCapuSpot(spotIndex)] ?? CAPU_SPOTS[0]!
  const tier = resolveCapuTier(opts)
  if (tier === 'bad') return `Capu looking worried, ${stanceDescription(stance)} ${spot.label}`
  if (tier === 'good') return `Capu celebrating in shades, ${stanceDescription(stance)} ${spot.label}`
  return `Capu ${stanceDescription(stance)} ${spot.label}`
}

/**
 * Render Capu's 3-layer living arboreal companion rail (720x112, transparent background)
 * directly above the AbovePrompt panel.
 */
export function buildCapuRailSvg(
  spotIndex: number,
  prevSpotIndex: number,
  tick: number,
  isOff: boolean,
  width = 720,
  opts?: CapuMoodOpts,
): string {
  const safeW = Number.isFinite(width) && width >= 260 ? Math.round(width) : 720
  const curIdx = normalizeCapuSpot(spotIndex)
  const prevIdx = normalizeCapuSpot(prevSpotIndex)
  const curSpot = CAPU_SPOTS[curIdx] ?? CAPU_SPOTS[0]!
  const curX = perchX(curIdx, safeW)
  const prevX = perchX(prevIdx, safeW)

  const tier: CapuScoreTier = isOff ? 'okay' : resolveCapuTier(opts)
  const alert = tier === 'bad' && !isOff
  const celebratory = tier === 'good' && !isOff
  const defs = svgDefs(celebratory)
  const curStance = selectCapuStance(tick)
  // On wrap-around arrival (11 -> 0 at tick 12, 24, ...), Capu arrives facing left (-1);
  // match that arrival orientation on subsequent idle/sleep renders so it never mirror-flips.
  const restFacing: 1 | -1 = curIdx === 0 && safeNonNegTick(tick) > 0 ? -1 : curSpot.facing

  if (isOff) {
    const { canopyBack, branchMid } = renderBranchLayer(safeW, null, 0, false)
    const sleeper = renderSleepingCapu(curX, safeW, restFacing, curStance)
    const ties = isHangingStance(curStance) ? renderOffHammockHint(curX, safeW) : ''
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${HEIGHT}" viewBox="0 0 ${safeW} ${HEIGHT}">` +
      defs +
      canopyBack +
      branchMid +
      ties +
      sleeper +
      `</svg>`
    )
  }

  const renderIdleSvg = (): string => {
    const idlePose = restingPoseForStance(curStance, curX, safeW, restFacing)
    if (tier === 'bad') idlePose.expression = 'worried'
    else if (tier === 'good') idlePose.expression = 'cool'
    const idleVignette = tick > 0 ? selectCapuVignette(tick, opts) : 'none_pure_nature'
    const { canopyBack, branchMid } = renderBranchLayer(safeW, null, 0, celebratory)
    const { backLayer, frontLayer } = renderCapuScene(
      [idlePose],
      safeW,
      0,
      alert,
      celebratory,
      idleVignette,
      curStance,
      curX,
      curX,
      tier,
    )
    return (
      `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${HEIGHT}" viewBox="0 0 ${safeW} ${HEIGHT}">` +
      defs +
      canopyBack +
      backLayer +
      branchMid +
      frontLayer +
      `</svg>`
    )
  }

  const hasTransition = Number.isFinite(tick) && tick > 0 && prevIdx !== curIdx
  if (!hasTransition) {
    return renderIdleSvg()
  }

  const plan = selectCapuScene(curIdx, prevIdx, tick, opts)
  const moveDir: 1 | -1 = curX >= prevX ? 1 : -1
  const { poses, durSec } = sampleManeuver(
    plan.maneuver,
    plan.startStance,
    plan.endStance,
    prevX,
    curX,
    safeW,
    moveDir,
  )

  applyVignetteChoreography(poses, plan.vignette, plan.endStance, curX, safeW)

  const { canopyBack, branchMid, impactLeaves } = renderBranchLayer(
    safeW,
    poses,
    durSec,
    celebratory,
  )
  const { backLayer, frontLayer } = renderCapuScene(
    poses,
    safeW,
    durSec,
    alert,
    celebratory,
    plan.vignette,
    plan.endStance,
    prevX,
    curX,
    tier,
  )

  const animatedSvg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${HEIGHT}" viewBox="0 0 ${safeW} ${HEIGHT}">` +
    defs +
    canopyBack +
    backLayer +
    branchMid +
    frontLayer +
    impactLeaves +
    `</svg>`

  // Defense-in-depth: never return an SVG that exceeds Claude Desktop's 128 KiB <Svg> limit.
  if (animatedSvg.length > MAX_CAPU_SVG_CHARS) {
    return renderIdleSvg()
  }
  return animatedSvg
}
