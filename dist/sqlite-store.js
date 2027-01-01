import { checkRetainedDiscovery, encodeDiscovery, readDiscovery, discoveryChildren } from "./discovery-storage.js";
import { PROJECTION_VERSION, PRE_INCREMENTAL_PROJECTION, READABLE_PROJECTIONS } from "./version.js";
import { batch, maintenanceSchema, maintenanceState, resetMaintenance, upgradeMaintenanceSchema } from "./maintenance.js";
import { isUtf8 } from 'node:buffer';
import { DatabaseSync } from 'node:sqlite';
import { createHash, hash as digest } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonical, hash, orderedJSON } from "./data.js";
import { verifyKnowledgePrefix } from "./history-prefix.js";
import { compareProjections, isHistoryRef } from "./integrity.js";
import { FILE_BYTES } from "./limits.js";
import { RelayError, moduleKey } from "./model.js";
export const SQLITE_DB_FILE = 'memory.db';
export const DERIVED_INDEXES = ['questions', 'overview', 'discovery', 'continuity', 'cr_statuses'];
const REVISION = /^[a-f0-9]{64}$/;
const CHECKPOINT_INTERVAL = 64;
// Joining [a] and [b] replaces the adjacent brackets with one comma.
// Use the exact legacy array size for both writing and bounded reads.
function historyBytes(total, bytes) {
    return total ? total + bytes - 1 : bytes;
}
function fail(code, message, details) {
    throw new RelayError(code, message, details);
}
// node:sqlite exposes the extended SQLite code. Its low byte identifies
// contention even when another process also has an active rollback journal.
function sqliteFailure(error) {
    const e = error;
    if (e?.code !== 'ERR_SQLITE_ERROR' || typeof e.errcode !== 'number')
        return;
    const primary = e.errcode & 0xff;
    if (primary === 5 || primary === 6)
        fail('WRITE_LOCKED', 'SQLite is busy. Wait for the lock holder to finish.', {
            sqlite_code: primary === 5 ? 'SQLITE_BUSY' : 'SQLITE_LOCKED'
        });
    return primary;
}
function partiallyRetired(row) {
    return row.manifest_checksum === '' && (row.derived_map_json !== '{}' || row.modules_map_json !== '{}' ||
        row.records_map_checksum !== '' || row.history_map_checksum !== '');
}
export function encodeCanonical(value) {
    const json = canonical(value);
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > FILE_BYTES) {
        fail('STORAGE_TOO_LARGE', `Stored JSON exceeds ${FILE_BYTES} bytes including envelope and newline; CURRENT was not switched.`);
    }
    const checksum = createHash('sha256').update(json).digest('hex');
    return { json, checksum, bytes };
}
function blobLookup(size, columns) {
    const slots = Array(size).fill('(?)').join(',');
    return `WITH wanted(digest) AS (VALUES ${slots})
    SELECT ${columns} FROM wanted CROSS JOIN blobs WHERE checksum = wanted.digest`;
}
const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS store_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS blobs (
  checksum TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS revisions (
  revision TEXT PRIMARY KEY,
  parent_revision TEXT,
  chain_depth INTEGER NOT NULL,
  schema_version TEXT NOT NULL,
  projection_version TEXT,
  event_count INTEGER NOT NULL,
  stream_bytes INTEGER NOT NULL,
  delta_events_checksum TEXT NOT NULL,
  base_events_checksum TEXT,
  manifest_checksum TEXT NOT NULL,
  derived_map_json TEXT NOT NULL,
  modules_map_json TEXT NOT NULL,
  records_map_checksum TEXT NOT NULL,
  history_map_checksum TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS audit_log (
  token TEXT PRIMARY KEY,
  request_id TEXT,
  request_digest TEXT,
  revision TEXT NOT NULL,
  base_revision TEXT,
  committed INTEGER NOT NULL,
  recorded_at TEXT NOT NULL,
  authorization_json TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_audit_request_id ON audit_log(request_id);

CREATE TABLE IF NOT EXISTS backups (
  backup_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  before_revision TEXT NOT NULL,
  after_revision TEXT NOT NULL,
  checksum TEXT NOT NULL,
  payload_json TEXT NOT NULL
) STRICT;
`;
export class SqliteProjectStore {
    projectDir;
    projectId;
    checkSafePath;
    compileFn;
    constructor(projectDir, projectId, checkSafePath, compileFn) {
        this.projectDir = projectDir;
        this.projectId = projectId;
        this.checkSafePath = checkSafePath;
        this.compileFn = compileFn;
    }
    get dbPath() {
        const dbFile = path.join(this.projectDir, SQLITE_DB_FILE);
        try {
            if (fs.lstatSync(dbFile).isSymbolicLink()) {
                fail('UNSAFE_PATH', `Symbolic links and junctions are not allowed in storage paths: ${dbFile}`);
            }
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                throw error;
        }
        return dbFile;
    }
    ensureSafeDbFiles(dbFile) {
        if (path.dirname(dbFile) === this.projectDir) {
            try {
                if (fs.lstatSync(this.projectDir).isSymbolicLink()) {
                    fail('UNSAFE_PATH', `Symbolic links and junctions are not allowed in storage paths: ${this.projectDir}`);
                }
            }
            catch (error) {
                if (error.code !== 'ENOENT')
                    throw error;
            }
            try {
                if (fs.lstatSync(dbFile).isSymbolicLink()) {
                    fail('UNSAFE_PATH', `Symbolic links and junctions are not allowed in storage paths: ${dbFile}`);
                }
            }
            catch (error) {
                if (error.code !== 'ENOENT')
                    throw error;
            }
        }
        else {
            this.checkSafePath(dbFile);
        }
        for (const suffix of ['-journal', '-wal', '-shm']) {
            const sidecar = `${dbFile}${suffix}`;
            try {
                if (fs.lstatSync(sidecar).isSymbolicLink()) {
                    fail('UNSAFE_PATH', `Symbolic links and junctions are not allowed in storage paths: ${sidecar}`);
                }
            }
            catch (error) {
                if (error.code !== 'ENOENT')
                    throw error;
            }
        }
    }
    hasPendingJournal(targetDbPath = this.dbPath) {
        this.ensureSafeDbFiles(targetDbPath);
        return (fs.existsSync(`${targetDbPath}-journal`) ||
            fs.existsSync(`${targetDbPath}-wal`) ||
            fs.existsSync(`${targetDbPath}-shm`));
    }
    recoverDatabaseIfNeeded(targetDbPath = this.dbPath) {
        this.ensureSafeDbFiles(targetDbPath);
        if (!fs.existsSync(targetDbPath)) {
            for (const suffix of ['-journal', '-wal', '-shm']) {
                const sidecar = `${targetDbPath}${suffix}`;
                if (fs.existsSync(sidecar))
                    fs.unlinkSync(sidecar);
            }
            return;
        }
        if (!this.hasPendingJournal(targetDbPath))
            return;
        const hadWal = fs.existsSync(`${targetDbPath}-wal`) || fs.existsSync(`${targetDbPath}-shm`);
        this.withWriteDb(db => {
            db.prepare('SELECT value FROM store_meta WHERE key = ?').get('current_revision');
            if (hadWal) {
                try {
                    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
                }
                catch { /* ignore if not WAL */ }
                db.exec('PRAGMA journal_mode = DELETE;');
            }
        }, targetDbPath);
    }
    withReadDb(action, targetDbPath = this.dbPath) {
        this.ensureSafeDbFiles(targetDbPath);
        let stat;
        try {
            stat = fs.lstatSync(targetDbPath);
        }
        catch (error) {
            if (error.code === 'ENOENT') {
                fail('CORRUPT_STORE', `Missing SQLite Memory database: ${targetDbPath}`);
            }
            throw error;
        }
        if (!stat.isFile() || stat.isSymbolicLink()) {
            fail('CORRUPT_STORE', `Invalid SQLite Memory database file: ${targetDbPath}`);
        }
        let db;
        try {
            db = new DatabaseSync(path.toNamespacedPath(targetDbPath), { readOnly: true });
            // Pin the SQLite view across all SELECTs in this read, including during compaction.
            db.exec('PRAGMA busy_timeout = 5000; BEGIN;');
            const result = action(db);
            db.exec('COMMIT;');
            return result;
        }
        catch (error) {
            if (error instanceof RelayError)
                throw error;
            if (sqliteFailure(error) === 8 /* SQLITE_READONLY */ && this.hasPendingJournal(targetDbPath)) {
                const lockPath = path.join(this.projectDir, 'writer.lock');
                if (fs.existsSync(lockPath)) {
                    return fail('WRITE_LOCKED', 'Another writer holds writer.lock with an uncommitted SQLite journal.');
                }
                return fail('WRITE_RECOVERY_REQUIRED', 'An interrupted write left a SQLite rollback journal; run ensure-ready or retry append/write to recover the database.');
            }
            return fail('CORRUPT_STORE', `Cannot read SQLite Memory database ${targetDbPath}: ${error.message}`);
        }
        finally {
            try {
                db?.close();
            }
            catch { /* ignore close error after failure */ }
        }
    }
    withWriteDb(action, targetDbPath = this.dbPath, create = false) {
        this.ensureSafeDbFiles(targetDbPath);
        if (!create) {
            if (!fs.existsSync(targetDbPath) || !fs.lstatSync(targetDbPath).isFile()) {
                fail('CORRUPT_STORE', `Missing or invalid SQLite Memory database: ${targetDbPath}`);
            }
        }
        let db;
        try {
            db = new DatabaseSync(path.toNamespacedPath(targetDbPath));
            db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
            if (create)
                db.exec(SCHEMA_SQL);
            return action(db);
        }
        catch (error) {
            if (error instanceof RelayError)
                throw error;
            sqliteFailure(error);
            return fail('CORRUPT_STORE', `SQLite storage failure on ${targetDbPath}: ${error.message}`);
        }
        finally {
            try {
                db?.close();
            }
            catch { /* ignore close error after failure */ }
        }
    }
    getMeta(db, key) {
        const row = db.prepare('SELECT value FROM store_meta WHERE key = ?').get(key);
        return row ? row.value : null;
    }
    requireCurrentRevisionInDb(db) {
        const storedProject = this.getMeta(db, 'project_id');
        if (storedProject !== this.projectId) {
            fail('CORRUPT_STORE', 'SQLite store project mismatch.');
        }
        const format = this.getMeta(db, 'storage_format');
        if (format !== 'sqlite-v1' && format !== 'sqlite-v2') {
            fail('CORRUPT_STORE', 'Unsupported SQLite store format.');
        }
        const revision = this.getMeta(db, 'current_revision');
        if (!revision || !REVISION.test(revision)) {
            fail('CORRUPT_STORE', 'Invalid current_revision in SQLite store.');
        }
        const current = this.getRevisionRowInDb(db, revision);
        if (current.projection_version && !READABLE_PROJECTIONS.includes(current.projection_version))
            fail('UNSUPPORTED_PROJECTION', 'Unknown SQLite projection version.');
        if ((format === 'sqlite-v2') !== (current.projection_version === PROJECTION_VERSION))
            fail('CORRUPT_STORE', 'SQLite format and current projection disagree.');
        return revision;
    }
    getRevisionRowInDb(db, revision) {
        if (!REVISION.test(revision))
            fail('CORRUPT_STORE', `Invalid revision hash: ${revision}`);
        const row = db.prepare('SELECT * FROM revisions WHERE revision = ?').get(revision);
        if (!row)
            fail('CORRUPT_STORE', `Missing revision metadata in SQLite store: ${revision}`);
        return row;
    }
    hasProjections(row) {
        if (partiallyRetired(row)) {
            fail('CORRUPT_STORE', 'Inconsistent stream-only revision metadata in SQLite store.');
        }
        return row.manifest_checksum !== '';
    }
    readRawBlobInDb(db, checksum, label = 'blob') {
        if (typeof checksum !== 'string' || !REVISION.test(checksum)) {
            fail('CORRUPT_STORE', `Invalid ${label} checksum.`);
        }
        const row = db.prepare('SELECT payload_json FROM blobs WHERE checksum = ?').get(checksum);
        if (!row || typeof row.payload_json !== 'string') {
            fail('CORRUPT_STORE', `Missing stored ${label} blob: ${checksum}`);
        }
        if (Buffer.byteLength(row.payload_json, 'utf8') > FILE_BYTES) {
            fail('CORRUPT_STORE', `Stored ${label} exceeds ${FILE_BYTES} bytes.`);
        }
        const actual = createHash('sha256').update(row.payload_json, 'utf8').digest('hex');
        if (actual !== checksum) {
            fail('CORRUPT_STORE', `Snapshot checksum mismatch for ${label}: ${checksum}`);
        }
        return row.payload_json;
    }
    // Ignore retired projections, including any orphan blobs still awaiting
    // collection. Only v2 stores have discovery edges. The parent graph has
    // already been checked in full, including the physical row bodies.
    *retainedDiscoveryRoots(db, parent) {
        const query = db.prepare(`SELECT CASE WHEN json_valid(derived_map_json)
      THEN json_extract(derived_map_json,'$.discovery') END AS root
      FROM revisions WHERE manifest_checksum<>'' AND projection_version=?`);
        query.setReturnArrays(true);
        for (const row of query.iterate(PROJECTION_VERSION)) {
            if (typeof row[0] !== 'string')
                fail('CORRUPT_STORE', 'Invalid retained discovery pointer.');
            if (row[0] !== parent)
                yield row[0];
        }
    }
    discoveryReader(db) {
        const get = db.prepare('SELECT payload_json FROM blobs WHERE checksum = ?');
        const read = (key) => {
            const json = get.get(key)?.payload_json;
            if (typeof json !== 'string')
                fail('CORRUPT_STORE', 'Missing discovery object.');
            return json;
        };
        const queries = new Map();
        read.batch = (keys, accept) => {
            let query = queries.get(keys.length);
            if (!query) {
                // Keep the bounded list as the outer loop and use blobs' primary key
                // for each lookup. No sorting or table scan is required.
                query = db.prepare(blobLookup(keys.length, 'checksum, payload_json'));
                query.setReturnArrays(true);
                queries.set(keys.length, query);
            }
            // Stream results through the codec's size and checksum guards rather
            // than allocating a full batch of potentially large untrusted payloads.
            for (const row of query.iterate(...keys)) {
                if (typeof row[0] !== 'string' || typeof row[1] !== 'string')
                    fail('CORRUPT_STORE', 'Invalid discovery object.');
                accept(row[0], row[1]);
            }
        };
        return read;
    }
    verifyInherited(db, keys) {
        if (!keys.size)
            return;
        // Run only on the current writer connection. SQLite streams each value
        // through the digest check and returns one count per batch, without
        // materializing per-row result arrays or parsing the record JSON.
        db.function('relay_valid_blob', { directOnly: true, deterministic: true }, (key, raw) => typeof raw === 'string' && Buffer.byteLength(raw) <= FILE_BYTES &&
            digest('sha256', raw, 'hex') === key ? 1 : 0);
        const pending = [];
        let query;
        function check() {
            if (!query || pending.length < 128) {
                query = db.prepare(blobLookup(pending.length, 'sum(relay_valid_blob(checksum, payload_json)) AS verified'));
            }
            // The input and the primary key are unique. Missing rows and invalid
            // payloads both lower the count. An entirely missing batch yields NULL.
            if (query.get(...pending)?.verified !== pending.length)
                fail('CORRUPT_STORE', 'Missing or damaged inherited record or history blob.');
            pending.length = 0;
        }
        for (const key of keys) {
            pending.push(key);
            if (pending.length === 128)
                check();
        }
        if (pending.length)
            check();
    }
    verifyDerivedInDb(db, key, name, expected) {
        if (!this.matchesDerivedInDb(db, key, name, expected))
            fail('CORRUPT_STORE', `Stored ${name} projection differs from the committed events.`);
    }
    matchesDerivedInDb(db, key, name, expected) {
        if (!key || expected[name] === undefined)
            fail('CORRUPT_STORE', `Missing ${name} projection.`);
        if (name === 'discovery') {
            // Compare each row independently. A valid aggregate can be larger than
            // the per-object limit, so never serialize two complete indexes here.
            const actual = readDiscovery(key, this.discoveryReader(db), this.projectId);
            const index = expected.discovery;
            return actual.schema_version === index.schema_version && actual.project_id === index.project_id &&
                actual.rows.length === index.rows.length &&
                actual.rows.every((r, i) => canonical(r) === canonical(index.rows[i]));
        }
        return this.readRawBlobInDb(db, key, name) === canonical(expected[name]);
    }
    readDerivedInDb(db, key, name) {
        return name === 'discovery' ? readDiscovery(key, this.discoveryReader(db), this.projectId) : this.readBlobInDb(db, key, name);
    }
    // All collection paths must traverse the same graph. Stream roots are
    // accounted separately because a view can be retired while its events live.
    projectionRoots(db, row) {
        const derived = this.parseChecksumMap(row.derived_map_json, 'derived');
        const refs = new Set([row.manifest_checksum, row.records_map_checksum, row.history_map_checksum,
            ...Object.values(derived), ...Object.values(this.parseChecksumMap(row.modules_map_json, 'modules')),
            ...Object.values(this.readChecksumMapInDb(db, row.records_map_checksum, 'records_map')),
            ...Object.values(this.historyMapInDb(db, row.history_map_checksum)).flat()]);
        if (derived.discovery) {
            for (const key of discoveryChildren(derived.discovery, this.discoveryReader(db), this.projectId))
                refs.add(key);
        }
        return refs;
    }
    readBlobInDb(db, checksum, label = 'blob') {
        const raw = this.readRawBlobInDb(db, checksum, label);
        try {
            return JSON.parse(raw);
        }
        catch (error) {
            return fail('CORRUPT_STORE', `Cannot parse stored ${label} JSON: ${error.message}`);
        }
    }
    parseChecksumMap(rawJson, label) {
        let parsed;
        try {
            parsed = JSON.parse(rawJson);
        }
        catch {
            fail('CORRUPT_STORE', `Invalid ${label} map JSON.`);
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            fail('CORRUPT_STORE', `Invalid ${label} map structure.`);
        }
        for (const val of Object.values(parsed)) {
            if (typeof val !== 'string' || !REVISION.test(val)) {
                fail('CORRUPT_STORE', `Invalid checksum entry in ${label} map.`);
            }
        }
        // Record and module IDs can also be names inherited from Object.prototype.
        Object.setPrototypeOf(parsed, null);
        return parsed;
    }
    readChecksumMapInDb(db, checksum, label) {
        return this.parseChecksumMap(this.readRawBlobInDb(db, checksum, label), label);
    }
    historyMapInDb(db, checksum) {
        const map = this.readBlobInDb(db, checksum, 'history_map');
        if (!map || Array.isArray(map) || typeof map !== 'object')
            fail('CORRUPT_STORE', 'Invalid history map.');
        Object.setPrototypeOf(map, null);
        for (const ref of Object.values(map)) {
            if (!isHistoryRef(ref))
                fail('CORRUPT_STORE', 'Invalid history version reference.');
        }
        return map;
    }
    historyVersions(db, ref, id, noncanonical) {
        const entries = [];
        const get = db.prepare('SELECT payload_json FROM blobs WHERE checksum=?');
        let total = 0;
        for (const key of Array.isArray(ref) ? ref : [ref]) {
            const raw = get.get(key)?.payload_json;
            if (typeof raw !== 'string' || (total = historyBytes(total, Buffer.byteLength(raw))) > FILE_BYTES ||
                createHash('sha256').update(raw).digest('hex') !== key)
                fail('CORRUPT_STORE', `Missing or invalid history for ${id}.`);
            let versions;
            try {
                versions = JSON.parse(raw);
            }
            catch {
                fail('CORRUPT_STORE', 'Invalid history payload.');
            }
            if (!Array.isArray(versions) || !versions.length || (Array.isArray(ref) && versions.length !== 1))
                fail('CORRUPT_STORE', 'Invalid history version list.');
            // A matching checksum authenticates raw bytes, not their encoding.
            // A whole-array reference can cover several versions in early v2.
            if (raw !== (orderedJSON(versions) ? JSON.stringify(versions) : canonical(versions))) {
                if (!noncanonical)
                    fail('CORRUPT_STORE', `Noncanonical history object for ${id}.`);
                noncanonical(key, Array.isArray(ref) ? entries.length + 1 : undefined);
            }
            for (const v of versions) {
                if (!v || typeof v.event_id !== 'string' || typeof v.type !== 'string')
                    fail('CORRUPT_STORE', 'Invalid history version.');
                entries.push(v);
            }
        }
        return entries;
    }
    formatCanonicalStreamJson(schemaVersion, projectionVersion, eventsInnerJson) {
        const projPart = projectionVersion !== null ? `"projection_version":${JSON.stringify(projectionVersion)},` : '';
        return `{"events":[${eventsInnerJson}],"project_id":${JSON.stringify(this.projectId)},${projPart}"schema_version":${JSON.stringify(schemaVersion)}}`;
    }
    // Validate the immutable event slices on this connection, before parsing
    // or using the running hash. No persisted checkpoint/cache is trusted.
    // For maintenance we need the proof only, never the full JSON string.
    verifiedChain(db, row) {
        const utf8 = db.prepare('PRAGMA encoding').get()?.encoding === 'UTF-8';
        const lookup = db.prepare(utf8
            ? "SELECT CAST(payload_json AS BLOB) AS raw FROM blobs WHERE checksum=? AND typeof(payload_json)='text'"
            : 'SELECT payload_json AS raw FROM blobs WHERE checksum=?');
        const chunks = [];
        const seen = new Set();
        let cursor = row;
        for (;;) {
            if (seen.has(cursor.revision))
                fail('CORRUPT_STORE', 'Cycle detected in revision parent lineage.');
            seen.add(cursor.revision);
            const key = cursor.base_events_checksum ?? cursor.delta_events_checksum;
            const value = lookup.get(key)?.raw;
            if (!(value instanceof Uint8Array) && typeof value !== 'string')
                fail('CORRUPT_STORE', 'Missing event slice.');
            const raw = typeof value === 'string' ? Buffer.from(value) : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            if (raw.byteLength > FILE_BYTES || raw[0] !== 91 || raw.at(-1) !== 93 ||
                !isUtf8(raw) || digest('sha256', raw, 'hex') !== key)
                fail('CORRUPT_STORE', 'Invalid event slice or checksum.');
            if (raw.length > 2)
                chunks.push(raw.subarray(1, -1));
            if (cursor.base_events_checksum !== null || cursor.parent_revision === null)
                break;
            cursor = this.getRevisionRowInDb(db, cursor.parent_revision);
        }
        const head = '{"events":[';
        const tail = this.formatCanonicalStreamJson(row.schema_version, row.projection_version, '').slice(head.length);
        const state = createHash('sha256').update(head);
        let bytes = head.length;
        chunks.reverse();
        for (const [i, chunk] of chunks.entries()) {
            if (i) {
                state.update(',');
                bytes++;
            }
            state.update(chunk);
            bytes += chunk.length;
        }
        if (bytes + Buffer.byteLength(tail) !== row.stream_bytes || state.copy().update(tail).digest('hex') !== row.revision)
            fail('CORRUPT_STORE', 'Canonical event stream checksum or byte length mismatch.');
        return { state, bytes, chunks };
    }
    reconstructStreamRawInDb(db, revision, innerMemo, visiting) {
        const targetRow = this.getRevisionRowInDb(db, revision);
        if (!innerMemo) {
            const { state, bytes, chunks } = this.verifiedChain(db, targetRow);
            const eventsInnerJson = chunks.map(c => c.toString('utf8')).join(',');
            const streamCanonical = this.formatCanonicalStreamJson(targetRow.schema_version, targetRow.projection_version, eventsInnerJson);
            return { row: targetRow, eventsInnerJson, streamCanonical, prefix: { state, bytes } };
        }
        const activeSet = visiting ?? new Set();
        if (activeSet.has(revision)) {
            fail('CORRUPT_STORE', 'Cycle detected in revision parent lineage.');
        }
        let eventsInnerJson;
        const cachedSelf = innerMemo?.get(revision);
        if (cachedSelf !== undefined) {
            eventsInnerJson = cachedSelf;
        }
        else if (targetRow.base_events_checksum !== null) {
            const rawBase = this.readRawBlobInDb(db, targetRow.base_events_checksum, 'base_events');
            if (!rawBase.startsWith('[') || !rawBase.endsWith(']'))
                fail('CORRUPT_STORE', 'Invalid base_events blob.');
            eventsInnerJson = rawBase.length > 2 ? rawBase.slice(1, -1) : '';
        }
        else if (innerMemo && targetRow.parent_revision !== null) {
            activeSet.add(revision);
            const parentRes = this.reconstructStreamRawInDb(db, targetRow.parent_revision, innerMemo, activeSet);
            activeSet.delete(revision);
            const rawDelta = this.readRawBlobInDb(db, targetRow.delta_events_checksum, 'delta_events');
            if (!rawDelta.startsWith('[') || !rawDelta.endsWith(']'))
                fail('CORRUPT_STORE', 'Invalid delta_events blob.');
            const deltaInner = rawDelta.length > 2 ? rawDelta.slice(1, -1) : '';
            eventsInnerJson = parentRes.eventsInnerJson && deltaInner
                ? `${parentRes.eventsInnerJson},${deltaInner}`
                : parentRes.eventsInnerJson || deltaInner;
        }
        else {
            const raw = this.readRawBlobInDb(db, targetRow.delta_events_checksum, 'delta_events');
            if (!raw.startsWith('[') || !raw.endsWith(']'))
                fail('CORRUPT_STORE', 'Invalid delta_events blob.');
            eventsInnerJson = raw.slice(1, -1);
        }
        const streamCanonical = this.formatCanonicalStreamJson(targetRow.schema_version, targetRow.projection_version, eventsInnerJson);
        const actualBytes = Buffer.byteLength(streamCanonical, 'utf8');
        const actualHash = createHash('sha256').update(streamCanonical, 'utf8').digest('hex');
        if (actualHash !== revision || actualBytes !== targetRow.stream_bytes) {
            fail('CORRUPT_STORE', 'Canonical event stream checksum or byte length mismatch.');
        }
        innerMemo?.set(revision, eventsInnerJson);
        return { row: targetRow, eventsInnerJson, streamCanonical };
    }
    reconstructStreamInDb(db, revision) {
        const { row, eventsInnerJson, streamCanonical, prefix } = this.reconstructStreamRawInDb(db, revision);
        let stream;
        try {
            stream = JSON.parse(streamCanonical);
        }
        catch (error) {
            return fail('CORRUPT_STORE', `Cannot parse reconstructed stream JSON: ${error.message}`);
        }
        if (!Array.isArray(stream.events) || stream.events.length !== row.event_count) {
            fail('CORRUPT_STORE', 'Reconstructed event count differs from revision metadata.');
        }
        return { row, stream, eventsInnerJson, streamCanonical, prefix: prefix };
    }
    persistStreamOnlyRevisionInDb(db, stream, parentRevision, prefixVerified = false) {
        if (!['0.1', '0.2', '0.3'].includes(stream.schema_version)) {
            fail('UNSUPPORTED_SCHEMA', 'Unknown Memory format; no migration rule is available.');
        }
        const insBlob = db.prepare('INSERT OR IGNORE INTO blobs (checksum, payload_json) VALUES (?, ?)');
        let resolvedParent = null;
        let parentInnerJson = '';
        if (parentRevision !== null) {
            const candidateParent = db.prepare('SELECT * FROM revisions WHERE revision = ?').get(parentRevision);
            if (candidateParent && candidateParent.event_count <= stream.events.length) {
                if (prefixVerified) {
                    const rawParent = this.reconstructStreamRawInDb(db, parentRevision);
                    resolvedParent = candidateParent;
                    parentInnerJson = rawParent.eventsInnerJson;
                }
                else {
                    const { stream: parentStream, eventsInnerJson } = this.reconstructStreamInDb(db, parentRevision);
                    const matches = parentStream.events.every((ev, idx) => canonical(ev) === canonical(stream.events[idx]));
                    if (matches) {
                        resolvedParent = candidateParent;
                        parentInnerJson = eventsInnerJson;
                    }
                }
            }
        }
        const deltaSlice = resolvedParent ? stream.events.slice(resolvedParent.event_count) : stream.events;
        const deltaEncoded = encodeCanonical(deltaSlice);
        insBlob.run(deltaEncoded.checksum, deltaEncoded.json);
        const deltaInner = deltaEncoded.json.slice(1, -1);
        const fullInner = resolvedParent
            ? (parentInnerJson && deltaInner ? `${parentInnerJson},${deltaInner}` : parentInnerJson || deltaInner)
            : deltaInner;
        const streamCanonical = this.formatCanonicalStreamJson(stream.schema_version, stream.projection_version ?? null, fullInner);
        const streamBytes = Buffer.byteLength(streamCanonical, 'utf8');
        if (streamBytes > FILE_BYTES) {
            fail('STORAGE_TOO_LARGE', `Stored JSON exceeds ${FILE_BYTES} bytes including envelope and newline; CURRENT was not switched.`);
        }
        const revision = createHash('sha256').update(streamCanonical, 'utf8').digest('hex');
        let chainDepth = resolvedParent ? resolvedParent.chain_depth + 1 : 0;
        let baseEventsChecksum = null;
        if (resolvedParent && chainDepth >= CHECKPOINT_INTERVAL) {
            const fullEventsJson = `[${fullInner}]`;
            const fullEventsCsum = createHash('sha256').update(fullEventsJson, 'utf8').digest('hex');
            insBlob.run(fullEventsCsum, fullEventsJson);
            baseEventsChecksum = fullEventsCsum;
            chainDepth = 0;
        }
        const existing = db.prepare('SELECT * FROM revisions WHERE revision = ?').get(revision);
        if (existing) {
            this.reconstructStreamRawInDb(db, revision);
        }
        else {
            db.prepare(`
        INSERT INTO revisions (
          revision, parent_revision, chain_depth, schema_version, projection_version,
          event_count, stream_bytes, delta_events_checksum, base_events_checksum,
          manifest_checksum, derived_map_json, modules_map_json,
          records_map_checksum, history_map_checksum, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', '{}', '{}', '', '', ?)
      `).run(revision, resolvedParent ? resolvedParent.revision : null, chainDepth, stream.schema_version, stream.projection_version ?? null, stream.events.length, streamBytes, deltaEncoded.checksum, baseEventsChecksum, new Date().toISOString());
        }
        return { revision, streamBytes };
    }
    persistCompiledRevisionInDb(db, compiled, parentRevision, options) {
        const insBlob = db.prepare('INSERT OR IGNORE INTO blobs (checksum, payload_json) VALUES (?, ?)');
        let resolvedParent = null;
        let parentInnerJson = '';
        let parentRecordsMap = Object.create(null);
        let parentHistoryMap = Object.create(null);
        let hasParentMaps = false;
        if (options?.verifiedParent && options.verifiedParent.row.event_count <= compiled.stream.events.length) {
            resolvedParent = options.verifiedParent.row;
            parentInnerJson = options.verifiedParent.eventsInnerJson;
            if (this.hasProjections(resolvedParent)) {
                parentRecordsMap = this.readChecksumMapInDb(db, resolvedParent.records_map_checksum, 'records_map');
                parentHistoryMap = this.historyMapInDb(db, resolvedParent.history_map_checksum);
                hasParentMaps = true;
            }
        }
        else if (parentRevision !== null) {
            const candidateParent = db.prepare('SELECT * FROM revisions WHERE revision = ?').get(parentRevision);
            if (candidateParent && candidateParent.event_count <= compiled.stream.events.length) {
                if (options?.prefixVerified) {
                    const rawParent = this.reconstructStreamRawInDb(db, parentRevision);
                    resolvedParent = candidateParent;
                    parentInnerJson = rawParent.eventsInnerJson;
                }
                else {
                    const { stream: parentStream, eventsInnerJson } = this.reconstructStreamInDb(db, parentRevision);
                    const prefixMatches = parentStream.events.every((ev, idx) => canonical(ev) === canonical(compiled.stream.events[idx]));
                    if (prefixMatches) {
                        resolvedParent = candidateParent;
                        parentInnerJson = eventsInnerJson;
                    }
                }
                if (resolvedParent && this.hasProjections(resolvedParent)) {
                    parentRecordsMap = this.readChecksumMapInDb(db, resolvedParent.records_map_checksum, 'records_map');
                    parentHistoryMap = this.historyMapInDb(db, resolvedParent.history_map_checksum);
                    hasParentMaps = true;
                }
            }
        }
        const deltaSlice = resolvedParent
            ? compiled.stream.events.slice(resolvedParent.event_count)
            : compiled.stream.events;
        const deltaEncoded = encodeCanonical(deltaSlice);
        insBlob.run(deltaEncoded.checksum, deltaEncoded.json);
        const deltaInner = deltaEncoded.json.slice(1, -1);
        const fullInner = resolvedParent
            ? (parentInnerJson && deltaInner ? `${parentInnerJson},${deltaInner}` : parentInnerJson || deltaInner)
            : deltaInner;
        const streamEncoded = options?.preencodedStream ?? (() => {
            const json = this.formatCanonicalStreamJson(compiled.stream.schema_version, compiled.stream.projection_version ?? null, fullInner);
            const bytes = Buffer.byteLength(json, 'utf8');
            if (bytes > FILE_BYTES) {
                fail('STORAGE_TOO_LARGE', `Stored JSON exceeds ${FILE_BYTES} bytes including envelope and newline; CURRENT was not switched.`);
            }
            const checksum = createHash('sha256').update(json, 'utf8').digest('hex');
            return { json, checksum, bytes };
        })();
        const revision = streamEncoded.checksum;
        const streamBytes = streamEncoded.bytes;
        let chainDepth = resolvedParent ? resolvedParent.chain_depth + 1 : 0;
        let baseEventsChecksum = null;
        if (resolvedParent && chainDepth >= CHECKPOINT_INTERVAL) {
            const fullEventsJson = `[${fullInner}]`;
            const fullEventsCsum = createHash('sha256').update(fullEventsJson, 'utf8').digest('hex');
            insBlob.run(fullEventsCsum, fullEventsJson);
            baseEventsChecksum = fullEventsCsum;
            chainDepth = 0;
        }
        const manifestEncoded = encodeCanonical(compiled.compiled.manifest);
        insBlob.run(manifestEncoded.checksum, manifestEncoded.json);
        const derivedMap = Object.create(null);
        // The empty questions array has the same content address as an empty
        // discovery bucket. Account for that INSERT even if it precedes the walk.
        let insertedEmptyList;
        for (const name of DERIVED_INDEXES) {
            if (compiled.compiled[name] !== undefined) {
                if (name === 'discovery' && compiled.stream.projection_version === PROJECTION_VERSION) {
                    const read = this.discoveryReader(db);
                    let root;
                    if (hasParentMaps && resolvedParent?.projection_version === PROJECTION_VERSION) {
                        root = this.parseChecksumMap(resolvedParent.derived_map_json, 'derived').discovery;
                        if (!root)
                            fail('CORRUPT_STORE', 'Missing parent discovery root.');
                    }
                    const inserted = new Set(), rowBuckets = new Set();
                    if (insertedEmptyList)
                        inserted.add(insertedEmptyList);
                    const candidate = encodeDiscovery(compiled.compiled.discovery, (key, raw, slot) => {
                        if (insBlob.run(key, raw).changes) {
                            inserted.add(key);
                            if (slot !== undefined)
                                rowBuckets.add(slot);
                        }
                        else if (read(key) !== raw) {
                            fail('CORRUPT_STORE', 'Conflicting discovery object in the blob pool.');
                        }
                    }, root ? { root, read } : undefined);
                    // Only a live publication can silently repair a retained projection.
                    // Staging and explicit migrations construct their own verified graphs.
                    if (options?.verifiedParent && inserted.size) {
                        checkRetainedDiscovery(this.retainedDiscoveryRoots(db, insertedEmptyList ? undefined : root), inserted, rowBuckets, read, this.projectId);
                    }
                    derivedMap[name] = candidate;
                    continue;
                }
                const enc = encodeCanonical(compiled.compiled[name]);
                if (insBlob.run(enc.checksum, enc.json).changes && enc.json === '[]')
                    insertedEmptyList = enc.checksum;
                derivedMap[name] = enc.checksum;
            }
        }
        const modulesMap = Object.create(null);
        for (const memory of Object.values(compiled.compiled.modules)) {
            const key = moduleKey(memory.feature_id, memory.module_id);
            const enc = encodeCanonical(memory);
            insBlob.run(enc.checksum, enc.json);
            modulesMap[key] = enc.checksum;
        }
        const deltaHasReplaceReq = !hasParentMaps || deltaSlice.some(e => e.type === 'replace_requirement');
        const deltaEventIds = new Set();
        const deltaReplacedIds = new Set();
        if (!deltaHasReplaceReq) {
            for (const ev of deltaSlice) {
                const recEv = ev;
                if (typeof recEv.id === 'string')
                    deltaEventIds.add(recEv.id);
                if (typeof recEv.replaces === 'string')
                    deltaReplacedIds.add(recEv.replaces);
                if (typeof recEv.supersedes === 'string')
                    deltaReplacedIds.add(recEv.supersedes);
            }
        }
        const inherited = new Set();
        const historyMap = Object.create(null);
        const getHistory = db.prepare('SELECT payload_json FROM blobs WHERE checksum=?');
        const changedHistoryIds = new Set();
        for (const [id, versions] of compiled.history) {
            const parentCsum = parentHistoryMap[id];
            const mayHaveChanged = deltaHasReplaceReq ||
                parentCsum === undefined ||
                deltaReplacedIds.has(id) ||
                versions.some(v => deltaEventIds.has(v.event_id));
            if (!mayHaveChanged) {
                historyMap[id] = parentCsum;
                if (Array.isArray(parentCsum)) {
                    // A list proves its cardinality. A single digest can also point at
                    // a legitimate whole array from an earlier sqlite-v2 writer.
                    if (parentCsum.length !== versions.length)
                        fail('CORRUPT_STORE', `Inherited history length differs from events for ${id}.`);
                    for (const key of parentCsum)
                        inherited.add(key);
                }
                else
                    inherited.add(parentCsum);
            }
            else {
                // Recompute identities from the compiled facts. A replacement can
                // change a past lifecycle or reorder entries, even at equal length.
                const previous = new Set(Array.isArray(parentCsum) ? parentCsum : parentCsum ? [parentCsum] : []);
                let total = 0;
                const save = (part) => {
                    const enc = encodeCanonical(part);
                    total = historyBytes(total, enc.bytes);
                    if (total > FILE_BYTES)
                        fail('STORAGE_TOO_LARGE', `History for ${id} exceeds ${FILE_BYTES} bytes. CURRENT was not switched.`);
                    if (previous.delete(enc.checksum) || !insBlob.run(enc.checksum, enc.json).changes) {
                        if (getHistory.get(enc.checksum)?.payload_json !== enc.json)
                            fail('CORRUPT_STORE', `Cannot reuse a missing or damaged history version for ${id}.`);
                    }
                    return enc.checksum;
                };
                // Only a single ordinary knowledge append preserves this entire
                // prefix. All replacements, mixed deltas and whole-array layouts
                // retain the general encoder above and below.
                const ev = deltaSlice.length === 1 ? deltaSlice[0] : undefined;
                if (options?.verifiedParent && compiled.stream.projection_version === PROJECTION_VERSION &&
                    ev?.type === 'put_knowledge' && ev.knowledge.id === id &&
                    ev.id === versions.at(-1)?.event_id && Array.isArray(parentCsum)) {
                    total = verifyKnowledgePrefix(db, parentCsum, versions);
                    historyMap[id] = [...parentCsum, save([versions.at(-1)])];
                    changedHistoryIds.add(id);
                    continue;
                }
                const ref = compiled.stream.projection_version === PROJECTION_VERSION && versions.length > 1
                    ? versions.map(version => save([version])) : save(versions);
                // save checked reused leaves byte-for-byte. A rewrite can change
                // the digest (including a legitimate lifecycle update or legacy
                // array split). Never silently drop a malformed parent object.
                if (options?.verifiedParent && previous.size)
                    this.historyVersions(db, parentCsum, id);
                if (parentCsum === undefined || canonical(ref) !== canonical(parentCsum))
                    changedHistoryIds.add(id);
                historyMap[id] = ref;
            }
        }
        const historyMapEncoded = encodeCanonical(historyMap);
        if (!insBlob.run(historyMapEncoded.checksum, historyMapEncoded.json).changes &&
            getHistory.get(historyMapEncoded.checksum)?.payload_json !== historyMapEncoded.json)
            fail('CORRUPT_STORE', 'Cannot reuse a damaged history map.');
        const recordsMap = Object.create(null);
        // A review changes the projected pointer, not its history. Include earlier reviews
        // so a new revision also corrects a stale pointer inherited from older writers.
        const reviewedRecordIds = new Set();
        if (!deltaHasReplaceReq) {
            for (const event of compiled.stream.events) {
                if (event.type === 'review_association')
                    reviewedRecordIds.add(event.record_id);
            }
        }
        for (const record of compiled.compiled.current_records ?? []) {
            const parentCsum = parentRecordsMap[record.id];
            const mayHaveChanged = deltaHasReplaceReq ||
                parentCsum === undefined ||
                (record.kind === 'code_pointer' && reviewedRecordIds.has(record.id)) ||
                changedHistoryIds.has(record.id);
            if (!mayHaveChanged) {
                recordsMap[record.id] = parentCsum;
                inherited.add(parentCsum);
            }
            else {
                const enc = encodeCanonical(record);
                if (parentCsum === enc.checksum || !insBlob.run(enc.checksum, enc.json).changes)
                    inherited.add(enc.checksum);
                recordsMap[record.id] = enc.checksum;
            }
        }
        const recordsMapEncoded = encodeCanonical(recordsMap);
        if (!insBlob.run(recordsMapEncoded.checksum, recordsMapEncoded.json).changes)
            inherited.add(recordsMapEncoded.checksum);
        this.verifyInherited(db, inherited);
        const derivedMapJson = canonical(derivedMap);
        const modulesMapJson = canonical(modulesMap);
        const existing = db.prepare('SELECT * FROM revisions WHERE revision = ?').get(revision);
        if (existing) {
            this.reconstructStreamRawInDb(db, revision);
            if (!this.hasProjections(existing)) {
                db.prepare(`
          UPDATE revisions
          SET manifest_checksum = ?, derived_map_json = ?, modules_map_json = ?, records_map_checksum = ?, history_map_checksum = ?
          WHERE revision = ?
        `).run(manifestEncoded.checksum, derivedMapJson, modulesMapJson, recordsMapEncoded.checksum, historyMapEncoded.checksum, revision);
            }
            else {
                if (existing.manifest_checksum !== manifestEncoded.checksum ||
                    existing.derived_map_json !== derivedMapJson ||
                    existing.modules_map_json !== modulesMapJson ||
                    existing.records_map_checksum !== recordsMapEncoded.checksum ||
                    existing.history_map_checksum !== historyMapEncoded.checksum) {
                    fail('CORRUPT_STORE', 'An existing SQLite revision differs from its compiled views.');
                }
                this.verifyRevisionInDb(db, revision, compiled);
            }
        }
        else {
            db.prepare(`
        INSERT INTO revisions (
          revision, parent_revision, chain_depth, schema_version, projection_version,
          event_count, stream_bytes, delta_events_checksum, base_events_checksum,
          manifest_checksum, derived_map_json, modules_map_json,
          records_map_checksum, history_map_checksum, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(revision, resolvedParent ? resolvedParent.revision : null, chainDepth, compiled.stream.schema_version, compiled.stream.projection_version ?? null, compiled.stream.events.length, streamBytes, deltaEncoded.checksum, baseEventsChecksum, manifestEncoded.checksum, derivedMapJson, modulesMapJson, recordsMapEncoded.checksum, historyMapEncoded.checksum, new Date().toISOString());
        }
        return { revision, streamBytes };
    }
    verifyRevisionInDb(db, revision, precompiled) {
        const { row, stream } = this.reconstructStreamInDb(db, revision);
        if (!['0.1', '0.2', '0.3'].includes(stream.schema_version)) {
            fail('UNSUPPORTED_SCHEMA', 'Unknown Memory format; no migration rule is available.');
        }
        if (!this.hasProjections(row))
            return stream;
        const expected = precompiled ?? this.compileFn(stream);
        const manifest = this.readBlobInDb(db, row.manifest_checksum, 'manifest');
        if (canonical(manifest) !== canonical(expected.compiled.manifest)) {
            fail('CORRUPT_STORE', 'Stored manifest differs from the event-derived view.');
        }
        const derivedMap = this.parseChecksumMap(row.derived_map_json, 'derived_indexes');
        for (const name of DERIVED_INDEXES) {
            if (expected.compiled[name] !== undefined) {
                const csum = derivedMap[name];
                if (!csum)
                    fail('CORRUPT_STORE', `Missing derived index ${name} in SQLite revision.`);
                this.verifyDerivedInDb(db, csum, name, expected.compiled);
            }
        }
        const modulesMap = this.parseChecksumMap(row.modules_map_json, 'modules');
        for (const m of Object.values(expected.compiled.modules)) {
            const key = moduleKey(m.feature_id, m.module_id);
            const csum = modulesMap[key];
            if (!csum)
                fail('CORRUPT_STORE', `Missing compiled Module ${key} in SQLite revision.`);
            const stored = this.readBlobInDb(db, csum, `module:${key}`);
            if (canonical(stored) !== canonical(m)) {
                fail('CORRUPT_STORE', 'Stored Module differs from the event-derived view.');
            }
        }
        const recordsMap = this.readChecksumMapInDb(db, row.records_map_checksum, 'records_map');
        const expectedRecords = expected.compiled.current_records ?? [];
        if (Object.keys(recordsMap).length !== expectedRecords.length) {
            fail('CORRUPT_STORE', 'Stored current record count differs from events.');
        }
        for (const r of expectedRecords) {
            const csum = recordsMap[r.id];
            if (!csum)
                fail('CORRUPT_STORE', `Missing current record ${r.id} in SQLite revision.`);
            const stored = this.readBlobInDb(db, csum, `record:${r.id}`);
            if (canonical(stored) !== canonical(r)) {
                fail('CORRUPT_STORE', 'Current record differs from events.');
            }
        }
        const historyMap = this.historyMapInDb(db, row.history_map_checksum);
        if (Object.keys(historyMap).length !== expected.history.size) {
            fail('CORRUPT_STORE', 'Stored history entry count differs from events.');
        }
        for (const [id, versions] of expected.history) {
            const csum = historyMap[id];
            if (!csum)
                fail('CORRUPT_STORE', `Missing history record ${id} in SQLite revision.`);
            const stored = this.historyVersions(db, csum, id);
            if (canonical(stored) !== canonical(versions)) {
                fail('CORRUPT_STORE', 'Stored history differs from the event-derived view.');
            }
        }
        return stream;
    }
    isCommittedPrefixInDb(db, submittedRevision, currentRevision) {
        // Fast path: check parent_revision lineage first
        const visited = new Set();
        let cursor = currentRevision;
        while (cursor !== null) {
            if (visited.has(cursor))
                fail('CORRUPT_STORE', 'Cycle in revision lineage.');
            visited.add(cursor);
            if (cursor === submittedRevision) {
                this.reconstructStreamRawInDb(db, submittedRevision);
                return true;
            }
            const row = db.prepare('SELECT parent_revision FROM revisions WHERE revision = ?').get(cursor);
            if (!row)
                break;
            cursor = row.parent_revision;
        }
        // Fallback: explicit canonical prefix check if revisions exist via full write
        const subExists = db.prepare('SELECT 1 FROM revisions WHERE revision = ?').get(submittedRevision);
        if (!subExists)
            return false;
        const { stream: subStream } = this.reconstructStreamInDb(db, submittedRevision);
        const { stream: curStream } = this.reconstructStreamInDb(db, currentRevision);
        return (subStream.events.length <= curStream.events.length &&
            subStream.events.every((ev, idx) => canonical(ev) === canonical(curStream.events[idx])));
    }
    stageDatabase(targetDbPath, revisionsToImport, audits, backups, currentRevision) {
        this.withWriteDb(db => {
            db.exec('BEGIN IMMEDIATE;');
            try {
                const putMeta = db.prepare('INSERT OR REPLACE INTO store_meta (key, value) VALUES (?, ?)');
                putMeta.run('project_id', this.projectId);
                let hasCurrentFull = false;
                for (const item of revisionsToImport) {
                    if (item.kind === 'stream_only') {
                        this.persistStreamOnlyRevisionInDb(db, item.stream, item.parentRevision, item.prefixVerified === true);
                    }
                    else {
                        const res = this.persistCompiledRevisionInDb(db, item.compiled, item.parentRevision, {
                            prefixVerified: item.prefixVerified === true,
                        });
                        if (res.revision === currentRevision)
                            hasCurrentFull = true;
                    }
                }
                if (!hasCurrentFull) {
                    fail('CORRUPT_STORE', 'Staged SQLite database is missing full compiled views for its target current_revision.');
                }
                const projection = this.getRevisionRowInDb(db, currentRevision).projection_version;
                if (projection === PROJECTION_VERSION)
                    db.exec(maintenanceSchema);
                putMeta.run('storage_format', projection === PROJECTION_VERSION ? 'sqlite-v2' : 'sqlite-v1');
                const insAudit = db.prepare(`
          INSERT OR REPLACE INTO audit_log (
            token, request_id, request_digest, revision, base_revision, committed, recorded_at, authorization_json
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
                for (const a of audits) {
                    insAudit.run(a.token, a.request_id, a.request_digest, a.revision, a.base_revision, a.committed, a.recorded_at, canonical(a.authorization));
                }
                const insBackup = db.prepare(`
          INSERT OR REPLACE INTO backups (
            backup_id, kind, before_revision, after_revision, checksum, payload_json
          ) VALUES (?, ?, ?, ?, ?, ?)
        `);
                for (const b of backups) {
                    const enc = encodeCanonical(b.payload);
                    insBackup.run(b.backup_id, b.kind, b.before_revision, b.after_revision, enc.checksum, enc.json);
                }
                putMeta.run('current_revision', currentRevision);
                db.exec('COMMIT;');
            }
            catch (error) {
                try {
                    db.exec('ROLLBACK;');
                }
                catch { /* ignore */ }
                throw error;
            }
        }, targetDbPath, true);
    }
    verifyDatabaseFile(targetDbPath, expectedCurrentRevision, requiredRevisions = [expectedCurrentRevision]) {
        this.recoverDatabaseIfNeeded(targetDbPath);
        this.withReadDb(db => {
            const cur = this.requireCurrentRevisionInDb(db);
            if (cur !== expectedCurrentRevision) {
                fail('CORRUPT_STORE', 'Existing SQLite database current_revision does not match expected target.');
            }
            for (const rev of requiredRevisions) {
                this.verifyRevisionInDb(db, rev);
            }
            // Verify all backups checksums
            const backupRows = db.prepare('SELECT * FROM backups').all();
            for (const b of backupRows) {
                let parsed;
                try {
                    parsed = JSON.parse(b.payload_json);
                }
                catch {
                    fail('CORRUPT_STORE', 'Malformed backup in SQLite store.');
                }
                if (hash(parsed) !== b.checksum)
                    fail('CORRUPT_STORE', 'Backup checksum mismatch in SQLite store.');
            }
        }, targetDbPath);
    }
    inspectOrphanDatabase(targetDbPath = this.dbPath) {
        this.recoverDatabaseIfNeeded(targetDbPath);
        return this.withReadDb(db => {
            const currentRevision = this.requireCurrentRevisionInDb(db);
            const revRows = db.prepare('SELECT revision FROM revisions ORDER BY rowid ASC').all();
            const revisions = revRows.map(r => r.revision);
            if (!revisions.includes(currentRevision)) {
                fail('CORRUPT_STORE', 'Orphan SQLite database is missing its current_revision row.');
            }
            for (const rev of revisions) {
                this.verifyRevisionInDb(db, rev);
            }
            const backupRows = db.prepare('SELECT * FROM backups').all();
            const backupIds = [];
            for (const b of backupRows) {
                let parsed;
                try {
                    parsed = JSON.parse(b.payload_json);
                }
                catch {
                    fail('CORRUPT_STORE', 'Malformed backup in SQLite store.');
                }
                if (hash(parsed) !== b.checksum)
                    fail('CORRUPT_STORE', 'Backup checksum mismatch in SQLite store.');
                backupIds.push(b.backup_id);
            }
            const auditRows = db.prepare('SELECT * FROM audit_log ORDER BY recorded_at ASC, token ASC').all();
            const audits = auditRows.map(a => {
                if (!REVISION.test(a.revision))
                    fail('CORRUPT_STORE', 'Invalid audit revision in orphan SQLite store.');
                let authorization;
                try {
                    authorization = JSON.parse(a.authorization_json);
                }
                catch {
                    fail('CORRUPT_STORE', 'Malformed audit authorization in orphan SQLite store.');
                }
                return {
                    token: a.token,
                    request_id: a.request_id,
                    request_digest: a.request_digest,
                    revision: a.revision,
                    base_revision: a.base_revision,
                    committed: 0,
                    recorded_at: a.recorded_at,
                    authorization,
                };
            });
            return { currentRevision, revisions, audits, backupIds };
        }, targetDbPath);
    }
    hasRevision(revision) {
        if (!REVISION.test(revision))
            return false;
        return this.withReadDb(db => {
            const row = db.prepare('SELECT 1 FROM revisions WHERE revision = ?').get(revision);
            return Boolean(row);
        });
    }
    exportAuditReceipts() {
        return this.withReadDb(db => {
            this.requireCurrentRevisionInDb(db);
            const rows = db.prepare('SELECT * FROM audit_log ORDER BY recorded_at ASC, token ASC').all();
            return rows.map(a => {
                if (!REVISION.test(a.revision))
                    fail('CORRUPT_STORE', 'Invalid append receipt revision in SQLite store.');
                let authorization;
                try {
                    authorization = JSON.parse(a.authorization_json);
                }
                catch {
                    fail('CORRUPT_STORE', 'Malformed audit authorization in SQLite store.');
                }
                return {
                    token: a.token,
                    request_id: a.request_id,
                    request_digest: a.request_digest,
                    revision: a.revision,
                    base_revision: a.base_revision,
                    committed: a.committed === 1 ? 1 : 0,
                    recorded_at: a.recorded_at,
                    authorization,
                };
            });
        });
    }
    exportBackups() {
        return this.withReadDb(db => {
            this.requireCurrentRevisionInDb(db);
            const rows = db.prepare('SELECT * FROM backups ORDER BY backup_id ASC').all();
            return rows.map(b => {
                let parsed;
                try {
                    parsed = JSON.parse(b.payload_json);
                }
                catch {
                    fail('CORRUPT_STORE', 'Invalid backup JSON in SQLite store.');
                }
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || hash(parsed) !== b.checksum) {
                    fail('CORRUPT_STORE', 'Snapshot checksum mismatch in SQLite backup.');
                }
                return {
                    backup_id: b.backup_id,
                    kind: b.kind,
                    before_revision: b.before_revision,
                    after_revision: b.after_revision,
                    payload: parsed,
                };
            });
        });
    }
    currentRevision() {
        return this.withReadDb(db => this.requireCurrentRevisionInDb(db));
    }
    snapshotData() {
        return this.withReadDb(db => {
            const revision = this.requireCurrentRevisionInDb(db);
            const row = this.getRevisionRowInDb(db, revision);
            const manifest = this.readBlobInDb(db, row.manifest_checksum, 'manifest');
            const modulesMap = this.parseChecksumMap(row.modules_map_json, 'modules');
            return { revision, manifest, modulesMap };
        });
    }
    readPinnedProjection(revision, checksum, label, select) {
        return this.withReadDb(db => {
            const row = this.getRevisionRowInDb(db, revision);
            if (this.hasProjections(row) || db.prepare('SELECT 1 FROM blobs WHERE checksum = ?').get(checksum)) {
                return this.readBlobInDb(db, checksum, label);
            }
            const { stream } = this.reconstructStreamInDb(db, revision);
            const value = select(this.compileFn(stream).compiled);
            if (value === undefined || hash(value) !== checksum) {
                fail('CORRUPT_STORE', `Rebuilt ${label} does not match its pinned checksum.`);
            }
            return value;
        });
    }
    readPinnedModule(revision, key, checksum) {
        return this.readPinnedProjection(revision, checksum, `module:${key}`, views => views.modules[key]);
    }
    queryDerivedIndex(name) {
        return this.withReadDb(db => {
            const revision = this.requireCurrentRevisionInDb(db);
            const row = this.getRevisionRowInDb(db, revision);
            const manifest = this.readBlobInDb(db, row.manifest_checksum, 'manifest');
            const modulesMap = this.parseChecksumMap(row.modules_map_json, 'modules');
            const derivedMap = this.parseChecksumMap(row.derived_map_json, 'derived_indexes');
            const csum = derivedMap[name];
            if (!csum)
                fail('CORRUPT_STORE', `Derived index ${name} is missing in revision ${revision}.`);
            const data = this.readDerivedInDb(db, csum, name);
            return { revision, manifest, modulesMap, data };
        });
    }
    pinnedMemoryReader(includeContinuity = false, handoff = false) {
        const pinned = this.withReadDb(db => {
            const revision = this.requireCurrentRevisionInDb(db);
            const row = this.getRevisionRowInDb(db, revision);
            const manifest = this.readBlobInDb(db, row.manifest_checksum, 'manifest');
            const modulesMap = this.parseChecksumMap(row.modules_map_json, 'modules');
            const derivedMap = this.parseChecksumMap(row.derived_map_json, 'derived_indexes');
            if (!derivedMap.discovery)
                fail('CORRUPT_STORE', 'Missing discovery index in SQLite revision.');
            const index = readDiscovery(derivedMap.discovery, this.discoveryReader(db), this.projectId);
            let continuity;
            if (includeContinuity) {
                if (!derivedMap.continuity)
                    fail('CORRUPT_STORE', 'Missing continuity index in SQLite revision.');
                continuity = this.readBlobInDb(db, derivedMap.continuity, 'continuity');
            }
            const recordsMap = this.readChecksumMapInDb(db, row.records_map_checksum, 'records_map');
            const extra = handoff ? {
                statuses: this.readBlobInDb(db, derivedMap.cr_statuses, 'cr_statuses'),
                questions: this.readBlobInDb(db, derivedMap.questions, 'questions'),
                overview: this.readBlobInDb(db, derivedMap.overview, 'overview')
            } : {};
            const projectionDigest = hash([row.manifest_checksum, row.derived_map_json, row.records_map_checksum]);
            return { revision, projectionDigest, manifest, modulesMap, index, continuity, recordsMap, ...extra };
        });
        const readRecord = (id) => {
            const csum = pinned.recordsMap[id];
            if (!csum)
                fail('CORRUPT_STORE', `Current record ${id} missing from pinned records_map.`);
            return this.readPinnedProjection(pinned.revision, csum, `record:${id}`, views => views.current_records?.find(record => record.id === id));
        };
        return {
            revision: pinned.revision,
            manifest: pinned.manifest,
            modulesMap: pinned.modulesMap,
            projectionDigest: pinned.projectionDigest,
            index: pinned.index, statuses: pinned.statuses, questions: pinned.questions, overview: pinned.overview,
            ...(pinned.continuity !== undefined ? { continuity: pinned.continuity } : {}),
            readRecord,
        };
    }
    readPinnedHistory(ids) {
        return this.withReadDb(db => {
            const revision = this.requireCurrentRevisionInDb(db);
            const row = this.getRevisionRowInDb(db, revision);
            const manifest = this.readBlobInDb(db, row.manifest_checksum, 'manifest');
            const historyMap = this.historyMapInDb(db, row.history_map_checksum);
            const entries = new Map();
            for (const id of ids) {
                if (Object.hasOwn(historyMap, id)) {
                    entries.set(id, this.historyVersions(db, historyMap[id], id));
                }
            }
            return { revision, manifest, entries };
        });
    }
    exportStream(revision) {
        return this.withReadDb(db => {
            const targetRev = revision ?? this.requireCurrentRevisionInDb(db);
            const { stream } = this.reconstructStreamInDb(db, targetRev);
            return { revision: targetRev, stream };
        });
    }
    loadRevision(revision) {
        return this.withReadDb(db => {
            const { row, stream } = this.reconstructStreamInDb(db, revision);
            const manifest = this.hasProjections(row)
                ? this.readBlobInDb(db, row.manifest_checksum, 'manifest')
                : this.compileFn(stream).compiled.manifest;
            if (manifest.project_id !== this.projectId ||
                manifest.schema_version !== stream.schema_version ||
                manifest.projection_version !== stream.projection_version) {
                fail('CORRUPT_STORE', 'Revision stream, manifest, checksum or project mismatch.');
            }
            return { stream, manifest };
        });
    }
    // Normal reconstruction stops at the nearest checkpoint. A deep probe
    // also checks the original deltas hidden behind checkpoints, including
    // the checkpoint's own delta. A compacted, detached base retains only a
    // suffix as its receipt delta. Never infer a missing parent from that.
    verifyEventLineage(db, current, stream, inner) {
        const seen = new Set();
        const partialRetirements = [];
        let row = current, end = inner.length;
        for (;;) {
            if (seen.has(row.revision))
                fail('CORRUPT_STORE', 'Cycle in event lineage.');
            seen.add(row.revision);
            const parent = row.parent_revision === null
                ? null : this.getRevisionRowInDb(db, row.parent_revision);
            if (row.base_events_checksum !== null) {
                const base = this.readRawBlobInDb(db, row.base_events_checksum, 'base_events');
                if (base !== '[' + inner.slice(0, end) + ']')
                    fail('CORRUPT_STORE', 'Checkpoint differs from the event stream.');
            }
            const delta = this.readRawBlobInDb(db, row.delta_events_checksum, 'delta_events');
            let start = parent?.event_count ?? 0;
            if (!parent && row.base_events_checksum !== null) {
                let suffix;
                try {
                    suffix = JSON.parse(delta);
                }
                catch {
                    fail('CORRUPT_STORE', 'Invalid detached delta.');
                }
                if (!Array.isArray(suffix))
                    fail('CORRUPT_STORE', 'Invalid detached delta.');
                start = row.event_count - suffix.length;
            }
            if (!Number.isSafeInteger(start) || start < 0 || start > row.event_count ||
                delta !== canonical(stream.events.slice(start, row.event_count)))
                fail('CORRUPT_STORE', 'Delta differs from the event stream.');
            if (!parent)
                return partialRetirements;
            // Defer metadata findings until every event and its replay have passed.
            // A full ancestor must still carry both map digests. Record the
            // reverse half-retirement here too, without inspecting old view bodies
            // or changing the event-lineage failure order.
            if (partiallyRetired(parent) || (parent.manifest_checksum !== '' &&
                (parent.records_map_checksum === '' || parent.history_map_checksum === '')))
                partialRetirements.push(parent.revision);
            if (delta.length > 2)
                end -= delta.length - 2 + Number(start > 0);
            row = parent;
        }
    }
    diagnoseIntegrity(budget) {
        return this.withReadDb(db => {
            const revision = this.requireCurrentRevisionInDb(db);
            const { row, stream, eventsInnerJson } = this.reconstructStreamInDb(db, revision);
            if (!['0.1', '0.2', '0.3'].includes(stream.schema_version))
                fail('UNSUPPORTED_SCHEMA', 'Unknown Memory format.');
            const partialRetirements = this.verifyEventLineage(db, row, stream, eventsInnerJson);
            let expected;
            try {
                expected = this.compileFn(stream);
            }
            catch (e) {
                if (!(e instanceof RelayError) || e.code.startsWith('UNSUPPORTED_') || e.code === 'CLI_TOO_OLD')
                    throw e;
                fail('CORRUPT_STORE', 'Stored events failed replay.', { check: 'integrity', component: 'events', revision, cause: e.code });
            }
            // Never read a projection before the event oracle has succeeded. Use
            // the very same transaction for all comparisons, even if a map is bad.
            return compareProjections(expected, revision, DERIVED_INDEXES, {
                manifest: () => this.readBlobInDb(db, row.manifest_checksum, 'manifest'),
                map: name => {
                    if (name === 'history')
                        return this.readBlobInDb(db, row.history_map_checksum, name);
                    if (name === 'records')
                        return this.readBlobInDb(db, row.records_map_checksum, name);
                    try {
                        return JSON.parse(name === 'derived' ? row.derived_map_json : row.modules_map_json);
                    }
                    catch {
                        fail('CORRUPT_STORE', 'Invalid projection map.');
                    }
                },
                matches: (name, key) => this.matchesDerivedInDb(db, key, name, expected.compiled),
                object: key => this.readBlobInDb(db, key, 'projection'),
                versions: (ref, id, noncanonical) => this.historyVersions(db, ref, id, noncanonical)
            }, budget, partialRetirements);
        });
    }
    verifyRevision(revision) {
        return this.withReadDb(db => this.verifyRevisionInDb(db, revision));
    }
    readBackup(backupId) {
        return this.withReadDb(db => {
            const row = db.prepare('SELECT * FROM backups WHERE backup_id = ?').get(backupId);
            if (!row)
                return null;
            let parsed;
            try {
                parsed = JSON.parse(row.payload_json);
            }
            catch {
                fail('CORRUPT_STORE', 'Invalid backup JSON.');
            }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || hash(parsed) !== row.checksum) {
                fail('CORRUPT_STORE', 'Snapshot checksum mismatch in SQLite backup.');
            }
            return parsed;
        });
    }
    verifyReceipt(revision, requestId, digest, events, candidate) {
        return this.withReadDb(db => {
            const receipt = db.prepare('SELECT * FROM audit_log WHERE request_id=? AND committed=1 AND revision=? AND request_digest=?').get(requestId, revision, digest);
            if (!receipt)
                fail('CORRUPT_STORE', 'Committed audit receipt missing.');
            const row = this.getRevisionRowInDb(db, revision);
            const full = this.hasProjections(row);
            const delta = this.readBlobInDb(db, row.delta_events_checksum, 'delta');
            if (canonical(delta.slice(-events.length)) !== canonical(events)) {
                const { stream } = this.reconstructStreamInDb(db, revision);
                if (canonical(stream.events.slice(-events.length)) !== canonical(events))
                    fail('CORRUPT_STORE', 'Receipt events differ.');
            }
            const ids = new Set(), eventIds = new Set(events.map(e => e.id));
            for (const e of events) {
                for (const [key, value] of Object.entries(e)) {
                    if (['requirement', 'state', 'knowledge', 'question', 'pointer', 'decision', 'task', 'relation'].includes(key) && value?.id)
                        ids.add(value.id);
                    if (['requirement_version_id', 'question_id', 'supersedes', 'replaces', 'pointer_id', 'record_id', 'task_id', 'requirement_id'].includes(key) && typeof value === 'string')
                        ids.add(value);
                }
            }
            if (!full) {
                const { stream } = this.reconstructStreamInDb(db, revision);
                this.compileFn(stream);
                return { status: 'passed', mode: 'reconstructed', events: events.length, targets: ids.size };
            }
            const records = this.readChecksumMapInDb(db, row.records_map_checksum, 'records_map');
            const history = this.historyMapInDb(db, row.history_map_checksum);
            const indexes = this.parseChecksumMap(row.derived_map_json, 'derived indexes');
            const expected = candidate ?? this.compileFn(this.reconstructStreamInDb(db, revision).stream);
            // Check both the physical blob and its association with this revision.
            // A stale entry in the map can point to a different, intact blob.
            for (const name of DERIVED_INDEXES)
                this.verifyDerivedInDb(db, indexes[name], name, expected.compiled);
            const { continuity, cr_statuses: statuses } = expected.compiled;
            if (!continuity || !statuses)
                fail('CORRUPT_STORE', 'Missing task or CR status projection.');
            const current = new Map(expected.compiled.current_records?.map(record => [record.id, record]));
            const touched = new Set();
            for (const id of ids) {
                if (!!history[id] !== expected.history.has(id) || !!records[id] !== current.has(id))
                    fail('CORRUPT_STORE', 'Target index entry differs from submitted events.');
                if (history[id]) {
                    const versions = this.historyVersions(db, history[id], id);
                    if (canonical(versions) !== canonical(expected.history.get(id)))
                        fail('CORRUPT_STORE', 'History readback differs.');
                    for (const h of versions)
                        if (eventIds.has(h.event_id))
                            touched.add(h.event_id);
                }
                if (records[id]) {
                    const record = this.readBlobInDb(db, records[id], 'record');
                    if (record.id !== id || canonical(record) !== canonical(current.get(id)))
                        fail('CORRUPT_STORE', 'Readback content differs.');
                }
            }
            for (const e of events) {
                if (['put_task', 'put_knowledge', 'put_scoped_decision', 'record_state', 'record_question', 'transition_question', 'set_cr_status'].includes(e.type) && !touched.has(e.id))
                    fail('CORRUPT_STORE', 'Expected history entry missing.');
            }
            const selected = events.findLast(e => e.type === 'select_task');
            if (selected?.type === 'select_task' && selected === events.at(-1) && continuity.active_task_id !== selected.task_id)
                fail('CORRUPT_STORE', 'Task selection differs.');
            if (statuses.project_id !== this.projectId || continuity.project_id !== this.projectId)
                fail('CORRUPT_STORE', 'Projection project differs.');
            return { status: 'passed', mode: 'pinned', events: events.length, targets: ids.size };
        });
    }
    commit(params) {
        return this.withWriteDb(db => {
            db.exec('BEGIN IMMEDIATE;');
            let committedTx = false;
            try {
                const currentRevision = this.requireCurrentRevisionInDb(db);
                const curMeta = this.getRevisionRowInDb(db, currentRevision);
                // Verify current manifest is readable & valid before mutating
                const curManifest = this.readBlobInDb(db, curMeta.manifest_checksum, 'manifest');
                params.validateManifest?.(curManifest);
                if (params.incremental && params.requestId !== undefined) {
                    const auditRows = db
                        .prepare('SELECT * FROM audit_log WHERE request_id = ? ORDER BY recorded_at ASC, token ASC')
                        .all(params.requestId);
                    for (const receipt of auditRows) {
                        if (receipt.request_digest !== params.requestDigest) {
                            fail('REQUEST_ID_REUSED', 'request_id already binds a different request, including its base revision and authorization.');
                        }
                    }
                    for (const receipt of auditRows) {
                        if (!REVISION.test(receipt.revision))
                            fail('CORRUPT_STORE', 'Invalid append receipt revision.');
                        if (receipt.committed === 1 && this.isCommittedPrefixInDb(db, receipt.revision, currentRevision)) {
                            db.exec('ROLLBACK;');
                            committedTx = true;
                            return { revision: currentRevision, committed_revision: receipt.revision, changed: false };
                        }
                    }
                }
                if (curMeta.projection_version !== PROJECTION_VERSION)
                    fail('UPGRADE_REQUIRED', 'Run upgrade-plan before writing to a pre-incremental SQLite store.');
                if (params.incremental && params.baseRevision !== currentRevision) {
                    params.onStaleRevision(currentRevision);
                }
                const { row: currentRow, stream: currentStream, eventsInnerJson: currentInnerJson, prefix } = this.reconstructStreamInDb(db, currentRevision);
                const compiled = params.buildCandidate({
                    revision: currentRevision,
                    stream: currentStream,
                    streamBytes: currentRow.stream_bytes,
                    eventsInnerJson: currentInnerJson,
                });
                const deltaSlice = compiled.stream.events.slice(currentRow.event_count);
                const deltaInner = encodeCanonical(deltaSlice).json.slice(1, -1);
                // The old stream checksum already covered this exact prefix. Only
                // extend it after the original replay and append-only checks.
                const end = this.formatCanonicalStreamJson(compiled.stream.schema_version, compiled.stream.projection_version ?? null, '').slice('{"events":['.length);
                const separator = currentInnerJson && deltaInner ? ',' : '';
                const nextStreamBytes = prefix.bytes + separator.length + Buffer.byteLength(deltaInner) + Buffer.byteLength(end);
                if (nextStreamBytes > params.maxStreamBytes) {
                    fail('STREAM_TOO_LARGE', `Cumulative canonical event stream exceeds ${params.maxStreamBytes} bytes; existing Memory was retained.`);
                }
                const newRevision = prefix.state.update(separator).update(deltaInner).update(end).digest('hex');
                if (newRevision === currentRevision) {
                    db.exec('ROLLBACK;');
                    committedTx = true;
                    return { revision: newRevision, changed: false };
                }
                if (params.baseRevision !== currentRevision) {
                    params.onStaleRevision(currentRevision);
                }
                // A previous v2 build did not understand per-version history edges.
                // Fence its collector before publishing those roots, even when the
                // policy is off. A lost maintenance cache never blocks the write.
                if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='relay_gc'").get())
                    upgradeMaintenanceSchema(db);
                this.persistCompiledRevisionInDb(db, compiled, currentRevision, {
                    preencodedStream: { checksum: newRevision, bytes: nextStreamBytes },
                    verifiedParent: { row: currentRow, eventsInnerJson: currentInnerJson },
                });
                db.prepare(`
          INSERT INTO audit_log (
            token, request_id, request_digest, revision, base_revision, committed, recorded_at, authorization_json
          ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
        `).run(params.token, params.incremental ? (params.requestId ?? null) : null, params.incremental ? (params.requestDigest ?? null) : null, newRevision, currentRevision, new Date().toISOString(), canonical(params.authorization));
                // The key was read under this write lock. Replacing it also moves
                // its rowid and rewrites the primary-key index on every append.
                const switched = db.prepare("UPDATE store_meta SET value=? WHERE key='current_revision' AND value=?")
                    .run(newRevision, currentRevision);
                if (switched.changes !== 1)
                    fail('CORRUPT_STORE', 'Current revision pointer did not advance.');
                params.beforeCommit?.();
                try {
                    db.exec('COMMIT;');
                }
                catch (error) {
                    // A transaction still open can be rolled back. Otherwise a lost
                    // response must be resolved using the original idempotency receipt.
                    if (!params.incremental || db.isTransaction)
                        throw error;
                    fail('COMMIT_UNKNOWN', 'Retry only the original request.', {
                        phase: 'commit', commit_state: 'unknown', request_id: params.requestId, retry: 'same_request_only'
                    });
                }
                committedTx = true;
                return { revision: newRevision, changed: true };
            }
            finally {
                if (!committedTx) {
                    try {
                        db.exec('ROLLBACK;');
                    }
                    catch { /* ignore */ }
                }
            }
        });
    }
    commitUpgradeInSqlite(params) {
        this.withWriteDb(db => {
            db.exec('BEGIN IMMEDIATE;');
            let committedTx = false;
            try {
                const cur = this.requireCurrentRevisionInDb(db);
                if (cur !== params.baseRevision) {
                    fail('STALE_REVISION', 'base_revision differs from CURRENT.', { current_revision: cur });
                }
                this.verifyRevisionInDb(db, params.baseRevision);
                const existingBackup = db.prepare('SELECT * FROM backups WHERE backup_id = ?').get(params.backupId);
                if (existingBackup) {
                    const parsed = JSON.parse(existingBackup.payload_json);
                    if (parsed.before_revision !== params.baseRevision || parsed.after_revision !== params.targetRevision) {
                        fail('CORRUPT_STORE', 'Backup does not match migration.');
                    }
                }
                else {
                    const enc = encodeCanonical(params.backupPayload);
                    db.prepare('INSERT INTO backups (backup_id, kind, before_revision, after_revision, checksum, payload_json) VALUES (?, ?, ?, ?, ?, ?)')
                        .run(params.backupId, 'upgrade', params.baseRevision, params.targetRevision, enc.checksum, enc.json);
                }
                db.exec(resetMaintenance + maintenanceSchema);
                this.persistCompiledRevisionInDb(db, params.compiled, params.baseRevision);
                this.verifyRevisionInDb(db, params.targetRevision, params.compiled);
                db.prepare('UPDATE store_meta SET value = ? WHERE key = ?').run('sqlite-v2', 'storage_format');
                db.prepare('INSERT OR REPLACE INTO store_meta (key, value) VALUES (?, ?)').run('current_revision', params.targetRevision);
                params.beforeCommit?.();
                db.exec('COMMIT;');
                committedTx = true;
            }
            finally {
                if (!committedTx) {
                    try {
                        db.exec('ROLLBACK;');
                    }
                    catch { /* ignore */ }
                }
            }
        });
    }
    switchCurrentRevisionInSqlite(targetRevision, beforeCommit) {
        this.withWriteDb(db => {
            db.exec('BEGIN IMMEDIATE;');
            let committedTx = false;
            try {
                this.requireCurrentRevisionInDb(db);
                const { row, stream } = this.reconstructStreamInDb(db, targetRevision);
                if (!this.hasProjections(row)) {
                    this.persistCompiledRevisionInDb(db, this.compileFn(stream), row.parent_revision, { prefixVerified: true });
                }
                this.verifyRevisionInDb(db, targetRevision);
                if (row.projection_version === PRE_INCREMENTAL_PROJECTION) {
                    // The v1 collector cannot traverse v2 roots. Retain the reversible
                    // migration stream and receipt, retiring only rebuilt v2 views.
                    db.exec(resetMaintenance);
                    db.prepare(`UPDATE revisions SET manifest_checksum='', derived_map_json='{}', modules_map_json='{}',
            records_map_checksum='', history_map_checksum='' WHERE projection_version=?`).run(PROJECTION_VERSION);
                    db.prepare('UPDATE store_meta SET value = ? WHERE key = ?').run('sqlite-v1', 'storage_format');
                }
                db.prepare('INSERT OR REPLACE INTO store_meta (key, value) VALUES (?, ?)').run('current_revision', targetRevision);
                beforeCommit?.();
                db.exec('COMMIT;');
                committedTx = true;
            }
            finally {
                if (!committedTx) {
                    try {
                        db.exec('ROLLBACK;');
                    }
                    catch { /* ignore */ }
                }
            }
        });
    }
    maintain(p, catchUp = false) {
        const start = performance.now();
        return this.withWriteDb(db => {
            this.requireCurrentRevisionInDb(db);
            if (this.getMeta(db, 'storage_format') !== 'sqlite-v2')
                fail('UPGRADE_REQUIRED', 'Upgrade before running maintenance.');
            return batch(db, p, start, (id, indexing) => {
                const row = this.getRevisionRowInDb(db, id), refs = new Set();
                // A checksum used both as stream and view must survive view retirement.
                const stream = new Set([row.delta_events_checksum, ...(row.base_events_checksum ? [row.base_events_checksum] : [])]);
                if (this.hasProjections(row)) {
                    for (const key of this.projectionRoots(db, row))
                        if (!stream.has(key))
                            refs.add(key);
                }
                if (indexing)
                    for (const key of stream)
                        refs.add(key);
                return refs;
            }, id => { this.verifiedChain(db, this.getRevisionRowInDb(db, id)); }, catchUp);
        });
    }
    // A cheap read-only health sample. Do not materialize historical streams or
    // walk the blob pool just to show page use and maintenance progress.
    maintenanceSnapshot() {
        return this.withReadDb(db => {
            const revision = this.requireCurrentRevisionInDb(db);
            const row = this.getRevisionRowInDb(db, revision);
            const page = Number(db.prepare('PRAGMA page_size').get().page_size);
            const { gc, dirty } = maintenanceState(db, row.projection_version === PROJECTION_VERSION);
            return {
                revision, projection_version: row.projection_version,
                event_count: row.event_count, stream_bytes: row.stream_bytes,
                db_bytes: page * Number(db.prepare('PRAGMA page_count').get().page_count),
                freelist_bytes: page * Number(db.prepare('PRAGMA freelist_count').get().freelist_count),
                latest_rowid: Number(db.prepare('SELECT max(rowid) AS n FROM revisions').get().n),
                indexed_rowid: Number(gc?.indexed ?? 0), retired_rowid: Number(gc?.retired ?? 0),
                swept_rowid: Number(gc?.swept ?? 0), maintenance_dirty: dirty
            };
        });
    }
    inspectCompaction(pruneLegacyLayout) {
        const dbFile = this.dbPath;
        const dbBytesBefore = fs.statSync(dbFile).size;
        const dbInfo = this.withReadDb(db => {
            const currentRevision = this.requireCurrentRevisionInDb(db);
            const allRevisions = db.prepare('SELECT revision, projection_version, schema_version, manifest_checksum FROM revisions').all();
            const revSet = new Set(allRevisions.map(r => r.revision));
            const fullPinned = new Set([currentRevision]);
            const backups = db.prepare('SELECT * FROM backups').all();
            let legacyRollbackWindowOpen = false;
            let protectedLegacyRevision = null;
            for (const b of backups) {
                let parsed;
                try {
                    parsed = JSON.parse(b.payload_json);
                }
                catch {
                    fail('CORRUPT_STORE', 'Invalid backup JSON.');
                }
                if (hash(parsed) !== b.checksum)
                    fail('CORRUPT_STORE', 'Backup checksum mismatch.');
                if (revSet.has(b.before_revision))
                    fullPinned.add(b.before_revision);
                if (revSet.has(b.after_revision))
                    fullPinned.add(b.after_revision);
                if (b.kind === 'upgrade' && b.after_revision === currentRevision) {
                    const beforeMeta = allRevisions.find(r => r.revision === b.before_revision);
                    if (!beforeMeta || beforeMeta.schema_version !== '0.3' || (beforeMeta.projection_version !== PRE_INCREMENTAL_PROJECTION && beforeMeta.projection_version !== PROJECTION_VERSION)) {
                        legacyRollbackWindowOpen = true;
                        protectedLegacyRevision = b.before_revision;
                    }
                }
            }
            const streamPinned = new Set();
            const auditRevisions = db.prepare('SELECT DISTINCT revision FROM audit_log').all();
            for (const a of auditRevisions) {
                if (revSet.has(a.revision) && !fullPinned.has(a.revision)) {
                    streamPinned.add(a.revision);
                }
            }
            for (const x of db.prepare('SELECT DISTINCT base_revision AS id FROM audit_log WHERE base_revision IS NOT NULL').all()) {
                if (revSet.has(String(x.id)) && !fullPinned.has(String(x.id)))
                    streamPinned.add(String(x.id));
            }
            const allPinned = new Set([...fullPinned, ...streamPinned]);
            const prunableProjectionRevisions = allRevisions
                .filter(r => streamPinned.has(r.revision) && r.manifest_checksum !== '')
                .map(r => r.revision)
                .sort();
            // Compute blobs referenced after compact:
            // - fullPinned retain full projections + stream blobs
            // - streamPinned retain stream blobs only (reconstructible on demand)
            const referencedBlobs = new Set();
            const newBases = new Map();
            const inspectMemo = new Map();
            for (const rev of allPinned) {
                const { row, eventsInnerJson } = this.reconstructStreamRawInDb(db, rev, inspectMemo);
                if (row.parent_revision !== null && !allPinned.has(row.parent_revision)) {
                    const fullEventsJson = `[${eventsInnerJson}]`;
                    const base = createHash('sha256').update(fullEventsJson, 'utf8').digest('hex');
                    referencedBlobs.add(base);
                    newBases.set(base, Buffer.byteLength(fullEventsJson));
                    referencedBlobs.add(row.delta_events_checksum);
                }
                else {
                    if (row.base_events_checksum)
                        referencedBlobs.add(row.base_events_checksum);
                    referencedBlobs.add(row.delta_events_checksum);
                }
                if (fullPinned.has(rev) && this.hasProjections(row)) {
                    for (const key of this.projectionRoots(db, row))
                        referencedBlobs.add(key);
                }
            }
            const allBlobs = db.prepare('SELECT checksum,length(CAST(payload_json AS BLOB)) AS size FROM blobs').all();
            let logicalBytes = 0, unreferencedBlobCount = 0;
            for (const b of allBlobs) {
                newBases.delete(b.checksum);
                if (!referencedBlobs.has(b.checksum)) {
                    logicalBytes += b.size;
                    unreferencedBlobCount++;
                }
            }
            const newBaselineBytes = [...newBases.values()].reduce((a, b) => a + b, 0);
            const freeBytes = Number(db.prepare('PRAGMA page_size').get().page_size) * Number(db.prepare('PRAGMA freelist_count').get().freelist_count);
            const removableDbRevisions = allRevisions.map(r => r.revision).filter(r => !allPinned.has(r)).sort();
            return {
                currentRevision,
                pinnedRevisions: [...allPinned].sort(),
                fullPinnedRevisions: [...fullPinned].sort(),
                streamOnlyPinnedRevisions: [...streamPinned].sort(),
                prunableProjectionRevisions,
                removableDbRevisions,
                unreferencedBlobCount, logicalBytes, newBaselineBytes, freeBytes,
                legacyRollbackWindowOpen,
                protectedLegacyRevision,
            };
        });
        const dirBytes = (target) => {
            const st = fs.lstatSync(target);
            if (st.isSymbolicLink())
                fail('UNSAFE_PATH', `Symbolic link not allowed: ${target}`);
            if (st.isFile())
                return st.size;
            if (!st.isDirectory())
                return 0;
            let sum = 0;
            for (const entry of fs.readdirSync(target))
                sum += dirBytes(path.join(target, entry));
            return sum;
        };
        const revisionsDir = path.join(this.projectDir, 'revisions');
        const removableLegacyRevisionDirs = [];
        let estimatedLegacyBytes = 0;
        if (fs.existsSync(this.checkSafePath(revisionsDir))) {
            for (const name of fs.readdirSync(revisionsDir).sort()) {
                if (dbInfo.legacyRollbackWindowOpen &&
                    !pruneLegacyLayout &&
                    name === dbInfo.protectedLegacyRevision) {
                    continue;
                }
                const full = path.join(revisionsDir, name);
                estimatedLegacyBytes += dirBytes(full);
                removableLegacyRevisionDirs.push(name);
            }
        }
        const auditsDir = path.join(this.projectDir, 'audits');
        const removableLegacyAuditFiles = [];
        if (fs.existsSync(this.checkSafePath(auditsDir))) {
            for (const name of fs.readdirSync(auditsDir).sort()) {
                // Retain registration.json always; also retain legacy audits/*.json while the pre-write rollback window is open unless pruneLegacyLayout is requested.
                if (name === 'registration.json')
                    continue;
                if (dbInfo.legacyRollbackWindowOpen && !pruneLegacyLayout)
                    continue;
                const full = path.join(auditsDir, name);
                estimatedLegacyBytes += dirBytes(full);
                removableLegacyAuditFiles.push(name);
            }
        }
        return {
            ...dbInfo,
            removableLegacyRevisionDirs,
            removableLegacyAuditFiles,
            estimatedLegacyBytes,
            dbBytesBefore,
        };
    }
    executeCompaction(pruneLegacyLayout, beforeCommit, noVacuum = false) {
        const info = this.inspectCompaction(pruneLegacyLayout);
        // Pre-verify full projections on active/backup revisions and exact stream hashes on all historical audit revisions
        this.withReadDb(db => {
            const preMemo = new Map();
            for (const rev of info.fullPinnedRevisions) {
                this.verifyRevisionInDb(db, rev);
            }
            for (const rev of info.streamOnlyPinnedRevisions) {
                this.reconstructStreamRawInDb(db, rev, preMemo);
            }
        });
        let removedBlobs = 0, vacuumed = false, freeAfter = 0;
        this.withWriteDb(db => {
            db.exec('BEGIN IMMEDIATE;');
            let committedTx = false;
            try {
                db.exec(resetMaintenance);
                if (this.getMeta(db, 'storage_format') === 'sqlite-v2')
                    db.exec(maintenanceSchema);
                const pinnedSet = new Set(info.pinnedRevisions);
                const detachMemo = new Map();
                const insBlob = db.prepare('INSERT OR IGNORE INTO blobs (checksum, payload_json) VALUES (?, ?)');
                const detachParent = db.prepare('UPDATE revisions SET parent_revision = NULL, chain_depth = 0, base_events_checksum = ? WHERE revision = ?');
                // Detach any pinned revision whose parent_revision is about to be pruned
                for (const rev of info.pinnedRevisions) {
                    const row = this.getRevisionRowInDb(db, rev);
                    if (row.parent_revision !== null && !pinnedSet.has(row.parent_revision)) {
                        const { eventsInnerJson } = this.reconstructStreamRawInDb(db, rev, detachMemo);
                        const fullEventsJson = `[${eventsInnerJson}]`;
                        const fullEventsCsum = createHash('sha256').update(fullEventsJson, 'utf8').digest('hex');
                        insBlob.run(fullEventsCsum, fullEventsJson);
                        detachParent.run(fullEventsCsum, rev);
                    }
                }
                // Prune superseded projection pointers on historical stream-only revisions (retaining full stream lineage!)
                if (info.prunableProjectionRevisions.length > 0) {
                    const clearProj = db.prepare(`
            UPDATE revisions
            SET manifest_checksum = '', derived_map_json = '{}', modules_map_json = '{}', records_map_checksum = '', history_map_checksum = ''
            WHERE revision = ?
          `);
                    for (const rev of info.prunableProjectionRevisions) {
                        clearProj.run(rev);
                    }
                }
                const delRev = db.prepare('DELETE FROM revisions WHERE revision = ?');
                for (const rev of info.removableDbRevisions) {
                    delRev.run(rev);
                }
                // Recompute exact referenced blob set from remaining revisions
                const referencedBlobs = new Set();
                const remaining = db.prepare('SELECT * FROM revisions').all();
                for (const row of remaining) {
                    referencedBlobs.add(row.delta_events_checksum);
                    if (row.base_events_checksum)
                        referencedBlobs.add(row.base_events_checksum);
                    if (this.hasProjections(row)) {
                        for (const key of this.projectionRoots(db, row))
                            referencedBlobs.add(key);
                    }
                }
                const allBlobs = db.prepare('SELECT checksum FROM blobs').all();
                const delBlob = db.prepare('DELETE FROM blobs WHERE checksum = ?');
                for (const b of allBlobs) {
                    if (!referencedBlobs.has(b.checksum)) {
                        delBlob.run(b.checksum);
                        removedBlobs++;
                    }
                }
                beforeCommit?.();
                db.exec('COMMIT;');
                committedTx = true;
            }
            finally {
                if (!committedTx) {
                    try {
                        db.exec('ROLLBACK;');
                    }
                    catch { /* ignore */ }
                }
            }
            if (!noVacuum && (info.freeBytes || removedBlobs || info.removableDbRevisions.length || info.prunableProjectionRevisions.length)) {
                try {
                    db.exec('VACUUM;');
                    vacuumed = true;
                }
                catch {
                    fail('VACUUM_FAILED', 'Logical compact committed. Replan before retrying VACUUM.', { phase: 'vacuum', commit_state: 'committed' });
                }
            }
            freeAfter = Number(db.prepare('PRAGMA page_size').get().page_size) * Number(db.prepare('PRAGMA freelist_count').get().freelist_count);
        });
        // Post-verify every pinned revision (full views for active/backups + exact canonical stream hashes for all historical revisions)
        this.withReadDb(db => {
            const postMemo = new Map();
            for (const rev of info.fullPinnedRevisions) {
                this.verifyRevisionInDb(db, rev);
            }
            for (const rev of info.streamOnlyPinnedRevisions) {
                this.reconstructStreamRawInDb(db, rev, postMemo);
            }
        });
        // Now safely delete legacy on-disk folders/files
        const revisionsDir = path.join(this.projectDir, 'revisions');
        for (const name of info.removableLegacyRevisionDirs) {
            const target = this.checkSafePath(path.join(revisionsDir, name));
            if (fs.existsSync(target))
                fs.rmSync(target, { recursive: true });
        }
        if (fs.existsSync(revisionsDir) && fs.readdirSync(revisionsDir).length === 0) {
            fs.rmdirSync(revisionsDir);
        }
        const auditsDir = path.join(this.projectDir, 'audits');
        for (const name of info.removableLegacyAuditFiles) {
            const target = this.checkSafePath(path.join(auditsDir, name));
            if (fs.existsSync(target))
                fs.unlinkSync(target);
        }
        if (fs.existsSync(auditsDir) && fs.readdirSync(auditsDir).length === 0) {
            fs.rmdirSync(auditsDir);
        }
        const dbBytesAfter = fs.statSync(this.dbPath).size;
        const bytesBefore = info.dbBytesBefore + info.estimatedLegacyBytes;
        const bytesAfter = dbBytesAfter;
        return {
            revision: info.currentRevision,
            logical_reclaimable_bytes: info.logicalBytes, new_baseline_bytes: info.newBaselineBytes,
            net_logical_reclaimable_bytes: info.logicalBytes - info.newBaselineBytes,
            actual_db_shrink_bytes: info.dbBytesBefore - dbBytesAfter, db_bytes_after: dbBytesAfter, vacuumed, freelist_bytes_after: freeAfter,
            removed_projection_count: info.prunableProjectionRevisions.length,
            removed_db_revisions: info.removableDbRevisions.length,
            removed_blobs: removedBlobs,
            removed_legacy_revisions: info.removableLegacyRevisionDirs.length,
            removed_legacy_audits: info.removableLegacyAuditFiles.length,
            bytes_before: bytesBefore,
            bytes_after: bytesAfter,
            reclaimed_bytes: Math.max(0, bytesBefore - bytesAfter),
            legacy_rollback_window_open: info.legacyRollbackWindowOpen,
        };
    }
}
//# sourceMappingURL=sqlite-store.js.map