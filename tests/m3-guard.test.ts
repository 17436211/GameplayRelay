// TEST ONLY. Canonical, noncanonical and ambiguous key spellings.
import assert from 'node:assert/strict';
import test from 'node:test';
import {candidateDigest} from '../src/candidate-digest.ts';
import {canonical,hash} from '../src/data.ts';
import type {Stream} from '../src/model.ts';
import {delta,fixture,id,seed} from './handoff-fixture.ts';

test('handoff digest equals the pre-compile hash at every prefix boundary',()=>{
  const header={project_id:id,schema_version:'0.3',projection_version:'memory-1.0.0'};
  const all=seed(260,0,true).events;
  all[2].source_ref={uri:'fixture:paper',anchor:'TEST ONLY',quote:'折 💡\n"\\\u0000\ud800'};
  for(const i of [0,1,2,5,127,128,129,255,256,all.length-1,all.length]){
    const raw=canonical(all.slice(0,i));
    const stream={...header,events:[...JSON.parse(raw),...all.slice(i)]} as Stream;
    assert.equal(candidateDigest(stream,i,raw.slice(1,-1)),hash(stream));
  }
  for(const raw of ['{"z":1,"a":true}','{"a":1e0}', '{"2":true,"10":false}', '{"a":"\\u0041"}',
      '{"a": 1,"a":-0}', '{"a":[null,{},false]}']){
    const stream={...header,events:[JSON.parse(raw),...all.slice(-1)]} as Stream;
    assert.equal(candidateDigest(stream,1,raw),hash(stream));
  }
});

test('a changed candidate fails before compilation and preconditions, the valid guarded request is idempotent',t=>{
  const {s,rev}=fixture(t,132);
  const context=s.handoff(id);
  assert.ok('context_token' in context && context.context_token);
  const {request}=s.prepareHandoff(id,delta(context.context_token),true);
  assert.ok(request?.handoff);
  const bad=structuredClone(request);
  const forbidden=structuredClone(request);
  Object.assign(forbidden.events[0],{type:'invalid-test-only'});
  assert.throws(()=>s.append(id,forbidden),{code:'INVALID_EVENT'});
  Object.assign(bad.events[0],{recorded_at:'invalid-test-only'});
  Object.assign(bad.handoff!,{preconditions:[]});
  assert.throws(()=>s.append(id,bad),{code:'CANDIDATE_MISMATCH'});
  assert.equal(s.exportStream(id).revision,rev);
  const result=s.appendVerified(id,request);
  assert.equal(result.committed_revision,request.handoff.candidate_revision);
  assert.equal(result.verification.status,'passed');
  assert.equal(s.appendVerified(id,request).replayed,true);
});
