// TEST ONLY. Isolate a complete Discovery read from the allocations of an
// immediately preceding append. No Memory or workspace argument is accepted.
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {hash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {id,seed} from '../tests/handoff-fixture.ts';
import {Store} from '../dist/store.js';

assert.equal(process.argv.length,2);
const build=process.env.RELAY_COMPARE_CLI;
assert.ok(build,'Set RELAY_COMPARE_CLI to the reference build.');
const reference=await import(new URL('store.js',pathToFileURL(build)));
assert.notEqual(reference.Store,Store);
const root=mkdtempSync(join(tmpdir(),'relay-test-only-read-'));
const emit=r=>console.log(JSON.stringify(r));
try{
  const mem=join(root,'memory'),work=join(root,'work');
  mkdirSync(work);
  const before=new reference.Store(mem),after=new Store(mem);
  before.register(id,work);
  const {revision}=before.append(id,seed(512,0,true));
  const expected=reference.compileSnapshot(before.exportStream(id).stream).compiled.discovery;
  const checksum=()=>hash('sha256',readFileSync(join(mem,'projects',id,'memory.db')),'hex');
  const initial=checksum(),samples={reference:[],candidate:[]};
  const query={reference:before.sqliteStore(id),candidate:after.sqliteStore(id)};
  emit({type:'fixture',node:process.version,rows:expected.rows.length,revision,warmups:10,runs:100});
  for(let i=-10;i<100;i++){
    const first=i%2?'candidate':'reference',pair={type:'read',i,first};
    for(const side of [first,first==='reference'?'candidate':'reference']){
      const start=performance.now();
      const snap=query[side].queryDerivedIndex('discovery');
      const ms=performance.now()-start;
      assert.equal(snap.revision,revision,side+' revision at '+i);
      assert.ok(isDeepStrictEqual(snap.data,expected),side+' full Discovery at '+i);
      pair[side]=ms;
      if(i>=0)samples[side].push(ms);
    }
    emit(pair);
  }
  assert.equal(checksum(),initial);
  function stats(values){
    values.sort((a,b)=>a-b);
    return {p50:values[49],p95:values[94],max:values[99]};
  }
  emit({type:'summary',scenario:'read',unchanged:true,reference:stats(samples.reference),candidate:stats(samples.candidate)});
} finally {rmSync(root,{recursive:true,force:true});}
