import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { candidateDigest, validateCandidates, prepareWrite, reviewMarkdown } from '../src/importer.ts';

const raw = () => JSON.parse(readFileSync(new URL('../examples/synthetic-candidates.json',import.meta.url),'utf8'));
const ref = { uri:'fixture://review-test',anchor:'user-message',quote:'TEST ONLY: approve this isolated fixture and save Gameplay Relay Memory.' };
function review(c:any,doc:any) { return { schema_version:'0.1',candidate_digest:candidateDigest(doc),user_text:ref.quote,source_ref:ref,approvals:[{temp_id:c.temp_id,requirement_id:'approved-r1'}],authorization:{action:'write_memory',project_id:doc.project_id,user_text:ref.quote,source_ref:ref} }; }

test('review preserves precise sources and does not declare candidates active',()=>{
  const doc = validateCandidates(raw()); const md = reviewMarkdown(doc);
  assert.match(md,/待审核/); assert.ok(md.includes(doc.candidates[0].source_ref.uri));
  assert.ok(doc.candidates.some(c=>c.uncertainties.length));
});
test('unconfirmed candidates cannot be promoted unchanged',()=>{
  const doc=validateCandidates(raw()); const c=doc.candidates.find(c=>c.classification==='requirement')!;
  assert.throws(()=>prepareWrite(doc,review(c,doc),{revision:null,stream:null}),/unresolved/);
});
test('review and write authorization stay separate; accepted boundary text survives',()=>{
  const doc=validateCandidates(raw()); const c=doc.candidates.find(c=>c.classification==='requirement')!;
  // Test-only editorial resolution; the fixture remains unchanged on disk.
  c.uncertainties=[];
  c.boundaries=['Only the new independent entry.'];
  const r=review(c,doc); const missing={...r,authorization:undefined};
  assert.throws(()=>prepareWrite(doc,missing,{revision:null,stream:null}),/authorization/);
  const result=prepareWrite(doc,r,{revision:null,stream:null},'2026-09-20T00:00:00.000Z');
  assert.equal(result.base_revision,null);
  const e=result.stream.events.find(e=>e.type==='record_requirement');
  assert.ok(e && e.type==='record_requirement');
  assert.match(e.requirement.statement,/Only the new independent entry/);
  assert.deepEqual(e.requirement.source_ref,c.source_ref);
  assert.deepEqual(e.requirement.authority.source_ref,ref);
});
test('background evidence cannot silently become a requirement',()=>{
  const doc=validateCandidates(raw()); const c=doc.candidates[0]; c.classification='background'; c.uncertainties=[];
  assert.throws(()=>prepareWrite(doc,review(c,doc),{revision:null,stream:null}),/non-requirement/);
});
test('duplicate approvals and unknown scopes fail closed',()=>{
  const doc=validateCandidates(raw()); const c=doc.candidates.find(c=>c.classification==='requirement')!; c.uncertainties=[];
  const r=review(c,doc); r.approvals.push(r.approvals[0]);
  assert.throws(()=>prepareWrite(doc,r,{revision:null,stream:null}),/Duplicate/);
  const bad=raw(); bad.candidates[0].module_id='does-not-exist'; assert.throws(()=>validateCandidates(bad),/scope/);
});
test('review is invalid after candidate contents change even when IDs stay the same',()=>{
  const doc=validateCandidates(raw());const c=doc.candidates.find(c=>c.classification==='requirement')!;c.uncertainties=[];
  const r=review(c,doc);c.statement='Changed after review';
  assert.throws(()=>prepareWrite(doc,r,{revision:null,stream:null}),/candidate_digest/);
});
test('unknown approval and candidate fields cannot silently override the contract',()=>{
  const rawDoc=raw();rawDoc.candidates[0].approved=false;
  assert.throws(()=>validateCandidates(rawDoc),/Unknown candidate field/);
  const doc=validateCandidates(raw());const c=doc.candidates.find(c=>c.classification==='requirement')!;c.uncertainties=[];
  const r={...review(c,doc),approved:false};
  assert.throws(()=>prepareWrite(doc,r,{revision:null,stream:null}),/Unknown review field/);
});
