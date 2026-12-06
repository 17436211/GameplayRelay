import { createHash } from 'node:crypto';
import { RelayError } from "./model.js";
export function canonical(value) {
    if (typeof value === 'string')
        return JSON.stringify(value);
    if (typeof value === 'number')
        return Number.isFinite(value) ? JSON.stringify(value) : 'null';
    if (typeof value === 'boolean')
        return value ? 'true' : 'false';
    if (value === null)
        return 'null';
    if (Array.isArray(value)) {
        const len = value.length;
        if (len === 0)
            return '[]';
        let out = '[' + canonical(value[0]);
        for (let i = 1; i < len; i++)
            out += ',' + canonical(value[i]);
        return out + ']';
    }
    if (typeof value === 'object') {
        if (typeof value.toJSON === 'function') {
            return canonical(value.toJSON());
        }
        const rec = value;
        const keys = Object.keys(rec).sort();
        const len = keys.length;
        if (len === 0)
            return '{}';
        let out = '{' + JSON.stringify(keys[0]) + ':' + canonical(rec[keys[0]]);
        for (let i = 1; i < len; i++) {
            const k = keys[i];
            out += ',' + JSON.stringify(k) + ':' + canonical(rec[k]);
        }
        return out + '}';
    }
    throw new RelayError('INVALID_DATA', 'Undefined data cannot be persisted.');
}
export const hash = (value) => createHash('sha256').update(canonical(value), 'utf8').digest('hex');
//# sourceMappingURL=data.js.map