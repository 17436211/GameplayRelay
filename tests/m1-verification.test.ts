// TEST ONLY. Independent paper lantern fixture, no production inputs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {fixture, id, authorization, source_ref, delta} from './handoff-fixture.ts';
import type {Store} from '../src/store.ts';
import {RelayError} from '../src/model.ts';

function edit(s:Store,changes:object[]){
  const context=s.handoff(id);
  if(!('context_token' in context))throw new Error('Missing test context');
  return s.prepareHandoff(id,{...delta(context.context_token!),changes}).request!;
}
function withDb<T>(path:string,body:(db:DatabaseSync)=>T){
  const db=new DatabaseSync(path);
  try{return body(db);}finally{db.close();}
}
const question={type:'record_question',question:{id:'paper-width',feature_id:'shade',module_id:'fold',
  requirement_key:'rib-0',requirement_version_id:'rib-0',text:'TEST ONLY use the wider sheet?',blocks_actions:['edit']}};
const state={type:'record_state',state:{id:'creased',fact:'TEST ONLY creased',requirement_id:'rib-0',
  verification_status:'implemented_unverified',observed_at:'2025-01-04T00:00:00Z',verification:[]}};
const transition={type:'transition_question',question_id:'paper-width',status:'resolved',reason:'TEST ONLY decision reviewed'};

for(const name of ['questions','discovery','overview'] as const){
  test('receipt rejects a valid older '+name+' projection without resubmission',t=>{
    const {s,db,rev}=fixture(t);
    const request=edit(s,[question,state]);
    const revision=request.handoff!.candidate_revision;
    function map(d:DatabaseSync,key:string){
      const raw=d.prepare('SELECT derived_map_json AS data FROM revisions WHERE revision=?').get(key)!.data;
      return JSON.parse(String(raw));
    }
    let original='';
    // Replace a valid checksum with an equally valid one from the parent.
    // A checksum-only read would incorrectly pass this injection.
    s.beforeVerify=()=>withDb(db,d=>{
      const current=map(d,revision),previous=map(d,rev);
      original=JSON.stringify(current);
      assert.notEqual(current[name],previous[name]);
      d.prepare('UPDATE revisions SET derived_map_json=? WHERE revision=?')
        .run(JSON.stringify({...current,[name]:previous[name]}),revision);
    });
    const failed=(e:unknown)=>e instanceof RelayError&&e.code==='COMMITTED_VERIFY_FAILED'&&
      e.details?.commit_state==='committed'&&e.details.committed_revision===revision&&
      (e.details.verification as {code:string}).code==='CORRUPT_STORE';
    assert.throws(()=>s.appendVerified(id,request),failed);
    delete s.beforeVerify;
    assert.throws(()=>s.appendVerified(id,request),failed);
    withDb(db,d=>{
      assert.equal(d.prepare('SELECT count(*) n FROM audit_log WHERE request_id=?').get(request.request_id)!.n,1);
      d.prepare('UPDATE revisions SET derived_map_json=? WHERE revision=?').run(original,revision);
    });
    const replay=s.appendVerified(id,request);
    assert.equal(replay.changed,false);
    assert.equal(replay.committed_revision,revision);
    assert.equal(replay.verification.status,'passed');
    assert.equal(s.layered(id,{requested_action:'edit'}).ready_for_requested_action,false);
    assert.equal(s.appendVerified(id,edit(s,[transition])).verification.status,'passed');
    assert.equal(s.layered(id,{requested_action:'edit'}).ready_for_requested_action,true);
  });
}

test('question transitions infer a matching version only until the requirement changes',t=>{
  const {s}=fixture(t);
  s.appendVerified(id,edit(s,[question]));
  const same=edit(s,[transition]);
  const event=same.events.find(e=>e.type==='transition_question')!;
  assert.equal(event.current_version_id,'rib-0');
  assert.equal(event.expected_status,'open');
  s.appendVerified(id,same);
  const cr=s.snapshot(id).readModule('shade','fold').requirements[0];
  const change={operation:'revise_requirement',requirement_key:'rib-0',expected_version_id:'rib-0',
    reason:'TEST ONLY changed fold width',source_ref,patch:{statement:'TEST ONLY Fold the wider edge',acceptance:cr.acceptance,
    authority:cr.authority,source_ref,effective_at:null}};
  const plan=s.planChange(id,{change});
  const update=s.prepareChange(id,{change,plan_id:plan.plan_id,base_revision:plan.base_revision,
    authorization,request_id:'new-width'});
  s.append(id,update);
  const current=s.snapshot(id).readModule('shade','fold').requirements[0].id;
  const before=s.snapshot(id).revision;
  const reopen={...transition,status:'open'};
  const checkpoint={type:'put_task',patch:{requirement_refs:[{key:'rib-0',version_id:current}]}};
  assert.notEqual(current,'rib-0');
  for(const input of [reopen,{...reopen,current_version_id:null},{...reopen,current_version_id:'rib-0'}]){
    assert.throws(()=>edit(s,[input,checkpoint]),(e:unknown)=>e instanceof RelayError&&e.code==='STALE_QUESTION'&&
      e.details?.field==='changes[0].current_version_id');
    assert.equal(s.snapshot(id).revision,before);
  }
  s.appendVerified(id,edit(s,[{...reopen,current_version_id:current},checkpoint]));
  const row=s.records(id,{ids:['paper-width']}).items[0];
  assert.equal(row.data.reviewed_version_id,current);
  assert.equal(row.data.version_changed,false);
  const follow=edit(s,[transition]);
  assert.equal(follow.events.find(e=>e.type==='transition_question')!.current_version_id,current);
});

test('unlinked question has a null version and rejects invented versions',t=>{
  const {s}=fixture(t);
  s.appendVerified(id,edit(s,[{...question,question:{...question.question,requirement_key:null,requirement_version_id:null}}]));
  assert.throws(()=>edit(s,[{...transition,current_version_id:'rib-0'}]),{code:'STALE_QUESTION'});
  const req=edit(s,[transition]);
  assert.equal(req.events.find(e=>e.type==='transition_question')!.current_version_id,null);
  assert.equal(s.appendVerified(id,req).verification.status,'passed');
});
