import { object, fields, invalid } from "./continuity.js";
import { RelayError } from "./model.js";
import { hash } from "./data.js";
export function policy(value) {
    const input = object(value);
    fields(input, ['state'], ['threshold_revisions', 'max_revisions', 'max_blobs', 'max_ms', 'retain_recent']);
    const state = input.state;
    if (state !== 'enabled' && state !== 'paused' && state !== 'revoked')
        invalid('INVALID_DATA', 'Select enabled, paused or revoked.');
    function amount(k, d, max) {
        const n = input[k] === undefined ? d : input[k];
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || n > max)
            invalid('INVALID_DATA', 'Invalid policy budget ' + k);
        return n;
    }
    const max_revisions = amount('max_revisions', 24, 256);
    if (state === 'enabled' && max_revisions < 2)
        invalid('INVALID_DATA', 'An enabled policy needs at least two revision units per batch.');
    return { state, threshold_revisions: amount('threshold_revisions', 8, 10000), max_revisions,
        max_blobs: amount('max_blobs', 128, 4096), max_ms: amount('max_ms', 40, 2000), retain_recent: amount('retain_recent', 2, 500) };
}
// The cache is only a source of candidates. Every deletion has to pass
// independent event and live-view checks inside the same write transaction.
export const resetMaintenance = `
 DROP TRIGGER IF EXISTS relay_dirty_update;
 DROP TRIGGER IF EXISTS relay_dirty_delete;
 DROP TRIGGER IF EXISTS relay_dirty_live;
 DROP TRIGGER IF EXISTS relay_dirty_count;
 DROP TABLE IF EXISTS relay_probe;
 DROP TABLE IF EXISTS relay_gc;
 DROP TABLE IF EXISTS relay_live;
`;
// v1 maintenance bypassed the store format check. Its positional six-column
// INSERT must fail, even before the first maintenance batch on a v2 database.
export const maintenanceSchema = `
 CREATE TABLE IF NOT EXISTS relay_gc(
   id INTEGER PRIMARY KEY, indexed INTEGER, retired INTEGER, swept INTEGER, last_run INTEGER, dirty INTEGER,
   layout INTEGER NOT NULL CHECK(layout=2), sweep_debt INTEGER NOT NULL DEFAULT 0,
   rescan INTEGER NOT NULL DEFAULT 0
 );
`;
const init = `
 ${maintenanceSchema}
 INSERT OR IGNORE INTO relay_gc VALUES(1,0,0,0,0,0,2,0,0);
 CREATE INDEX IF NOT EXISTS relay_delta ON revisions(delta_events_checksum);
 CREATE INDEX IF NOT EXISTS relay_base ON revisions(base_events_checksum) WHERE base_events_checksum IS NOT NULL;
 CREATE TABLE IF NOT EXISTS relay_probe(
   id INTEGER PRIMARY KEY CHECK(id=1), token TEXT NOT NULL, through INTEGER NOT NULL, blocked INTEGER NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS relay_live(checksum TEXT PRIMARY KEY,n INTEGER NOT NULL CHECK(n>=0)) WITHOUT ROWID;
 CREATE INDEX IF NOT EXISTS relay_unused ON relay_live(n) WHERE n=0;
 CREATE TRIGGER IF NOT EXISTS relay_dirty_live AFTER DELETE ON relay_live WHEN OLD.n>0
   BEGIN UPDATE relay_gc SET dirty=1; END;
 CREATE TRIGGER IF NOT EXISTS relay_dirty_count AFTER UPDATE OF n ON relay_live WHEN OLD.n<>NEW.n
   BEGIN UPDATE relay_gc SET dirty=1 WHERE dirty=0; END;
 CREATE TRIGGER IF NOT EXISTS relay_dirty_update AFTER UPDATE ON revisions BEGIN UPDATE relay_gc SET dirty=1; END;
 CREATE TRIGGER IF NOT EXISTS relay_dirty_delete AFTER DELETE ON revisions BEGIN UPDATE relay_gc SET dirty=1; END;
 CREATE INDEX IF NOT EXISTS relay_backup_before ON backups(before_revision);
 CREATE INDEX IF NOT EXISTS relay_backup_after ON backups(after_revision);
`;
// Check the exact objects created by init. Missing schema elements still
// take the original idempotent installation path under BEGIN IMMEDIATE.
const installed = `SELECT count(*) AS n FROM sqlite_master WHERE
    (type='table' AND name IN ('relay_gc','relay_probe','relay_live')) OR
    (type='index' AND name IN ('relay_delta','relay_base','relay_unused','relay_backup_before','relay_backup_after')) OR
    (type='trigger' AND name IN ('relay_dirty_live','relay_dirty_count','relay_dirty_update','relay_dirty_delete'))`;
// The cache and cursor belong together. A missing cache with an advanced
// watermark must never be mistaken for an empty set of live objects.
export function maintenanceState(db, incremental = true) {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?");
    const hasWatermark = !!table.get('relay_gc');
    const gc = hasWatermark ? db.prepare('SELECT * FROM relay_gc WHERE id=1').get() : undefined;
    const hasLive = !!table.get('relay_live');
    const missing = !gc ? hasLive : Number(gc.indexed) > 0 && (!hasLive || !db.prepare('SELECT 1 FROM relay_live LIMIT 1').get());
    const incompatible = incremental && (!hasWatermark || (gc !== undefined && gc.layout !== 2));
    return { gc, dirty: missing || incompatible || !!gc?.dirty };
}
// Also guards existing v2 databases against the earlier seven-column
// positional INSERT. Altering the progress table never rewrites event data.
export function upgradeMaintenanceSchema(db) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('relay_gc') WHERE name='rescan'").get()) {
        db.exec('ALTER TABLE relay_gc ADD COLUMN sweep_debt INTEGER NOT NULL DEFAULT 0;');
        db.exec('ALTER TABLE relay_gc ADD COLUMN rescan INTEGER NOT NULL DEFAULT 0;');
    }
}
export function batch(db, p, start, roots, verify, catchUp = false) {
    const expired = () => performance.now() - start >= p.max_ms;
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE;');
    let units = 0, pruned = 0, removed = 0, inspected = 0, committed = false;
    const conflict = {};
    const report = (status) => ({ status, units, pruned, removed, inspected, elapsed_ms: Math.ceil(performance.now() - start) });
    try {
        const initial = maintenanceState(db);
        if (initial.dirty)
            throw new RelayError('STALE_MAINTENANCE', 'Reference cache missing. Refresh with manual compact.');
        if (!initial.gc || !('rescan' in initial.gc) || db.prepare(installed).get()?.n !== 12) {
            upgradeMaintenanceSchema(db);
            db.exec(init);
        }
        db.exec('SAVEPOINT work');
        const state = db.prepare('SELECT * FROM relay_gc WHERE id=1').get();
        const high = Number(db.prepare('SELECT max(rowid) AS id FROM revisions').get().id);
        // rowid is an ordered cursor, not a count. Manual compaction can leave
        // arbitrarily large holes. Both probes are bounded by the policy limits.
        const boundary = db.prepare(`SELECT min(seq) AS first FROM
     (SELECT rowid AS seq FROM revisions WHERE rowid<=? ORDER BY rowid DESC LIMIT ?)`);
        const keepFrom = (end) => Number(boundary.get(end, p.retain_recent).first ?? 0);
        const pendingBefore = (cut) => !!db.prepare('SELECT 1 FROM revisions WHERE rowid>? AND rowid<? LIMIT 1')
            .get(state.retired, cut);
        const thresholdReached = high - state.last_run >= p.threshold_revisions &&
            !!db.prepare('SELECT 1 FROM revisions WHERE rowid>? ORDER BY rowid LIMIT 1 OFFSET ?')
                .get(state.last_run, p.threshold_revisions - 1);
        if (!catchUp && !thresholdReached && !state.sweep_debt && !state.swept && !db.prepare('SELECT 1 FROM relay_probe').get() && state.indexed >= state.last_run && !pendingBefore(keepFrom(state.last_run))) {
            db.exec('COMMIT');
            committed = true;
            return report('below_threshold');
        }
        const keep = keepFrom(high);
        const active = db.prepare("SELECT value FROM store_meta WHERE key='current_revision'").get()?.value;
        if (!active)
            invalid('CORRUPT_STORE', 'No current revision.');
        const pinned = db.prepare('SELECT 1 FROM backups WHERE before_revision=? OR after_revision=? LIMIT 1');
        const next = db.prepare('SELECT rowid,revision,manifest_checksum FROM revisions WHERE rowid>? ORDER BY rowid LIMIT 1');
        const add = db.prepare('INSERT INTO relay_live VALUES(?,1) ON CONFLICT(checksum) DO UPDATE SET n=n+1');
        const dec = db.prepare('UPDATE relay_live SET n=n-1 WHERE checksum=? AND n>0');
        const clear = db.prepare("UPDATE revisions SET manifest_checksum='',derived_map_json='{}',modules_map_json='{}',records_map_checksum='',history_map_checksum='' WHERE revision=?");
        const stop = {};
        // A slow first unit must finish or the same revision could starve on
        // every restart. Subsequent units can be rolled back at the deadline.
        const timedOut = () => (units > 0 || inspected > 0) && expired();
        function unit(action) {
            db.exec('SAVEPOINT one');
            try {
                action();
                if (timedOut())
                    throw stop;
                db.exec('RELEASE one');
                return true;
            }
            catch (e) {
                db.exec('ROLLBACK TO one; RELEASE one');
                if (e === stop)
                    return false;
                throw e;
            }
        }
        // A count can only veto a deletion. Independently check both event
        // indexes and the materialized projections, including the unindexed tail.
        const delta = db.prepare('SELECT rowid FROM revisions WHERE delta_events_checksum=? ORDER BY rowid LIMIT 1');
        const base = db.prepare('SELECT rowid FROM revisions WHERE base_events_checksum=? ORDER BY rowid LIMIT 1');
        const forget = db.prepare('DELETE FROM relay_live WHERE checksum=? AND n=0');
        const del = db.prepare('DELETE FROM blobs WHERE checksum=?');
        const unused = db.prepare('SELECT checksum FROM relay_live WHERE n=0 ORDER BY checksum LIMIT ?');
        const scan = db.prepare(`SELECT b.rowid,b.checksum,l.n FROM blobs b
     LEFT JOIN relay_live l ON l.checksum=b.checksum WHERE b.rowid>? ORDER BY b.rowid LIMIT ?`);
        const tail = db.prepare('SELECT rowid,revision,manifest_checksum FROM revisions WHERE rowid>? ORDER BY rowid LIMIT 16');
        const pinnedViews = db.prepare(`SELECT rowid,revision,manifest_checksum FROM revisions WHERE revision IN (
     SELECT ? UNION SELECT before_revision FROM backups UNION SELECT after_revision FROM backups)`);
        const probe = db.prepare('SELECT * FROM relay_probe WHERE id=1');
        const saveProbe = db.prepare('INSERT OR REPLACE INTO relay_probe VALUES(1,?,?,?)');
        let held;
        let finished = false, deferred = false;
        function addView(map, row) {
            if (!row.manifest_checksum)
                return;
            for (const key of roots(row.revision, false)) {
                if ((map.get(key) ?? Infinity) > row.rowid)
                    map.set(key, row.rowid);
            }
        }
        // Large backlogs must not turn a sweep into a full revision scan. Resume
        // a packet against the immutable tail, binding the cursor to the exact
        // keys and retaining vetoes only. Updates/deletes invalidate the cache.
        // Always recheck CURRENT and *both* ends of every backup at deletion time.
        function checkViews(keys) {
            const prior = probe.get();
            const resume = prior && Number(prior.through) <= high && prior.token === hash([keys, prior.through, prior.blocked]);
            const from = resume ? Math.max(state.retired, Number(prior.through)) : state.retired;
            let blocked = resume ? Number(prior.blocked) : 0;
            const views = new Map();
            const rows = tail.all(from);
            for (const row of rows)
                addView(views, row);
            const through = rows.at(-1)?.rowid ?? high;
            if (through < high) {
                for (const [n, k] of keys.entries()) {
                    const seq = views.get(k);
                    if (seq === undefined)
                        continue;
                    if (seq <= state.indexed)
                        throw conflict;
                    blocked |= 1 << n;
                }
                saveProbe.run(hash([keys, through, blocked]), through, blocked);
                return undefined;
            }
            if (prior)
                db.exec('DELETE FROM relay_probe');
            for (const row of pinnedViews.all(String(active))) {
                if (row.rowid <= from)
                    addView(views, row);
            }
            for (const [n, k] of keys.entries())
                if ((blocked & (1 << n)) && !views.has(k))
                    views.set(k, Infinity);
            if (!resume)
                held = views;
            return views;
        }
        // Bound the interval between sweep opportunities even when every
        // revision uses the whole soft deadline. When there is a long queue
        // prioritize retirement to shorten subsequent independent tail proofs.
        // The rowid distance affects scheduling only, never eligibility.
        const sweepAfter = high - state.retired > 8 ? 7 : 3;
        function sweep() {
            while (!finished && !deferred && inspected < p.max_blobs && !timedOut()) {
                const size = Math.min(16, p.max_blobs - inspected);
                const zeros = unused.all(size);
                let rows = zeros;
                if (!rows.length) {
                    // After indexing is complete, a scan often encounters only positive
                    // vetoes. Charge every visited row to max_blobs, including vetoes,
                    // and still send at most 16 candidates for independent proof.
                    const limit = catchUp && state.indexed === high
                        ? Math.min(64, p.max_blobs - inspected) : size;
                    let candidates = 0;
                    rows = [];
                    for (const row of scan.iterate(state.swept, limit)) {
                        rows.push(row);
                        if (!row.n && ++candidates === size)
                            break;
                    }
                }
                if (!rows.length) {
                    state.swept = 0;
                    db.exec('DELETE FROM relay_probe');
                    // A previously unindexed view can be retired without ever adding
                    // counts. Revisit its skipped blobs once before declaring completion.
                    if (state.rescan) {
                        state.rescan = 0;
                        deferred = true;
                    }
                    else
                        finished = true;
                    break;
                }
                inspected += rows.length;
                const candidates = rows.filter(row => !row.n).map(row => String(row.checksum));
                const victims = [];
                for (const key of candidates) {
                    const event = Math.min(Number(delta.get(key)?.rowid ?? Infinity), Number(base.get(key)?.rowid ?? Infinity));
                    if (event <= state.indexed)
                        throw conflict;
                    if (event === Infinity)
                        victims.push(key);
                }
                if (victims.length) {
                    const views = held ?? checkViews(victims);
                    if (!views) {
                        deferred = true;
                        break;
                    }
                    for (const key of victims) {
                        const seq = views.get(key);
                        if (seq !== undefined && seq <= state.indexed)
                            throw conflict;
                        if (seq === undefined)
                            removed += Number(del.run(key).changes);
                        else
                            state.rescan = 1;
                    }
                }
                // Reuse by unindexed rows is legitimate. Their own indexing pass
                // will recreate a positive count, so discard any stale zero hint.
                for (const key of candidates)
                    forget.run(key);
                if (!zeros.length)
                    state.swept = Number(rows.at(-1).rowid);
            }
        }
        if (state.sweep_debt >= sweepAfter)
            sweep();
        while (units < p.max_revisions && !timedOut()) {
            // Finish an already indexed, eligible prefix before chasing newer writes.
            const oldest = next.get(state.retired);
            const retireIndexed = oldest && oldest.rowid < keep && oldest.rowid <= state.indexed;
            const indexing = !retireIndexed;
            const row = retireIndexed ? oldest : next.get(state.indexed);
            if (!row)
                break;
            // During catch-up, retire an eligible prefix in the same unit as
            // indexing. Do not let a small budget indefinitely defer old projections.
            const retire = !indexing || (state.indexed === state.retired && row.rowid < keep);
            const prune = retire && !!row.manifest_checksum && row.revision !== active && !pinned.get(row.revision, row.revision);
            if (!unit(() => {
                if (prune) {
                    verify(row.revision);
                    if (timedOut())
                        throw stop;
                    if (indexing)
                        clear.run(row.revision);
                }
                if (indexing || prune) {
                    let count = 0;
                    for (const key of roots(row.revision, indexing)) {
                        if (++count % 32 === 0 && timedOut())
                            throw stop;
                        if (indexing)
                            add.run(key);
                        else if (!dec.run(key).changes)
                            throw conflict;
                    }
                }
                if (prune && !indexing)
                    clear.run(row.revision);
            }))
                break;
            if (indexing)
                state.indexed = row.rowid;
            if (retire) {
                state.retired = row.rowid;
                if (prune)
                    pruned++;
            }
            units++;
        }
        // The preemption pass may have seen projections since cleared. Never
        // reuse those facts across retirement or after advancing the watermark.
        held = undefined;
        // A stale partial pass would need a full rescan after it reaches the end.
        // Once all live roots have been indexed and retirement is caught up,
        // restart immediately from zero. Only abandon partial *negative* evidence.
        // No key is skipped and no probe veto is used for a new set of victims.
        if (state.rescan && state.indexed === high && !pendingBefore(keep)) {
            state.swept = 0;
            state.rescan = 0;
            db.exec('DELETE FROM relay_probe');
            finished = false;
        }
        if (pruned)
            finished = false;
        if (!deferred)
            sweep();
        const pending = state.indexed < high || pendingBefore(keep) || !finished;
        const debt = finished ? 0 : deferred && !state.swept ? 1 : inspected ? 0 : Math.min(sweepAfter, state.sweep_debt + 1);
        db.prepare('UPDATE relay_gc SET indexed=?, retired=?, swept=?, last_run=?,dirty=0,sweep_debt=?,rescan=? WHERE id=1').run(state.indexed, state.retired, state.swept, high, debt, state.rescan);
        db.exec('COMMIT');
        committed = true;
        return report(pending ? 'budget_exhausted' : 'completed');
    }
    catch (error) {
        if (error !== conflict)
            throw error;
        // Preserve only the diagnostic. An earlier victim in the same batch
        // must not disappear if a later candidate contradicts the cache.
        db.exec('ROLLBACK TO work; RELEASE work; UPDATE relay_gc SET dirty=1 WHERE id=1; COMMIT');
        committed = true;
        throw new RelayError('STALE_MAINTENANCE', 'Reference counts disagree with retained data. Review compact-plan.');
    }
    finally {
        if (!committed)
            db.exec('ROLLBACK');
    }
}
//# sourceMappingURL=maintenance.js.map