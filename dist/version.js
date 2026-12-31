export const CLI_VERSION = '1.0.0';
export const PROJECTION_MIN_CLI_VERSION = '1.0.0';
export const PROJECTION_VERSION = 'memory-1.0.0';
export const PRE_INCREMENTAL_PROJECTION = 'memory-0.6.0';
export const PRE_SQLITE_PROJECTION = 'memory-0.5.0';
export const PRE_STATUS_PROJECTION = 'memory-0.4.1';
export const SQLITE_CURRENT_SENTINEL = 'sqlite:memory-0.6.0';
export const READABLE_PROJECTIONS = [
    'memory-0.2.0',
    'memory-0.2.1',
    'memory-0.3.0',
    'memory-0.3.1',
    'memory-0.4.0',
    PRE_STATUS_PROJECTION,
    PRE_SQLITE_PROJECTION,
    PRE_INCREMENTAL_PROJECTION,
    PROJECTION_VERSION,
];
export const supportsContinuityCommands = (projection) => projection === PRE_STATUS_PROJECTION ||
    projection === PRE_SQLITE_PROJECTION ||
    projection === PRE_INCREMENTAL_PROJECTION ||
    projection === PROJECTION_VERSION;
export const supportsCrStatuses = (projection) => projection === PRE_INCREMENTAL_PROJECTION ||
    projection === PRE_SQLITE_PROJECTION ||
    projection === PROJECTION_VERSION;
export function compareVersions(a, b) {
    const left = a.split('.').map(Number);
    const right = b.split('.').map(Number);
    for (let i = 0; i < 3; i++)
        if (left[i] !== right[i])
            return left[i] - right[i];
    return 0;
}
//# sourceMappingURL=version.js.map