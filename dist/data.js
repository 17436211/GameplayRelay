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
// Parsed event payloads normally retain canonical key order. Native JSON
// encoding matches canonical() for these trees only if every object iterates
// in sorted order and no child could be omitted or transformed by toJSON.
export function orderedJSON(value) {
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number')
        return true;
    if (typeof value !== 'object' || typeof value.toJSON === 'function')
        return false;
    if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++)
            if (!orderedJSON(value[i]))
                return false;
    }
    else {
        const keys = Object.keys(value);
        for (let i = 0; i < keys.length; i++) {
            if (i && keys[i - 1] > keys[i])
                return false;
            if (!orderedJSON(value[keys[i]]))
                return false;
        }
    }
    return true;
}
//# sourceMappingURL=data.js.map