// TEST ONLY. Independent paper lantern projects, one temporary Memory per test.
import test from 'node:test';
import {cliError} from '../src/cli-errors.ts';
import assert from 'node:assert/strict';
import type {Store} from '../src/store.ts';
import {fixture,id,scope,delta,seed,authorization,source_ref} from './handoff-fixture.ts';

const cr=(key:string)=>({key,version_id:key});
const local={id:'paper-0',version:1},remote={id:'wax-note',version:1};
const foreign={feature_id:'wax',module_id:'fold'};
const knowledge=seed(1).events.find(e=>e.type==='put_knowledge').knowledge;
const token=(s:Store,restricted=true)=>(s.handoff(id,restricted?{scope}:{}) as {context_token:string}).context_token;
const checkpoint=(s:Store)=>s.records(id,{ids:['lamp']}).items[0].data;
function linked(t:Parameters<typeof fixture>[0],external:object){
  const {s}=fixture(t,1,1,true);
  const request=s.prepareHandoff(id,{...delta(token(s,false)),changes:[
    {type:'put_knowledge',knowledge:{...knowledge,id:remote.id,scopes:[foreign]}},
    {type:'put_task',patch:external}
  ]}).request!;
  s.appendVerified(id,request);
  return s;
}
const outOfScope=(field:string)=>(error:any)=>error.code==='INVALID_SCOPE'&&
  error.details.field.endsWith('task.'+field)&&/without scope/.test(error.message);

for(const {field,refs,visible,added,changed} of [
  {field:'record_refs',refs:[local,remote],visible:[local],added:remote,changed:{...remote,version:2}},
  {field:'requirement_refs',refs:[cr('rib-0'),cr('rib-6')],visible:[cr('rib-0')],added:cr('rib-6'),changed:{key:'rib-6',version_id:'rib-7'}}
]){
  test('scoped '+field+' rejects omissions and version changes in prepare and append, full context can unlink',t=>{
    const s=linked(t,{[field]:refs});
    const view=s.handoff(id,{scope}) as any;
    const seen=field==='record_refs'?view.task.record_refs:view.requirements.map(({key,version_id}:any)=>({key,version_id}));
    assert.deepEqual(seen,visible);
    const input=delta(view.context_token);
    for(const replacement of [seen,[...visible,changed]]){
      assert.throws(()=>s.prepareHandoff(id,{...delta(view.context_token,{[field]:replacement}),scope}),error=>{
        assert.equal(cliError(error).error.field,'changes[0].patch.'+field);
        return outOfScope(field)(error);
      });
    }
    // A complete, internally consistent candidate prepared without a scope must
    // still be rejected by the locked boundary check if submitted with a scoped token.
    const full=s.prepareHandoff(id,delta(token(s,false),{[field]:seen})).request!;
    const narrowed={...full,handoff:{...full.handoff,scope,context_token:view.context_token}};
    assert.throws(()=>s.append(id,narrowed),outOfScope(field));
    const kept=s.prepareHandoff(id,{...input,scope}).request!;
    for(const replacement of [seen,[...visible,changed]]){
      const modified=structuredClone(kept);
      Object.assign(modified.events.find(e=>e.type==='put_task')!.task,{[field]:replacement});
      assert.throws(()=>s.appendVerified(id,modified),outOfScope(field));
    }
    assert.equal(s.snapshot(id).revision,view.base_revision);
    const done=s.appendVerified(id,full);
    assert.deepEqual(checkpoint(s)[field],visible);
    const restricted=token(s);
    const patch={[field]:[...visible,added]};
    assert.throws(()=>s.prepareHandoff(id,{...delta(restricted,patch),scope}),outOfScope(field));
    const add=s.prepareHandoff(id,delta(token(s,false),patch)).request!;
    assert.throws(()=>s.append(id,{...add,handoff:{...add.handoff,scope,context_token:restricted}}),outOfScope(field));
    assert.equal(s.snapshot(id).revision,done.committed_revision);
    s.appendVerified(id,add);
    const replay=s.appendVerified(id,full);
    assert.equal(replay.replayed,true);
    assert.equal(replay.committed_revision,done.committed_revision);
    assert.deepEqual(checkpoint(s)[field],refs);
  });
}

test('scoped checkpoints keep both external sets while editing local links and adding same-batch records',t=>{
  const s=linked(t,{record_refs:[local,remote],requirement_refs:[cr('rib-0'),cr('rib-6'),cr('rib-12')]});
  const keep=s.prepareHandoff(id,{...delta(token(s)),scope}).request!;
  const saved=s.appendVerified(id,keep);
  assert.deepEqual(checkpoint(s).record_refs,[local,remote]);
  const patch={record_refs:[remote,{id:'fresh',version:1}],requirement_refs:[cr('rib-12'),cr('rib-6'),cr('rib-3')]};
  const next=s.prepareHandoff(id,{...delta(token(s)),scope,changes:[
    {type:'put_knowledge',knowledge:{...knowledge,id:'fresh'}},
    {type:'put_task',patch}
  ]});
  s.appendVerified(id,next.request);
  const replay=s.appendVerified(id,keep);
  assert.equal(replay.replayed,true);
  assert.equal(replay.committed_revision,saved.committed_revision);
  assert.deepEqual(checkpoint(s).record_refs,patch.record_refs);
  assert.deepEqual(checkpoint(s).requirement_refs,patch.requirement_refs);
});

test('a revised out-of-scope CR cannot be dropped or rebound via the stale version once it leaves discovery',t=>{
  const s=linked(t,{requirement_refs:[cr('rib-6')]});
  const prior=s.snapshot(id).readModule('shade','paint').requirements.find(r=>r.id==='rib-6')!;
  const change={operation:'revise_requirement',requirement_key:'rib-6',expected_version_id:'rib-6',reason:'TEST ONLY new fold',source_ref,
    patch:{statement:'TEST ONLY revised fold',acceptance:prior.acceptance,authority:prior.authority,source_ref,effective_at:null}};
  const plan=s.planChange(id,{change});
  s.append(id,s.prepareChange(id,{request_id:'revise-fold',authorization,change,plan_id:plan.plan_id,base_revision:plan.base_revision}));
  const current={key:'rib-6',version_id:plan.new_version_id};
  const before=s.snapshot(id).revision;
  for(const requirement_refs of [[],[current]]){
    assert.throws(()=>s.prepareHandoff(id,{...delta(token(s),{requirement_refs}),scope}),outOfScope('requirement_refs'));
    const full=s.prepareHandoff(id,delta(token(s,false),{requirement_refs})).request!;
    assert.throws(()=>s.append(id,{...full,handoff:{...full.handoff,scope,context_token:token(s)}}),outOfScope('requirement_refs'));
  }
  assert.equal(s.snapshot(id).revision,before);
});
