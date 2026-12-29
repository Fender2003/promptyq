export type BandMode = 'off' | 'on'

export type MascotId = 'capu' | 'nalu' | 'kiko'

export type HabitScore = {
  label: string
  shortLabel: string
  score: number | null
}

export type BandCol = {
  key: string
  label: string
  value: string
  sub: string
  tone?: 'warning' | 'success' | 'error'
}

export type PromptyQMastery = {
  assistedPct: number | null
  soloPct: number | null
  survival14dPct: number | null
}

export type PromptyQBandState = {
  mode: BandMode
  details: boolean
  projectId: string
  projectName: string
  projectPath: string
  enabled: boolean
  hasData: boolean
  overallScore: number | null
  efficiencyScore: number | null
  kvCacheHitPct: number | null
  wastePct: number | null
  threadStatus: string
  contextPct: number | null
  turnsToGreen: number | null
  nextFocus: string
  domainGaps: number
  habits: HabitScore[]
  mastery: PromptyQMastery
  updatedAt: number
  capuSpot: number
  capuPrevSpot: number
  capuTick: number
  capuVisible: boolean
  mascot: MascotId
}

declare module 'claude-code' {
  interface PluginState {
    promptyq: { band: PromptyQBandState }
  }
}
