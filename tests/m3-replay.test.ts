// TEST ONLY. Every event in this paper workshop is a publication boundary.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {canonical} from '../src/data.ts';
import {readDiscovery} from '../src/discovery-storage.ts';
import {DERIVED_INDEXES} from '../src/sqlite-store.ts';
import {Store,compileSnapshot} from '../src/store.ts';
import type {Event,Stream} from '../src/model.ts';
import {authorization,id,scope,seed,source_ref} from './handoff-fixture.ts';

function schedule() {
  const events=seed(2).events as Event[];
  const requirement=events.find(e=>e.type==='record_requirement')!.requirement;
  const sheet=events.find(e=>e.type==='put_knowledge')!.knowledge;
  const task=events.find(e=>e.type==='put_task')!.task;
  const {features}=events.find(e=>e.type==='define_catalog')!;
  let serial=0, sheetVersion=1, taskVersion=1;
  const stamp=()=>({id:'fold-step-'+(++serial),recorded_at:'2025-03-01T00:00:00Z',source_ref});
  const reason='TEST ONLY inspected a changed paper seam';
  const reference='seam-guide';
  const endpoints=['rib-0','rib-side'];
  const updateSheet=()=>events.push({...stamp(),type:'put_knowledge',expected_version:sheetVersion++,
    knowledge:{...sheet,body:'TEST ONLY 灯纸 🏮 "\\fold"\n'+sheetVersion}});
  const updateTask=(version_id:string)=>events.push({...stamp(),type:'put_task',expected_version:taskVersion++,
    task:{...task,next_action:'TEST ONLY inspect seam '+taskVersion,
      record_refs:[{id:sheet.id,version:sheetVersion}],requirement_refs:[{key:'rib-0',version_id}]}});
  const revise=(replaces:string,next:string)=>events.push({...stamp(),type:'replace_requirement',
    replaces,change_reason:reason,requirement:{...requirement,id:next,statement:'TEST ONLY change seam '+next}});
  const review=(target_version_id:string)=>events.push({...stamp(),type:'review_association',record_id:reference,
    target_version_id,expected_requirement_ids:endpoints,outcome:'confirmed_applicable',reason});
  events.push({...stamp(),type:'record_requirement',requirement:{...requirement,id:'rib-side',
    statement:'TEST ONLY side seam',concept_groups:[['side-seam']]}});
  events.push({...stamp(),type:'record_code_pointer',pointer:{...scope,id:reference,requirement_ids:endpoints,
    path:'fold.txt',symbol:'crease',source_ref}});
  events.push({...stamp(),type:'record_question',question:{...scope,id:'seam-gap',project_id:id,
    requirement_key:'rib-0',requirement_version_id:'rib-0',text:'TEST ONLY widen seam?',blocks_actions:['edit'],source_ref}});
  events.push({...stamp(),type:'set_cr_status',requirement_version_id:'rib-0',status_id:'implemented',reason});
  updateSheet();
  updateTask('rib-0');
  revise('rib-0','rib-second');
  review('rib-side');
  review('rib-second');
  events.push({...stamp(),type:'review_prior_work',state_id:'edge-probe',target_version_id:'rib-second',
    outcome:'needs_changes',reason});
  events.push({...stamp(),type:'transition_question',question_id:'seam-gap',expected_status:'open',
    status:'resolved',current_version_id:'rib-second',reason});
  const expanded=structuredClone(features);
  expanded[0].terms.push('seams');
  expanded[0].modules.push({id:'trim',name:'TEST ONLY trimming',terms:['trim'],entities:[],source_ref});
  events.push({...stamp(),type:'define_catalog',features:expanded});
  events.push({...stamp(),type:'retire_memory',record_id:'paper-1',expected_version:1,reason});
  while(events.length<63) {
    if(events.length%9===0)updateTask('rib-second');
    else updateSheet();
  }
  // Cross checkpoint 64 with a second replacement. The old review is
  // invalidated, then a new association is explicitly confirmed and retired.
  revise('rib-second','rib-third');
  review('rib-third');
  events.push({...stamp(),type:'retire_code_pointer',pointer_id:reference});
  updateSheet();
  updateTask('rib-third');
  return events;
}

type Snapshot=ReturnType<typeof compileSnapshot>;
const sha=(raw:string)=>createHash('sha256').update(raw).digest('hex');
function bytes(snapshot:Snapshot,encode:typeof canonical) {
  // Do not stringify Map directly. Preserve both the order of IDs and the
  // order of each version sequence, including superseded and reviewed entries.
  return encode({stream:snapshot.stream,compiled:snapshot.compiled,
    history:[...snapshot.history],time_evidence:[...snapshot.time_evidence]});
}

function persisted(file:string,expected:Snapshot,parent:string|null,encode:typeof canonical) {
  const db=new DatabaseSync(file,{readOnly:true});
  const {stream,compiled,history}=expected;
  const n=stream.events.length;
  try {
    const row=db.prepare("SELECT * FROM revisions WHERE revision=(SELECT value FROM store_meta WHERE key='current_revision')").get()!;
    assert.equal(row.revision,sha(encode(stream)));
    assert.equal(row.parent_revision,parent);
    assert.equal(row.event_count,n);
    assert.equal(row.stream_bytes,Buffer.byteLength(encode(stream)));
    assert.equal(row.chain_depth,(n-1)%64);
    const get=db.prepare('SELECT payload_json FROM blobs WHERE checksum=?');
    const blob=(key:string)=>{
      const raw=get.get(key)?.payload_json;
      assert.equal(typeof raw,'string','missing physical object '+key);
      assert.equal(sha(String(raw)),key);
      return String(raw);
    };
    assert.equal(blob(String(row.delta_events_checksum)),encode(stream.events.slice(-1)));
    if(n===65)assert.equal(blob(String(row.base_events_checksum)),encode(stream.events));
    else assert.equal(row.base_events_checksum,null);
    assert.equal(blob(String(row.manifest_checksum)),encode(compiled.manifest));
    const derived=JSON.parse(String(row.derived_map_json));
    assert.deepEqual(Object.keys(derived).sort(),[...DERIVED_INDEXES].sort());
    for(const name of DERIVED_INDEXES) {
      const raw=name==='discovery'?encode(readDiscovery(derived[name],blob,id)):blob(derived[name]);
      assert.equal(raw,encode(compiled[name]),name+' differs at prefix '+n);
    }
    const verifyMap=(raw:string,entries:[string,unknown][])=>{
      const map=JSON.parse(raw);
      assert.deepEqual(Object.keys(map).sort(),entries.map(([key])=>key).sort());
      for(const [key,value] of entries)assert.equal(blob(map[key]),encode(value),key+' differs at prefix '+n);
    };
    verifyMap(String(row.modules_map_json),Object.entries(compiled.modules));
    verifyMap(blob(String(row.records_map_checksum)),compiled.current_records!.map(r=>[r.id,r]));
    const refs=JSON.parse(blob(String(row.history_map_checksum)));
    assert.deepEqual(Object.keys(refs).sort(),[...history.keys()].sort());
    for(const [key,versions] of history){
      const list=refs[key];
      // This is a new 1.0 fixture. Each version must have one reference at
      // the exact expected position, even when a prior lifecycle changed.
      if(versions.length===1)assert.equal(blob(list),encode(versions));
      else {
        assert.ok(Array.isArray(list));
        assert.equal(list.length,versions.length);
        for(const [i,v] of versions.entries())assert.equal(blob(list[i]),encode([v]),key+' version '+i+' at prefix '+n);
      }
    }
  } finally {db.close();}
}

test('TEST ONLY every published prefix matches fresh replay across replacements, review, retirement and checkpoint',async t=>{
  const cli=process.env.RELAY_M2_CLI;
  const load=(name:string)=>import(pathToFileURL(join(dirname(cli!),name+'.js')).href);
  const baseline:typeof compileSnapshot=cli?(await load('store')).compileSnapshot:compileSnapshot;
  const encode:typeof canonical=cli?(await load('data')).canonical:canonical;
  const root=mkdtempSync(join(tmpdir(),'relay-test-only-replay-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const mem=join(root,'memory'),work=join(root,'work');
  mkdirSync(work);
  const store=new Store(mem);
  store.register(id,work);
  let parent:string|null=null;
  const events=schedule();
  assert.equal(events.length,68);
  for(let n=1;n<=events.length;n++){
    const stream:Stream={project_id:id,schema_version:'0.3',projection_version:'memory-1.0.0',events:events.slice(0,n)};
    const expected=baseline(structuredClone(stream));
    const actual=compileSnapshot(structuredClone(stream));
    assert.equal(bytes(actual,canonical),bytes(expected,encode),'full replay differs at prefix '+n);
    const receipt=store.append(id,{request_id:'test-only-prefix-'+n,base_revision:parent,authorization,
      events:[structuredClone(events[n-1])]});
    assert.equal(receipt.changed,true);
    assert.equal(receipt.revision,sha(encode(stream)));
    const result=store.exportStream(id);
    assert.equal(result.revision,receipt.revision);
    assert.equal(canonical(result.stream),encode(stream));
    persisted(join(mem,'projects',id,'memory.db'),expected,parent,encode);
    parent=receipt.revision;
  }
  assert.equal(store.doctor(id,{checks:['integrity']}).integrity_passed,true);
  t.diagnostic('68 / 68 prefixes matched SQLite and '+(cli?'external M2':'local')+' from-scratch compilation.');
});
