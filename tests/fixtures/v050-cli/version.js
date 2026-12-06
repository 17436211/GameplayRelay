export const CLI_VERSION = '0.5.0';
export const PROJECTION_MIN_CLI_VERSION = '0.5.0';
export const PROJECTION_VERSION = 'memory-0.5.0';
export const PRE_STATUS_PROJECTION = 'memory-0.4.1';
export const READABLE_PROJECTIONS = ['memory-0.2.0', 'memory-0.2.1', 'memory-0.3.0', 'memory-0.3.1', 'memory-0.4.0', PRE_STATUS_PROJECTION, PROJECTION_VERSION];
export const supportsContinuityCommands = (projection) => projection === PRE_STATUS_PROJECTION || projection === PROJECTION_VERSION;
export function compareVersions(a, b) {
    const left = a.split('.').map(Number);
    const right = b.split('.').map(Number);
    for (let i = 0; i < 3; i++)
        if (left[i] !== right[i])
            return left[i] - right[i];
    return 0;
}
//# sourceMappingURL=version.js.map