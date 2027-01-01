// TEST ONLY. All inputs are invented and generated here. No Memory path input.
// node scripts/bench-m3-profile.mjs L10000 all 30
import assert from 'node:assert/strict';
import {constants,readFileSync,realpathSync,copyFileSync,existsSync,mkdirSync,mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {Worker} from 'node:worker_threads';
import {DatabaseSync} from 'node:sqlite';
import {authorization,id,seed,source_ref} from '../tests/handoff-fixture.ts';
import * as local from '../dist/store.js';
import {canonical,hash} from '../dist/data.js';
import {instrument,measure} from './bench-m3-profile-timer.mjs';

const [name='L2500',mode='append',count,...rest] = process.argv.slice(2);
const ioMode=rest[0]==='--io';
const inheritedMode=rest[0]==='--inherited';
if(ioMode||inheritedMode)rest.shift();
const readPath=process.env.RELAY_DISCOVERY_PATH ?? 'mixed';
assert.ok(['mixed','direct'].includes(readPath),'RELAY_DISCOVERY_PATH must be mixed or direct');
const modes = ['append','batch','guard','verify'];
const routes = mode==='all' ? modes : mode.split(',');
const checkpoints = [0,100,400,1000];
const sparse = name.startsWith('G');
const required = sparse ? 24 : 30;
const runs = Number(count ?? required), warmups = runs < required ? 1 : sparse ? 2 : 5;
const depth = {D62:62, D63:63, D0:64, D256:256};
assert.ok(['L2500','L5000','L10000','H5000',...Object.keys(depth),'Gall',...checkpoints.map(n=>'G'+n)].includes(name));
assert.ok(routes.every(r=>modes.includes(r)) && new Set(routes).size===routes.length);
assert.ok(!rest.length && Number.isSafeInteger(runs) && runs>=1 && runs<=200);

// A comparison runs two unmodified builds. With no baseline, the timed
// side uses the tagged graph to measure instrumentation costs as before.
const cli = process.env.RELAY_COMPARE_CLI;
const comparison = !!cli;
if(ioMode)assert.ok(comparison && mode==='append' && ['G0','G400'].includes(name) && readPath==='mixed',
  'Use --io with a separate reference build for G0 or G400 append only');
const io=ioMode ? await import('./bench-m3-io.mjs') : null;
let control = local, other = local;
if (comparison) {
  assert.equal(basename(cli),'cli.js');
  const dist = dirname(realpathSync(cli));
  control = await import(pathToFileURL(join(dist,'store.js')).href);
} else {
  const hooks = instrument({tagged:true});
  try { other = await import('../dist/store.js?m3-test-only'); }
  finally { hooks.deregister(); }
}
assert.notEqual(control.Store,other.Store,'Use two distinct builds.');
let scenario = name;
const log = data=>console.log(JSON.stringify({scenario,comparison,readPath,ioMode,inheritedMode,...data}));

// maxRSS is cumulative. Sample the process during each synchronous append
// from another thread as well, excluding fixture generation and validation.
// The process and heap are shared between sides, so this is not a heap delta.
const rssSlots = new Int32Array(new SharedArrayBuffer((2*(runs+warmups)*routes.length*checkpoints.length+2)*4));
const monitor = new Worker(`
  const {workerData}=require('node:worker_threads');
  const slots = new Int32Array(workerData);
  Atomics.store(slots,1,1);
  Atomics.notify(slots,1);
  for (;;) {
    const index=Atomics.load(slots,0);
    if(index) {
      const kib=Math.ceil(process.memoryUsage.rss()/1024);
      if(kib>slots[index] && index===Atomics.load(slots,0)) Atomics.store(slots,index,kib);
    }
    Atomics.wait(slots,0,index,10);
  }
`,{eval:true,workerData:rssSlots.buffer});
monitor.unref();
assert.notEqual(Atomics.wait(rssSlots,1,0,10000),'timed-out');
let slot=1;
function sample(action) {
  const index=++slot;
  const before=process.memoryUsage.rss();
  Atomics.store(rssSlots,0,index);
  Atomics.notify(rssSlots,0);
  try {
    const result=measure(action);
    return {...result,sampledRssBytes:Math.max(before,process.memoryUsage.rss(),Atomics.load(rssSlots,index)*1024)};
  } finally { Atomics.store(rssSlots,0,0); }
}

const round = x=>Number(x.toFixed(4));
function stats(ms) {
  const sorted = [...ms].sort((a,b)=>a-b), n = sorted.length;
  const q = p=>round(sorted[Math.ceil(n*p)-1]);
  return {n,p50:q(.5),p95:q(.95),max:q(1)};
}
const sum = values=>values.reduce((a,b)=>a+b,0);
const ms = phases=>Object.fromEntries(Object.entries(phases).map(([k,v])=>[k,round(v)]));

function inspect(path,expected) {
  const db = new DatabaseSync(path,{readOnly:true});
  try {
    const row = db.prepare(`SELECT revision,parent_revision,chain_depth,event_count,stream_bytes,
        (SELECT count(*) FROM revisions) AS revisions, (SELECT count(*) FROM audit_log) AS receipts,
        (SELECT count(*) FROM revisions WHERE manifest_checksum <> '') AS retained
      FROM revisions WHERE revision=(SELECT value FROM store_meta WHERE key='current_revision')`).get();
    if (expected) {
      const rows=db.prepare(`SELECT request_id, request_digest, revision, base_revision,
         committed, authorization_json FROM audit_log WHERE request_id=? OR revision=?`)
        .all(expected.request_id,expected.revision);
      assert.equal(rows.length,1,'Expected exactly one matching receipt');
      assert.deepEqual({...rows[0]},expected);
    }
    return {...row,dbBytes:statSync(path).size};
  } finally { db.close(); }
}

// The same ordered event sequence and 512 active knowledge IDs for all
// L/D fixtures. Change only the partitioning into revisions for D. Generate
// H with the same count and body size but all updates on a single ID.
function* populate(s) {
  const first = seed(512,0,true);
  const items = first.events.filter(e=>e.type==='put_knowledge').map(e=>e.knowledge);
  const serial = items.map(()=>1);
  const hot = scenario==='H5000';
  const change = index=>{
    const k = hot ? 0 : (73*index)%items.length;
    return {
      id:'sheet-'+index,type:'put_knowledge',recorded_at:'2025-02-01T00:00:00Z',
      source_ref,expected_version:serial[k]++,
      knowledge:{...items[k],body:('TEST ONLY fold '+index+' ').padEnd(1024,'x')}
    };
  };
  let revision = s.append(id,first).revision;
  if (sparse) {
    let done=0;
    for (const batches of name==='Gall' ? checkpoints : [Number(name.slice(1))]) {
      while (done<batches) {
        const input={request_id:'fixture-'+done,base_revision:revision,events:[change(done++)],authorization};
        revision=s.append(id,input).revision;
      }
      scenario='G'+batches;
      // Reading ahead must not advance the serial counters on the next tier.
      const saved=serial.slice();
      const next=Array.from({length:10},(_,i)=>change(done+i));
      serial.splice(0,serial.length,...saved);
      yield {revision,batches,maxHistory:Math.max(...serial),next,events:first.events.length+batches};
    }
    return;
  }
  const events = scenario.startsWith('L') ? Number(scenario.slice(1)) : 5000;
  const total = events - first.events.length;
  // Bound each request well below 8 MiB. D keeps the additional singleton
  // revisions early so the largest fixtures need no synthetic SQL shortcuts.
  const bulk = Math.ceil(total/2000);
  const batches = depth[scenario] ?? bulk;
  let done=0;
  for (let i=0;i<batches;i++) {
    const n = i < batches-bulk ? 1 : Math.ceil((total-done)/(batches-i));
    const added = Array.from({length:n},()=>change(done++));
    revision = s.append(id,{request_id:'fixture-'+i,base_revision:revision,events:added,authorization}).revision;
  }
  assert.equal(done,total);
  yield {revision,batches,maxHistory:Math.max(...serial),next:Array.from({length:10},()=>change(done++)),events};
}

function makeRequest(s,fixture,route) {
  if (route==='guard') {
    const context = s.handoff(id);
    const e = fixture.next[0];
    const {request,report} = s.prepareHandoff(id,{
      request_id:'guarded-test',context_token:context.context_token,authorization,source_ref,
      review:'TEST ONLY reviewed the paper workshop',
      changes:[{type:'put_knowledge',id:e.knowledge.id,patch:{body:e.knowledge.body}}]
    },true);
    assert.ok(request?.handoff && report.preview.status==='ready');
    return request;
  }
  return {base_revision:fixture.revision,request_id:'test-'+route,authorization,
    events:fixture.next.slice(0,route==='batch'?10:1)};
}

function summarize(route,pairs,warmupPeakRssBytes) {
  const plain = pairs.map(p=>p.plain.ms);
  const timed = pairs.map(p=>p.timed.ms);
  const delta = stats(timed.map((t,i)=>t-plain[i]));
  const totals = sum(timed);
  const keys = [...new Set(pairs.flatMap(p=>Object.keys(p.timed.phases)))];
  const phases = Object.fromEntries(keys.map(k=>{
    const values = pairs.map(p=>p.timed.phases[k]??0);
    return [k,{...stats(values),sharePct:round(100*sum(values)/totals)}];
  }));
  const grouped = (name, select)=>{
    const values = pairs.map(p=>sum(Object.entries(p.timed.phases).filter(([k])=>select(k)).map(([,ms])=>ms)));
    return [name,{...stats(values),sharePct:round(100*sum(values)/totals)}];
  };
  const groups = Object.fromEntries([
    grouped('compile',k=>k.startsWith('compile')),
    grouped('discovery',k=>k.startsWith('discovery')),
    grouped('reconstruct',k=>k==='stream'||k==='parse'),
    grouped('transaction',k=>!['preflight','lock','open','close','daily','unlock','verify'].includes(k)),
    grouped('lockHeld',k=>!['preflight','lock','unlock','verify'].includes(k))
  ]);
  const control = stats(plain), observed = stats(timed);
  const discoveryMs = Object.fromEntries(['plain','timed'].map(side=>[side,stats(pairs.map(p=>p[side].discoveryMs))]));
  const measuredPeakRssBytes = Object.fromEntries(['plain','timed'].map(side=>
    [side,Math.max(...pairs.map(p=>p[side].sampledRssBytes))]));
  log({type:'summary',route,smoke:runs<required,plainMs:control,discoveryMs,
    ...(comparison ? {candidateMs:observed} : {profiledMs:observed,groups,phases}),
    pairedDeltaMs:delta,p50ChangePct:round(100*(observed.p50/control.p50-1)),
    warmupPeakRssBytes,measuredPeakRssBytes,peakRssBytes:process.resourceUsage().maxRSS*1024});
}

function oracle(s,input) {
  const parent=s.exportStream(id);
  assert.equal(parent.revision,input.base_revision);
  assert.equal(hash(parent.stream),input.base_revision);
  const stream={...parent.stream,events:[...parent.stream.events,...input.events]};
  const revision=hash(stream);
  const auth={user_text:input.authorization.source_ref.quote,...input.authorization};
  const receipt={
    request_id:input.request_id,request_digest:hash({...input,authorization:auth}),
    base_revision:input.base_revision,revision,committed:1,authorization_json:canonical(auth)
  };
  const index=control.compileSnapshot(stream).compiled.discovery;
  return {stream,receipt,index,bytes:Buffer.byteLength(canonical(stream))};
}

function readFull(s) {
  const sqlite=s.sqliteStore(id);
  const start=performance.now();
  const snapshot=sqlite.queryDerivedIndex('discovery');
  return {snapshot,discoveryMs:performance.now()-start};
}

function validate(s,db,before,expected,value,direct) {
  const {receipt,stream,index,bytes}=expected;
  assert.equal(value.changed,true);
  assert.equal(value.revision,receipt.revision);
  const after=inspect(db,receipt);
  assert.equal(after.revision,receipt.revision);
  assert.equal(after.parent_revision,before.revision);
  assert.equal(after.revisions,before.revisions+1);
  assert.equal(after.event_count,stream.events.length);
  assert.equal(after.stream_bytes,bytes);
  assert.equal(after.receipts,before.receipts+1);
  assert.equal(after.chain_depth,(before.chain_depth+1)%64);
  assert.equal(after.retained,before.retained+1);
  const restored=s.exportStream(id);
  assert.equal(restored.revision,receipt.revision);
  assert.ok(isDeepStrictEqual(restored.stream,stream),'Full event export differs from the fixture');
  const {snapshot,discoveryMs}=direct??readFull(s);
  assert.equal(snapshot.revision,receipt.revision);
  assert.ok(isDeepStrictEqual(snapshot.data,index),'Full Discovery differs from the reference compilation');
  assert.ok(!existsSync(db+'-journal'));
  return {after,discoveryMs};
}

function benchmark(root) {
  const memory = join(root,'memory'), workspace = join(root,'workspace');
  const db = join(memory,'projects',id,'memory.db'), snapshot = join(root,'closed.db');
  mkdirSync(workspace);
  const plain = new control.Store(memory), timed = new other.Store(memory);
  plain.register(id,workspace);
  const reset = ()=>copyFileSync(snapshot,db,constants.COPYFILE_FICLONE);
  for (const fixture of populate(plain)) {
    const before = inspect(db);
    assert.equal(before.revision,fixture.revision);
    assert.equal(before.event_count,fixture.events);
    assert.equal(before.chain_depth,fixture.batches%64);
    assert.equal(before.revisions,fixture.batches+1);
    assert.equal(before.receipts,before.revisions);
    assert.ok(!existsSync(db+'-journal'));
    copyFileSync(db,snapshot,constants.COPYFILE_FICLONE);
    const original=io?readFileSync(snapshot):undefined;
    log({type:'fixture',mode,runs,warmups,node:process.version,sqlite:process.versions.sqlite,platform:process.platform,
      maintenance:'off',maxHistory:fixture.maxHistory,knowledge:512,fixturePeakRssBytes:process.resourceUsage().maxRSS*1024,...before});
    for (const route of routes) {
      reset();
      const input=makeRequest(plain,fixture,route);
      const expected=oracle(plain,input);
      const pairs=[];
      let after, warmupPeakRssBytes;
      for (let i=-warmups;i<runs;i++) {
        if (i===0) warmupPeakRssBytes=process.resourceUsage().maxRSS*1024;
        const pair={};
        for (const side of i%2 ? ['timed','plain'] : ['plain','timed']) {
          try {
            reset();
            const s=side==='timed'?timed:plain;
            const req=structuredClone(input);
            const execute=()=>sample(()=>route==='verify'?s.appendVerified(id,req):s.append(id,req));
            const captured=io?.captureIo(db,original,execute);
            const {value,phases,...metrics}=captured?captured.result:execute();
            // Direct reads precede inspect/export and their allocations. Both
            // paths must still pass every assertion before the next reset.
            const direct=readPath==='direct' ? readFull(s) : undefined;
            if (route==='verify') {
              assert.equal(value.committed_revision,expected.receipt.revision);
              assert.equal(value.request_id,input.request_id);
              assert.equal(value.verification.status,'passed');
            }
            if (route==='guard') assert.equal(value.revision,input.handoff.candidate_revision);
            if (!comparison && side==='timed') {
              assert.ok(Object.hasOwn(phases,'compileReplay'));
              assert.equal(Object.hasOwn(phases,'checkpoint'),before.chain_depth===63);
              assert.equal(Object.hasOwn(phases,'verify'),route==='verify');
              assert.equal(Object.hasOwn(phases,'guard'),route==='guard');
            } else assert.deepEqual(phases,{});
            const checked=validate(s,db,before,expected,value,direct);
            if(captured)log({type:'io',route,i,side,...captured.info});
            after=checked.after;
            pair[side]={...metrics,discoveryMs:checked.discoveryMs,phases};
          } catch (error) {
            log({type:'error',route,i,side,code:error.code,message:error.message});
            throw error;
          }
        }
        if (i>=0) pairs.push(pair);
        const raw = p=>({ms:round(p.ms),cpuMs:round(p.cpuMs),rssBytes:p.rssBytes,
          sampledRssBytes:p.sampledRssBytes,discoveryMs:round(p.discoveryMs)});
        log({type:'pair',route,i,first:i%2?'timed':'plain',plain:raw(pair.plain),timed:raw(pair.timed),
          phaseMs:ms(pair.timed.phases),revision:after.revision,requestDigest:expected.receipt.request_digest,
          checkpoint:after.chain_depth===0});
      }
      log({type:'checked',route,validatedSides:2*(runs+warmups),addedEvents:input.events.length,...after});
      summarize(route,pairs,warmupPeakRssBytes);
    }
    reset();
  }
}
let finish;
if(inheritedMode){
  assert.ok(comparison && name==='L10000' && mode==='append' && runs===1,
    'Use --inherited with a separate reference build and L10000 append 1');
  finish=(await import('./bench-m3-inherited.mjs')).instrumentInherited(log);
}
const root = mkdtempSync(join(tmpdir(),'relay-test-only-profile-'));
try { benchmark(root); finish?.(); } finally { await monitor.terminate(); rmSync(root,{recursive:true,force:true}); }
