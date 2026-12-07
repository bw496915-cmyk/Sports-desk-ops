/**
 * @file lib/deployment_lab/thresholds.ts
 * @description Deployment-lab decision, recovery, lease, and probe-proof timing/size thresholds.
 */

export const DEPLOYMENT_LAB_THRESHOLDS = {
  recoveryMinSpacingMs: 30000,
  flapWindowMs: 900000,
  flapLimit: 3,
  clockSkewToleranceMs: 30000,
  edgeCacheMaxAgeSeconds: 60,
  liveWatermarkMaxAgeMs: 1800000,
  leaseTtlMs: 120000,
  auditManifestMaxGenerations: 8,
  telegramAlertTimeoutMs: 5000,
  r2SmokeTimeoutMs: 15000,
  probeNonceTtlMs: 30000,
  probeNonceCacheMaxEntries: 4096,
  probeMaxClockSkewMs: 2000,
  probeWatermarkMaxAgeMs: 1800000,
  probePagesMaxAgeMs: 7776000000,
  probeProofTimeoutMs: 5000,
  probeProofMaxBodyBytes: 4096,
} as const;
