// TEST ONLY. See docs/m2-review-bench.md. Never open a caller's Memory.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {authorization, id, manage, seed, source_ref} from '../tests/handoff-fixture.ts';
import {hash} from '../dist/data.js';
import {discoveryChildren} from '../dist/discovery-storage.js';

const rounds = 100;
const body = i => ('TEST ONLY paper revision ' + i + ' ').padEnd(19_968, 'x');
const budget = {state:'enabled', threshold_revisions:1, max_revisions:2, max_blobs:64, max_ms:1, retain_recent:2};
const builds = new Set();
async function build(cli, expected) {
  assert.ok(cli && basename(cli)==='cli.js', 'Supply the baseline paths from docs/m2-review-bench.md');
  const dir = dirname(realpathSync(cli));
  assert.ok(!builds.has(dir), 'Use separate builds for each version.');
  builds.add(dir);
  const load = name => import(pathToFileURL(join(dir, name + '.js')).href);
  const {CLI_VERSION} = await load('version');
  assert.equal(CLI_VERSION, expected);
  const {Store, compileSnapshot} = await load('store');
  const {SqliteProjectStore} = await load('sqlite-store');
  return {Store, sqlite: dir => new SqliteProjectStore(dir, id, p => p, compileSnapshot)};
}

function isolated(build, run) {
  const root = mkdtempSync(join(tmpdir(), 'relay-test-only-review-'));
  try {
    const mem = join(root,'memory'), workspace = join(root,'work');
    mkdirSync(workspace);
    const s = new build.Store(mem);
    s.register(id,workspace);
    return run({s, root, mem, sql:build.sqlite(join(mem,'projects',id))});
  } finally { rmSync(root,{recursive:true,force:true}); }
}

function dbRead(path, fn) {
  const db = new DatabaseSync(path,{readOnly:true});
  try { return fn(db); } finally { db.close(); }
}

function request(revision, i, knowledge, expected_version) {
  return {
    request_id:'paper-batch-'+i, base_revision:revision, authorization,
    events:[{type:'put_knowledge', id:'paper-event-'+i, recorded_at:'2025-02-01T00:00:00Z',
      knowledge, expected_version, source_ref}]
  };
}

function timed(samples, action) {
  const start = performance.now();
  const value = action();
  samples.push(performance.now() - start);
  return value;
}
function ms(samples) {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a,b)=>a-b);
  const q = p => Number(sorted[Math.ceil(sorted.length * p) - 1].toFixed(3));
  return {n:sorted.length, p50:q(0.50), p95:q(0.95)};
}
const reduction = (before,after) => Number((100 * (1 - after / before)).toFixed(2));

// Attribute the actual new objects in the product DB, independently of SQLite
// page rounding. Do not charge a reused digest twice, even across revisions.
function discoveryGrowth(db) {
  const blob = db.prepare('SELECT payload_json FROM blobs WHERE checksum=?');
  const raw = key => blob.get(key).payload_json;
  const seen = new Set();
  const revisions = db.prepare('SELECT derived_map_json FROM revisions ORDER BY rowid').all();
  assert.equal(revisions.length, rounds+1);
  let payloadBytes=0, keyBytes=0, pointerBytes=0, objects=0;
  for (const [i,row] of revisions.entries()) {
    const key = JSON.parse(row.derived_map_json).discovery;
    if (i) pointerBytes += Buffer.byteLength(key);
    for (const digest of [key, ...discoveryChildren(key,raw,id)]) {
      if (i && !seen.has(digest)) {
        objects++;
        payloadBytes += Buffer.byteLength(raw(digest));
        keyBytes += Buffer.byteLength(digest);
      }
      seen.add(digest);
    }
  }
  return {objects, payloadBytes, keyBytes, pointerBytes, totalBytes:payloadBytes+keyBytes+pointerBytes};
}

function sparse(build) {
  return isolated(build, ({s,sql})=>{
    const initial = seed(512,0,true);
    const knowledge = initial.events.filter(e=>e.type==='put_knowledge').map(e=>e.knowledge);
    let revision = s.append(id,initial).revision;
    const path = sql.dbPath, initialBytes = statSync(path).size;
    const writes=[], reads=[], handoff=[], layered=[], digests=[];
    digests.push(hash(sql.queryDerivedIndex('discovery').data));
    for (let i=1; i<=rounds; i++) {
      // Stride 73 visits 100 distinct records in a deterministic order.
      const k = knowledge[((i-1)*73) % knowledge.length];
      const update = {...k, body:('TEST ONLY sparse change '+i+' ').padEnd(1024,'x')};
      const input = request(revision,i,update,1);
      const receipt = timed(writes,()=>s.append(id,input));
      assert.equal(receipt.changed,true);
      revision = receipt.revision;
      const snapshot = timed(reads,()=>sql.queryDerivedIndex('discovery'));
      assert.equal(snapshot.revision,revision);
      digests.push(hash(snapshot.data));
      if (s.handoff) {
        const page = timed(handoff,()=>s.handoff(id,{}));
        assert.equal(page.base_revision,revision);
        assert.equal(page.task.id,'lamp');
        const restore = timed(layered,()=>s.layered(id,{}));
        assert.equal(restore.revision,revision);
        assert.equal(restore.ready_for_requested_action,true);
      }
    }
    const dbBytes = statSync(path).size;
    const {stream} = s.exportStream(id);
    return {initialBytes, dbBytes, growthBytes:dbBytes-initialBytes, events:hash(stream.events),
      discovery:dbRead(path,discoveryGrowth), snapshots:hash(digests),
      appendMs:ms(writes), discoveryMs:ms(reads), handoffMs:ms(handoff), layeredMs:ms(layered)};
  });
}

function runSparse(baseline,review,fixed) {
  const original=sparse(baseline), before=sparse(review), after=sparse(fixed);
  for (const result of [before,after]) {
    assert.equal(result.events,original.events);
    assert.equal(result.snapshots,original.snapshots);
  }
  const storageDropPct = reduction(original.discovery.totalBytes,after.discovery.totalBytes);
  const payloadDropPct = reduction(original.discovery.payloadBytes,after.discovery.payloadBytes);
  console.log(JSON.stringify({scenario:'G', knowledge:512, rounds, original, before, after, storageDropPct, payloadDropPct}));
  for (const field of ['payloadBytes','totalBytes']) {
    assert.ok(after.discovery[field]*10<=original.discovery[field], 'Discovery growth reduction must be at least 90%.');
  }
}

// Record every history digest when it first becomes visible. At a checkpoint,
// count only objects still resident, including retired but unswept blobs.
function inventory() {
  const maps = new Set(), leaves = new Set(), hot = new Set();
  function observe(path,revision) {
    dbRead(path,db=>{
      const row = db.prepare('SELECT history_map_checksum AS key FROM revisions WHERE revision=?').get(revision);
      maps.add(row.key);
      const map = JSON.parse(db.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(row.key).payload_json);
      assert.ok(Object.hasOwn(map,'paper-0'));
      for (const [record,entry] of Object.entries(map)) {
        for (const digest of Array.isArray(entry) ? entry : [entry]) {
          assert.match(digest,/^[a-f0-9]{64}$/);
          leaves.add(digest);
          if (record==='paper-0') hot.add(digest);
        }
      }
    });
  }
  function sizes(db) {
    const get = db.prepare('SELECT length(CAST(payload_json AS BLOB)) AS bytes FROM blobs WHERE checksum=?');
    const sum = keys => Array.from(keys).reduce((n,key)=>n+(get.get(key)?.bytes??0),0);
    const leafBytes = sum(leaves), mapBytes = sum(maps);
    return {leafBytes, hotLeafBytes:sum(hot), mapBytes, historyBytes:leafBytes+mapBytes};
  }
  return {observe,sizes};
}

function measureFile(path, history, managed) {
  return dbRead(path,db=>{
    const freePages = db.prepare('PRAGMA freelist_count').get().freelist_count;
    const pageSize = db.prepare('PRAGMA page_size').get().page_size;
    const full = db.prepare("SELECT count(*) AS n FROM revisions WHERE manifest_checksum<>''").get().n;
    const progress = managed ? db.prepare('SELECT indexed,retired,swept FROM relay_gc WHERE id=1').get() : null;
    return {dbBytes:statSync(path).size, freePages, freeBytes:freePages*pageSize, ...history.sizes(db),
      full, progress};
  });
}

function checkHistory(sql,revision,i) {
  const snapshot = sql.readPinnedHistory(['paper-0']);
  assert.equal(snapshot.revision,revision);
  const versions = snapshot.entries.get('paper-0');
  assert.equal(versions.length,i+1);
  for (const [j,v] of versions.entries()) {
    assert.equal(v.record.version,j+1);
    assert.equal(v.record.data.body,body(j));
  }
}

function catchUp(build, root, mem, history, revision, i) {
  // Pausing the measured writer every 25 rounds to catch up would hide
  // starvation. Use a separate, closed copy for all but the last sample.
  const target = i===rounds ? mem : join(root,'catchup-'+i);
  if (target!==mem) cpSync(mem,target,{recursive:true});
  try {
    const s = new build.Store(target), sql = build.sqlite(join(target,'projects',id));
    const limit = 2048;
    let batches=0, removed=0, completed=false;
    while (batches<limit) {
      const {maintenance} = s.runMaintenance(id);
      batches++;
      removed+=maintenance.removed;
      if (maintenance.status==='completed') {
        completed=true;
        break;
      }
      assert.equal(maintenance.status,'budget_exhausted');
    }
    const after = measureFile(sql.dbPath,history,true);
    // The fixture has exactly i+1 revision rows, no holes and no backups.
    if (completed) {
      assert.equal(after.progress.indexed,i+1);
      assert.equal(after.progress.retired,i+1-budget.retain_recent);
      assert.equal(after.full,budget.retain_recent);
    }
    checkHistory(sql,revision,i);
    return {batches, removed, completed, after};
  } finally { if (target!==mem) rmSync(target,{recursive:true,force:true}); }
}

function hot(build,managed) {
  return isolated(build,({s,sql,root,mem})=>{
    const initial=seed(1);
    const record=initial.events.find(e=>e.type==='put_knowledge').knowledge;
    record.body=body(0);
    let revision=s.append(id,initial).revision;
    const path=sql.dbPath, history=inventory();
    history.observe(path,revision);
    const initialBytes=statSync(path).size;
    if (managed) s.maintenancePolicy(id,{...budget,authorization:manage});
    const samples=[], writes=[], replays=[];
    let autoRemoved=0, autoPruned=0, quarterRemoved=0;
    for(let i=1; i<=rounds; i++) {
      const input=request(revision,i,{...record,body:body(i)},i);
      const receipt=timed(writes,()=>s.append(id,input));
      assert.equal(receipt.changed,true);
      if (managed) {
        const b=receipt.maintenance;
        assert.ok(['completed','budget_exhausted'].includes(b.status), JSON.stringify(b));
        autoRemoved+=b.removed;
        quarterRemoved+=b.removed;
        autoPruned+=b.pruned;
      }
      revision=receipt.revision;
      history.observe(path,revision);
      if ([1,50,100].includes(i)) replays.push({i,input,revision});
      if (i%25===0) {
        const file=measureFile(path,history,managed);
        checkHistory(sql,revision,i);
        const catchup=managed ? catchUp(build,root,mem,history,revision,i) : null;
        samples.push({i, ...file, appendMs:ms(writes.slice(-25)), autoPruned, autoRemoved, quarterRemoved, catchup});
        quarterRemoved=0;
      }
    }
    const replayed = replays.map(({i,input,revision:target})=>{
      const receipt=s.appendVerified(id,input);
      assert.equal(receipt.changed,false);
      assert.equal(receipt.replayed,true);
      assert.equal(receipt.committed_revision,target);
      assert.equal(receipt.verification.status,'passed');
      return {i, mode:receipt.verification.mode};
    });
    assert.deepEqual(replayed.map(r=>r.i),[1,50,100]);
    const exported=s.exportStream(id);
    assert.equal(exported.revision,revision);
    assert.equal(exported.stream.events.length,initial.events.length+rounds);
    assert.equal(s.layered(id,{}).ready_for_requested_action,true);
    dbRead(path,db=>{
      assert.equal(db.prepare('SELECT count(*) AS n FROM audit_log').get().n,rounds+1);
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    });
    return {initialBytes, events:hash(exported.stream.events), appendMs:ms(writes), samples, replayed};
  });
}

function runHot(review,fixed) {
  for(const managed of [false,true]) {
    const before=hot(review,managed), after=hot(fixed,managed);
    assert.equal(before.events,after.events);
    const a=before.samples.at(-1), b=after.samples.at(-1);
    console.log(JSON.stringify({scenario:'hot', rounds, bodyBytes:Buffer.byteLength(body(0)),
      policy:managed?budget:null, before, after,
      historyDropPct:reduction(a.historyBytes,b.historyBytes), fileDropPct:reduction(a.dbBytes,b.dbBytes)}));
    if (!managed) {
      assert.ok(b.historyBytes<a.historyBytes && b.dbBytes<a.dbBytes,'Hot history must save storage without maintenance.');
    } else {
      assert.ok(b.autoRemoved>0,'No cleanup during continuous updates.');
      assert.ok(after.samples.every(x=>x.catchup.completed),'Catch-up did not finish within its batch limit.');
    }
  }
}

const scenario = process.argv[2] ?? 'all';
assert.ok(['all','G','hot'].includes(scenario),'Expected G, hot or all.');
const review = await build(process.env.RELAY_REVIEW_CLI,'1.0.0');
const fixed = await build(fileURLToPath(new URL('../dist/cli.js', import.meta.url)),'1.0.0');
if (scenario!=='hot') runSparse(await build(process.env.RELAY_BASELINE_CLI,'0.6.1'), review, fixed);
if (scenario!=='G') runHot(review,fixed);
