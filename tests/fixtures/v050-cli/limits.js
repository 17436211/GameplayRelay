/** Separate wire requests, canonical cumulative events and on-disk envelopes. */
export const REQUEST_BYTES = 8 * 1024 * 1024;
export const STREAM_BYTES = 32 * 1024 * 1024;
export const FILE_BYTES = STREAM_BYTES + 64 * 1024;
export const FULL_REQUEST_BYTES = FILE_BYTES;
//# sourceMappingURL=limits.js.map