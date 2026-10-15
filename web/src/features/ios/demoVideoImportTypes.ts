export type IosDemoImportPhase = 'reserved' | 'transferring' | 'verified' | 'releasing' | 'completed' | 'recovery_required' | 'recovery_releasing' | 'recovered'

export interface IosDemoVideoImportCatalog {
  enabled: boolean
  reason?: string
  maxBytes: number
  targets: Array<{ deviceId: string }>
  videos: Array<{ id: string; name: string; byteLength: number }>
}

export interface IosDemoVideoImportRecord {
  id: string
  requestId: string
  deviceId: string
  artifactId: string
  originalName: string
  remotePath: string
  byteLength: number
  sha256: string
  phase: IosDemoImportPhase
  createdAt: string
  updatedAt: string
  deadlineAt: string
  completedAt?: string
  failureCode?: string
  reservationHeld: boolean
  recoveryRequired: boolean
  fileVerified: boolean
  events: Array<{ sequence: number; phase: IosDemoImportPhase; createdAt: string; failureCode?: string }>
}

export interface CreateIosDemoVideoImport {
  requestId: string
  deviceId: string
  videoArtifactId: string
}
