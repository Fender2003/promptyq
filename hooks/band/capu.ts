// Pure, zero-dependency articulated White-Headed Capuchin ("Capu") SVG animation
// for the Claude Desktop AbovePrompt Band.
// Uses native SVG 1.1 SMIL (<animateTransform> / <animate>) with nested pivot <g>
// elements (no additive="sum", no JS, no CSS transform-box quirks) so every joint
// animates smoothly inside Electron/Chromium <img src="data:image/svg+xml,...">.

export type CapuBehavior = 'canopy_creep' | 'vine_swing' | 'branch_hop' | 'tail_hang' | 'sleep'

export type CapuSpot = {
  behavior: Exclude<CapuBehavior, 'sleep'>
  label: string
}

export type CapuMoodOpts = {
  alert?: boolean
  celebratory?: boolean
}

export const CAPU_SPOTS: readonly CapuSpot[] = [
  { behavior: 'canopy_creep', label: 'creeping along the jungle branch' },
  { behavior: 'vine_swing', label: 'swinging across the canopy vine' },
  { behavior: 'branch_hop', label: 'leaping between branch perches' },
  { behavior: 'tail_hang', label: 'hanging upside-down by its tail' },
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
  if (isOff) return 'Capu curled asleep on the branch (paused)'
  const spot = CAPU_SPOTS[normalizeCapuSpot(spotIndex)] ?? CAPU_SPOTS[0]!
  return `Capu ${spot.label}`
}

const PAL = {
  fur: '#231c1a',
  furHi: '#3d312d',
  furBack: '#15100f',
  cream: '#f7eedc',
  creamShade: '#e7dac2',
  cap: '#181312',
  face: '#ecc4a1',
  faceShade: '#d8aa86',
  eye: '#14100f',
  nose: '#98664b',
  barkDark: '#3b281c',
  barkMid: '#593e2c',
  barkHi: '#7c5a43',
  leafDark: '#2c6b3d',
  leafMid: '#3e8c52',
  leafLight: '#54ab69',
} as const

/**
 * Helper to wrap a child at pivot (px, py) with a clean nested SMIL rotation
 * (zero reliance on additive="sum").
 */
function pivotRotate(
  px: number,
  py: number,
  values: string,
  dur: string,
  inner: string,
  extra = '',
): string {
  return (
    `<g transform="translate(${px},${py})">` +
    `<g>` +
    `<animateTransform attributeName="transform" type="rotate" values="${values}" dur="${dur}" repeatCount="indefinite"${extra}/>` +
    inner +
    `</g>` +
    `</g>`
  )
}

/**
 * Organic jungle branch spanning width x height, with bark highlight, mossy patches,
 * forked twigs, rustling leaf clusters, and optional golden fireflies on high scores.
 */
function jungleBackdrop(width: number, height: number, excited: boolean, celebratory: boolean): string {
  const yB = height - 10 // 54 for height 64
  const leafDur = excited ? '1.8s' : '3.4s'

  // Branch path matches the exact Y coordinates sampled by canopy_creep and branch_hop:
  // x=0:yB+2, x=120:yB-2, x=240:yB+1, x=360:yB-3, x=480:yB+0, x=600:yB-3, x=720:yB+1
  const x1 = Math.round(width * 0.17)
  const x2 = Math.round(width * 0.33)
  const x3 = Math.round(width * 0.5)
  const x4 = Math.round(width * 0.67)
  const x5 = Math.round(width * 0.83)

  const branchD =
    `M 0 ${yB + 2} ` +
    `C ${Math.round(x1 * 0.5)} ${yB - 1}, ${x1 - 24} ${yB - 2}, ${x1} ${yB - 2} ` +
    `S ${x2 - 20} ${yB + 1}, ${x2} ${yB + 1} ` +
    `S ${x3 - 24} ${yB - 3}, ${x3} ${yB - 3} ` +
    `S ${x4 - 22} ${yB}, ${x4} ${yB} ` +
    `S ${x5 - 24} ${yB - 3}, ${x5} ${yB - 3} ` +
    `S ${width - 28} ${yB + 1}, ${width} ${yB + 1}`

  const fireflies = celebratory
    ? `<g>` +
      `<circle cx="${Math.round(width * 0.24)}" cy="22" r="2" fill="#facc15">` +
      `<animate attributeName="cy" values="24;14;24" dur="3.2s" repeatCount="indefinite"/>` +
      `<animate attributeName="opacity" values="0.25;0.95;0.25" dur="2.1s" repeatCount="indefinite"/>` +
      `</circle>` +
      `<circle cx="${Math.round(width * 0.52)}" cy="16" r="1.8" fill="#fde047">` +
      `<animate attributeName="cy" values="18;10;18" dur="2.8s" begin="0.6s" repeatCount="indefinite"/>` +
      `<animate attributeName="opacity" values="0.2;0.9;0.2" dur="1.9s" begin="0.6s" repeatCount="indefinite"/>` +
      `</circle>` +
      `<circle cx="${Math.round(width * 0.78)}" cy="20" r="2.1" fill="#facc15">` +
      `<animate attributeName="cy" values="22;12;22" dur="3.5s" begin="1.1s" repeatCount="indefinite"/>` +
      `<animate attributeName="opacity" values="0.2;0.95;0.2" dur="2.3s" begin="1.1s" repeatCount="indefinite"/>` +
      `</circle>` +
      `</g>`
    : ''

  const leftLeaves = pivotRotate(
    96,
    yB - 11,
    '0; 6; -4; 0',
    leafDur,
    `<ellipse cx="7" cy="-2" rx="9" ry="3.8" fill="${PAL.leafMid}" transform="rotate(-18 7 -2)"/>` +
      `<ellipse cx="-3" cy="-6" rx="7" ry="3.2" fill="${PAL.leafLight}" transform="rotate(-50 -3 -6)"/>` +
      `<ellipse cx="12" cy="2" rx="6" ry="2.7" fill="${PAL.leafDark}" transform="rotate(14 12 2)"/>`,
  )

  const midSprout = pivotRotate(
    x3 + 12,
    yB - 4,
    '0; -5; 4; 0',
    '3.8s',
    `<ellipse cx="-3" cy="-4" rx="5.5" ry="2.4" fill="${PAL.leafLight}" transform="rotate(-28 -3 -4)"/>` +
      `<ellipse cx="5" cy="-3" rx="5.2" ry="2.2" fill="${PAL.leafDark}" transform="rotate(24 5 -3)"/>`,
  )

  const rightLeaves = pivotRotate(
    width - 82,
    yB - 13,
    '0; -6; 5; 0',
    leafDur,
    `<ellipse cx="6" cy="-2" rx="9.5" ry="4" fill="${PAL.leafMid}" transform="rotate(-22 6 -2)"/>` +
      `<ellipse cx="-4" cy="-6" rx="7" ry="3.2" fill="${PAL.leafLight}" transform="rotate(-55 -4 -6)"/>` +
      `<ellipse cx="13" cy="2" rx="6.5" ry="2.8" fill="${PAL.leafDark}" transform="rotate(18 13 2)"/>`,
  )

  return (
    `<g class="jungle-backdrop">` +
    // Distant subtle upper canopy leaves for depth
    `<ellipse cx="${Math.round(width * 0.14)}" cy="4" rx="22" ry="5" fill="${PAL.leafDark}" opacity="0.24"/>` +
    `<ellipse cx="${Math.round(width * 0.86)}" cy="3" rx="26" ry="5.5" fill="${PAL.leafDark}" opacity="0.22"/>` +
    // Forked twigs sprouting from main branch
    `<path d="M 74 ${yB - 1} Q 84 ${yB - 9}, 97 ${yB - 11}" fill="none" stroke="${PAL.barkDark}" stroke-width="2.8" stroke-linecap="round"/>` +
    `<path d="M ${width - 108} ${yB - 2} Q ${width - 96} ${yB - 11}, ${width - 81} ${yB - 13}" fill="none" stroke="${PAL.barkDark}" stroke-width="2.8" stroke-linecap="round"/>` +
    // Main curved gnarled bark branch (shadow, body, sunlit top highlight)
    `<path d="${branchD}" fill="none" stroke="${PAL.barkDark}" stroke-width="6.8" stroke-linecap="round"/>` +
    `<path d="${branchD}" fill="none" stroke="${PAL.barkMid}" stroke-width="4.4" stroke-linecap="round" transform="translate(0,-0.6)"/>` +
    `<path d="${branchD}" fill="none" stroke="${PAL.barkHi}" stroke-width="1.3" stroke-linecap="round" opacity="0.72" transform="translate(0,-2.0)"/>` +
    // Mossy patches hugging the bark
    `<ellipse cx="${Math.round(width * 0.27)}" cy="${yB - 1.5}" rx="12" ry="2.2" fill="${PAL.leafMid}" opacity="0.65"/>` +
    `<ellipse cx="${Math.round(width * 0.64)}" cy="${yB - 2.2}" rx="10" ry="2" fill="${PAL.leafDark}" opacity="0.6"/>` +
    leftLeaves +
    midSprout +
    rightLeaves +
    fireflies +
    `</g>`
  )
}

/**
 * Reusable expressive White-Headed Capuchin head (facing RIGHT, centered around neck origin 0,0).
 */
function capuHeadRight(blinkDur = '3.6s'): string {
  return (
    // Back ear
    `<circle cx="-4.6" cy="-2.2" r="2.7" fill="${PAL.cream}"/>` +
    `<circle cx="-4.6" cy="-2.2" r="1.4" fill="${PAL.faceShade}"/>` +
    // Rounded cream-ivory capuchin hood
    `<ellipse cx="1.2" cy="-1.6" rx="7.2" ry="6.6" fill="${PAL.cream}"/>` +
    `<path d="M -5.4 -0.4 C -4.6 4.4, 2.2 5.4, 6.4 2.4 C 3.4 4.2, -2.8 3.8, -5.4 -0.4 Z" fill="${PAL.creamShade}" opacity="0.7"/>` +
    // Signature dark widow's-peak crown cap
    `<path d="M -4.4 -5.8 C -0.8 -9.4, 5.4 -8.2, 7.2 -4.6 C 4.4 -4.0, 1.8 -4.8, -0.2 -3.3 C -1.9 -4.8, -3.2 -4.8, -4.4 -5.8 Z" fill="${PAL.cap}"/>` +
    // Warm peach-tan face mask
    `<ellipse cx="4.2" cy="-0.6" rx="4.6" ry="4.4" fill="${PAL.face}"/>` +
    // Expressive dark eye + natural blink + white catchlight
    `<ellipse cx="5.1" cy="-1.6" rx="1.4" ry="1.55" fill="${PAL.eye}">` +
    `<animate attributeName="ry" values="1.55;1.55;0.14;1.55;1.55" keyTimes="0;0.88;0.92;0.96;1" dur="${blinkDur}" repeatCount="indefinite"/>` +
    `</ellipse>` +
    `<circle cx="5.55" cy="-2.05" r="0.48" fill="#ffffff"/>` +
    // Tiny nose & warm curious smirk
    `<circle cx="7.4" cy="0.4" r="0.7" fill="${PAL.nose}"/>` +
    `<path d="M 4.4 1.9 Q 6.0 2.8, 7.4 1.7" fill="none" stroke="${PAL.nose}" stroke-width="0.95" stroke-linecap="round"/>`
  )
}

/**
 * Status badge tracking cleanly above Capu's head (alert ! or golden 80+ sparkle).
 */
function capuStatusBadge(x: number, y: number, alert: boolean, celebratory: boolean): string {
  if (alert) {
    return (
      `<g transform="translate(${x},${y})">` +
      `<circle r="5.5" fill="#e05246">` +
      `<animate attributeName="r" values="5.2;6.4;5.2" dur="1.1s" repeatCount="indefinite"/>` +
      `</circle>` +
      `<text x="0" y="3" text-anchor="middle" fill="#ffffff" font-family="sans-serif" font-size="8.5" font-weight="800">!</text>` +
      `</g>`
    )
  }
  if (celebratory) {
    return pivotRotate(
      x,
      y,
      '0; 90; 180',
      '2.4s',
      `<polygon points="0,-5.5 1.5,-1.5 5.5,0 1.5,1.5 0,5.5 -1.5,1.5 -5.5,0 -1.5,-1.5" fill="#facc15"/>`,
    )
  }
  return ''
}

/**
 * Articulated 2-segment arm (shoulder + hinged elbow + gripping hand).
 * SVG coords: +x right (forward), +y down. Negative rotation reaches forward (+x).
 */
function articulatedArm(
  sx: number,
  sy: number,
  color: string,
  shoulderVals: string,
  elbowVals: string,
  dur: string,
): string {
  const forearm = pivotRotate(
    0.5,
    5.6,
    elbowVals,
    dur,
    `<path d="M -1.7 0 C -1.8 2.6, -1.2 4.8, 0.2 6.0 C 1.8 6.4, 3.8 5.8, 4.1 4.8 C 4.2 3.8, 2.2 3.8, 1.5 2.4 L 1.6 0 Z" fill="${color}"/>`,
  )
  return pivotRotate(
    sx,
    sy,
    shoulderVals,
    dur,
    `<path d="M -2.2 -0.5 C -2.4 2.5, -1.6 5.8, 0.5 6.2 C 2.1 6.2, 2.3 2.8, 2.0 -0.5 Z" fill="${color}"/>` +
      forearm,
  )
}

/**
 * Articulated 2-segment hind leg (hip + hinged knee + gripping foot).
 */
function articulatedLeg(
  hx: number,
  hy: number,
  color: string,
  hipVals: string,
  kneeVals: string,
  dur: string,
): string {
  const shin = pivotRotate(
    1.2,
    5.4,
    kneeVals,
    dur,
    `<path d="M -2.0 0 C -2.2 2.4, -1.6 4.8, -0.2 5.9 C 1.6 6.4, 4.2 5.9, 4.5 4.8 C 4.5 3.9, 2.2 3.8, 1.5 2.4 L 1.6 0 Z" fill="${color}"/>`,
  )
  return pivotRotate(
    hx,
    hy,
    hipVals,
    dur,
    `<path d="M -2.6 -0.6 C -2.6 2.8, -0.8 5.8, 1.2 6.0 C 2.8 6.0, 2.8 2.4, 2.0 -0.6 Z" fill="${color}"/>` +
      shin,
  )
}

/**
 * Articulated quadruped arboreal creeping White-Headed Capuchin facing RIGHT.
 * Origin (0,0) sits right where paws grip the bark so translating along branchY keeps paws on bark.
 */
function creepingCapuSprite(stepDur: string, alert: boolean, celebratory: boolean): string {
  // Diagonal quadruped creeping gait:
  // Phase A: Near arm reaches forward (-34°), Far leg reaches forward (-28°), Far arm pushes back (+30°), Near leg pushes back (+30°)
  // Phase B: Opposite diagonal!
  const farLeg = articulatedLeg(-10.5, -10.5, PAL.furBack, '-26; 32; -26', '28; -18; 28', stepDur)
  const farArm = articulatedArm(8.5, -11.5, PAL.furBack, '30; -34; 30', '-12; -30; -12', stepDur)
  const nearLeg = articulatedLeg(-9.2, -10.2, PAL.fur, '32; -26; 32', '-18; 28; -18', stepDur)
  const nearArm = articulatedArm(9.5, -11.2, PAL.fur, '-34; 30; -34', '-30; -12; -30', stepDur)

  // 2-segment rippling prehensile tail (base sway + tip curl counter-wave)
  const tailTip = pivotRotate(
    -11,
    -13,
    '16; -18; 16',
    stepDur,
    `<path d="M 0 0 C 2 -6, 10 -6, 9 0 C 8.5 3.6, 4.2 3.2, 5.2 0.2" fill="none" stroke="${PAL.fur}" stroke-width="3.0" stroke-linecap="round"/>`,
  )
  const tail = pivotRotate(
    -13,
    -11.5,
    '-10; 13; -10',
    stepDur,
    `<path d="M 0 0 C -8 -1, -13 -7, -11 -13" fill="none" stroke="${PAL.fur}" stroke-width="3.4" stroke-linecap="round"/>` +
      `<path d="M -1 -0.6 C -7.5 -1.6, -12 -7, -10.5 -12.5" fill="none" stroke="${PAL.furHi}" stroke-width="1.0" stroke-linecap="round" opacity="0.6"/>` +
      tailTip,
  )

  // Low-slung arched arboreal torso + cream shoulder mantle
  const torso = pivotRotate(
    0,
    -12,
    '-3.5; 4; -3.5',
    stepDur,
    `<path d="M -14.5 1 C -12.5 -6.5, 2 -7.5, 11.5 -2.5 C 14.5 -0.6, 13.5 4.4, 7.5 5.2 C -1 6.2, -10.5 5.4, -14.5 1 Z" fill="${PAL.fur}"/>` +
      `<path d="M -11 -3.2 C -5 -5.8, 3 -5.6, 8.5 -3.0" fill="none" stroke="${PAL.furHi}" stroke-width="2.0" stroke-linecap="round" opacity="0.65"/>` +
      // Signature cream-ivory capuchin shoulder mantle & chest
      `<path d="M 1.5 -5.2 C 7.2 -5.5, 12.6 -3.0, 13.0 0.8 C 12.6 3.8, 8.2 5.0, 3.2 4.4 C 0.6 1.8, 0.4 -2.2, 1.5 -5.2 Z" fill="${PAL.cream}"/>`,
  )

  const head = pivotRotate(13.5, -16.5, '-7; 6; -2; 7; -7', '3.2s', capuHeadRight('3.6s'))

  return (
    `<g>` +
    `<animateTransform attributeName="transform" type="translate" values="0,0; 0,-1.8; 0,0.5; 0,-1.6; 0,0" dur="${stepDur}" repeatCount="indefinite"/>` +
    farLeg +
    farArm +
    tail +
    torso +
    nearLeg +
    nearArm +
    head +
    capuStatusBadge(23, -29, alert, celebratory) +
    `</g>`
  )
}

/**
 * Spot 0: Realistic full-width tree-creeping patrol (Left -> Right -> pause & peek -> turn -> Right -> Left -> pause & turn).
 * Zero snapping and zero moonwalking: visibility swaps cleanly at the exact midpoint pause!
 */
function canopyCreepScene(
  width: number,
  yBranch: number,
  alert: boolean,
  celebratory: boolean,
): string {
  const stepDur = alert ? '0.52s' : '0.82s'
  const patrolDur = alert ? '14s' : '22s'

  const x0 = Math.round(width * 0.08)
  const x1 = Math.round(width * 0.26)
  const x2 = Math.round(width * 0.5)
  const x3 = Math.round(width * 0.74)
  const x4 = Math.round(width * 0.92)

  // Exact Y contour matching jungleBackdrop() so paws grip the curved bark at every point
  const p0 = `${x0},${yBranch - 1}`
  const p1 = `${x1},${yBranch}`
  const p2 = `${x2},${yBranch - 3}`
  const p3 = `${x3},${yBranch - 1}`
  const p4 = `${x4},${yBranch - 2}`

  const values = `${p0}; ${p1}; ${p2}; ${p3}; ${p4}; ${p4}; ${p3}; ${p2}; ${p1}; ${p0}; ${p0}`
  const keyTimes = '0; 0.11; 0.22; 0.33; 0.44; 0.50; 0.61; 0.72; 0.83; 0.94; 1'

  const rightCapu = creepingCapuSprite(stepDur, alert, celebratory)
  const leftCapu = creepingCapuSprite(stepDur, alert, celebratory)

  return (
    `<g>` +
    `<animateTransform attributeName="transform" type="translate" values="${values}" keyTimes="${keyTimes}" dur="${patrolDur}" repeatCount="indefinite"/>` +
    // Outbound leg (facing right, 0..50%)
    `<g>` +
    `<animate attributeName="visibility" values="visible;hidden" keyTimes="0;0.5" calcMode="discrete" dur="${patrolDur}" repeatCount="indefinite"/>` +
    rightCapu +
    `</g>` +
    // Return leg (facing left, 50..100%)
    `<g transform="scale(-1,1)">` +
    `<animate attributeName="visibility" values="hidden;visible" keyTimes="0;0.5" calcMode="discrete" dur="${patrolDur}" repeatCount="indefinite"/>` +
    leftCapu +
    `</g>` +
    `</g>`
  )
}

/**
 * Spot 1: Capu grabbing a leafy hanging liana vine and swinging in a juicy spline pendulum arc!
 */
function vineSwingScene(width: number, alert: boolean, celebratory: boolean): string {
  const pivotX = Math.round(width * 0.5)
  const swingDur = alert ? '1.8s' : '2.6s'

  const tail = pivotRotate(
    -5,
    8,
    '-14; 18; -14',
    '1.3s',
    `<path d="M 0 0 C -11 2, -16 -6, -11 -11 C -7 -14, -4 -10, -7 -7" fill="none" stroke="${PAL.fur}" stroke-width="3.2" stroke-linecap="round"/>`,
  )
  const legL = pivotRotate(
    -3.2,
    11,
    '-24; 28; -24',
    '1.3s',
    `<path d="M -2 0 C -2 4, -1 8, 1 10 C 3 10.5, 4 9, 3 7.5 L 1.8 0 Z" fill="${PAL.fur}"/>`,
  )
  const legR = pivotRotate(
    3.2,
    11,
    '28; -24; 28',
    '1.3s',
    `<path d="M -2 0 C -2 4, -1 8, 1 10 C 3 10.5, 4 9, 3 7.5 L 1.8 0 Z" fill="${PAL.furBack}"/>`,
  )

  const rider = pivotRotate(
    0,
    29,
    '14; -16; 14',
    swingDur,
    tail +
      // Raised arms gripping vine above
      `<path d="M -3 0 C -5 -5, -4 -10, -1 -13 L 1.5 -12 C 0 -8, 0 -4, 0.5 0 Z" fill="${PAL.furBack}"/>` +
      `<path d="M 2 0 C 5 -5, 4 -10, 1 -13 L -1.5 -12 C 0 -8, 0 -4, -0.5 0 Z" fill="${PAL.fur}"/>` +
      // Torso + cream chest
      `<ellipse cx="0" cy="5.5" rx="6.8" ry="7.8" fill="${PAL.fur}"/>` +
      `<ellipse cx="1.2" cy="4.2" rx="4.2" ry="4.8" fill="${PAL.cream}"/>` +
      legL +
      legR +
      `<g transform="translate(4,-4)">${capuHeadRight('3.0s')}</g>` +
      capuStatusBadge(15, -16, alert, celebratory),
    ' keyTimes="0; 0.5; 1" keySplines="0.42 0 0.58 1; 0.42 0 0.58 1" calcMode="spline"',
  )

  // Secondary gentle background vine for jungle depth
  const backVine = pivotRotate(
    Math.round(width * 0.28),
    0,
    '10; -10; 10',
    '3.8s',
    `<path d="M 0 0 Q -2 14, 1 28" fill="none" stroke="${PAL.leafDark}" stroke-width="1.8" opacity="0.45" stroke-linecap="round"/>` +
      `<ellipse cx="3" cy="14" rx="4" ry="1.8" fill="${PAL.leafMid}" opacity="0.45" transform="rotate(25 3 14)"/>`,
    ' keyTimes="0; 0.5; 1" keySplines="0.42 0 0.58 1; 0.42 0 0.58 1" calcMode="spline"',
  )

  return (
    backVine +
    pivotRotate(
      pivotX,
      0,
      '-36; 34; -36',
      swingDur,
      `<path d="M 0 0 Q 2 16, 0 32 T 1 48" fill="none" stroke="${PAL.leafMid}" stroke-width="2.8" stroke-linecap="round"/>` +
        `<ellipse cx="-4.5" cy="11" rx="5" ry="2.2" fill="${PAL.leafLight}" transform="rotate(-32 -4.5 11)"/>` +
        `<ellipse cx="4.5" cy="20" rx="4.5" ry="2" fill="${PAL.leafDark}" transform="rotate(28 4.5 20)"/>` +
        `<ellipse cx="-3.5" cy="41" rx="4" ry="1.8" fill="${PAL.leafLight}" transform="rotate(-24 -3.5 41)"/>` +
        rider,
      ' keyTimes="0; 0.5; 1" keySplines="0.42 0 0.58 1; 0.42 0 0.58 1" calcMode="spline"',
    )
  )
}

/**
 * Spot 2: Playful branch-hopper leaping in energetic parabolic arcs across 3 perches!
 */
function branchHopScene(
  width: number,
  yBranch: number,
  alert: boolean,
  celebratory: boolean,
): string {
  const hopDur = alert ? '7.5s' : '11s'
  const xA = Math.round(width * 0.16)
  const xB = Math.round(width * 0.5)
  const xC = Math.round(width * 0.84)
  const midAB = Math.round((xA + xB) / 2)
  const midBC = Math.round((xB + xC) / 2)
  const yArc = yBranch - 20

  // Parabolic hops: A -> arc -> B (pause) -> arc -> C (pause & turn) -> arc -> B -> arc -> A
  const values = [
    `${xA},${yBranch - 2}`,
    `${xA},${yBranch}`, // crouch
    `${midAB},${yArc}`, // leap peak
    `${xB},${yBranch - 3}`, // land B
    `${xB},${yBranch - 1}`, // crouch B
    `${midBC},${yArc - 2}`, // leap peak
    `${xC},${yBranch - 3}`, // land C
    `${xC},${yBranch - 3}`, // pause & turn
    `${midBC},${yArc - 2}`, // return peak
    `${xB},${yBranch - 3}`, // land B
    `${midAB},${yArc}`, // return peak
    `${xA},${yBranch - 2}`, // back at A
  ].join('; ')

  const keyTimes = '0; 0.06; 0.17; 0.27; 0.34; 0.44; 0.53; 0.58; 0.69; 0.79; 0.90; 1'
  const stepDur = alert ? '0.45s' : '0.68s'

  const leapingCapu = (
    `<g>` +
    // Dynamic leap body pitch (tilts up on takeoff, levels out on landing)
    `<animateTransform attributeName="transform" type="rotate" values="0; 10; -16; 4; 10; -16; 0; 0; -16; 4; -16; 0" keyTimes="${keyTimes}" dur="${hopDur}" repeatCount="indefinite"/>` +
    creepingCapuSprite(stepDur, alert, celebratory) +
    `</g>`
  )

  return (
    `<g>` +
    `<animateTransform attributeName="transform" type="translate" values="${values}" keyTimes="${keyTimes}" dur="${hopDur}" repeatCount="indefinite"/>` +
    // Facing right (0..56%)
    `<g>` +
    `<animate attributeName="visibility" values="visible;hidden" keyTimes="0;0.56" calcMode="discrete" dur="${hopDur}" repeatCount="indefinite"/>` +
    leapingCapu +
    `</g>` +
    // Facing left (56..100%)
    `<g transform="scale(-1,1)">` +
    `<animate attributeName="visibility" values="hidden;visible" keyTimes="0;0.56" calcMode="discrete" dur="${hopDur}" repeatCount="indefinite"/>` +
    leapingCapu +
    `</g>` +
    `</g>`
  )
}

/**
 * Spot 3: Capu hanging upside-down by its prehensile tail from an upper canopy bough,
 * swinging gently and waving at the developer's metrics below!
 */
function tailHangScene(width: number, alert: boolean, celebratory: boolean): string {
  const xAnchor = Math.round(width * 0.7)
  const swingDur = alert ? '1.9s' : '2.8s'

  const armL = pivotRotate(
    -5.5,
    27,
    '22; -28; 22',
    '1.3s',
    `<path d="M -2 0 C -2.2 4, -1.5 8.5, 0 11 C 1.8 11, 2.2 8.5, 2 4 L 2 0 Z" fill="${PAL.fur}"/>`,
  )
  const armR = pivotRotate(
    5.5,
    27,
    '-26; 24; -26',
    '1.3s',
    `<path d="M -2 0 C -2.2 4, -1.5 8.5, 0 11 C 1.8 11, 2.2 8.5, 2 4 L 2 0 Z" fill="${PAL.furBack}"/>`,
  )
  const head = pivotRotate(
    0,
    34,
    '-8; 8; -8',
    '2.2s',
    `<circle cx="-6.4" cy="0" r="2.4" fill="${PAL.cream}"/>` +
      `<circle cx="6.4" cy="0" r="2.4" fill="${PAL.cream}"/>` +
      `<ellipse cx="0" cy="0.5" rx="6.6" ry="6.0" fill="${PAL.cream}"/>` +
      // Dark crown cap is at the bottom since Capu is upside-down!
      `<path d="M -4.8 4.8 Q 0 7.6, 4.8 4.8 Q 0 3.0, -4.8 4.8 Z" fill="${PAL.cap}"/>` +
      `<ellipse cx="0" cy="0.2" rx="4.8" ry="3.8" fill="${PAL.face}"/>` +
      `<ellipse cx="-2.1" cy="0.4" rx="1.25" ry="1.35" fill="${PAL.eye}">` +
      `<animate attributeName="ry" values="1.35;1.35;0.14;1.35;1.35" keyTimes="0;0.84;0.89;0.94;1" dur="3.3s" repeatCount="indefinite"/>` +
      `</ellipse>` +
      `<ellipse cx="2.1" cy="0.4" rx="1.25" ry="1.35" fill="${PAL.eye}">` +
      `<animate attributeName="ry" values="1.35;1.35;0.14;1.35;1.35" keyTimes="0;0.84;0.89;0.94;1" dur="3.3s" repeatCount="indefinite"/>` +
      `</ellipse>` +
      `<circle cx="-1.75" cy="0" r="0.42" fill="#ffffff"/>` +
      `<circle cx="2.45" cy="0" r="0.42" fill="#ffffff"/>` +
      `<path d="M -1.8 -1.8 Q 0 -2.8, 1.8 -1.8" fill="none" stroke="${PAL.nose}" stroke-width="0.9" stroke-linecap="round"/>`,
  )

  return (
    // Overhead canopy bough
    `<path d="M ${xAnchor - 72} 2 Q ${xAnchor} 9, ${xAnchor + 72} 2" fill="none" stroke="${PAL.barkDark}" stroke-width="4.4" stroke-linecap="round"/>` +
    `<path d="M ${xAnchor - 72} 1 Q ${xAnchor} 8, ${xAnchor + 72} 1" fill="none" stroke="${PAL.barkHi}" stroke-width="1.2" opacity="0.7" stroke-linecap="round"/>` +
    `<ellipse cx="${xAnchor - 52}" cy="5" rx="8" ry="3.2" fill="${PAL.leafMid}" transform="rotate(-14 ${xAnchor - 52} 5)"/>` +
    `<ellipse cx="${xAnchor + 52}" cy="4" rx="8" ry="3.2" fill="${PAL.leafDark}" transform="rotate(16 ${xAnchor + 52} 4)"/>` +
    // Upside-down swinging monkey
    pivotRotate(
      xAnchor,
      6,
      '-20; 20; -20',
      swingDur,
      // Tail coiled firmly around the overhead bough
      `<path d="M -3.2 -1 C -3.2 -5.5, 3.2 -5.5, 3.2 -1 C 3.2 5, 0 11, 0 16" fill="none" stroke="${PAL.fur}" stroke-width="3.4" stroke-linecap="round"/>` +
        // Upside-down torso + cream chest
        `<ellipse cx="0" cy="21.5" rx="7" ry="8" fill="${PAL.fur}"/>` +
        `<ellipse cx="0" cy="24" rx="4.5" ry="4.8" fill="${PAL.cream}"/>` +
        // Tucked hind legs
        `<path d="M -6.5 14 C -10.5 14, -11 19, -7 21 Z" fill="${PAL.furBack}"/>` +
        `<path d="M 6.5 14 C 10.5 14, 11 19, 7 21 Z" fill="${PAL.fur}"/>` +
        armL +
        armR +
        head +
        capuStatusBadge(14, 24, alert, celebratory),
      ' keyTimes="0; 0.5; 1" keySplines="0.42 0 0.58 1; 0.42 0 0.58 1" calcMode="spline"',
    )
  )
}

/**
 * Sleeping Capu curled up peacefully on a mossy branch spot with gentle breathing & floating zZ.
 */
function sleepingCapuScene(xPos: number, branchY: number): string {
  const drapedTail = pivotRotate(
    -11,
    -1,
    '-7; 8; -7',
    '3.4s',
    `<path d="M 0 0 C -5 6, -2 13, 4 12" fill="none" stroke="${PAL.fur}" stroke-width="3.2" stroke-linecap="round"/>`,
  )

  return (
    `<g transform="translate(${xPos},${branchY})">` +
    drapedTail +
    // Gentle breathing rise/fall
    `<g>` +
    `<animateTransform attributeName="transform" type="scale" values="1 1; 1.03 0.96; 1 1" dur="2.8s" repeatCount="indefinite"/>` +
    `<ellipse cx="-2" cy="-6.5" rx="13" ry="6.2" fill="${PAL.fur}"/>` +
    `<path d="M -11 -9.5 C -5 -12, 2 -11.5, 6 -9.0" fill="none" stroke="${PAL.furHi}" stroke-width="1.8" stroke-linecap="round" opacity="0.6"/>` +
    // Tucked cream head resting on paws
    `<ellipse cx="10.5" cy="-9.5" rx="6.6" ry="5.8" fill="${PAL.cream}"/>` +
    `<path d="M 5.6 -13.6 Q 10.5 -16.4, 15.2 -13.2 Q 10.8 -11.4, 5.6 -13.6 Z" fill="${PAL.cap}"/>` +
    `<ellipse cx="12.2" cy="-8.4" rx="4.2" ry="3.6" fill="${PAL.face}"/>` +
    // Peaceful closed eye curve
    `<path d="M 10.6 -8.6 Q 12.4 -7.2, 14.2 -8.6" fill="none" stroke="${PAL.eye}" stroke-width="1.2" stroke-linecap="round"/>` +
    // Folded front paws under chin
    `<rect x="5" y="-4" width="10.5" height="3.2" rx="1.6" fill="${PAL.fur}"/>` +
    `</g>` +
    // Floating zZ sleep bubbles
    `<text x="19" y="-17" fill="#87867f" font-family="ui-monospace,monospace" font-size="8.5" font-weight="700">z` +
    `<animate attributeName="y" values="-16;-26;-16" dur="2.6s" repeatCount="indefinite"/>` +
    `<animate attributeName="opacity" values="0.18;0.95;0.18" dur="2.6s" repeatCount="indefinite"/>` +
    `</text>` +
    `<text x="25" y="-23" fill="#87867f" font-family="ui-monospace,monospace" font-size="10.5" font-weight="700">Z` +
    `<animate attributeName="y" values="-21;-34;-21" dur="2.6s" begin="0.55s" repeatCount="indefinite"/>` +
    `<animate attributeName="opacity" values="0.14;0.9;0.14" dur="2.6s" begin="0.55s" repeatCount="indefinite"/>` +
    `</text>` +
    `</g>`
  )
}

/**
 * Render Capu's living jungle top rail (720x64, transparent background) directly above the AbovePrompt panel.
 * Every state has smooth continuous SMIL motion; Refresh cycles through 4 distinct behaviors:
 *   0: Realistic tree-creeping patrol (articulated 2-segment limbs creeping full width left <-> right)
 *   1: Jungle vine pendulum swing
 *   2: Playful branch-hopping canopy leaps across 3 perches
 *   3: Upside-down prehensile tail hang spying on metrics
 */
export function buildCapuRailSvg(
  spotIndex: number,
  _prevSpotIndex: number,
  _tick: number,
  isOff: boolean,
  width = 720,
  opts?: CapuMoodOpts,
): string {
  const safeW = Number.isFinite(width) && width >= 260 ? Math.round(width) : 720
  const height = 64
  const yBranch = height - 10
  const alert = Boolean(opts?.alert)
  const celebratory = Boolean(opts?.celebratory)
  const curIdx = normalizeCapuSpot(spotIndex)
  const spot = CAPU_SPOTS[curIdx] ?? CAPU_SPOTS[0]!
  const behavior: CapuBehavior = isOff ? 'sleep' : spot.behavior

  const backdrop = jungleBackdrop(safeW, height, (alert || celebratory) && !isOff, celebratory && !isOff)

  let actor = ''
  if (behavior === 'sleep') {
    actor = sleepingCapuScene(Math.round(safeW * 0.26), yBranch)
  } else if (behavior === 'vine_swing') {
    actor = vineSwingScene(safeW, alert, celebratory)
  } else if (behavior === 'branch_hop') {
    actor = branchHopScene(safeW, yBranch, alert, celebratory)
  } else if (behavior === 'tail_hang') {
    actor = tailHangScene(safeW, alert, celebratory)
  } else {
    actor = canopyCreepScene(safeW, yBranch, alert, celebratory)
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${height}" viewBox="0 0 ${safeW} ${height}">` +
    backdrop +
    actor +
    `</svg>`
  )
}
