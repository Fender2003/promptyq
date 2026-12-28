// Pure, zero-dependency blocky White-Headed Capuchin ("Capu") mascot SVG renderer
// for the Claude Desktop AbovePrompt Band transparent top rail.

export type CapuPose = 'sleep' | 'perch' | 'wave' | 'hang' | 'hop'

export type CapuSpot = {
  x: number
  pose: Exclude<CapuPose, 'sleep'>
  label: string
}

export const CAPU_SPOTS: readonly CapuSpot[] = [
  { x: 132, pose: 'perch', label: 'perched left' },
  { x: 340, pose: 'wave', label: 'waving center' },
  { x: 540, pose: 'hang', label: 'swinging right' },
  { x: 236, pose: 'hop', label: 'hopping mid-left' },
]

export function normalizeCapuSpot(index: number): number {
  const n = CAPU_SPOTS.length
  if (!Number.isFinite(index)) return 0
  return ((Math.floor(index) % n) + n) % n
}

export function nextCapuSpot(current: number): number {
  return normalizeCapuSpot(current + 1)
}

export function capuAltText(spotIndex: number, isOff: boolean): string {
  if (isOff) return 'Capu sleeping (paused)'
  const spot = CAPU_SPOTS[normalizeCapuSpot(spotIndex)] ?? CAPU_SPOTS[0]!
  return `Capu ${spot.label}`
}

function spriteBlocks(pose: CapuPose): string {
  // Blocky pixel-art White-Headed Capuchin (22x20 grid, scaled 1.6x => ~35x32px)
  const body = '#2a2422'
  const limb = '#1c1817'
  const cream = '#f5ebd6'
  const cap = '#231e1c'
  const face = '#e7c6a5'
  const eye = '#181413'

  if (pose === 'sleep') {
    return (
      `<rect x="4" y="13" width="12" height="5" fill="${body}"/>` +
      `<rect x="2" y="14" width="3" height="2" fill="${limb}"/>` +
      `<rect x="1" y="12" width="2" height="3" fill="${limb}"/>` +
      `<rect x="11" y="10" width="7" height="6" fill="${cream}"/>` +
      `<rect x="12" y="9" width="5" height="2" fill="${cap}"/>` +
      `<rect x="13" y="12" width="4" height="3" fill="${face}"/>` +
      `<rect x="14" y="13" width="2" height="1" fill="${eye}"/>` +
      `<text class="zzz" x="16" y="7">zZ</text>`
    )
  }

  if (pose === 'hang') {
    return (
      `<rect x="16" y="4" width="2" height="7" fill="${limb}"/>` +
      `<rect x="14" y="3" width="4" height="2" fill="${limb}"/>` +
      `<rect x="6" y="9" width="8" height="7" fill="${body}"/>` +
      `<rect x="8" y="10" width="4" height="4" fill="${cream}"/>` +
      `<rect x="4" y="7" width="3" height="3" fill="${limb}"/>` +
      `<rect x="13" y="10" width="3" height="3" fill="${limb}"/>` +
      `<rect x="6" y="16" width="3" height="3" fill="${limb}"/>` +
      `<rect x="11" y="16" width="3" height="3" fill="${limb}"/>` +
      `<rect x="6" y="3" width="8" height="7" fill="${cream}"/>` +
      `<rect x="7" y="2" width="6" height="2" fill="${cap}"/>` +
      `<rect x="5" y="5" width="1" height="2" fill="${cream}"/>` +
      `<rect x="14" y="5" width="1" height="2" fill="${cream}"/>` +
      `<rect x="7" y="5" width="6" height="4" fill="${face}"/>` +
      `<rect x="8" y="6" width="1" height="1" fill="${eye}"/>` +
      `<rect x="11" y="6" width="1" height="1" fill="${eye}"/>`
    )
  }

  if (pose === 'wave') {
    return (
      `<rect x="3" y="13" width="4" height="2" fill="${limb}"/>` +
      `<rect x="2" y="10" width="2" height="4" fill="${limb}"/>` +
      `<rect x="3" y="9" width="2" height="2" fill="${limb}"/>` +
      `<rect x="7" y="10" width="8" height="7" fill="${body}"/>` +
      `<rect x="9" y="11" width="4" height="4" fill="${cream}"/>` +
      `<rect x="5" y="11" width="2" height="4" fill="${limb}"/>` +
      `<rect x="15" y="7" width="2" height="5" fill="${limb}"/>` +
      `<rect x="16" y="5" width="2" height="3" fill="${cream}"/>` +
      `<rect x="7" y="17" width="3" height="2" fill="${limb}"/>` +
      `<rect x="12" y="17" width="3" height="2" fill="${limb}"/>` +
      `<rect x="7" y="3" width="8" height="7" fill="${cream}"/>` +
      `<rect x="8" y="2" width="6" height="2" fill="${cap}"/>` +
      `<rect x="6" y="5" width="1" height="2" fill="${cream}"/>` +
      `<rect x="15" y="5" width="1" height="2" fill="${cream}"/>` +
      `<rect x="8" y="5" width="6" height="4" fill="${face}"/>` +
      `<rect x="9" y="6" width="1" height="1" fill="${eye}"/>` +
      `<rect x="12" y="6" width="1" height="1" fill="${eye}"/>`
    )
  }

  if (pose === 'hop') {
    return (
      `<rect x="3" y="12" width="4" height="2" fill="${limb}"/>` +
      `<rect x="2" y="9" width="2" height="4" fill="${limb}"/>` +
      `<rect x="7" y="9" width="8" height="7" fill="${body}"/>` +
      `<rect x="9" y="10" width="4" height="4" fill="${cream}"/>` +
      `<rect x="5" y="7" width="2" height="4" fill="${limb}"/>` +
      `<rect x="15" y="7" width="2" height="4" fill="${limb}"/>` +
      `<rect x="6" y="16" width="3" height="2" fill="${limb}"/>` +
      `<rect x="13" y="16" width="3" height="2" fill="${limb}"/>` +
      `<rect x="7" y="2" width="8" height="7" fill="${cream}"/>` +
      `<rect x="8" y="1" width="6" height="2" fill="${cap}"/>` +
      `<rect x="6" y="4" width="1" height="2" fill="${cream}"/>` +
      `<rect x="15" y="4" width="1" height="2" fill="${cream}"/>` +
      `<rect x="8" y="4" width="6" height="4" fill="${face}"/>` +
      `<rect x="9" y="5" width="1" height="1" fill="${eye}"/>` +
      `<rect x="12" y="5" width="1" height="1" fill="${eye}"/>`
    )
  }

  // Default perched capuchin
  return (
    `<rect x="3" y="14" width="4" height="2" fill="${limb}"/>` +
    `<rect x="2" y="10" width="2" height="5" fill="${limb}"/>` +
    `<rect x="3" y="9" width="2" height="2" fill="${limb}"/>` +
    `<rect x="7" y="10" width="8" height="7" fill="${body}"/>` +
    `<rect x="9" y="11" width="4" height="4" fill="${cream}"/>` +
    `<rect x="5" y="11" width="2" height="4" fill="${limb}"/>` +
    `<rect x="15" y="11" width="2" height="4" fill="${limb}"/>` +
    `<rect x="7" y="17" width="3" height="2" fill="${limb}"/>` +
    `<rect x="12" y="17" width="3" height="2" fill="${limb}"/>` +
    `<rect x="7" y="3" width="8" height="7" fill="${cream}"/>` +
    `<rect x="8" y="2" width="6" height="2" fill="${cap}"/>` +
    `<rect x="6" y="5" width="1" height="2" fill="${cream}"/>` +
    `<rect x="15" y="5" width="1" height="2" fill="${cream}"/>` +
    `<rect x="8" y="5" width="6" height="4" fill="${face}"/>` +
    `<rect x="9" y="6" width="1" height="1" fill="${eye}"/>` +
    `<rect x="12" y="6" width="1" height="1" fill="${eye}"/>`
  )
}

/**
 * Render Capu on a transparent top rail (720x34) directly above the AbovePrompt panel.
 * On each Refresh (`tick` increment), Capu swings/hops from `prevSpot` to `spot` via SVG CSS keyframes.
 */
export function buildCapuRailSvg(
  spotIndex: number,
  prevSpotIndex: number,
  tick: number,
  isOff: boolean,
  width = 720,
): string {
  const height = 34
  const curIdx = normalizeCapuSpot(spotIndex)
  const prevIdx = normalizeCapuSpot(prevSpotIndex)
  const curSpot = CAPU_SPOTS[curIdx] ?? CAPU_SPOTS[0]!
  const prevSpot = CAPU_SPOTS[prevIdx] ?? curSpot
  const safeTick = Number.isFinite(tick) ? Math.max(0, Math.floor(tick)) : 0
  const pose: CapuPose = isOff ? 'sleep' : curSpot.pose
  const targetX = curSpot.x
  const startX = isOff ? targetX : prevSpot.x
  const midX = Math.round((startX + targetX) / 2)
  const moved = !isOff && safeTick > 0 && startX !== targetX
  const woke = !isOff && safeTick > 0 && startX === targetX
  const animName = `capuAct${safeTick}`

  let animCss = ''
  if (isOff) {
    animCss =
      `.actor{transform:translate(${targetX}px,2px)}` +
      `.zzz{fill:#87867f;font:700 4.5px ui-monospace,monospace;animation:capuZ 2.2s ease-in-out infinite}` +
      `@keyframes capuZ{0%,100%{opacity:.35}50%{opacity:.95}}`
  } else if (moved) {
    animCss =
      `.actor{transform-box:fill-box;transform-origin:center;animation:${animName} 0.58s cubic-bezier(.34,1.56,.64,1) forwards}` +
      `@keyframes ${animName}{` +
      `0%{transform:translate(${startX}px,2px) rotate(0deg)}` +
      `40%{transform:translate(${midX}px,-6px) rotate(-10deg)}` +
      `75%{transform:translate(${targetX}px,-3px) rotate(6deg)}` +
      `100%{transform:translate(${targetX}px,2px) rotate(0deg)}}`
  } else if (woke) {
    animCss =
      `.actor{transform-box:fill-box;transform-origin:center;animation:${animName} 0.42s ease-out forwards}` +
      `@keyframes ${animName}{` +
      `0%{transform:translate(${targetX}px,4px)}` +
      `50%{transform:translate(${targetX}px,-5px)}` +
      `100%{transform:translate(${targetX}px,2px)}}`
  } else {
    animCss = `.actor{transform:translate(${targetX}px,2px)}`
  }

  const railCss = `.rail{stroke:#1f1e1d;stroke-opacity:.10}@media (prefers-color-scheme:dark){.rail{stroke:#fff;stroke-opacity:.12}}`
  const sprite = spriteBlocks(pose)

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<style>${railCss}${animCss}</style>` +
    `<line class="rail" x1="0" y1="${height - 0.5}" x2="${width}" y2="${height - 0.5}"/>` +
    `<g class="actor"><svg width="35" height="32" viewBox="0 0 22 20" shape-rendering="crispEdges">${sprite}</svg></g>` +
    `</svg>`
  )
}
