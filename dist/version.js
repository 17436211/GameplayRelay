export const CLI_VERSION = '0.4.2';
export const PROJECTION_MIN_CLI_VERSION = '0.4.1';
export const PROJECTION_VERSION = 'memory-0.4.1';
export const READABLE_PROJECTIONS = ['memory-0.2.0', 'memory-0.2.1', 'memory-0.3.0', 'memory-0.3.1', 'memory-0.4.0', PROJECTION_VERSION];
export function compareVersions(a, b) {
    const left = a.split('.').map(Number);
    const right = b.split('.').map(Number);
    for (let i = 0; i < 3; i++)
        if (left[i] !== right[i])
            return left[i] - right[i];
    return 0;
}
//# sourceMappingURL=version.js.map