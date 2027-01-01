// TEST ONLY. Point a fresh paper workshop at its own older history map.
// All leaf digests remain valid. Only the association with CURRENT is wrong.
import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {mkdirSync, mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {canonical, hash} from '../src/data.ts';
import {Store} from '../src/store.ts';
import {authorization, delta, fixture, id, seed} from './handoff-fixture.ts';

const target = 'paper-1';
function update(base_revision:string, index:number, version:number) {
  const event = seed(2).events.filter(e => e.type === 'put_knowledge')[index];
  const name = 'coating-' + index + '-' + version;
  return {base_revision, authorization, request_id:name, events:[{
    ...event, id:name, expected_version:version-1,
    knowledge:{...event.knowledge, body:'TEST ONLY ' + name}
  }]};
}

function sql<T>(file:string, action:(db:DatabaseSync)=>T) {
  const db = new DatabaseSync(file);
  try { return action(db); } finally { db.close(); }
}

function mapAt(file:string, revision:string) {
  return sql(file, db => {
    const row = db.prepare(`SELECT history_map_checksum AS key, payload_json AS payload
      FROM revisions JOIN blobs ON checksum=history_map_checksum WHERE revision=?`).get(revision)!;
    const map = JSON.parse(String(row.payload)) as Record<string,string|string[]>;
    assert.equal(hash(map), row.key);
    return {key:String(row.key), map};
  });
}

function setup(t:TestContext) {
  const {s,db,rev} = fixture(t,2);
  const one = s.append(id,update(rev,0,2)).revision;
  const two = s.append(id,update(one,1,2)).revision;
  const last = update(two,1,3);
  const current = s.append(id,last).revision;
  const next = update(current,0,3);
  const {stream} = s.exportStream(id);
  const full = {authorization,base_revision:current,stream:{...stream,events:[...stream!.events,...next.events]}};
  const context = s.handoff(id);
  assert.ok('context_token' in context && context.context_token);
  const {request} = s.prepareHandoff(id,delta(context.context_token));
  assert.ok(request?.handoff);
  const publish = {
    append:() => s.append(id,next),
    'append --verify':() => s.appendVerified(id,next),
    handoff:() => s.append(id,request),
    write:() => s.write(id,full)
  };
  const pointTo = (key:string) => sql(db, d => {
    const result = d.prepare('UPDATE revisions SET history_map_checksum=? WHERE revision=?').run(key,current);
    assert.equal(result.changes,1);
  });
  const state = () => ({
    pointer:readFileSync(join(dirname(db),'CURRENT')),
    bytes:readFileSync(db),
    stream:s.exportStream(id),
    counts:sql(db, d => d.prepare(`SELECT revision,event_count,(SELECT count(*) FROM revisions) AS revisions,
      (SELECT count(*) FROM audit_log) AS audits FROM revisions
      WHERE revision=(SELECT value FROM store_meta WHERE key='current_revision')`).get())
  });
  return {s,db,one,two,last,current,publish,pointTo,state};
}

function diagnose(s:Store,revision:string) {
  const report = s.doctor(id,{checks:['integrity']});
  assert.equal(report.revision,revision);
  assert.ok('integrity_passed' in report);
  assert.equal(report.events_intact,true);
  assert.equal(report.memory_written,false);
  return report;
}

function mismatch(s:Store,revision:string,actualCount:number) {
  const report = diagnose(s,revision);
  assert.equal(report.status,'failed');
  assert.equal(report.integrity_passed,false);
  assert.equal(report.complete,true);
  assert.equal(report.truncated,false);
  const finding = report.items.find(i => i.check==='integrity' && i.component==='history' &&
    i.record_id===target);
  assert.ok(finding);
  assert.equal(finding.events_intact,true);
  assert.equal(finding.next_step,'preserve_and_review');
  if (actualCount===3) assert.equal(finding.reason,'content_mismatch');
  else {
    assert.equal(finding.reason,'version_count_mismatch');
    assert.equal(finding.expected_count,3);
    assert.equal(finding.actual_count,actualCount);
  }
}

for (const route of ['append','append --verify','handoff','write'] as const) {
  for (const length of [1,2]) {
    test(`history map 3 to ${length} via ${route} diagnoses an intact but stale pointer`, t => {
      const f = setup(t);
      const original = mapAt(f.db,f.current);
      const prior = mapAt(f.db,length===1 ? f.one : f.two);
      const list = original.map[target];
      assert.ok(Array.isArray(list) && list.length===3);
      assert.deepEqual(prior.map,{...original.map,[target]:length===1 ? list[0] : list.slice(0,2)});
      f.pointTo(prior.key);
      const before = f.state();
      mismatch(f.s,f.current,length);
      // The original request was already committed. Reading its receipt must
      // not require re-publishing it under the new structural guard.
      const replay = f.s.append(id,f.last);
      assert.equal(replay.changed,false);
      assert.equal(replay.committed_revision,f.current);
      assert.deepEqual(f.state(),before);

      if (length===2) {
        assert.throws(f.publish[route],{code:'CORRUPT_STORE'});
        assert.deepEqual(f.state(),before);
        // Restoring only the correct reference makes the same publication legal.
        f.pointTo(original.key);
        const committed = f.publish[route]();
        assert.equal(committed.changed,true);
        assert.equal(diagnose(f.s,committed.revision).integrity_passed,true);
      } else {
        // A single checksum can point at an entire f61b09a history. As long as
        // the hot path cannot tell, deep inspection must still find the fault
        // after an unrelated write. Do not require a damaged store to accept it.
        let result;
        try { result = f.publish[route](); }
        catch (error) {
          assert.equal((error as {code?:string}).code,'CORRUPT_STORE');
          assert.deepEqual(f.state(),before);
          return;
        }
        assert.equal(result.changed,true);
        const after = f.state();
        mismatch(f.s,result.revision,length);
        assert.deepEqual(f.state(),after);
      }
    });
  }
}

test('history order matters even when all versions and checksums are present', t => {
  const f = setup(t);
  const {map} = mapAt(f.db,f.current);
  const list = map[target];
  assert.ok(Array.isArray(list) && list.length===3);
  map[target] = [list[1],list[0],list[2]];
  sql(f.db, d => d.prepare('INSERT INTO blobs VALUES (?,?)').run(hash(map),canonical(map)));
  f.pointTo(hash(map));
  const before = f.state();
  mismatch(f.s,f.current,3);
  assert.deepEqual(f.state(),before);
});

const oldCli = process.env.RELAY_REVIEW_CLI;
if (oldCli) test('f61b09a multi-version array and mixed references pass integrity without rewriting old history', async t => {
  const {Store:OldStore} = await import(pathToFileURL(join(dirname(oldCli),'store.js')).href);
  const root = mkdtempSync(join(tmpdir(),'relay-test-only-m3-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const mem = join(root,'memory'), work = join(root,'work'), db = join(mem,'projects',id,'memory.db');
  mkdirSync(work);
  const old = new OldStore(mem);
  old.register(id,work);
  const initial = old.append(id,seed(2)).revision;
  const second = old.append(id,update(initial,1,2)).revision;
  const third = old.append(id,update(second,1,3)).revision;
  const arrayKey = mapAt(db,third).map[target];
  assert.equal(typeof arrayKey,'string');
  const s = new Store(mem);
  const quote = 'TEST ONLY history of ' + target;
  const history = () => s.history(id,{raw_task:quote,quote,ids:[target]}) as {records:{versions:unknown[]}[]};
  const versions = history().records[0].versions;
  assert.equal(versions.length,3);
  const before = readFileSync(db);
  const original = diagnose(s,third);
  assert.equal(original.integrity_passed,true);
  assert.ok(original.history_refs);
  assert.equal(original.history_refs.version_checksums,0);
  assert.ok(original.history_refs.array_checksum>0);
  assert.deepEqual(readFileSync(db),before);

  const receipt = s.appendVerified(id,update(third,0,2));
  assert.equal(receipt.verification.status,'passed');
  const mixed = diagnose(s,receipt.committed_revision);
  assert.equal(mixed.integrity_passed,true);
  assert.ok(mixed.history_refs);
  assert.equal(mixed.history_refs.version_checksums,1);
  assert.equal(mixed.history_refs.array_checksum,original.history_refs.array_checksum-1);
  assert.ok(mixed.warnings.includes('requires_version_checksums'));
  assert.equal(mapAt(db,receipt.committed_revision).map[target],arrayKey);
  assert.deepEqual(history().records[0].versions,versions);
});
