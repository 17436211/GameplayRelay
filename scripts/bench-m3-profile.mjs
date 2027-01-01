// TEST ONLY. All inputs are invented and generated here. No Memory path input.
// node scripts/bench-m3-profile.mjs L10000 all 30
import assert from 'node:assert/strict';
import {constants,copyFileSync,existsSync,mkdirSync,mkdtempSync,rmSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {authorization,id,seed,source_ref} from '../tests/handoff-fixture.ts';
import {Store} from '../dist/store.js';
import {instrument,measure} from './bench-m3-profile-timer.mjs';

const [scenario='L2500',mode='append',count='30',...rest] = process.argv.slice(2);
const modes = ['append','batch','guard','verify'];
const runs = Number(count), warmups = runs < 30 ? 1 : 5;
const depth = {D62:62, D63:63, D0:64, D256:256};
assert.ok(['L2500','L5000','L10000','H5000',...Object.keys(depth)].includes(scenario));
assert.ok(mode==='all' || modes.includes(mode));
assert.ok(!rest.length && Number.isSafeInteger(runs) && runs>=1 && runs<=200);
const events = scenario.startsWith('L') ? Number(scenario.slice(1)) : 5000;
const hooks = instrument({tagged:true});
const {Store:Timed} = await import('../dist/store.js?m3-test-only');
hooks.deregister();
assert.notEqual(Store,Timed);
const log = data=>console.log(JSON.stringify({scenario,...data}));
const round = x=>Number(x.toFixed(4));
function stats(ms) {
  const sorted = [...ms].sort((a,b)=>a-b), n = sorted.length;
  const q = p=>round(sorted[Math.ceil(n*p)-1]);
  return {n,p50:q(.5),p95:q(.95),max:q(1)};
}
const sum = values=>values.reduce((a,b)=>a+b,0);
const ms = phases=>Object.fromEntries(Object.entries(phases).map(([k,v])=>[k,round(v)]));

function inspect(path) {
  const db = new DatabaseSync(path,{readOnly:true});
  try {
    const row = db.prepare(`SELECT revision,chain_depth,event_count,stream_bytes,
        (SELECT count(*) FROM revisions) AS revisions, (SELECT count(*) FROM audit_log) AS receipts,
        (SELECT count(*) FROM revisions WHERE manifest_checksum <> '') AS retained
      FROM revisions WHERE revision=(SELECT value FROM store_meta WHERE key='current_revision')`).get();
    return {...row,dbBytes:statSync(path).size};
  } finally { db.close(); }
}

// The same ordered event sequence and 512 active knowledge IDs for all
// L/D fixtures. Change only the partitioning into revisions for D. Generate
// H with the same count and body size but all updates on a single ID.
function populate(s) {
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
  return {revision,batches,maxHistory:Math.max(...serial),next:Array.from({length:10},()=>change(done++))};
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

function summarize(route,pairs) {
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
  log({type:'summary',route,smoke:runs<30,plainMs:control,profiledMs:observed,
    pairedDeltaMs:delta,p50ChangePct:round(100*(observed.p50/control.p50-1)),
    peakRssBytes:process.resourceUsage().maxRSS*1024,groups,phases});
}

function benchmark(root) {
  const memory = join(root,'memory'), workspace = join(root,'workspace');
  const db = join(memory,'projects',id,'memory.db'), snapshot = join(root,'closed.db');
  mkdirSync(workspace);
  const plain = new Store(memory), timed = new Timed(memory);
  plain.register(id,workspace);
  const fixture = populate(plain);
  const before = inspect(db);
  assert.equal(before.revision,fixture.revision);
  assert.equal(before.event_count,events);
  assert.equal(before.chain_depth,fixture.batches%64);
  assert.equal(before.revisions,fixture.batches+1);
  assert.ok(!existsSync(db+'-journal'));
  copyFileSync(db,snapshot,constants.COPYFILE_FICLONE);
  const reset = ()=>copyFileSync(snapshot,db,constants.COPYFILE_FICLONE);
  log({type:'fixture',mode,runs,warmups,node:process.version,sqlite:process.versions.sqlite,platform:process.platform,
    maintenance:'off',maxHistory:fixture.maxHistory,knowledge:512,...before});
  for (const route of mode==='all'?modes:[mode]) {
    reset();
    const input = makeRequest(plain,fixture,route);
    const pairs = [];
    let target;
    for (let i=-warmups;i<runs;i++) {
      const pair = {};
      for (const side of i%2 ? ['timed','plain'] : ['plain','timed']) {
        reset();
        const s = side==='timed'?timed:plain;
        const req = structuredClone(input);
        const {value,phases,...metrics} = measure(()=>route==='verify'?s.appendVerified(id,req):s.append(id,req));
        assert.equal(value.changed,true);
        if (route==='verify') assert.equal(value.verification.status,'passed');
        if (route==='guard') assert.equal(value.revision,input.handoff.candidate_revision);
        assert.equal(value.revision,target??=value.revision);
        if (side==='timed') {
          assert.ok(Object.hasOwn(phases,'compileReplay'));
          assert.equal(Object.hasOwn(phases,'checkpoint'),before.chain_depth===63);
          assert.equal(Object.hasOwn(phases,'verify'),route==='verify');
          assert.equal(Object.hasOwn(phases,'guard'),route==='guard');
        } else assert.deepEqual(phases,{});
        pair[side] = {...metrics,phases};
        assert.ok(!existsSync(db+'-journal'));
      }
      if (i>=0) pairs.push(pair);
      const raw = p=>({ms:round(p.ms),cpuMs:round(p.cpuMs),rssBytes:p.rssBytes});
      log({type:'pair',route,i,first:i%2?'timed':'plain',plain:raw(pair.plain),timed:raw(pair.timed),phaseMs:ms(pair.timed.phases)});
    }
    const after = inspect(db);
    assert.equal(after.revision,target);
    assert.equal(after.event_count,events+input.events.length);
    assert.equal(after.receipts,before.receipts+1);
    assert.equal(after.chain_depth,(before.chain_depth+1)%64);
    const restored = plain.exportStream(id);
    assert.equal(restored.revision,target);
    assert.deepEqual(restored.stream.events.slice(events),input.events);
    log({type:'checked',route,addedEvents:input.events.length,...after});
    summarize(route,pairs);
  }
}
const root = mkdtempSync(join(tmpdir(),'relay-test-only-profile-'));
try { benchmark(root); } finally { rmSync(root,{recursive:true,force:true}); }
