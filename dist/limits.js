/** Separate wire requests, canonical cumulative events and on-disk envelopes. */
export const REQUEST_BYTES = 8 * 1024 * 1024;
export const LEGACY_STREAM_BYTES = 32 * 1024 * 1024;
export const STREAM_BYTES = 128 * 1024 * 1024;
export const FILE_BYTES = STREAM_BYTES + 64 * 1024;
export const FULL_REQUEST_BYTES = LEGACY_STREAM_BYTES + 64 * 1024;
export const MAX_PREPARE_CHANGES = 100;
//# sourceMappingURL=limits.js.map