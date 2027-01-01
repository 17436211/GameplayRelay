import { hash } from 'node:crypto';
import { canonical } from "./data.js";
import { validateCodeReferences } from "./continuity.js";
import { RelayError } from "./model.js";
import { FILE_BYTES, REQUEST_BYTES } from "./limits.js";
// Each revision has an independent root. Resolving or discarding a revision
// never requires replaying a chain of changes to other discovery snapshots.
const LAYOUT = 'discovery-v1';
const BUCKETS = 16;
const BATCH_SIZE = 128;
const CHECKSUM = /^[0-9a-f]{64}$/;
const MAX_ROWS = 200_000;
const MAX_TOTAL_ROW_BYTES = 256 * 1024 * 1024;
const kinds = new Set(['requirement', 'state', 'question', 'decision', 'code_pointer', 'scoped_decision', 'knowledge', 'task']);
function corrupt(reason) {
    throw new RelayError('CORRUPT_STORE', 'Invalid discovery ' + reason + '.');
}
function capacity() {
    throw new RelayError('CONTINUITY_CAPACITY', 'Discovery object or reconstruction budget exceeded.');
}
const checksum = (raw) => hash('sha256', raw, 'hex');
const bucketOf = (id) => parseInt(checksum(canonical(id))[0], 16);
const validKey = (x) => typeof x === 'string' && CHECKSUM.test(x);
const isObject = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const text = (x) => typeof x === 'string' && x.length > 0;
const positive = (x) => typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
function parse(raw) {
    try {
        return JSON.parse(raw);
    }
    catch {
        return corrupt('JSON');
    }
}
function checked(key, raw, limit = REQUEST_BYTES) {
    if (typeof raw !== 'string' || Buffer.byteLength(raw) > limit || checksum(raw) !== key)
        corrupt('object or checksum');
    return raw;
}
// SQL batches have no result order. Restore the digest list's order and reject
// missing, duplicate or unexpected rows even when a batch is partly readable.
function loadMany(keys, read, accept) {
    if (!read.batch) {
        keys.forEach((key, i) => accept(checked(key, read(key)), i));
        return;
    }
    for (let offset = 0; offset < keys.length; offset += BATCH_SIZE) {
        const chunk = keys.slice(offset, offset + BATCH_SIZE);
        const pending = new Map(chunk.map((key, i) => [key, offset + i]));
        read.batch(chunk, (key, raw) => {
            const index = pending.get(key);
            if (index === undefined)
                corrupt('unexpected object');
            pending.delete(key);
            accept(checked(key, raw), index);
        });
        if (pending.size)
            corrupt('missing object');
    }
}
// Validate the fields dereferenced by query, recovery and scope checks. Do
// not interpret search text or baseline contents as additional graph edges.
function checkRow(x, prior) {
    if (!isObject(x) || !text(x.id) || !positive(x.version) || !text(x.kind) || !kinds.has(x.kind) ||
        !text(x.lifecycle) || typeof x.summary !== 'string' || typeof x.search_text !== 'string' ||
        !isObject(x.source_ref) || !text(x.source_ref.uri) || !text(x.source_ref.anchor) ||
        !Array.isArray(x.terms) || !x.terms.every(t => typeof t === 'string') ||
        !Array.isArray(x.scopes) || !x.scopes.every(s => isObject(s) && text(s.feature_id) && (s.module_id === null || text(s.module_id))) ||
        !Array.isArray(x.requirement_refs) || !x.requirement_refs.every(r => isObject(r) && text(r.key) && text(r.version_id)) ||
        !Array.isArray(x.code_refs) ||
        !Array.isArray(x.refs) || !x.refs.every(r => isObject(r) && text(r.id) && positive(r.version)) ||
        (x.replaced_by !== undefined && !text(x.replaced_by)) ||
        (x.status !== undefined && typeof x.status !== 'string') ||
        (x.version_changed !== undefined && typeof x.version_changed !== 'boolean'))
        corrupt('row');
    if (prior !== undefined && prior.localeCompare(x.id, 'en') >= 0)
        corrupt('row ordering or duplicate ID');
    // Recovery can check files directly from discovery. Reuse the canonical
    // path and baseline rules, leaving event-time checks to stream validation.
    if (x.code_refs.length) {
        try {
            validateCodeReferences(x.code_refs, Number.MAX_SAFE_INTEGER);
        }
        catch {
            corrupt('code references');
        }
    }
}
function readRoot(key, read, expectedProjectId) {
    if (!validKey(key))
        corrupt('digest');
    return decodeRoot(checked(key, read(key), FILE_BYTES), expectedProjectId);
}
function decodeRoot(raw, expectedProjectId) {
    const x = parse(raw);
    if (!isObject(x) || x.schema_version !== '0.1' || !text(x.project_id))
        corrupt('root');
    if (expectedProjectId !== undefined && x.project_id !== expectedProjectId)
        corrupt('project identity');
    if (x.layout === undefined) {
        // Legacy single-blob snapshots remain read-only and have no child objects.
        if (Object.keys(x).length !== 3 || !Array.isArray(x.rows) || x.rows.length > MAX_ROWS)
            corrupt('legacy root');
        let prior;
        for (const row of x.rows) {
            checkRow(row, prior);
            prior = row.id;
        }
        return x;
    }
    if (x.layout !== LAYOUT || Object.keys(x).length !== 5 || typeof x.count !== 'number' ||
        !Number.isSafeInteger(x.count) || x.count < 0 || x.count > MAX_ROWS ||
        !Array.isArray(x.buckets) || x.buckets.length !== BUCKETS || !x.buckets.every(validKey))
        corrupt('root layout');
    return x;
}
// A maintenance walk reads only the root and up to 16 distinct lists. Empty
// buckets share a list object and must be counted once per revision.
function walk(root, read) {
    const children = new Set(root.buckets);
    const keys = [...children];
    const lists = new Map();
    loadMany(keys, read, (json, i) => {
        const list = parse(json);
        if (!Array.isArray(list) || list.length > root.count || !list.every(validKey))
            corrupt('bucket');
        lists.set(keys[i], list);
    });
    const groups = root.buckets.map(key => lists.get(key));
    let count = 0;
    for (const list of groups) {
        count += list.length;
        if (count > root.count)
            corrupt('row count');
        for (const rowKey of list) {
            if (children.has(rowKey))
                corrupt('duplicate row digest');
            children.add(rowKey);
        }
    }
    if (count !== root.count)
        corrupt('row count');
    return { children, groups };
}
export function discoveryChildren(rootChecksum, read, expectedProjectId) {
    const root = readRoot(rootChecksum, read, expectedProjectId);
    return 'layout' in root ? walk(root, read).children : new Set();
}
// Reuse additionally requires proof that all referenced leaf payloads still
// exist and hash correctly. Writers need no second parsed copy of the index.
function loadRows(groups, read, rows) {
    let total = 0;
    loadMany(groups.flat(), read, (raw, i) => {
        total += Buffer.byteLength(raw);
        if (total > MAX_TOTAL_ROW_BYTES)
            corrupt('reconstruction size');
        if (rows)
            rows[i] = parse(raw);
    });
}
export function readDiscovery(rootChecksum, read, expectedProjectId) {
    const root = readRoot(rootChecksum, read, expectedProjectId);
    if (!('layout' in root))
        return root;
    const { groups } = walk(root, read);
    const rows = [];
    loadRows(groups, read, rows);
    let index = 0;
    for (const [bucket, list] of groups.entries()) {
        let prior;
        for (let i = 0; i < list.length; i++) {
            const row = rows[index++];
            checkRow(row, prior);
            if (bucketOf(row.id) !== bucket)
                corrupt('bucket routing');
            prior = row.id;
        }
    }
    rows.sort((a, b) => a.id.localeCompare(b.id, 'en'));
    return { schema_version: root.schema_version, project_id: root.project_id, rows };
}
// A successful INSERT proves the key was absent at the start of publication.
// A retained edge to it is corruption even when the candidate root is new.
// Read only routing metadata for the slots of newly inserted rows. A missing
// root or routing list cannot prove absence, so fail closed. Never read old
// leaf bodies or rebuild a historical stream to perform this check.
export function checkRetainedDiscovery(roots, inserted, rowBuckets, read, projectId) {
    const checkedLists = new Set(), seenRoots = new Set();
    const pending = [];
    // Only a per-transaction optimization. Eviction costs a recheck, never
    // a missed edge. The two sets do not grow with the entire revision log.
    function remember(seen, key) {
        if (seen.size >= 4096)
            seen.clear();
        seen.add(key);
    }
    function checkBatch() {
        const lists = new Set();
        loadMany(pending, read, raw => {
            const root = decodeRoot(raw, projectId);
            if (!('layout' in root))
                corrupt('retained root layout');
            for (const key of root.buckets) {
                if (inserted.has(key))
                    corrupt('missing retained bucket');
            }
            for (const slot of rowBuckets) {
                const key = root.buckets[slot];
                if (!checkedLists.has(key))
                    lists.add(key);
            }
        });
        pending.length = 0;
        const keys = [...lists];
        loadMany(keys, read, (raw, index) => {
            const list = parse(raw);
            if (!Array.isArray(list) || list.length > MAX_ROWS)
                corrupt('retained bucket');
            for (const key of list) {
                if (!validKey(key) || inserted.has(key))
                    corrupt('missing retained row or invalid digest');
            }
            remember(checkedLists, keys[index]);
        });
    }
    for (const root of roots) {
        if (!validKey(root) || inserted.has(root))
            corrupt('missing retained root');
        if (seenRoots.has(root))
            continue;
        remember(seenRoots, root);
        pending.push(root);
        if (pending.length === BATCH_SIZE)
            checkBatch();
    }
    if (pending.length)
        checkBatch();
}
export function encodeDiscovery(index, put, previous) {
    if (index.schema_version !== '0.1' || !text(index.project_id) || !Array.isArray(index.rows))
        corrupt('index');
    if (index.rows.length > MAX_ROWS)
        capacity();
    let existing = new Set();
    if (previous) {
        const parent = readRoot(previous.root, previous.read, index.project_id);
        if ('layout' in parent) {
            const { groups, children } = walk(parent, previous.read);
            loadRows(groups, previous.read);
            existing = children;
        }
        existing.add(previous.root);
    }
    const groups = Array.from({ length: BUCKETS }, () => []);
    let total = 0;
    const save = (value, rowBucket) => {
        const raw = canonical(value);
        const size = Buffer.byteLength(raw);
        if (rowBucket !== undefined)
            total += size;
        if (size > REQUEST_BYTES || total > MAX_TOTAL_ROW_BYTES)
            capacity();
        const key = checksum(raw);
        if (!existing.has(key)) {
            put(key, raw, rowBucket);
            existing.add(key);
        }
        return key;
    };
    let prior;
    for (const row of index.rows) {
        checkRow(row, prior);
        const bucket = bucketOf(row.id);
        groups[bucket].push(save(row, bucket));
        prior = row.id;
    }
    const root = { layout: LAYOUT, schema_version: index.schema_version, project_id: index.project_id,
        count: index.rows.length, buckets: groups.map(group => save(group)) };
    return save(root);
}
//# sourceMappingURL=discovery-storage.js.map