import {createHash} from 'node:crypto';
import {RelayError} from './model.ts';
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
  const json=JSON.stringify(value); if(json===undefined)throw new RelayError('INVALID_DATA','Undefined data cannot be persisted.'); return json;
}
export const hash=(value:unknown)=>createHash('sha256').update(canonical(value)).digest('hex');
