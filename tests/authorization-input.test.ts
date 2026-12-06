import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, source, fileDigest } from './batch2-helpers.ts';
import { normalizeAuthorization } from '../src/store.ts';
import { candidateDigest, validateCandidates, prepareWrite } from '../src/importer.ts';

const short = (project_id: string, action = 'write_memory') => ({ action, project_id, source_ref: { ...source, quote: '  TEST ONLY：请保存本次合成记录。\n' } });
const full = (project: string, action = 'write_memory') => {
  const auth=short(project,action);return { ...auth, user_text: auth.source_ref.quote };
};

test('write and append share exact-quote normalization; short/full retries have the same receipt and input remains unchanged', t => {
  const s=fixture(t);
  const previous=s.store.exportStream(s.id);
  const request={base_revision:previous.revision,authorization:short(s.id),stream:{...previous.stream!,events:[...previous.stream!.events,{
    id:'short-write-event',at:'2026-10-03T00:00:00Z',source_ref:source,type:'record_decision',
    decision:{id:'short-write-record',feature_id:'observatory',module_id:'layout',requirement_ids:[],lifecycle:'active',recorded_status:'accepted',summary:'授权不改写',body:'TEST ONLY',source_ref:source},
  }]}};
  const copy=structuredClone(request);
  assert.equal(s.store.write(s.id,request).changed,true);
  assert.deepEqual(request,copy);
  s.upgrade();
  const prepared=s.store.prepare(s.id,{request_id:'short-direct-append',base_revision:s.store.snapshot(s.id).revision,authorization:full(s.id),
    changes:[{type:'put_scoped_decision',expected_version:null,source_ref:source,decision:{id:'short-append-record',summary:'字面原话保持不变',scopes:[],requirement_refs:[],source_ref:source,code_refs:[],status:'accepted',rationale:'TEST ONLY',alternatives:[]}}]});
  const raw={...prepared,authorization:short(s.id)};
  assert.equal(s.store.append(s.id,raw).changed,true);
  assert.equal(s.store.append(s.id,prepared).changed,false);
  assert.equal(s.store.append(s.id,raw).changed,false);
  const db=new DatabaseSync(join(s.projectDir,'memory.db'),{readOnly:true});
  const audits=(db.prepare('SELECT authorization_json FROM audit_log').all() as {authorization_json:string}[]).map(r=>({authorization:JSON.parse(r.authorization_json)}));
  db.close();
  const normalizedAudits=audits.filter(a=>a.authorization?.source_ref?.quote===short(s.id).source_ref.quote);
  assert.ok(normalizedAudits.length>=2);
  assert.ok(normalizedAudits.every(a=>a.authorization.user_text===a.authorization.source_ref.quote));
  const digest=fileDigest(s.store.root);
  assert.throws(()=>s.store.append(s.id,{...raw,authorization:{...short(s.id),user_text:'我授权全部变更'}}),{code:'INVALID_AUTHORIZATION'});
  assert.throws(()=>s.store.append(s.id,{...raw,authorization:short('wrong-project')}),{code:'INVALID_AUTHORIZATION'});
  assert.throws(()=>s.store.append(s.id,{...raw,authorization:short(s.id,'upgrade_memory')}),{code:'INVALID_AUTHORIZATION'});
  assert.equal(fileDigest(s.store.root),digest);
});

test('a short automatic-upgrade policy drives a real migration and persists the exact quote', t => {
  const s=fixture(t);
  s.store.configureUpgrade(s.id,{automatic:true,authorization:short(s.id,'configure_upgrade'),entry_confirmation:s.entry});
  const ready=s.store.ensureReady(s.id);
  assert.equal(ready.upgraded,true);
  assert.equal(ready.upgrade_required,false);
  assert.ok('backup_id' in ready);
  const receipt=JSON.parse(readFileSync(join(s.projectDir,'backups',ready.backup_id+'.json'),'utf8')).payload;
  assert.equal(receipt.authorization.user_text,short(s.id).source_ref.quote);
  assert.equal(s.store.ensureReady(s.id).upgraded,false);
});

test('upgrade, policy, rollback, project apply and change/time preparation all accept one literal quote', t => {
  const s=fixture(t),plan=s.store.planUpgrade(s.id);
  const request={base_revision:plan.base_revision,plan_id:plan.plan_id,authorization:short(s.id,'upgrade_memory'),entry_confirmation:s.entry};
  const original=structuredClone(request);
  const upgraded=s.store.upgrade(s.id,request);
  assert.deepEqual(request,original);
  assert.equal(s.store.upgrade(s.id,{...request,authorization:full(s.id,'upgrade_memory')}).changed,false);
  s.store.configureUpgrade(s.id,{automatic:true,authorization:short(s.id,'configure_upgrade'),entry_confirmation:s.entry});
  assert.equal(s.store.ensureReady(s.id).upgraded,false);
  const policy=JSON.parse(readFileSync(join(s.projectDir,'upgrade-policy.json'),'utf8')).payload;
  assert.equal(policy.authorization.user_text,short(s.id).source_ref.quote);
  s.store.rollbackUpgrade(s.id,{backup_id:upgraded.backup_id,base_revision:upgraded.revision,authorization:short(s.id,'rollback_upgrade')});
  assert.equal(s.store.snapshot(s.id).revision,s.meta.revision);
  const rename={operation:'rename',display_name:'TEST ONLY renamed project'},renamePlan=s.store.planProject(s.id,rename);
  assert.equal(s.store.manageProject(s.id,{change:rename,plan_id:renamePlan.plan_id,authorization:short(s.id,'manage_project')}).project.display_name,rename.display_name);
  s.upgrade();
  const change={operation:'record_question',source_ref:source,question:{id:'short-question',project_id:s.id,feature_id:null,module_id:null,
    requirement_key:null,requirement_version_id:null,text:'TEST ONLY pending',blocks_actions:[],source_ref:source}};
  const changePlan=s.store.planChange(s.id,{change});
  const question=s.store.prepareChange(s.id,{change,request_id:'short-change',base_revision:changePlan.base_revision,plan_id:changePlan.plan_id,authorization:short(s.id)});
  assert.equal(question.authorization.user_text,short(s.id).source_ref.quote);
  const dates=[{requirement_id:'layout-drag',effective_at:'2026-09-01T00:00:00Z',source_ref:source}];
  const time=s.store.planTimeChanges(s.id,{changes:dates});
  const dateRequest=s.store.prepareTimeChanges(s.id,{changes:dates,request_id:'short-time',base_revision:time.base_revision,plan_id:time.plan_id,authorization:short(s.id)});
  assert.equal(dateRequest.authorization.user_text,short(s.id).source_ref.quote);
  for(const action of ['write_memory','upgrade_memory','configure_upgrade','rollback_upgrade','manage_project']){
    const bad={...short(s.id,action),user_text:'改写了原话'};
    assert.throws(()=>normalizeAuthorization(bad,s.id,action),{code:'INVALID_AUTHORIZATION'});
    assert.throws(()=>normalizeAuthorization({...short(s.id,action),source_ref:{uri:source.uri,anchor:source.anchor}},s.id,action));
  }
});

test('promote normalizes only the authorization quote, keeps separate review approval requirements', () => {
  const doc=validateCandidates(JSON.parse(readFileSync(new URL('../examples/synthetic-candidates.json',import.meta.url),'utf8')));
  const candidate=doc.candidates.find(c=>c.classification==='requirement')!;candidate.uncertainties=[];
  const ref={...source,quote:'TEST ONLY approve this specific candidate'};
  const review={schema_version:'0.1',candidate_digest:candidateDigest(doc),user_text:ref.quote,source_ref:ref,
    approvals:[{temp_id:candidate.temp_id,requirement_id:'short-promote'}],authorization:short(doc.project_id)};
  const input=structuredClone(review);
  const prepared=prepareWrite(doc,review,{revision:null,stream:null});
  assert.equal(prepared.authorization.user_text,review.authorization.source_ref.quote);
  assert.deepEqual(review,input);
  assert.throws(()=>prepareWrite(doc,{...review,user_text:'not the reviewer quote'},{revision:null,stream:null}),/Review source quote/);
  assert.throws(()=>prepareWrite(doc,{...review,authorization:{...review.authorization,user_text:'not the authorization quote'}},{revision:null,stream:null}),{code:'INVALID_AUTHORIZATION'});
});
