// Exchange limits, a leaf module so ports/artifacts.ts and exchange/dirs.ts share them without importing each other.

/**
 * The largest file delivered (D10): at least runners/run.ts's REPORT_CAP_BYTES (64 MiB), so a test report the
 * runner kept always fits. A literal rather than an import, so exchange does not depend on the runners.
 */
export const EXCHANGE_MAX_BYTES = 64 * 1024 * 1024;
