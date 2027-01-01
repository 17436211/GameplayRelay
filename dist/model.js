export class RelayError extends Error {
    code;
    details;
    constructor(code, message, details) { super(message); this.name = 'RelayError'; this.code = code; this.details = details; }
}
// Construct the complete field correction only on the error path. Limit
// host-controlled names and counts; never include values from an input.
export function fieldMismatch(value, required, allowed, prefix = '') {
    const missing = required.filter(k => !Object.hasOwn(value, k));
    const extra = Object.keys(value).filter(k => !allowed.includes(k));
    const unknown = extra.slice(0, 16).map(k => k.slice(0, 96));
    return { missing, unknown, allowed, ...(extra.length > unknown.length ? { omitted_unknown: extra.length - unknown.length } : {}),
        field: prefix + (missing[0] ?? unknown[0] ?? '') };
}
export const moduleKey = (feature, module) => `${feature}/${module}`;
export const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
//# sourceMappingURL=model.js.map