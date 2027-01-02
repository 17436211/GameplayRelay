// TEST ONLY. Synthetic lantern shelves and disposable workspaces.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {run} from '../src/cli.ts';
import {diagnose,type ReviewReport} from '../src/doctor.ts';
import type {View} from '../src/handoff.ts';
import {authorization,delta,fixture,id,scope,seed,source_ref} from './handoff-fixture.ts';

const flags=(mem:string)=>['doctor','--store',mem,'--project',id,'--checks','review'];
const paper=seed(1).events.find(e=>e.type==='put_knowledge').knowledge;
const knowledge=(key:string,summary:string,scopes=[scope],expected_version:number|null=null)=>({
  type:'put_knowledge',source_ref,expected_version,knowledge:{...paper,id:key,summary,scopes}
});
const size=(v:unknown)=>Buffer.byteLength(JSON.stringify(v));

const edge='x'.repeat(499)+'尾',prefix='x'.repeat(500),wide='🏮'.repeat(250)+'折'.repeat(250);
for(const [name,left,right,expected] of [
  ['different endings after the same 500 points',prefix+'允许',prefix+'禁止',false],
  ['leading whitespace shifts the 500th point',edge,' '+edge,true],
  ['NFKC and case folding beyond a supplementary prefix',wide+'Ａ',wide+'b',false],
  ['identical full labels after folding a shifted suffix',wide+'Ａ','　'+wide+'a ',true]
] as const)test('TEST ONLY review compares full labels: '+name,t=>{
  const {s,db,rev}=fixture(t);
  const changes=[knowledge('left',left),knowledge('right',right)];
  const {revision}=s.append(id,s.prepare(id,{authorization,base_revision:rev,request_id:'test-only-labels',changes}));
  const before=readFileSync(db),page=s.doctor(id,{checks:['review']});
  assert.equal(page.revision,revision);
  assert.equal(page.status,expected?'needs_review':'ok');
  assert.equal(page.total,Number(expected));
  assert.equal(page.counts.overlap,Number(expected));
  const flat=s.doctor(id,{checks:['overlap']});
  assert.equal(flat.total,page.total);
  if(expected){
    const label=[...left].slice(0,120).join('');
    assert.equal(page.items[0].label,label);
    assert.equal(flat.items[0].label,label);
    assert.deepEqual(page.items[0].members.map(m=>m.id).sort(),['left','right']);
  }
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY review reads only capped labels from the pinned revision, counting code points',t=>{
  const {s,rev}=fixture(t);
  const changes=[knowledge('exact',wide),knowledge('shifted',' '+wide),knowledge('short','🏮'.repeat(499))];
  const {revision}=s.append(id,s.prepare(id,{authorization,base_revision:rev,request_id:'test-only-pinned',changes}));
  const sample=s.doctor(id,{checks:['space']}).space!;
  const v=(s as any).handoffView(id) as View;
  s.append(id,s.prepare(id,{authorization,base_revision:revision,request_id:'test-only-newer',
    changes:[knowledge('shifted','TEST ONLY distinct',[scope],1)]}));
  const page=diagnose(v.project,v.root,{checks:['review']},sample,()=>v);
  assert.equal(page.revision,revision);
  assert.equal(page.total,1);
  assert.deepEqual(v.logical_reads.filter(k=>k.startsWith('record:')).sort(),['record:exact','record:shifted']);
  assert.equal(s.doctor(id,{checks:['review']}).total,0);
});

test('TEST ONLY review is a separate read-only doctor mode, never a permission or default write step',t=>{
  const {s,db,root,mem,rev}=fixture(t);
  const before=readFileSync(db),plain=s.doctor(id);
  const page=s.doctor(id,{checks:['review']});
  assert.equal(page.revision,rev);
  assert.equal(page.status,'ok');
  assert.equal(page.total,0);
  assert.deepEqual(page.items,[]);
  assert.equal(page.next_cursor,null);
  assert.equal(page.memory_written,false);
  assert.equal(page.execution_authority,false);
  assert.deepEqual(page,run(flags(mem)));
  const input=join(root,'test-only.json');
  writeFileSync(input,JSON.stringify({checks:['review']}));
  assert.deepEqual(page,run(['doctor','--store',mem,'--project',id,'--input',input]));
  assert.throws(()=>run([...flags(mem),'--input',input]),{code:'invalid_arguments'});
  for(const checks of ['review,space','review,integrity','overlap,review','review,review']){
    assert.throws(()=>run([...flags(mem).slice(0,-1),checks]),{code:'INVALID_DATA'});
  }
  for(const key of ['authorization','changes','fix','limit']){
    assert.throws(()=>s.doctor(id,{checks:['review'],[key]:true}),{code:'INVALID_DATA'});
  }
  for(const max_bytes of [0,511,65537,1024.5])
    assert.throws(()=>s.doctor(id,{checks:['review'],max_bytes}),{code:'INVALID_BUDGET'});
  assert.deepEqual(plain.checks,['baselines','references','overlap','space']);
  assert.deepEqual(s.doctor(id),plain);
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY review groups before paging, keeps every overlapping record and separates scopes and full labels',t=>{
  const {s,db,rev,mem}=fixture(t,0,0,true);
  const paint={feature_id:'shade',module_id:'paint'};
  const repeated='TEST ONLY '+'叠'.repeat(140);
  const large=Array.from({length:52},(_,i)=>knowledge('edge-'+i,i%2?' Sheet ':'ＳＨＥＥＴ'));
  const pairs=Array.from({length:7},(_,i)=>[knowledge('left-'+i,repeated+i),knowledge('right-'+i,repeated+i)]).flat();
  const rest=[knowledge('paint-1','sheet',[paint]),knowledge('paint-2','sheet',[paint]),
    knowledge('multi-1','sheet',[scope,paint]),knowledge('multi-2','sheet',[paint,scope])];
  const changes=[...large,...pairs,...rest];
  const revision=s.append(id,s.prepare(id,{base_revision:rev,authorization,request_id:'test-only-overlap',changes})).revision;
  const before=readFileSync(db);
  const page=(max_bytes:number,cursor?:string)=>s.doctor(id,{checks:['review'],max_bytes,cursor});
  let wide=page(65536),maxClusters=wide.items.length;
  for(let i=0;wide.next_cursor;i++){
    assert.ok(i<8);
    wide=page(65536,wide.next_cursor);
    maxClusters=Math.max(maxClusters,wide.items.length);
  }
  assert.equal(maxClusters,5);
  const first=page(2048);
  assert.deepEqual(first,run([...flags(mem),'--max-bytes','2048']));
  assert.equal(first.revision,revision);
  assert.equal(first.status,'needs_review');
  assert.ok(first.next_cursor);
  assert.equal(first.manual_review_required,true);
  assert.equal(first.counts.overlap,s.doctor(id,{checks:['overlap']}).total);
  assert.equal(first.total,14); // 10 knowledge, one task and three catalog labels
  const all=new Map<string,ReviewReport['items'][number]>();
  let current=first;
  let budget=2048;
  for(let i=0;;i++){
    assert.ok(i<40);
    assert.ok(size(current)<=budget);
    assert.ok(current.items.length>0&&current.items.length<=5);
    assert.ok(current.items.reduce((n,c)=>n+c.members.length,0)<=20);
    assert.equal(current.revision,revision);
    assert.doesNotMatch(JSON.stringify(current),/x{32}|isolated lantern update/);
    for(const cluster of current.items){
      const old=all.get(cluster.cluster_id);
      assert.equal(cluster.code,'candidate_overlap');
      assert.ok(cluster.members.length>0);
      assert.equal(cluster.member_offset,old?.members.length??0);
      assert.ok(!old?.complete);
      const members=[...old?.members??[],...cluster.members];
      assert.equal(cluster.complete,members.length===cluster.member_count);
      all.set(cluster.cluster_id,{...cluster,members});
    }
    if(!current.next_cursor)break;
    budget=i%2?2048:4096;
    current=page(budget,current.next_cursor);
  }
  assert.equal(all.size,first.total);
  const groups=[...all.values()];
  assert.ok(groups.every(c=>c.complete&&c.members.length===c.member_count));
  const books=groups.filter(c=>c.kind==='knowledge');
  assert.equal(books.filter(c=>c.label===repeated.slice(0,120).toLowerCase()).length,7);
  assert.deepEqual(books.flatMap(c=>c.members.map(m=>m.id)).sort(),changes.map(x=>x.knowledge.id).sort());
  assert.ok(books.every(c=>c.members.every(m=>m.version===1)));
  assert.deepEqual(books.find(c=>c.member_count===52)?.scopes,[scope]);
  assert.deepEqual(books.find(c=>c.scopes.length===2)?.scopes,[scope,paint]);
  const modules=groups.find(c=>c.kind==='module_entity')!;
  assert.equal(modules.member_count,4);
  assert.ok(modules.members.every(m=>m.version===null));
  const cursor=first.next_cursor;
  assert.throws(()=>s.doctor(id,{checks:['overlap'],cursor}),{code:'INVALID_CURSOR'});
  const bad=JSON.parse(Buffer.from(cursor,'base64url').toString());
  bad.offset++;
  assert.throws(()=>page(4096,Buffer.from(JSON.stringify(bad)).toString('base64url')),{code:'INVALID_CURSOR'});
  assert.deepEqual(readFileSync(db),before);
  s.append(id,s.prepare(id,{base_revision:revision,authorization,request_id:'test-only-new-page',
    changes:[knowledge('unrelated','TEST ONLY another subject')]}));
  assert.throws(()=>page(2048,cursor),{code:'INVALID_CURSOR'});
});

test('TEST ONLY review pins observations and binding, locates stale links and explicitly disputed facts',t=>{
  const {s,db,work,project,aux}=fixture(t,2,2);
  const ctx=s.handoff(id);assert.ok('context_token'in ctx);
  const code_refs=[{path:'fold.txt',scope:'file',sha256:null,observed_at:null}];
  const request=s.prepareHandoff(id,{...delta(ctx.context_token!,{code_refs}),capture_code_baselines:true}).request!;
  const base_revision=s.appendVerified(id,request).committed_revision;
  const state=seed().events.find(e=>e.type==='record_state').state;
  const changes=[knowledge('paper-0','TEST ONLY updated',[scope],1),
    {type:'retire_memory',source_ref,record_id:'paper-1',expected_version:1,reason:'TEST ONLY no longer used'},
    {type:'record_state',source_ref,state:{...state,id:'creased',fact:'TEST ONLY disputed',conflicts_with:['edge-probe']}}];
  s.append(id,s.prepare(id,{base_revision,authorization,request_id:'test-only-conflict',changes}));
  const before=readFileSync(db);
  writeFileSync(join(work,'fold.txt'),'TEST ONLY first change');
  const review=(max_bytes:number,cursor?:string)=>s.doctor(id,{checks:['review'],max_bytes,cursor});
  const result=review(65536);
  assert.deepEqual(result.counts,{baselines:1,references:2,overlap:0,state_conflicts:1,verification_conflicts:0});
  assert.equal(result.total,2);
  const attention=result.items.find(c=>c.code==='record_attention')!;
  assert.deepEqual(attention.scopes,[scope]);
  assert.ok(attention.members.every(m=>m.id==='lamp'&&m.version===2));
  assert.ok(attention.members.some(m=>m.finding?.code==='code_changed'&&m.finding.path==='fold.txt'));
  assert.ok(attention.members.some(m=>m.finding?.target_id==='paper-0'&&m.finding.current_version===2));
  assert.ok(attention.members.some(m=>m.finding?.target_id==='paper-1'&&m.finding.lifecycle==='retired'));
  const conflict=result.items.find(c=>c.code==='state_conflict')!;
  assert.equal(conflict.label,'creased');
  assert.deepEqual(conflict.members,[{id:'creased',version:1},{id:'edge-probe',version:1}]);
  assert.deepEqual(review(size(result)),result);
  const split=review(size(result)-1);
  assert.ok(split.next_cursor);
  assert.throws(()=>review(512),{code:'BUDGET_TOO_SMALL'});
  assert.throws(()=>review(65536,'bad'),{code:'INVALID_CURSOR'});
  assert.ok(review(65536,split.next_cursor).items.length);
  writeFileSync(join(work,'fold.txt'),'TEST ONLY second change');
  assert.throws(()=>review(65536,split.next_cursor!),{code:'INVALID_CURSOR'});
  const again=review(size(result)-1);
  assert.ok(again.next_cursor);
  project({operation:'trust_workspace',workspace_alias:'foil',workspace:aux});
  assert.throws(()=>review(65536,again.next_cursor!),{code:'INVALID_CURSOR'});
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY review surfaces only simultaneous latest contradictory results, never resolves them',t=>{
  const {s,db,rev}=fixture(t);
  const observed=(key:string,day:number,outcome:string)=>{
    const observed_at='2025-02-0'+day+'T10:00:00Z';
    return {type:'record_state',source_ref,state:{...scope,id:key,requirement_id:'rib-0',
      fact:'TEST ONLY '+key,source_ref,observed_at,verification_status:'user_tested',
      verification:[{criterion_id:'flat',source_ref,observed_at,outcome}]}};
  };
  const {revision}=s.append(id,s.prepare(id,{authorization,base_revision:rev,request_id:'test-only-tie',
    changes:[observed('old',1,'failed'),observed('fold-a',2,'failed'),observed('fold-b',2,'passed')]}));
  const before=readFileSync(db);
  const result=s.doctor(id,{checks:['review']});
  assert.equal(result.counts.verification_conflicts,1);
  const tie=result.items.find(c=>c.code==='verification_conflict')!;
  assert.equal(tie.label,'rib-0/flat');
  assert.deepEqual(tie.members.map(m=>m.id).sort(),['fold-a','fold-b']);
  assert.deepEqual(readFileSync(db),before);
  s.append(id,s.prepare(id,{authorization,base_revision:revision,request_id:'test-only-later',
    changes:[observed('newer',3,'passed')]}));
  assert.equal(s.doctor(id,{checks:['review']}).counts.verification_conflicts,0);
});

test('TEST ONLY an active State without a CR still contributes explicit conflicts to review',t=>{
  const {s,db,rev}=fixture(t);
  const state={...scope,id:'other-lamp',requirement_id:null,fact:'TEST ONLY no crease',source_ref,
    observed_at:'2025-02-03T18:00:00Z',verification_status:'implemented_unverified',verification:[],
    conflicts_with:['edge-probe']};
  s.append(id,s.prepare(id,{authorization,base_revision:rev,request_id:'test-only-unbound',
    changes:[{type:'record_state',source_ref,state}]}));
  const before=readFileSync(db),page=s.doctor(id,{checks:['review']});
  assert.equal(page.counts.state_conflicts,1);
  assert.equal(page.items[0].code,'state_conflict');
  assert.deepEqual(page.items[0].members.map(m=>m.id),['other-lamp','edge-probe']);
  assert.deepEqual(readFileSync(db),before);
});
