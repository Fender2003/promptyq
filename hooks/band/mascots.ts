// Unified companion dispatcher for the PromptyQ AbovePrompt Band.
// Supports three full-biomechanics, zero-dependency SVG 1.1 SMIL companions:
//   - Capu : White-Headed Capuchin (Cebus imitator) — Arboreal canopy rail
//   - Nalu : Humpback Whale (Megaptera novaeangliae) — Sunlit ocean wave rail
//   - Kiko : Great Hornbill (Buceros bicornis) — Tropical fig-bough aviator rail

import type { MascotId } from './types'
import { buildCapuRailSvg, capuAltText, nextCapuSpot } from './capu'
import type { CapuMoodOpts } from './capu'
import { buildNaluRailSvg, naluAltText, nextNaluSpot } from './nalu'
import { buildKikoRailSvg, kikoAltText, nextKikoSpot } from './kiko'

export type { MascotId }

export const MASCOT_IDS: readonly MascotId[] = ['capu', 'nalu', 'kiko']

export const MASCOT_NAMES: Record<MascotId, string> = {
  capu: 'Capu',
  nalu: 'Nalu',
  kiko: 'Kiko',
}

export const MASCOT_SPECIES: Record<MascotId, string> = {
  capu: 'White-Headed Capuchin',
  nalu: 'Humpback Whale',
  kiko: 'Great Hornbill',
}

export function normalizeMascot(value: unknown, fallback: MascotId = 'capu'): MascotId {
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase()
    if (v === 'capu' || v === 'monkey' || v === 'capuchin') return 'capu'
    if (v === 'nalu' || v === 'whale' || v === 'humpback') return 'nalu'
    if (v === 'kiko' || v === 'hornbill' || v === 'bird') return 'kiko'
  }
  return fallback
}

export function nextMascot(current: MascotId): MascotId {
  const idx = MASCOT_IDS.indexOf(normalizeMascot(current))
  return MASCOT_IDS[(idx + 1) % MASCOT_IDS.length] ?? 'capu'
}

export function nextMascotSpot(mascot: MascotId, currentSpot: number): number {
  switch (normalizeMascot(mascot)) {
    case 'nalu':
      return nextNaluSpot(currentSpot)
    case 'kiko':
      return nextKikoSpot(currentSpot)
    default:
      return nextCapuSpot(currentSpot)
  }
}

export function mascotAltText(mascot: MascotId, spotIndex: number, isOff: boolean, tick = 0): string {
  switch (normalizeMascot(mascot)) {
    case 'nalu':
      return naluAltText(spotIndex, isOff, tick)
    case 'kiko':
      return kikoAltText(spotIndex, isOff, tick)
    default:
      return capuAltText(spotIndex, isOff, tick)
  }
}

export function buildMascotRailSvg(
  mascot: MascotId,
  spotIndex: number,
  prevSpotIndex: number,
  tick: number,
  isOff: boolean,
  width = 720,
  opts?: CapuMoodOpts,
): string {
  switch (normalizeMascot(mascot)) {
    case 'nalu':
      return buildNaluRailSvg(spotIndex, prevSpotIndex, tick, isOff, width, opts)
    case 'kiko':
      return buildKikoRailSvg(spotIndex, prevSpotIndex, tick, isOff, width, opts)
    default:
      return buildCapuRailSvg(spotIndex, prevSpotIndex, tick, isOff, width, opts)
  }
}
