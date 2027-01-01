// TEST ONLY. Every workshop and every injected history pointer is disposable.
import assert from 'node:assert/strict';
import {hash as digest} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test, {type TestContext} from 'node:test';
import {canonical,hash} from '../src/data.ts';
import {authorization,fixture,id,seed} from './handoff-fixture.ts';

const hot='paper-0';
const corrupt={code:'CORRUPT_STORE'};
function change(index:number,version:number) {
  const old=seed(2).events.filter(e=>e.type==='put_knowledge')[index];
  return {...old,id:`fold-${index}-${version}`,expected_version:version-1,
    knowledge:{...old.knowledge,body:`TEST ONLY fold ${index}-${version}`}};
}
function setup(t:TestContext,whole:boolean,encode:(raw:string)=>string) {
  const {s,db,rev}=fixture(t,2);
  const prior={authorization,base_revision:rev,request_id:'paper-batch',events:[change(0,2),change(0,3)]};
  const current=s.append(id,prior).revision;
  const d=new DatabaseSync(db);
  let leaf:string;
  try {
    const blob=(key:string)=>String(d.prepare('SELECT payload_json FROM blobs WHERE checksum=?').get(key)!.payload_json);
    const mapKey=d.prepare('SELECT history_map_checksum FROM revisions WHERE revision=?').get(current)!.history_map_checksum;
    const map=JSON.parse(blob(String(mapKey)));
    const refs:string[]=map[hot];
    assert.equal(refs.length,3);
    const raw=whole ? canonical(refs.flatMap(key=>JSON.parse(blob(key)))) : blob(refs[1]);
    const altered=encode(raw);
    assert.equal(canonical(JSON.parse(altered)),raw);
    leaf=digest('sha256',altered,'hex');
    if (whole) map[hot]=leaf;
    else refs[1]=leaf;
    const put=d.prepare('INSERT OR IGNORE INTO blobs VALUES (?,?)');
    put.run(leaf,altered);
    put.run(hash(map),canonical(map));
    d.prepare('UPDATE revisions SET history_map_checksum=? WHERE revision=?').run(hash(map),current);
  } finally { d.close(); }
  const state=()=>[readFileSync(db),readFileSync(join(dirname(db),'CURRENT')),s.exportStream(id)];
  const single={authorization,base_revision:current,request_id:'paper-single',events:[change(0,4)]};
  const mixed={...single,request_id:'paper-mixed',events:[change(1,2),change(0,4)]};
  const stream=s.exportStream(id).stream!;
  const full={authorization,base_revision:current,stream:{...stream,events:[...stream.events,...mixed.events]}};
  const deep=()=>s.doctor(id,{checks:['integrity']});
  return {s,current,prior,single,mixed,full,deep,leaf,state};
}

for (const whole of [false,true]) {
  const layout=whole?'whole array':'ordered list';
  for(const spelling of ['whitespace','escaped text','key order']) {
    test(`${layout}: ${spelling} survives semantic comparison but fails deep inspection and publication`,t=>{
      const f=setup(t,whole,raw=>{
        if(spelling==='whitespace')return ' '+raw;
        if(spelling==='escaped text')return raw.replace('TEST ONLY','\\u0054EST ONLY');
        const versions=JSON.parse(raw);
        versions[0]=Object.fromEntries(Object.entries(versions[0]).reverse());
        return JSON.stringify(versions);
      });
      const before=f.state();
      const r=f.deep();
      assert.equal(r.status,'failed');
      assert.equal(r.integrity_passed,false);
      assert.equal(r.events_intact,true);
      assert.equal(r.complete,true);
      assert.equal(r.total,1);
      const [issue]=r.items;
      assert.equal(issue.component,'history');
      assert.equal(issue.reason,'noncanonical_history_leaf');
      assert.equal(issue.record_id,hot);
      assert.equal(issue.leaf_checksum,f.leaf);
      assert.equal(issue.version_ordinal,whole?undefined:2);
      assert.equal(issue.events_intact,true);
      assert.doesNotMatch(JSON.stringify(r),/TEST ONLY/);
      assert.equal(f.s.append(id,f.prior).changed,false);
      assert.deepEqual(f.state(),before);
      for(const publish of [()=>f.s.append(id,f.single),()=>f.s.append(id,f.mixed),
          ()=>f.s.appendVerified(id,f.mixed),()=>f.s.write(id,f.full)]) {
        assert.throws(publish,corrupt);
        assert.deepEqual(f.state(),before);
      }
    });
  }
  test(`${layout}: canonical versions remain readable and a mixed append may reuse or split them`,t=>{
    const f=setup(t,whole,raw=>raw);
    assert.equal(f.deep().integrity_passed,true);
    const result=f.s.appendVerified(id,f.mixed);
    assert.equal(result.verification.status,'passed');
    assert.equal(f.s.append(id,f.mixed).changed,false);
    assert.equal(f.deep().integrity_passed,true);
  });
}

test('an unrelated mixed append never normalizes a repointed inherited object behind the caller’s back',t=>{
  const f=setup(t,false,raw=>raw+' ');
  const before=f.state();
  try {
    f.s.append(id,{authorization,base_revision:f.current,request_id:'other-papers',events:[change(1,2),change(1,3)]});
  } catch(error) {
    assert.equal((error as {code:string}).code,'CORRUPT_STORE');
    assert.deepEqual(f.state(),before);
  }
  const r=f.deep();
  assert.equal(r.integrity_passed,false);
  assert.equal(r.items[0].leaf_checksum,f.leaf);
  assert.equal(r.items[0].record_id,hot);
});
