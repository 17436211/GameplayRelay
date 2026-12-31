// TEST ONLY. Isolated paper lantern projects, never import a live database.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {fixture,id,manage,delta} from './handoff-fixture.ts';
import type {Store} from '../src/store.ts';
import {run} from '../src/cli.ts';
import {hash} from '../src/data.ts';

function dbRead<T>(path:string,fn:(d:DatabaseSync)=>T){
  const d=new DatabaseSync(path);
  try{return fn(d);}finally{d.close();}
}
function change(s:Store,n:number){
  const ctx=s.handoff(id);
  if(!('context_token' in ctx))throw new Error('TEST ONLY context missing');
  const {request}=s.prepareHandoff(id,delta(ctx.context_token!,{goal:'TEST ONLY mark '+n}));
  return s.appendVerified(id,request);
}
const settings={state:'enabled',authorization:manage,threshold_revisions:1,retain_recent:2,max_revisions:2,max_blobs:16,max_ms:500};
test('maintenance refuses impossible budgets, catch-up requires an enabled authorized policy and never adds business events',t=>{
  const {s,mem,db}=fixture(t);
  const args=['--project',id,'maintenance-policy','--store',mem,'--run'];
  const runBatch=()=>run(args) as {maintenance:{units:number;inspected:number;status:string}};
  assert.throws(()=>s.maintenancePolicy(id,{...settings,max_revisions:1}),{code:'INVALID_DATA'});
  assert.throws(runBatch,{code:'MAINTENANCE_DISABLED'});
  assert.throws(()=>run([...args,'--input','forbidden.json']),{code:'invalid_arguments'});
  for(let i=0;i<7;i++)change(s,i);
  const before=s.snapshot(id).revision;
  s.maintenancePolicy(id,{...settings,threshold_revisions:1000});
  const stats=()=>dbRead(db,d=>d.prepare("SELECT count(*) n FROM revisions WHERE manifest_checksum<>''").get()!.n);
  assert.equal(stats(),8);
  for(let i=0;i<5;i++){
    const result=runBatch().maintenance;
    assert.ok(result.units<=2&&result.inspected<=16);
  }
  assert.equal(stats(),2);
  assert.equal(s.snapshot(id).revision,before);
  assert.equal(dbRead(db,d=>d.prepare('SELECT count(*) n FROM audit_log').get()!.n),8);
  for(const state of ['paused','revoked']){
    s.maintenancePolicy(id,{state,authorization:manage});
    assert.throws(runBatch,{code:'MAINTENANCE_DISABLED'});
  }
});

test('sparse revision rowids keep exactly the newest N full views, with no arithmetic cutoff',t=>{
  const {s,db,mem}=fixture(t);
  const revisions=[s.snapshot(id).revision!];
  for(let i=1;i<=5;i++)revisions.push(change(s,i).committed_revision);
  dbRead(db,d=>d.prepare('UPDATE revisions SET rowid=500 WHERE revision=?').run(revisions.at(-1)!));
  // Even with a gap of hundreds of rowids, the high watermark alone must not trip a count threshold.
  s.maintenancePolicy(id,{...settings,max_revisions:10,threshold_revisions:9,retain_recent:4});
  const receipt=change(s,6);
  revisions.push(receipt.committed_revision);
  assert.equal(receipt.maintenance?.status,'below_threshold');
  run(['maintenance-policy','--run','--store',mem,'--project',id]);
  const stored=()=>dbRead(db,d=>d.prepare("SELECT revision FROM revisions WHERE manifest_checksum<>'' ORDER BY rowid").all().map(r=>r.revision));
  assert.deepEqual(stored(),revisions.slice(-4));
  s.maintenancePolicy(id,{...settings,max_revisions:10,retain_recent:4});
  revisions.push(change(s,7).committed_revision);
  assert.deepEqual(stored(),revisions.slice(-4));
  assert.equal(s.layered(id).status,'ready');
});

test('a forced cutoff rotates the first unit between indexing and verified sweeping before catch-up',t=>{
  const {s,db,mem}=fixture(t,160);
  for(let i=0;i<5;i++)change(s,i);
  dbRead(db,d=>d.prepare('INSERT INTO blobs VALUES(?,?)').run(hash('TEST ONLY orphan'),JSON.stringify('TEST ONLY orphan')));
  s.maintenancePolicy(id,{...settings,max_ms:1,retain_recent:1,max_blobs:64});
  let time=0;
  const clock=t.mock.method(performance,'now',()=>time+=2);
  const step=()=> (run(['maintenance-policy','--run','--store',mem,'--project',id]) as
    {maintenance:{units:number;inspected:number;status:string}}).maintenance;
  const progress=()=>dbRead(db,d=>d.prepare('SELECT indexed,retired,swept FROM relay_gc').get()!);
  let indexed=0,early=false;
  for(let i=0;i<9&&indexed<6;i++){
    const part=step();
    assert.equal(part.status,'budget_exhausted');
    assert.equal(part.units+Number(part.inspected>0),1);
    assert.ok(part.inspected<=16);
    indexed+=part.units;
    assert.equal(progress().indexed,indexed);
    if(indexed<6&&part.inspected>0)early=true;
  }
  assert.equal(early,true);
  assert.equal(indexed,6);
  assert.equal(progress().retired,5);
  const previous=progress().swept;
  assert.ok(step().inspected>0);
  assert.notEqual(progress().swept,previous);
  // New work must not keep a now-retirable revision waiting behind incoming rows forever.
  change(s,6);change(s,7);
  assert.ok(Number(progress().retired)>5);
  clock.mock.restore();
  s.maintenancePolicy(id,{...settings,retain_recent:1,max_blobs:4096});
  for(let i=0;i<4;i++)step();
  assert.equal(progress().indexed,8);assert.equal(progress().retired,7);
  dbRead(db,d=>{
    assert.equal(d.prepare('SELECT 1 FROM blobs WHERE checksum=?').get(hash('TEST ONLY orphan')),undefined);
    assert.equal(d.prepare('PRAGMA integrity_check').get()!.integrity_check,'ok');
  });
  assert.equal(s.layered(id).status,'ready');
});
