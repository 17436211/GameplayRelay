// TEST ONLY. One process per series so RSS high-water marks do not leak
// between policies. Never accept a Memory path or an existing workspace.
// node scripts/bench-m3-long.mjs G|H off|default|low [1000] [--profile]
import assert from 'node:assert/strict';
import {cpSync, mkdirSync, mkdtempSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {authorization, id, manage, seed, source_ref} from '../tests/handoff-fixture.ts';

const args = process.argv.slice(2);
const profiled = args.at(-1) === '--profile';
if (profiled) args.pop();
const [workload, policy, count = '1000'] = args;
const rounds = Number(count);
assert.ok(['G','H'].includes(workload) && ['off','default','low'].includes(policy) &&
  args.length <= 3 && Number.isInteger(rounds) && rounds >= 2 && rounds <= 1000,
  'Expected G|H off|default|low [2..1000] [--profile]');
const timer = profiled ? await import('./bench-m3-profile-timer.mjs') : null;
timer?.instrument();
const {Store} = await import('../dist/store.js');
const budget = policy === 'off' ? null : {
  state:'enabled', retain_recent:2, ...(policy === 'low'
    ? {threshold_revisions:1, max_revisions:2, max_blobs:64, max_ms:1}
    : {threshold_revisions:8, max_revisions:24, max_blobs:128, max_ms:40})
};
const sparse = workload === 'G';
const body = i => sparse
  ? ('TEST ONLY sparse change ' + i + ' ').padEnd(1024, 'x')
  : ('TEST ONLY paper revision ' + i + ' ').padEnd(19_968, 'x');
const emit = (type, data) => console.log(JSON.stringify({type, workload, policy, rounds, profiled, ...data}));
const rss = () => process.resourceUsage().maxRSS * 1024;
const ms = n => Number(n.toFixed(3));

function stats(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a,b)=>a-b);
  const q = p => ms(sorted[Math.ceil(p * sorted.length)-1]);
  return {n:sorted.length, p50:q(.5), p95:q(.95), max:q(1)};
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
    checkpoints: samples.filter(s=>s.checkpoint).map(s=>[s.i,ms(s.ms)]),
    phaseMs: Object.fromEntries(phases.map(key=>[key,stats(samples.map(s=>s.phases?.[key]??0))])),
    auto: budget ? {elapsedMs:stats(elapsed),over1ms:elapsed.filter(t=>t>1).length,
      overBudget:elapsed.filter(t=>t>budget.max_ms).length,units:sum('units'),pruned:sum('pruned'),
      inspected:sum('inspected'),removed:sum('removed'),exhausted:maintenance.filter(b=>b.status==='budget_exhausted').length,
      belowThreshold:maintenance.filter(b=>b.status==='below_threshold').length} : null
  };
}

function verify(memory, writes, receipts, expectedRevision, eventCount) {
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
  assert.equal(current.stream.events.length,eventCount);
  assert.equal(store.layered(id,{}).ready_for_requested_action,true);
  observe(memory,db=>{
    assert.equal(db.prepare('SELECT count(*) AS n FROM audit_log').get().n,writes+1);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  });
  return replayed;
}

// Run all catch-up batches AFTER the write curve on independent, closed
// copies, using the exact policy authorized on the source test fixture.
function catchUp({memory,writes,receipts,revision,eventCount}) {
  const store = new Store(memory);
  assert.deepEqual(store.maintenancePolicy(id).policy,budget);
  const limit = 4*writes+100;
  const elapsed = [];
  let removed=0, pruned=0, completed=false;
  const start=performance.now();
  while (elapsed.length<limit) {
    const {maintenance:b,business_written} = store.runMaintenance(id);
    assert.equal(business_written,false);
    elapsed.push(b.elapsed_ms);
    removed+=b.removed;
    pruned+=b.pruned;
    if (b.status==='completed') {completed=true;break;}
    assert.equal(b.status,'budget_exhausted');
  }
  const wallMs = ms(performance.now()-start);
  const after=snapshot(memory,writes);
  if (completed) {
    assert.equal(after.eligible,0);
    assert.equal(after.unindexed,0);
    assert.equal(after.full,budget.retain_recent);
    assert.equal(after.progress.dirty,0);
  }
  const replayed=verify(memory,writes,receipts,revision,eventCount);
  emit('catchup',{writes,completed,limit,batches:elapsed.length,wallMs,elapsedMs:stats(elapsed),
    overBudget:elapsed.filter(t=>t>budget.max_ms).length,removed,pruned,after,replayed});
  return completed;
}

function run(root) {
  const memory=join(root,'memory'),workspace=join(root,'work');
  mkdirSync(workspace);
  const store=new Store(memory);
  store.register(id,workspace);
  const initial=seed(sparse?512:1,0,sparse);
  const records=initial.events.filter(e=>e.type==='put_knowledge').map(e=>e.knowledge);
  if (!sparse) records[0].body=body(0);
  let revision=store.append(id,initial).revision;
  if (budget) assert.deepEqual(store.maintenancePolicy(id,{...budget,authorization:manage}).policy,budget);
  const first=snapshot(memory,0);
  emit('start',{node:process.version,sqlite:process.versions.sqlite,budget,first});
  const samples=[], copies=[], receipts=new Map();
  let offset=0;
  for (let i=1; i<=rounds; i++) {
    const k=records[((i-1)*73)%records.length];
    const input={request_id:'paper-batch-'+i,base_revision:revision,authorization,
      events:[{type:'put_knowledge',id:'paper-event-'+i,recorded_at:'2025-02-01T00:00:00Z',
        knowledge:{...k,body:body(i)},expected_version:1+Math.floor((i-1)/records.length),source_ref}]};
    const append=()=>store.append(id,input);
    const start=performance.now();
    const timed=timer ? timer.measure(append) : {value:append(),ms:performance.now()-start};
    const receipt=timed.value;
    assert.equal(receipt.changed,true);
    if (budget) assert.ok(['completed','below_threshold','budget_exhausted'].includes(receipt.maintenance.status),
      JSON.stringify(receipt.maintenance));
    revision=receipt.revision;
    const checkpoint=(first.chain_depth+i)%64===0;
    samples.push({i,ms:timed.ms,phases:timed.phases,auto:receipt.maintenance,checkpoint});
    receipts.set(i,{i,input,revision});
    if (i%50===0 || i===rounds) {
      const peakRssBytes=rss();
      const rows=samples.slice(offset);
      const file=snapshot(memory,i);
      assert.equal(file.chain_depth,(first.chain_depth+i)%64);
      emit('window',{start:offset+1,writes:i,peakRssBytes,rssBytes:process.memoryUsage.rss(),...summarize(rows),...file});
      offset=i;
      if (budget && (i%250===0 || i===rounds)) {
        const target=join(root,'copy-'+i);
        cpSync(memory,target,{recursive:true});
        copies.push({memory:target,writes:i,revision,eventCount:initial.events.length+i,
          receipts:[...new Set([1,Math.ceil(i/2),i])].map(n=>receipts.get(n))});
      }
    }
  }
  const peakRssBytes=rss();
  const selected=[...new Set([1,Math.ceil(rounds/2),rounds])].map(i=>receipts.get(i));
  const replayed=verify(memory,rounds,selected,revision,initial.events.length+rounds);
  emit('writes',{revision,peakRssBytes,...summarize(samples),replayed});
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
  emit('error',{code:error.code,message:error.message});
  throw error;
} finally { rmSync(root,{recursive:true,force:true}); }
