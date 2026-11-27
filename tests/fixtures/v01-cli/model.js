export class RelayError extends Error {
    code;
    constructor(code, message) { super(message); this.name = 'RelayError'; this.code = code; }
}
export const moduleKey = (feature, module) => `${feature}/${module}`;
export const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
//# sourceMappingURL=model.js.map