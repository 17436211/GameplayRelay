import { object, fields, invalid } from "./continuity.js";
import { RelayError } from "./model.js";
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
// Refcounts are a rebuildable cache. A watermark prevents sweeping before *every*
// revision through the current high water mark has been indexed. No business
// transaction depends on this cache. Manual rewrite/compaction invalidates it.
export const resetMaintenance = `
 DROP TRIGGER IF EXISTS relay_dirty_update;
 DROP TRIGGER IF EXISTS relay_dirty_delete;
 DROP TABLE IF EXISTS relay_gc;
 DROP TABLE IF EXISTS relay_live;
`;
// v1 maintenance bypassed the store format check. Its positional six-column
// INSERT must fail, even before the first maintenance batch on a v2 database.
export const maintenanceSchema = `
 CREATE TABLE IF NOT EXISTS relay_gc(
   id INTEGER PRIMARY KEY, indexed INTEGER, retired INTEGER, swept INTEGER, last_run INTEGER, dirty INTEGER,
   layout INTEGER NOT NULL CHECK(layout=2)
 );
`;
const init = `
 ${maintenanceSchema}
 INSERT OR IGNORE INTO relay_gc VALUES(1,0,0,0,0,0,2);
 CREATE TABLE IF NOT EXISTS relay_live(checksum TEXT PRIMARY KEY,n INTEGER NOT NULL CHECK(n>=0)) WITHOUT ROWID;
 CREATE INDEX IF NOT EXISTS relay_unused ON relay_live(n) WHERE n=0;
 CREATE TRIGGER IF NOT EXISTS relay_dirty_live AFTER DELETE ON relay_live WHEN OLD.n>0
   BEGIN UPDATE relay_gc SET dirty=1; END;
 CREATE TRIGGER IF NOT EXISTS relay_dirty_update AFTER UPDATE ON revisions BEGIN UPDATE relay_gc SET dirty=1; END;
 CREATE TRIGGER IF NOT EXISTS relay_dirty_delete AFTER DELETE ON revisions BEGIN UPDATE relay_gc SET dirty=1; END;
 CREATE INDEX IF NOT EXISTS relay_backup_before ON backups(before_revision);
 CREATE INDEX IF NOT EXISTS relay_backup_after ON backups(after_revision);
`;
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
export function batch(db, p, start, roots, verify, catchUp = false) {
    const expired = () => performance.now() - start >= p.max_ms;
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE;');
    let units = 0, pruned = 0, removed = 0, inspected = 0, committed = false;
    const report = (status) => ({ status, units, pruned, removed, inspected, elapsed_ms: Math.ceil(performance.now() - start) });
    try {
        if (maintenanceState(db).dirty)
            throw new RelayError('STALE_MAINTENANCE', 'Reference cache missing. Refresh with manual compact.');
        db.exec(init);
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
        if (!catchUp && !thresholdReached && state.indexed >= state.last_run && !pendingBefore(keepFrom(state.last_run))) {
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
        const timedOut = () => units > 0 && expired();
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
                            invalid('CORRUPT_STORE', 'Inconsistent reference count.');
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
        if (state.indexed === high) {
            const unused = db.prepare('SELECT checksum FROM relay_live WHERE n=0 LIMIT 1');
            const sweep = db.prepare('SELECT rowid,checksum FROM blobs WHERE rowid>? ORDER BY rowid LIMIT 1');
            const referenced = db.prepare('SELECT 1 FROM relay_live WHERE checksum=? AND n>0');
            const forget = db.prepare('DELETE FROM relay_live WHERE checksum=? AND n=0');
            const del = db.prepare('DELETE FROM blobs WHERE checksum=?');
            while (inspected < p.max_blobs && ((!units && !inspected) || !expired())) {
                const victim = unused.get() ?? sweep.get(state.swept);
                if (!victim) {
                    state.swept = 0;
                    break;
                }
                if (victim.rowid !== undefined)
                    state.swept = Number(victim.rowid);
                inspected++;
                if (!referenced.get(victim.checksum)) {
                    removed += Number(del.run(victim.checksum).changes);
                    forget.run(victim.checksum);
                }
            }
        }
        db.prepare('UPDATE relay_gc SET indexed=?, retired=?, swept=?, last_run=?,dirty=0 WHERE id=1').run(state.indexed, state.retired, state.swept, high);
        const pending = state.indexed < high || pendingBefore(keep) || inspected === p.max_blobs;
        db.exec('COMMIT');
        committed = true;
        return report(expired() || pending ? 'budget_exhausted' : 'completed');
    }
    finally {
        if (!committed)
            db.exec('ROLLBACK');
    }
}
//# sourceMappingURL=maintenance.js.map