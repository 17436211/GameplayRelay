// TEST ONLY. One process per series so RSS high-water marks do not leak
// between policies. Never accept a Memory path or an existing workspace.
// node scripts/bench-m3-long.mjs G|H off|default|low [1000] [--profile|--maintenance-profile]
import assert from 'node:assert/strict';
import {cpSync, mkdirSync, mkdtempSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {DatabaseSync} from 'node:sqlite';
import {authorization, id, manage, seed, source_ref} from '../tests/handoff-fixture.ts';

const args = process.argv.slice(2);
const profiled = args.at(-1) === '--profile';
const traceMaintenance = args.at(-1) === '--maintenance-profile';
if (profiled || traceMaintenance) args.pop();
const [workload, policy, count = '1000'] = args;
const rounds = Number(count);
assert.ok(['G','H'].includes(workload) && ['off','default','low'].includes(policy) &&
  args.length <= 3 && Number.isInteger(rounds) && rounds >= 2 && rounds <= 1000,
  'Expected G|H off|default|low [2..1000] [--profile|--maintenance-profile]');
const timer = profiled ? await import('./bench-m3-profile-timer.mjs') : null;
timer?.instrument();
assert.ok(!traceMaintenance || policy!=='off','Maintenance attribution requires an enabled policy.');
const unitTimer=traceMaintenance ? await import('./bench-m3-maintenance-profile.mjs') : null;
const hooks=unitTimer?.instrument();
const {Store} = await import('../dist/store.js');
hooks?.deregister();
// The frozen M2 writer predates deep diagnosis. Use the same read-only
// inspector for both sides. No path to a user database is accepted.
const inspector = process.env.RELAY_INSPECT_CLI
  ? pathToFileURL(process.env.RELAY_INSPECT_CLI) : new URL('../dist/cli.js',import.meta.url);
const {Store:Inspector,compileSnapshot} = await import(new URL('store.js',inspector));
const {SqliteProjectStore} = await import(new URL('sqlite-store.js',inspector));
const budget = policy === 'off' ? null : {
  state:'enabled', retain_recent:2, ...(policy === 'low'
    ? {threshold_revisions:1, max_revisions:2, max_blobs:64, max_ms:1}
    : {threshold_revisions:8, max_revisions:24, max_blobs:128, max_ms:40})
};
const sparse = workload === 'G';
const body = i => sparse
  ? ('TEST ONLY sparse change ' + i + ' ').padEnd(1024, 'x')
  : ('TEST ONLY paper revision ' + i + ' ').padEnd(19_968, 'x');
const emit = (type, data) => console.log(JSON.stringify({type, workload, policy, rounds, profiled, traceMaintenance, ...data}));
const rss = () => process.resourceUsage().maxRSS * 1024;
const ms = n => Number(n.toFixed(3));

function stats(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a,b)=>a-b);
  const q = p => ms(sorted[Math.ceil(p * sorted.length)-1]);
  return {n:sorted.length, p50:q(.5), p95:q(.95), max:q(1)};
}

function requireMarkers(timed,checkpoint) {
  const phases=timed.phases ?? {};
  for (const key of ['preflight','lock','open','begin','txnChecks','stream','parse','candidate',
    'compileReplay','compileProject','compileContinuity','compileCR','constraints','newStream',
    'parentMaps','eventWrite','derived','discoveryParent','discoveryEncode','discoveryRetained','modules','history',
    'records','inherited','publish','commit','close','daily','unlock']) {
    assert.ok(Number.isFinite(phases[key]) && phases[key]>=0,'Missing or invalid phase '+key);
  }
  assert.equal(Object.hasOwn(phases,'checkpoint'),checkpoint,'Incorrect checkpoint marker');
  assert.ok(Math.abs(Object.values(phases).reduce((sum,t)=>sum+t,0)-timed.ms)<1e-5);
}

function observe(memory, action) {
  const path = join(memory, 'projects', id, 'memory.db');
  const db = new DatabaseSync(path, {readOnly:true});
  try { return action(db, path); } finally { db.close(); }
}

// Read actual rows after closing the writer. Row IDs are cursors, not counts.
// For the policy-off reference, also count what would qualify with keep=2.
function snapshot(memory, writes) {
  return observe(memory, (db,path)=>{
    const gc = db.prepare('SELECT indexed,retired,swept,sweep_debt,rescan,dirty FROM relay_gc WHERE id=1').get();
    const counts = db.prepare(`
      WITH pinned AS (
        SELECT value FROM store_meta WHERE key='current_revision'
        UNION SELECT before_revision FROM backups UNION SELECT after_revision FROM backups
        UNION SELECT revision FROM (SELECT revision FROM revisions ORDER BY rowid DESC LIMIT ?)
      )
      SELECT count(*) AS revisions, sum(manifest_checksum<>'') AS full,
        sum(manifest_checksum<>'' AND revision NOT IN (SELECT * FROM pinned)) AS eligible,
        sum(rowid>?) AS unindexed FROM revisions
    `).get(budget?.retain_recent ?? 2, gc?.indexed ?? 0);
    assert.equal(counts.revisions, writes+1);
    const current = db.prepare(`SELECT stream_bytes, event_count, chain_depth FROM revisions
      WHERE revision=(SELECT value FROM store_meta WHERE key='current_revision')`).get();
    const pages = db.prepare('PRAGMA page_count').get().page_count;
    const pageSize = db.prepare('PRAGMA page_size').get().page_size;
    const freePages = db.prepare('PRAGMA freelist_count').get().freelist_count;
    const dbBytes = statSync(path).size;
    const freeBytes = freePages*pageSize;
    return {...current,...counts,dbBytes,pages,pageSize,freePages,freeBytes,usedBytes:(pages-freePages)*pageSize,
      progress:gc??null};
  });
}

function summarize(samples) {
  const appendMs = stats(samples.map(s=>s.ms));
  const maintenance = samples.flatMap(s=>s.auto ? [s.auto]:[]);
  const elapsed = maintenance.map(b=>b.elapsed_ms);
  const sum = key => maintenance.reduce((total,b)=>total+b[key],0);
  const phases = [...new Set(samples.flatMap(s=>Object.keys(s.phases??{})))];
  return {
    appendMs,
    checkpointMs: stats(samples.filter(s=>s.checkpoint).map(s=>s.ms)),
    ordinaryMs: stats(samples.filter(s=>!s.checkpoint).map(s=>s.ms)),
    checkpoints: samples.filter(s=>s.checkpoint).map(s=>[s.i,ms(s.ms)]),
    phaseMs: Object.fromEntries(phases.map(key=>[key,stats(samples.map(s=>s.phases?.[key]??0))])),
    auto: budget ? {elapsedMs:stats(elapsed),over1ms:elapsed.filter(t=>t>1).length,
      overBudgetByFactor:Object.fromEntries([2,5,10,50,100].map(n=>[n,elapsed.filter(t=>t>n*budget.max_ms).length])),
      overBudget:elapsed.filter(t=>t>budget.max_ms).length,units:sum('units'),pruned:sum('pruned'),
      inspected:sum('inspected'),removed:sum('removed'),exhausted:maintenance.filter(b=>b.status==='budget_exhausted').length,
      belowThreshold:maintenance.filter(b=>b.status==='below_threshold').length} : null
  };
}

// A detached plan is fixed before the first write. Never reconstruct an
// expected body from the database, a receipt, or inputs returned by Store.
function change(records,i){
  const k=records[((i-1)*73)%records.length];
  return {type:'put_knowledge',id:'paper-event-'+i,recorded_at:'2025-02-01T00:00:00Z',
    knowledge:{...k,body:body(i)},expected_version:1+Math.floor((i-1)/records.length),source_ref};
}
function frozenPlan(initial,records){
  const initialCount=initial.events.length;
  const sequence=structuredClone([...initial.events,...Array.from({length:rounds},(_,j)=>change(records,j+1))]);
  return (events,writes)=>{
    assert.equal(events.length,initialCount+writes);
    for(let i=0;i<events.length;i++){
      assert.ok(isDeepStrictEqual(events[i],sequence[i]),'Exported event '+i+' differs from TEST ONLY plan after '+writes+' writes');
    }
    return events.length;
  };
}

// Compute exact object counts on closed snapshots, outside both the write
// and catch-up curves. Never infer reachability from relay_live counters.
// A blob used by any event or protected view is not collectible. A blob
// unique to an eligible projection only becomes collectible upon retirement.
function inventory(memory){
  return observe(memory,db=>{
    const sql=new SqliteProjectStore(join(memory,'projects',id),id,p=>p,compileSnapshot);
    const pinned=new Set(db.prepare(`SELECT value AS revision FROM store_meta WHERE key='current_revision'
      UNION SELECT before_revision FROM backups UNION SELECT after_revision FROM backups
      UNION SELECT revision FROM (SELECT revision FROM revisions ORDER BY rowid DESC LIMIT ?)`)
      .all(budget?.retain_recent ?? 2).map(r=>r.revision));
    const protectedKeys=new Set(),others=new Set();
    for(const row of db.prepare('SELECT * FROM revisions').iterate()){
      protectedKeys.add(row.delta_events_checksum);
      if(row.base_events_checksum) protectedKeys.add(row.base_events_checksum);
      if(row.manifest_checksum){
        const keys=pinned.has(row.revision)?protectedKeys:others;
        for(const key of sql.projectionRoots(db,row))keys.add(key);
      }
    }
    const empty=()=>({objects:0,payloadBytes:0});
    const counts={protected:empty(),retirable:empty(),orphan:empty()};
    for(const {checksum,bytes} of db.prepare('SELECT checksum,length(CAST(payload_json AS BLOB)) AS bytes FROM blobs').iterate()){
      const category=protectedKeys.delete(checksum)?counts.protected:others.has(checksum)?counts.retirable:counts.orphan;
      others.delete(checksum);
      category.objects++;
      category.payloadBytes+=bytes;
    }
    assert.equal(protectedKeys.size+others.size,0,'Missing referenced object in long-run snapshot');
    return counts;
  });
}

function breakdown(samples){
  if(!traceMaintenance)return undefined;
  const profiles=samples.map(s=>s.maintenanceProfile);
  const first=profiles.flatMap(p=>p.first?[p.first]:[]);
  const byKind=Object.fromEntries(['retire','index','sweep'].map(kind=>{
    const group=first.filter(x=>x.kind===kind);
    return [kind,{n:group.length,elapsedMs:stats(group.map(x=>x.ms)),beforeMs:stats(group.map(x=>x.waitMs)),
      overBudget:group.filter(x=>x.ms>budget.max_ms).length,
      over100ms:group.filter(x=>x.ms>100).length}];
  }));
  // Only include calls that actually ran the named proof in that quantile.
  return {first:byKind,...Object.fromEntries(['verifyMs','revisionRootsMs','eventProofMs','viewProofMs','commitMs']
    .map(key=>[key,stats(profiles.map(p=>p[key]).filter(n=>n>0))]))};
}

function verify(memory, writes, receipts, expectedRevision, checkPlan) {
  const store = new Store(memory);
  const replayed = receipts.map(({i,input,revision})=>{
    const r = store.appendVerified(id,input);
    assert.equal(r.changed,false);
    assert.equal(r.replayed,true);
    assert.equal(r.committed_revision,revision);
    assert.equal(r.verification.status,'passed');
    return {i,mode:r.verification.mode};
  });
  const current = store.exportStream(id);
  assert.equal(current.revision,expectedRevision);
  const verifiedEvents=checkPlan(current.stream.events,writes);
  assert.equal(store.layered(id,{}).ready_for_requested_action,true);
  observe(memory,db=>{
    assert.equal(db.prepare('SELECT count(*) AS n FROM audit_log').get().n,writes+1);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  });
  const report=new Inspector(memory).doctor(id,{checks:['integrity']});
  assert.equal(report.revision,expectedRevision);
  assert.equal(report.status,'ok');
  assert.equal(report.events_intact,true);
  assert.equal(report.integrity_passed,true);
  assert.equal(report.complete,true);
  assert.equal(report.truncated,false);
  // This fixture has no backup or detached branch. Deep inspection covers
  // all original deltas and checkpoints. Check both protected projections
  // independently as CURRENT alone cannot detect a damaged previous view.
  const pinned=observe(memory,db=>{
    assert.equal(db.prepare('SELECT count(*) AS n FROM backups').get().n,0);
    return db.prepare('SELECT revision,manifest_checksum FROM revisions ORDER BY rowid DESC LIMIT ?')
      .all(budget?.retain_recent ?? 2);
  });
  assert.equal(pinned.length,2);
  assert.equal(pinned[0].revision,expectedRevision);
  const sql=new SqliteProjectStore(join(memory,'projects',id),id,p=>p,compileSnapshot);
  for (const row of pinned) {
    assert.ok(row.manifest_checksum);
    sql.verifyRevision(row.revision);
  }
  return {replayed,verifiedEvents,inventory:inventory(memory),integrity:{revision:report.revision,events_intact:true,integrity_passed:true,
    protectedRevisions:pinned.map(r=>r.revision)}};
}

// Run all catch-up batches AFTER the write curve on independent, closed
// copies, using the exact policy authorized on the source test fixture.
function catchUp({memory,writes,receipts,revision,checkPlan}) {
  const store = new Store(memory);
  assert.deepEqual(store.maintenancePolicy(id).policy,budget);
  // Even two writes may need multiple passes over 512 initial records.
  // A 1 ms call may complete just the first 16-object packet. These are
  // external stop conditions only, never increases to a product budget.
  const before=inventory(memory);
  const objects=observe(memory,db=>db.prepare('SELECT count(*) AS n FROM blobs').get().n);
  const limit = 4*writes+100+4*Math.ceil(objects/Math.min(16,budget.max_blobs));
  const progress=()=>observe(memory,db=>db.prepare(`
    SELECT indexed, retired, swept, rescan,
      (SELECT through FROM relay_probe WHERE id=1) AS probeThrough
    FROM relay_gc WHERE id=1`).get());
  let last=progress(), lastRemoved=0, stalled=false;
  const samples=[];
  const elapsed = [];
  let removed=0, pruned=0, completed=false;
  const start=performance.now();
  while (elapsed.length<limit) {
    const t=performance.now();
    const maintenance=()=>store.runMaintenance(id);
    const {value,ms:elapsedMs,maintenanceProfile}=unitTimer ? unitTimer.measure(maintenance)
      : {value:maintenance(),ms:performance.now()-t};
    const {maintenance:b,business_written}=value;
    samples.push({i:elapsed.length+1,ms:elapsedMs,...b,maintenanceProfile});
    assert.equal(business_written,false);
    elapsed.push(b.elapsed_ms);
    removed+=b.removed;
    pruned+=b.pruned;
    if (b.status==='completed') {completed=true;break;}
    assert.equal(b.status,'budget_exhausted');
    // Counters alone need not indicate progress. Inspect real watermarks,
    // including the resumable tail probe, in bounded windows.
    if (elapsed.length%32===0 || elapsed.length===limit) {
      const now=progress();
      if (elapsed.length%32===0 && JSON.stringify(last)===JSON.stringify(now) && lastRemoved===removed) {
        stalled=true;
        break;
      }
      last=now;
      lastRemoved=removed;
    }
  }
  const wallMs = ms(performance.now()-start);
  const after=snapshot(memory,writes);
  if (completed) {
    assert.equal(after.eligible,0);
    assert.equal(after.unindexed,0);
    assert.equal(after.full,budget.retain_recent);
    assert.equal(after.progress.dirty,0);
  }
  const verified=verify(memory,writes,receipts,revision,checkPlan);
  if(completed){
    assert.deepEqual(verified.inventory.protected,before.protected);
    assert.equal(verified.inventory.orphan.objects+verified.inventory.retirable.objects,0);
    assert.equal(removed,before.orphan.objects+before.retirable.objects);
  }
  const outcome=completed?'completed':stalled?'no_progress':'limit_with_progress';
  emit('catchup',{writes,completed,outcome,objects,before,samples,unitTiming:breakdown(samples),limit,batches:elapsed.length,wallMs,elapsedMs:stats(elapsed),
    overBudget:elapsed.filter(t=>t>budget.max_ms).length,removed,pruned,after,...verified});
  return completed;
}

let batchIndex=0;
function run(root) {
  const memory=join(root,'memory'),workspace=join(root,'work');
  mkdirSync(workspace);
  const store=new Store(memory);
  store.register(id,workspace);
  const initial=seed(sparse?512:1,0,sparse);
  const records=initial.events.filter(e=>e.type==='put_knowledge').map(e=>e.knowledge);
  if (!sparse) records[0].body=body(0);
  const checkPlan=frozenPlan(initial,records);
  let revision=store.append(id,initial).revision;
  if (budget) assert.deepEqual(store.maintenancePolicy(id,{...budget,authorization:manage}).policy,budget);
  const first=snapshot(memory,0);
  const setupPeakRssBytes=rss();
  let measuredPeakRssBytes=process.memoryUsage.rss();
  emit('start',{node:process.version,sqlite:process.versions.sqlite,budget,first,setupPeakRssBytes,
    rssSampling:'process high-water mark and separate RSS sampled at append boundaries'});
  const samples=[], copies=[], receipts=new Map();
  let offset=0;
  for (let i=1; i<=rounds; i++) {
    batchIndex=i;
    const input={request_id:'paper-batch-'+i,base_revision:revision,authorization,events:[change(records,i)]};
    const append=()=>store.append(id,input);
    const start=performance.now();
    const timed=(timer ?? unitTimer)?.measure(append) ?? {value:append(),ms:performance.now()-start};
    const rssBytes=process.memoryUsage.rss();
    measuredPeakRssBytes=Math.max(measuredPeakRssBytes,rssBytes);
    const receipt=timed.value;
    assert.equal(receipt.changed,true);
    if (budget) assert.ok(['completed','below_threshold','budget_exhausted'].includes(receipt.maintenance.status),
      JSON.stringify(receipt.maintenance));
    revision=receipt.revision;
    const checkpoint=(first.chain_depth+i)%64===0;
    if (profiled) requireMarkers(timed,checkpoint);
    samples.push({i,ms:timed.ms,phases:timed.phases,maintenanceProfile:timed.maintenanceProfile,auto:receipt.maintenance,checkpoint,rssBytes,revision});
    receipts.set(i,{i,input,revision});
    if (i%50===0 || i===rounds) {
      const peakRssBytes=rss();
      const rows=samples.slice(offset);
      const file=snapshot(memory,i);
      assert.equal(file.chain_depth,(first.chain_depth+i)%64);
      // Bind labels and sizes to the stored revisions, outside the timer.
      observe(memory,db=>{
        const lookup=db.prepare(`SELECT event_count,stream_bytes,base_events_checksum IS NOT NULL AS checkpoint
          FROM revisions WHERE revision=?`);
        for (const sample of rows) {
          const r=lookup.get(sample.revision);
          assert.equal(Boolean(r.checkpoint),sample.checkpoint);
          assert.equal(r.event_count,first.event_count+sample.i);
          sample.streamBytes=r.stream_bytes;
        }
      });
      emit('window',{start:offset+1,writes:i,peakRssBytes,measuredPeakRssBytes,rssBytes,
        samples:rows,...summarize(rows),...file});
      offset=i;
      if (budget && (i%250===0 || i===rounds)) {
        const target=join(root,'copy-'+i);
        cpSync(memory,target,{recursive:true});
        copies.push({memory:target,writes:i,revision,checkPlan,
          receipts:[...new Set([1,Math.ceil(i/2),i])].map(n=>receipts.get(n))});
      }
    }
  }
  const peakRssBytes=rss();
  const selected=[...new Set([1,Math.ceil(rounds/2),rounds])].map(i=>receipts.get(i));
  const verified=verify(memory,rounds,selected,revision,checkPlan);
  emit('writes',{revision,unitTiming:breakdown(samples),peakRssBytes,setupPeakRssBytes,measuredPeakRssBytes,...summarize(samples),...verified});
  let incomplete=0;
  for (const copy of copies) {
    if (!catchUp(copy)) incomplete++;
    rmSync(copy.memory,{recursive:true,force:true});
  }
  emit('end',{copies:copies.length,incomplete});
  if (incomplete) process.exitCode=2;
}

const root=mkdtempSync(join(tmpdir(),'relay-test-only-m3-long-'));
try { run(root); }
catch (error) {
  emit('error',{i:batchIndex,code:error.code,message:error.message});
  throw error;
} finally { rmSync(root,{recursive:true,force:true}); }
