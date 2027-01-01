// TEST ONLY. CLI flags and UTF-8 JSON use the same isolated paper lantern store.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import test from 'node:test';
import {run} from '../src/cli.ts';
import {bytes} from '../src/model.ts';
import {fixture,id,scope,authorization,source_ref} from './handoff-fixture.ts';

function queries(t:Parameters<typeof fixture>[0],count=3) {
  const f=fixture(t,count,0,true);
  const global=['--store',f.mem,'--project',id];
  const file=join(f.root,'TEST ONLY 纸灯.json');
  const read=(command:string,...args:string[])=>run([command,...args,...global]) as {
    total:number;items:{id:string}[];next_cursor:string|null;revision:string;missing?:string[];active_task_id?:string
  };
  function fromFile(command:string,request:object) {
    writeFileSync(file,JSON.stringify(request));
    return run([...global,command,'--input',file]);
  }
  return {...f,global,file,read,fromFile};
}

test('discover keeps natural language, optional ranking hints, counts and cross-entry cursor semantics',t=>{
  const {read,fromFile,global,db,rev}=queries(t,24);
  const before=readFileSync(db);
  const query='TEST ONLY 纸灯 paper';
  const flags=['--query',query,'--feature','shade','--module','fold','--kinds','knowledge, decision'];
  const same={query,scopes:[scope],kinds:['knowledge','decision']};
  const first=read('discover',...flags,'--limit','3','--max-bytes','65536');
  assert.deepEqual(first,fromFile('discover',{...same,limit:3,max_bytes:65536}));
  assert.equal(first.revision,rev);
  assert.equal(first.items.length,3);
  assert.equal(first.total,24);
  assert.ok(first.next_cursor);
  // A different limit changes only page size. It must not skip any rows.
  const next=read('discover',...flags,'--cursor',first.next_cursor,'--max-bytes','65536');
  assert.deepEqual(next,fromFile('discover',{...same,cursor:first.next_cursor,max_bytes:65536}));
  assert.equal(next.items.length,20);
  assert.ok(next.next_cursor);
  const last=read('discover',...flags,'--cursor',next.next_cursor,'--limit','1');
  assert.equal(last.next_cursor,null);
  assert.equal(new Set([...first.items,...next.items,...last.items].map(x=>x.id)).size,24);
  assert.deepEqual(run([...global,'discover','--query',query]),fromFile('discover',{query}));
  assert.deepEqual(read('discover','--query',query,'--feature','shade'),fromFile('discover',{query,scopes:[{feature_id:'shade',module_id:null}]}));
  for (const changed of [['--query','paper'],['--query',query,'--kinds','knowledge'],['--query',query,'--kinds','knowledge,decision','--feature','wax','--module','paint']])
    assert.throws(()=>read('discover',...changed,'--cursor',first.next_cursor!),{code:'INVALID_CURSOR'});
  assert.deepEqual(readFileSync(db),before);
});

test('records preserves exact order, missing IDs, one hundred ID cap, case checks and byte budget',t=>{
  const {read,fromFile,db}=queries(t);
  const before=readFileSync(db);
  const ids=['paper-2','absent','paper-0','paper-1'];
  const args=['--ids',ids.join(', ')];
  const a=read('records',...args,'--limit','1');
  assert.deepEqual(a,fromFile('records',{ids,limit:1}));
  assert.deepEqual(a.missing,['absent']);
  assert.equal(a.items[0].id,'paper-2');
  assert.ok(a.next_cursor);
  const b=read('records',...args,'--limit','2','--cursor',a.next_cursor);
  assert.deepEqual(b,fromFile('records',{ids,limit:2,cursor:a.next_cursor}));
  assert.deepEqual(b.items.map(i=>i.id),['paper-0','paper-1']);
  assert.equal(b.next_cursor,null);
  assert.deepEqual(read('records',...args,'--max-bytes',String(bytes(a))),a);
  assert.throws(()=>read('records',...args,'--max-bytes',String(bytes(a)-1)),{code:'BUDGET_TOO_SMALL'});
  const many=Array.from({length:100},(_,i)=>'absent-'+i);
  assert.deepEqual(read('records','--ids',many.join(',')).missing,many);
  assert.throws(()=>read('records','--ids',[...many,'last'].join(',')),{code:'INVALID_DATA'});
  assert.throws(()=>read('records','--ids','paper-1,PAPER-1'),{code:'DUPLICATE_ID'});
  assert.deepEqual(readFileSync(db),before);
});

test('tasks flags preserve the current pointer and all three paginated reads reject a changed revision',t=>{
  const {read,fromFile,s,rev}=queries(t);
  for(const status of ['all','active','paused','completed']){
    const page=read('tasks','--status',status,'--limit','1','--max-bytes','4000');
    assert.deepEqual(page,fromFile('tasks',{status,limit:1,max_bytes:4000}));
    assert.equal(page.active_task_id,'lamp');
  }
  assert.deepEqual(read('tasks'),fromFile('tasks',{}));
  const queriesToPin=[['discover','--query','paper'],['records','--ids','paper-0,paper-1'],['tasks','--status','all']];
  const pinned=queriesToPin.map(([command,...flags])=>{
    const first=read(command,...flags,'--limit','1');
    assert.ok(first.next_cursor);
    return ()=>read(command,...flags,'--cursor',first.next_cursor!);
  });
  for (const next of pinned) assert.equal(next().revision,rev);
  s.append(id,{base_revision:rev,authorization,request_id:'pick-other',events:[{
    id:'move-pointer',type:'select_task',task_id:'other',expected_task_id:'lamp',recorded_at:'2026-01-01T00:00:00Z',source_ref
  }]});
  for (const next of pinned) assert.throws(next,{code:'INVALID_CURSOR'});
  assert.equal(read('tasks').active_task_id,'other');
});

test('all query flags reject mixed file input before opening it, even with explicit empty values',t=>{
  const {read,file,db}=queries(t);
  const before=readFileSync(db);
  for(const [name,...flags] of [['discover','query','kinds','feature','module'],['records','ids'],['tasks','status']])
    for(const key of [...flags,'limit','max-bytes','cursor'])
      for(const value of ['','paper'])
        assert.throws(()=>read(name,'--input',file,'--'+key,value),{code:'invalid_arguments'});
  assert.throws(()=>read('discover','--query','paper','--module','fold'),{code:'INVALID_SCOPE'});
  for(const args of [['discover'],['discover','--query',''],['records'],['records','--ids',''],['tasks','--input',''],
    ['discover','--query','x','--query','y'],['tasks','--max_bytes','512'],['records','--query','x']])
    assert.throws(()=>read(args[0],...args.slice(1)),{code:'invalid_arguments'});
  assert.deepEqual(readFileSync(db),before);
});

test('invalid filters, empty CSV components, numeric coercions and paging bounds cannot silently broaden reads',t=>{
  const {read,fromFile,db}=queries(t);
  const before=readFileSync(db);
  for(const value of [',paper-0','paper-0,','paper-0, ,paper-2','../paper'])
    assert.throws(()=>read('records','--ids',value),{code:'INVALID_ID'});
  for(const value of ['knowledge,','unknown','knowledge, ,task'])
    assert.throws(()=>read('discover','--query','paper','--kinds',value),{code:'INVALID_DATA'});
  for(const value of ['','unfinished','ALL'])assert.throws(()=>read('tasks','--status',value),{code:'INVALID_DATA'});
  for(const value of ['1.0','1e1','-1','0x10','NaN',' ',''])
    for (const flag of ['--limit','--max-bytes'])
      assert.throws(()=>read('tasks',flag,value),{code:'invalid_arguments'});
  for(const value of [0,21,1.25,null,'2'])
    assert.throws(()=>fromFile('tasks',{limit:value}),{code:'INVALID_DATA'});
  for(const value of ['0','21','9007199254740992'])
    assert.throws(()=>read('discover','--query','paper','--limit',value),{code:'INVALID_DATA'});
  for(const value of ['511','65537'])
    assert.throws(()=>read('records','--ids','paper-0','--max-bytes',value),{code:'INVALID_BUDGET'});
  assert.throws(()=>read('tasks','--cursor','!'),{code:'INVALID_CURSOR'});
  assert.deepEqual(readFileSync(db),before);
});
