// TEST ONLY. The script creates and deletes its own fictional paper workshop.
// Failures are injected in the child loader only, never on disk.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const script = fileURLToPath(new URL('../scripts/bench-m3-long.mjs',import.meta.url));
function launch(args:string[], replacement?:[string,string]) {
  const preload = replacement ? `
    import {registerHooks} from 'node:module';
    import {pathToFileURL} from 'node:url';
    const entry=pathToFileURL(process.argv[1]).href;
    const [old,next]=${JSON.stringify(replacement)};
    registerHooks({load(url,context,load) {
      const module=load(url,context);
      if(url!==entry)return module;
      const source=String(module.source);
      if(source.split(old).length!==2)throw Error('TEST ONLY injection point drifted');
      return {...module,source:source.replace(old,()=>next)};
    }});
  ` : '';
  const options = preload ? ['--import','data:text/javascript,'+encodeURIComponent(preload)] : [];
  const r=spawnSync(process.execPath,[...options,script,...args],{encoding:'utf8',maxBuffer:4*1024*1024});
  assert.ok(r.stdout,r.stderr);
  const rows=r.stdout.trim().split('\n').map(line=>JSON.parse(line));
  const find=(name:string)=>rows.find(row=>row.type===name);
  return {status:r.status,find,rows,stderr:r.stderr};
}

test('low budget scans a large initial pool after just two changes and checks retained views',()=>{
  const r=launch(['G','low','2','--profile']);
  assert.equal(r.status,0,r.stderr);
  const writes=r.find('writes'), window=r.find('window'), catchup=r.find('catchup');
  assert.ok(writes.setupPeakRssBytes>0 && writes.measuredPeakRssBytes>0);
  assert.equal(window.samples.length,2);
  assert.ok(window.samples[0].ms>0 && window.samples[0].phases.compileReplay>0);
  assert.ok(window.samples[1].streamBytes>window.samples[0].streamBytes);
  assert.equal(window.samples[1].revision,writes.revision);
  assert.ok(catchup.objects>512 && catchup.limit>4*2+100);
  assert.equal(catchup.outcome,'completed');
  assert.equal(catchup.samples.length,catchup.batches);
  assert.equal(catchup.samples.at(-1).status,'completed');
  assert.equal(catchup.integrity.integrity_passed,true);
  assert.deepEqual(catchup.integrity.protectedRevisions,[writes.revision,window.samples[0].revision]);
});

test('the initial checkpoint boundary has its own raw and aggregate samples',()=>{
  const r=launch(['H','off','64','--profile']);
  assert.equal(r.status,0,r.stderr);
  const writes=r.find('writes');
  assert.equal(writes.checkpointMs.n,1);
  assert.equal(writes.ordinaryMs.n,63);
  const samples=r.rows.flatMap(row=>row.type==='window'?row.samples:[]);
  assert.equal(samples.length,64);
  assert.equal(samples[62].checkpoint,false);
  assert.equal(samples[63].checkpoint,true);
  assert.ok(samples[63].phases.checkpoint>=0);
});

for (const fault of ['timed.phases={}', 'delete timed.phases.history']) {
  test('invalidates the run on a later missing timer marker: '+fault,()=>{
    const r=launch(['H','off','3','--profile'],['if (profiled) requireMarkers',`if (i===2) ${fault}; if (profiled) requireMarkers`]);
    assert.equal(r.status,1);
    assert.equal(r.find('error').i,2);
    assert.match(r.find('error').message,/Missing or invalid phase/);
    assert.equal(r.find('writes'),undefined);
  });
}

test('catch-up has distinct bounded exits for real progress and a frozen cursor',()=>{
  const stopped=launch(['H','default','4'],['store.runMaintenance(id)',
    "{business_written:false,maintenance:{elapsed_ms:1,status:'budget_exhausted',units:1,removed:0,pruned:0}}"]);
  assert.equal(stopped.status,2,stopped.stderr);
  assert.equal(stopped.find('catchup').outcome,'no_progress');
  assert.equal(stopped.find('catchup').batches,32);
  // Simulate a sweep returning one removal per call so the test does not
  // depend on how many real units happen to fit in 1 ms on this machine.
  const progressing=launch(['H','default','4'],['store.runMaintenance(id)',
    "{business_written:false,maintenance:{elapsed_ms:1,status:'budget_exhausted',units:0,removed:1,pruned:0}}"]);
  assert.equal(progressing.status,2,progressing.stderr);
  assert.equal(progressing.find('catchup').outcome,'limit_with_progress');
  assert.equal(progressing.find('catchup').batches,progressing.find('catchup').limit);
});

test('a stale protected previous projection fails catch-up even with a sound SQLite file',()=>{
  const anchor='const verified=verify(memory,writes,receipts,revision,eventCount);';
  const r=launch(['H','default','4'],[anchor,`
    const d=new DatabaseSync(join(memory,'projects',id,'memory.db'));
    d.exec('UPDATE revisions SET records_map_checksum=manifest_checksum WHERE rowid=4');
    assert.equal(d.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    d.close();
    ${anchor}`]);
  assert.equal(r.status,1,r.stderr);
  assert.equal(r.find('error').code,'CORRUPT_STORE');
  assert.equal(r.find('end'),undefined);
});
