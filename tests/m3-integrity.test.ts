// TEST ONLY. New disposable paper workshops, with faults injected after publication.
import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';
import {existsSync, readFileSync, readdirSync, writeFileSync} from 'node:fs';
import {canonical,hash} from '../src/data.ts';
import {run} from '../src/cli.ts';
import {SqliteProjectStore} from '../src/sqlite-store.ts';
import {compileSnapshot,type Store} from '../src/store.ts';
import {authorization,fixture,id,manage,seed} from './handoff-fixture.ts';

const probe = {checks:['integrity']} as const;
function deep(s:Store) {
  const report=s.doctor(id,probe);
  assert.ok('integrity_passed' in report);
  return report;
}
const corrupt = {code:'CORRUPT_STORE'};
const cli = fileURLToPath(new URL('../dist/cli.js',import.meta.url));
const flags = (mem: string) => ['--store',mem,'--project',id];
function execute(mem: string,...args:string[]) {
  const child=spawnSync(process.execPath,[cli,'doctor',...flags(mem),'--checks','integrity',...args],{encoding:'utf8'});
  assert.ok(child.stdout, child.stderr);
  return {exit:child.status,report:JSON.parse(child.stdout)};
}
function sql(file:string, action:(db:DatabaseSync)=>void) {
  const db=new DatabaseSync(file);
  try { action(db); } finally { db.close(); }
}
function contents(path:string) {
  return readdirSync(path,{recursive:true,withFileTypes:true}).map(d=>[
    d.name,d.isFile()?readFileSync(join(d.parentPath,d.name)):null]).sort();
}
function payload(db:DatabaseSync,key:unknown) {
  return JSON.parse(String(db.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(String(key))!.payload_json));
}
function put(db:DatabaseSync,value:unknown) {
  const key=hash(value);
  db.prepare('INSERT OR IGNORE INTO blobs VALUES(?,?)').run(key,canonical(value));
  return key;
}

test('deep inspection is opt-in, pinned and read only, with separate entry capabilities',t=>{
  const {s,mem,root,rev}=fixture(t,2);
  const before=contents(mem);
  const args=flags(mem),input=join(root,'deep.json');
  writeFileSync(input,JSON.stringify(probe));
  const compatibility=s.compatibility(id);
  assert.equal(compatibility.history_compatibility.checked,false);
  assert.match(compatibility.history_compatibility.note,/f61b09a/);
  assert.ok(compatibility.capabilities.includes('doctor_integrity'));
  const fast=s.doctor(id);
  assert.deepEqual(fast.checks,['baselines','references','overlap','space']);
  assert.deepEqual(run([...args,'doctor','--checks','space,references']),s.doctor(id,{checks:['space','references']}));
  const result=deep(s);
  assert.equal(result.status,'ok');
  assert.equal(result.integrity_passed,true);
  assert.equal(result.revision,rev);
  assert.equal(result.events_intact,true);
  assert.equal(result.complete,true);
  assert.equal(result.truncated,false);
  assert.equal(result.execution_authority,false);
  assert.equal(result.total,0);
  assert.ok(result.history_refs!.array_checksum>0);
  assert.deepEqual(execute(mem),{exit:0,report:result});
  assert.deepEqual(run([...args,'doctor','--checks','integrity']),result);
  assert.deepEqual(run(['doctor',...args,'--input',input]),result);
  for (const c of ['integrity','space'])
    assert.throws(()=>run(['doctor','--checks',c,'--input',input,...args]),{code:'invalid_arguments'});
  for (const o of [{checks:['integrity','space']},{...probe,cursor:'skip'},{...probe,fix:true}])
    assert.throws(()=>s.doctor(id,o),{code:'INVALID_DATA'});
  assert.throws(()=>s.doctor(id,{...probe,max_bytes:65537}),{code:'INVALID_BUDGET'});
  assert.deepEqual(contents(mem),before);
});

test('a broken event takes precedence over any number of corrupt projections, fast checks do not replay',t=>{
  const {s,db,mem}=fixture(t);
  sql(db,d=>d.exec("DELETE FROM blobs WHERE checksum IN (SELECT delta_events_checksum FROM revisions)"));
  assert.equal(s.doctor(id).status,'ok');
  assert.equal(s.doctor(id,{checks:['space']}).status,'ok');
  sql(db,d=>d.exec("UPDATE revisions SET manifest_checksum='',records_map_checksum=''"));
  const before=contents(mem);
  assert.throws(()=>deep(s),corrupt);
  const {exit,report}=execute(mem);
  assert.equal(exit,1);
  assert.equal(report.error.code,'CORRUPT_STORE');
  assert.equal(report.events_intact,undefined);
  assert.deepEqual(contents(mem),before);
});

test('a digest-valid but invalid event fails replay, a newer guard identifies a compatibility problem',t=>{
  for(const newer of [true,false]) {
    const {s,db,rev}=fixture(t);
    const stream=s.exportStream(id).stream!;
    if(newer)stream.events.push({type:'compatibility_guard',id:'guard-next',minimum_cli_version:'9.0.0',
      source_ref:stream.events[0].source_ref});
    else stream.events.push(stream.events[0]);
    sql(db,d=>{
      const next=hash(stream),key=put(d,stream.events);
      d.prepare('UPDATE revisions SET revision=?,event_count=?,stream_bytes=?,delta_events_checksum=? WHERE revision=?')
        .run(next,stream.events.length,Buffer.byteLength(canonical(stream)),key,rev);
      d.prepare("UPDATE store_meta SET value=? WHERE key='current_revision'").run(next);
    });
    assert.throws(()=>deep(s),{code:newer?'CLI_TOO_OLD':'CORRUPT_STORE'});
  }
});

test('independent projection mismatches and invalid entries are reported together, without leaking bodies',t=>{
  const {s,db,mem}=fixture(t,3);
  sql(db,d=>{
    const row=d.prepare('SELECT * FROM revisions').get()!;
    const derived=JSON.parse(String(row.derived_map_json)),modules=JSON.parse(String(row.modules_map_json));
    const records=payload(d,row.records_map_checksum),history=payload(d,row.history_map_checksum);
    derived.discovery=derived.questions;
    derived.questions=derived.continuity;
    delete derived.cr_statuses;
    derived.extra=row.manifest_checksum;
    modules.extra=row.manifest_checksum;
    modules['shade/fold']=row.manifest_checksum;
    records['paper-0']='not-a-key';
    records['paper-1']=records['paper-2'];
    delete records['paper-2'];
    history['paper-0']=history['paper-1'];
    history['paper-1']=[];
    d.prepare('UPDATE revisions SET manifest_checksum=?,derived_map_json=?,modules_map_json=?,records_map_checksum=?,history_map_checksum=?')
      .run(derived.overview,canonical(derived),canonical(modules),put(d,records),put(d,history));
  });
  const before=contents(mem),r=deep(s);
  assert.equal(r.status,'failed');
  assert.equal(r.integrity_passed,false);
  assert.equal(r.complete,false);
  assert.ok(r.unchecked_components.includes('discovery'));
  assert.equal(r.events_intact,true);
  assert.equal(r.total,12);
  assert.equal(r.omitted_count,0);
  for(const name of ['manifest','derived','discovery','questions','cr_statuses','modules','records','history'])
    assert.ok(r.items.some(i=>i.component===name),name);
  assert.ok(r.items.some(i=>i.record_id==='paper-1'&&i.component==='records'&&i.reason==='content_mismatch'));
  assert.ok(r.items.every(i=>i.events_intact&&i.next_step==='preserve_and_review'));
  assert.doesNotMatch(JSON.stringify(r),/TEST ONLY|Fold paper|xxxx|not-a-key/);
  assert.deepEqual(execute(mem),{exit:1,report:r});
  assert.deepEqual(contents(mem),before);
});

test('missing maps and stream-only CURRENT cannot pass as a healthy revision',t=>{
  const {s,db}=fixture(t);
  sql(db,d=>d.exec("UPDATE revisions SET history_map_checksum='',derived_map_json='broken'"));
  const partial=deep(s);
  assert.deepEqual(partial.unchecked_components,['derived','history']);
  assert.equal(partial.history_refs,null);
  assert.equal(partial.complete,false);
  sql(db,d=>d.exec("UPDATE revisions SET manifest_checksum='',derived_map_json='{}',modules_map_json='{}',records_map_checksum=''"));
  const r=deep(s);
  assert.equal(r.integrity_passed,false);
  assert.equal(r.events_intact,true);
  assert.ok(r.items.some(i=>i.component==='manifest'));
  assert.ok(r.items.some(i=>i.component==='history'));
});

test('integrity finishes scanning after 20 findings, reports exact omission and honors output bytes',t=>{
  const {s,db}=fixture(t,41);
  sql(db,d=>{
    const row=d.prepare('SELECT * FROM revisions').get()!;
    const records=payload(d,row.records_map_checksum);
    for(let i=0;i<41;i++)delete records['paper-'+i];
    const history=payload(d,row.history_map_checksum);
    delete history.lamp;
    d.prepare('UPDATE revisions SET records_map_checksum=?,history_map_checksum=?').run(put(d,records),put(d,history));
  });
  const all=deep(s);
  assert.equal(all.items.length,20);
  for(const max_bytes of [512,1024,2048,65536]){
    const r=s.doctor(id,{...probe,max_bytes});
    assert.equal(r.total,42);
    assert.equal(r.omitted_count,42-r.items.length);
    assert.equal(r.truncated,true);
    assert.equal(r.integrity_passed,false);
    assert.equal(r.complete,false);
    assert.equal(r.status,'failed');
    assert.ok(Buffer.byteLength(JSON.stringify(r))<=max_bytes);
  }
});

test('healthy version lists keep their warning at 512 bytes and the full-report boundary',t=>{
  const {s,rev,mem}=fixture(t,1);
  const event=seed(1).events.find(e=>e.type==='put_knowledge');
  s.append(id,{base_revision:rev,authorization,request_id:'stamp',
    events:[{...event,id:'stamp-note',expected_version:1,knowledge:{...event.knowledge,body:'TEST ONLY stamp'}}]});
  const before=contents(mem);
  const full=deep(s);
  const size=Buffer.byteLength(JSON.stringify(full));
  assert.ok(size>512);
  assert.deepEqual(full.warnings,['requires_version_checksums']);
  assert.equal(full.history_refs!.version_checksums,1);
  assert.deepEqual(s.doctor(id,{...probe,max_bytes:size}),full);
  for(const max_bytes of [512,size-1]){
    const r=s.doctor(id,{...probe,max_bytes});
    assert.ok(Buffer.byteLength(JSON.stringify(r))<=max_bytes);
    assert.deepEqual(r.warnings,full.warnings);
    assert.equal(r.status,'ok');
    assert.equal(r.integrity_passed,true);
    assert.equal(r.complete,true);
    assert.equal(r.total,0);
    assert.equal(r.truncated,false);
    assert.equal(r.omitted_count,0);
  }
  assert.throws(()=>s.doctor(id,{...probe,max_bytes:511}),{code:'INVALID_BUDGET'});
  assert.deepEqual(contents(mem),before);
});

test('exclusive SQLite contention with no rollback journal reports WRITE_LOCKED without recovery or mutation',t=>{
  const {s,mem,db,rev}=fixture(t,1);
  const before=contents(mem);
  sql(db,writer=>{
    writer.exec('BEGIN EXCLUSIVE');
    assert.equal(existsSync(db+'-journal'),false);
    assert.throws(()=>run(['doctor',...flags(mem),'--checks','integrity']),
      {code:'WRITE_LOCKED',details:{sqlite_code:'SQLITE_BUSY'}});
    assert.equal(existsSync(db+'-journal'),false);
    writer.exec('ROLLBACK');
  });
  assert.deepEqual(contents(mem),before);
  const report=deep(s);
  assert.equal(report.revision,rev);
  assert.equal(report.integrity_passed,true);
  assert.deepEqual(contents(mem),before);
});

test('partial projection retirement is an ancestor finding only after intact events pass replay',t=>{
  const {s,db,mem,rev}=fixture(t,1);
  const event=seed(1).events.find(e=>e.type==='put_knowledge');
  const add=(base_revision:string,n:number)=>s.append(id,{base_revision,authorization,request_id:'fold-'+n,
    events:[{...event,id:'note-'+n,expected_version:n,knowledge:{...event.knowledge,body:'TEST ONLY '+n}}]}).revision;
  const middle=add(rev,1),current=add(middle,2);
  sql(db,d=>{
    d.prepare("UPDATE revisions SET manifest_checksum='' WHERE revision=?").run(rev);
    d.prepare("UPDATE revisions SET history_map_checksum='' WHERE revision=?").run(middle);
  });
  const before=contents(mem),r=deep(s);
  assert.equal(r.revision,current);
  assert.equal(r.events_intact,true);
  assert.equal(r.status,'failed');
  assert.equal(r.integrity_passed,false);
  assert.equal(r.total,2);
  assert.deepEqual(r.items.map(i=>i.ancestor_revision),[middle,rev]);
  assert.ok(r.items.every(i=>i.component==='revision_metadata'&&i.reason==='inconsistent_retirement'));
  assert.deepEqual(contents(mem),before);
  sql(db,d=>d.prepare("UPDATE revisions SET derived_map_json='{}',modules_map_json='{}',records_map_checksum='',history_map_checksum='' WHERE revision=?").run(rev));
  assert.equal(deep(s).total,1);
  sql(db,d=>d.prepare('DELETE FROM blobs WHERE checksum=(SELECT delta_events_checksum FROM revisions WHERE revision=?)').run(rev));
  assert.throws(()=>deep(s),corrupt);
});

test('event lineage checks cover hidden deltas behind checkpoints and detached compact bases',t=>{
  const {s,db,rev}=fixture(t,1);
  const event=seed(1).events.find(e=>e.type==='put_knowledge');
  let current=rev;
  for(let i=1;i<=64;i++) {
    current=s.append(id,{base_revision:current,authorization,request_id:'fold-'+i,
      events:[{...event,id:'note-'+i,expected_version:i,knowledge:{...event.knowledge,body:'TEST ONLY '+i}}]}).revision;
  }
  assert.equal(deep(s).integrity_passed,true);
  sql(db,d=>{
    const get=d.prepare('SELECT * FROM revisions WHERE revision=?');
    const r=get.get(current)!;
    assert.equal(r.chain_depth,0);
    assert.ok(r.base_events_checksum);
    for(const key of [get.get(rev)!.delta_events_checksum,r.delta_events_checksum,r.base_events_checksum]) {
      const raw=payload(d,key);
      d.prepare('DELETE FROM blobs WHERE checksum=?').run(key);
      assert.throws(()=>deep(s),corrupt);
      assert.equal(put(d,raw),key);
    }
  });
  const plan=s.planCompact(id,{no_vacuum:true});
  s.compact(id,{authorization:manage,base_revision:current,plan_id:plan.plan_id,no_vacuum:true});
  assert.equal(deep(s).integrity_passed,true);
});

test('the diagnostic holds one read snapshot while a second connection attempts to publish',t=>{
  const {db,rev}=fixture(t,2);
  let calls=0;
  sql(db,writer=>{
    const reader=new SqliteProjectStore(dirname(db),id,x=>x,stream=>{
      calls++;
      writer.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE; UPDATE revisions SET history_map_checksum=''");
      assert.throws(()=>writer.exec('COMMIT'),/locked|busy/i);
      return compileSnapshot(stream);
    });
    const r=reader.diagnoseIntegrity(16384);
    assert.equal(r.revision,rev);
    assert.equal(r.integrity_passed,true);
    assert.equal(calls,1);
    writer.exec('ROLLBACK');
  });
});
