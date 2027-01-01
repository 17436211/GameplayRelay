import { hash as digest } from 'node:crypto';
import { canonical, orderedJSON } from "./data.js";
import { FILE_BYTES } from "./limits.js";
import { RelayError } from "./model.js";
const versionFields = ['at', 'event_id', 'lifecycle', 'record', 'source_ref', 'type'];
const recordFields = ['data', 'id', 'kind', 'lifecycle', 'updated_at', 'version'];
function exact(value, keys) {
    return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}
function expectedLeaf(v) {
    const r = v.record;
    // These two wrappers are constructed by Continuity.recordHistory and
    // Continuity.handle. Emit their full key sets in canonical order, using
    // the general encoder for any older or extended shape or unordered input.
    if (v.type !== 'knowledge' || v.lifecycle !== 'active' || r?.kind !== 'knowledge' ||
        !exact(v, versionFields) || !exact(r, recordFields) || !orderedJSON(r.data) || !orderedJSON(v.source_ref))
        return canonical([v]);
    return JSON.stringify([{
            at: v.at, event_id: v.event_id, lifecycle: v.lifecycle,
            record: { data: r.data, id: r.id, kind: r.kind, lifecycle: r.lifecycle, updated_at: r.updated_at, version: r.version },
            source_ref: v.source_ref, type: v.type
        }]);
}
// Called inside the publication transaction for a single knowledge update.
// The parent map was validated and the compiler supplied the entire history.
// Match by explicit version ordinal, never by SQLite result order or cache.
export function verifyKnowledgePrefix(db, refs, versions) {
    function corrupt() {
        throw new RelayError('CORRUPT_STORE', 'Knowledge history prefix differs from the committed events.');
    }
    if (refs.length < 2 || refs.length + 1 !== versions.length)
        corrupt();
    const limit = 128;
    let query;
    let count = 0, bytes = 0;
    for (let from = 0; from < refs.length; from += limit) {
        const batch = refs.slice(from, from + limit);
        if (!query || batch.length < limit) {
            const slots = batch.map((_, i) => `(${i},?)`).join(',');
            query = db.prepare(`WITH wanted(pos,digest) AS (VALUES ${slots})
        SELECT pos,payload_json FROM wanted CROSS JOIN blobs WHERE checksum=wanted.digest`);
            query.setReturnArrays(true);
        }
        for (const row of query.iterate(...batch)) {
            const pos = row[0], raw = row[1];
            if (typeof pos !== 'number' || typeof raw !== 'string')
                corrupt();
            // Join adjacent singleton arrays by replacing "][" with a comma.
            bytes += Buffer.byteLength(raw) - (count++ ? 1 : 0);
            if (bytes > FILE_BYTES || digest('sha256', raw, 'hex') !== batch[pos] ||
                raw !== expectedLeaf(versions[from + pos]))
                corrupt();
        }
    }
    // Each VALUES row can match at most one blob via its primary key.
    if (count !== refs.length)
        corrupt();
    return bytes;
}
//# sourceMappingURL=history-prefix.js.map