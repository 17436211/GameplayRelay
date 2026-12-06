import { createHash } from 'node:crypto';
import { RelayError } from "./model.js";
export function canonical(value) {
    if (Array.isArray(value))
        return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object')
        return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
    const json = JSON.stringify(value);
    if (json === undefined)
        throw new RelayError('INVALID_DATA', 'Undefined data cannot be persisted.');
    return json;
}
export const hash = (value) => createHash('sha256').update(canonical(value)).digest('hex');
//# sourceMappingURL=data.js.map