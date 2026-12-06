export class RelayError extends Error {
    code;
    details;
    constructor(code, message, details) { super(message); this.name = 'RelayError'; this.code = code; this.details = details; }
}
export const moduleKey = (feature, module) => `${feature}/${module}`;
export const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
//# sourceMappingURL=model.js.map