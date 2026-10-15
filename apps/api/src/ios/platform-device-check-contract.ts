/** Probe state is not a device execution authorization or a passed test. */
export interface IosTaskDeviceCheck {
  id: string
  taskId: string
  deviceId: string
  status: 'checking' | 'observed' | 'blocked' | 'cancelled'
  createdAt: string
  finishedAt?: string
  reservationHeld: boolean
  recoveryRequired: boolean
  failureCode?: string
  observation?: {
    status: 'observation_failed' | 'device_blocked' | 'app_missing' | 'prerequisites_observed'
    observedAt: string
    blockers: string[]
    appInstalled?: boolean
    device?: { identifier: string; name: string; model: string; osVersion: string; pairing: string; developerMode: string; transport: string; tunnel: string; ddiAvailable: boolean }
    app?: { version?: string; bundleVersion?: string }
  }
  unknownChecks: string[]
  executionEnabled: false
  installAuthorized: false
}
export interface CreateIosTaskDeviceCheck { requestId: string }
export const IOS_DEVICE_UNKNOWN_CHECKS = ['screen_lock', 'application_identity_and_protocol', 'developer_trust', 'afc_access', 'exclusive_ownership_and_idle'] as const
