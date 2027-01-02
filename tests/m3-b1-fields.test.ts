// TEST ONLY. Independent paper lantern; no host sessions or real Memory.
import assert from 'node:assert/strict';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {test} from 'node:test';
import {run} from '../src/cli.ts';
import {cliError,parseInput} from '../src/cli-errors.ts';
import {authorization,fixture,id,scope,source_ref} from './handoff-fixture.ts';

function rejected(args:string[]){
  try { run(args); }
  catch(error){return cliError(error).error;}
  assert.fail('Expected the CLI to reject the input');
}

test('TEST ONLY version accepts prefix and suffix globals; query values cannot turn into successful help',t=>{
  const {mem,root,db}=fixture(t);
  const global=['--store',mem,'--project',id];
  const expected=run(['--version']);
  const before=readFileSync(db);
  for(const argv of [[...global,'--version'],['--version',...global],['--store',mem,'--version','--project',id]])
    assert.deepEqual(run(argv),expected);
  assert.equal(rejected(['--version','--unknown']).code,'invalid_arguments');
  assert.equal(rejected(['--store',mem,'--version','--store',mem]).code,'invalid_arguments');
  assert.equal(rejected(['discover',...global,'--input','--help']).field,'--input');
  assert.equal(run(['discover','--help']),run(['--help']));
  const file=join(root,'literal.json');
  for(const query of ['--help','--version']){
    writeFileSync(file,JSON.stringify({query}));
    const fromFile=run(['discover',...global,'--input',file]);
    assert.equal(typeof fromFile,'object');
    assert.deepEqual(run(['discover','--query',query,...global]),fromFile);
    assert.deepEqual(run([...global,'--query',query,'discover']),fromFile);
  }
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY handoff budget correction restarts at page one without weakening cursor binding',t=>{
  const {mem,db}=fixture(t),before=readFileSync(db);
  const query=['handoff','context','--store',mem,'--project',id,'--task-id','lamp','--max-bytes'];
  // Find the smallest first segment. The opening brace fits, but the next
  // character is a quote and requires an extra byte when JSON-escaped.
  let low=512,high=1200;
  while(low<high){
    const mid=Math.floor((low+high)/2);
    try{run([...query,String(mid)]);high=mid;}
    catch(e){assert.equal(cliError(e).error.code,'BUDGET_TOO_SMALL');low=mid+1;}
  }
  const first=run([...query,String(low)]) as {next_cursor:string;segment:{part:string}};
  assert.equal(first.segment.part,'{');
  const cursor=['--cursor',first.next_cursor];
  const error=rejected([...query,String(low),...cursor]);
  assert.equal(error.code,'BUDGET_TOO_SMALL');
  assert.equal(error.field,'max_bytes');
  assert.equal(error.retry_policy,'correct_input');
  assert.match(error.next_step,/Increase max_bytes.*first page without the cursor.*other conditions unchanged/);
  assert.equal(rejected([...query,'65536',...cursor]).code,'STALE_CURSOR');
  const restarted=run([...query,'65536']) as {next_cursor:null;requirements:{key:string}[]};
  assert.equal(restarted.next_cursor,null);
  assert.equal(restarted.requirements[0].key,'rib-0');
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY set_status distinguishes effective Feature IDs from shorthand fields',t=>{
  const {s,mem,root,rev,db}=fixture(t);
  const states=[{id:'folded',label:'TEST ONLY folded'},{id:'creased',label:'TEST ONLY creased'}];
  s.append(id,s.prepare(id,{request_id:'test-status',authorization,base_revision:rev,changes:[
    {type:'configure_cr_status_set',feature_id:scope.feature_id,mode:'replace',states,source_ref}
  ]}));
  const ctx=s.handoff(id,{});
  assert.ok('context_token' in ctx);
  const before=readFileSync(db),file=join(root,'status.json');
  const args=['prepare','--store',mem,'--project',id,'--input',file,'--preview-resume'];
  const input=(set_status:object)=>writeFileSync(file,JSON.stringify({context_token:ctx.context_token,authorization,
    source_ref:'same_message',review:'TEST ONLY reviewed',set_status:{requirement_version_id:'rib-0',...set_status}}));
  input({status_id:'implemented',reason:'TEST ONLY checked'});
  const error=rejected(args);
  assert.equal(error.code,'UNKNOWN_CR_STATUS');
  assert.equal(error.field,'set_status.status_id');
  assert.deepEqual(error.allowed,['folded','creased']);
  assert.equal(error.retry_policy,'correct_input');
  assert.match(error.next_step,/handoff context status_sets/);
  input({status_id:'folded'});
  const missing=rejected(args);
  assert.deepEqual(missing.missing,['reason']);
  assert.deepEqual(missing.allowed,['requirement_version_id','status_id','reason','remaining_work','source_ref']);
  input({status_id:'folded',reason:'TEST ONLY checked'});
  assert.equal((run(args) as {status:string}).status,'prepared');
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY PowerShell loss identifies only structural slots and preserves evidence and free text',t=>{
  const {mem,root,db}=fixture(t);
  const before=readFileSync(db),file=join(root,'delta.json'),out=join(root,'append.json');
  const lost='System.Collections.Hashtable';
  const cases=[
    [{checkpoint:{record_refs:lost}},'checkpoint.record_refs'],
    [{checkpoint:{record_refs:[lost]}},'checkpoint.record_refs[0]'],
    [{checkpoint:{requirement_refs:[lost]}},'checkpoint.requirement_refs[0]'],
    [{new_state:{verification:lost}},'new_state.verification'],
    [{new_state:{verification:[{source_ref:lost}]}},'new_state.verification[0].source_ref'],
    [{new_question:{blocks_actions:'System.Object[]'}},'new_question.blocks_actions'],
    [{capture_groups:[lost]},'capture_groups[0]'],
    [{capture_groups:[{categories:lost}]},'capture_groups[0].categories'],
    [{sources:[lost]},'sources[0]'],
    [{sources:[{from:'System.Collections.Specialized.OrderedDictionary'}]},'sources[0].from'],
    [{sources:[{source_ref:lost}]},'sources[0].source_ref'],
    [{changes:[{patch:{code_refs:[{},lost]}}]},'changes[0].patch.code_refs[1]'],
    [{changes:[{state:{verification:[lost]}}]},'changes[0].state.verification[0]']
  ] as const;
  for(const [input,field] of cases){
    writeFileSync(file,JSON.stringify(input));
    const error=rejected(['prepare','--store',mem,'--project',id,'--input',file,'--out',out,'--preview-resume']);
    assert.equal(error.field,field);
    assert.equal(error.details?.format,'powershell_object');
    assert.equal(error.retry_policy,'correct_input');
    assert.match(error.next_step,/-Depth/);
    assert.equal(existsSync(out),false);
  }
  const valid={source_ref:{quote:lost},authorization:{source_ref:{quote:lost}},query:lost,
    changes:[{patch:{body:lost,aliases:[lost],last_completed:[lost],evidence:{source_ref:{quote:lost}}}}],
    new_state:{fact:lost,verification:[{source_ref:{quote:lost}}]},capture_groups:[{reason:lost}],
    new_question:{text:lost},set_status:{remaining_work:lost},sources:[{source_ref:{quote:lost}}]};
  assert.deepEqual(parseInput(Buffer.from(JSON.stringify(valid))),valid);
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY expanded shorthand errors identify caller fields, valid options and original array indices',t=>{
  const {s,mem,root,db}=fixture(t);
  const ctx=s.handoff(id,{});
  assert.ok('context_token' in ctx);
  const before=readFileSync(db),file=join(root,'delta.json'),out=join(root,'new.json');
  const check=(fields:object)=>{
    writeFileSync(file,JSON.stringify({context_token:ctx.context_token,authorization,source_ref:'same_message',review:'TEST ONLY reviewed',...fields}));
    const error=rejected(['prepare','--store',mem,'--project',id,'--input',file,'--out',out,'--preview-resume']);
    assert.equal(existsSync(out),false);
    assert.equal(error.code,'INVALID_DATA');
    assert.equal(error.retry_policy,'correct_input');
    assert.ok(error.message.startsWith(error.details?.field+': '),error.message);
    return error;
  };
  const question={id:'fold-test',text:'TEST ONLY fold?',requirement_version_id:'rib-0',blocks_action:[]};
  const set_status={requirement_version_id:'rib-0',status_id:'implemented',reason:'TEST ONLY ready'};
  const q=check({set_status,new_question:question});
  assert.equal(q.field,'new_question.blocks_action');
  assert.deepEqual(q.missing,['blocks_actions']);
  assert.deepEqual(q.unknown,['blocks_action']);
  assert.deepEqual(q.allowed,['id','project_id','feature_id','module_id','requirement_key','requirement_version_id','text','blocks_actions','source_ref']);
  const status=check({set_status:{...set_status,remaining_work:[]}});
  assert.equal(status.field,'set_status.remaining_work');
  assert.deepEqual(status.allowed,['requirement_version_id','status_id','reason','remaining_work','source_ref']);
  assert.equal(check({checkpoint:{code_refs:[{path:'paper.txt',symbol:null}]}}).field,'checkpoint.code_refs[0].symbol');
  assert.equal(check({changes:[{type:'put_task',patch:{code_refs:[{path:'paper.txt',symbol:null}]}}]}).field,'changes[0].patch.code_refs[0].symbol');
  assert.equal(check({new_state:{id:'probe-2',requirement_id:'rib-0',extra:'test'}}).field,'new_state.extra');
  const state={id:'probe-2',requirement_id:'rib-0',fact:'TEST ONLY folded',observed_at:null,verification_status:'user_tested'};
  assert.equal(check({new_state:{...state,fact:[]}}).field,'new_state.fact');
  writeFileSync(file,JSON.stringify({context_token:ctx.context_token,authorization,source_ref:'same_message',
    review:'TEST ONLY reviewed',new_state:{...state,observed_at:'2024-01-01T00:00:00Z'}}));
  const stale=rejected(['prepare','--store',mem,'--project',id,'--input',file,'--preview-resume']);
  assert.equal(stale.code,'STALE_VERIFICATION');
  assert.equal(stale.field,'new_state.observed_at');
  const verification=[{criterion_id:'flat',outcome:'broken',source_ref,observed_at:null}];
  const badEvidence=check({new_state:{...state,verification}});
  assert.equal(badEvidence.field,'new_state.verification[0].outcome');
  assert.deepEqual(badEvidence.allowed,['passed','failed','not_run','blocked']);
  // The explicit checkpoint is moved to the end, but the original question index survives.
  const item={type:'record_question',source_ref,question:{...scope,...question,requirement_key:'rib-0'}};
  assert.equal(check({changes:[{type:'put_task',patch:{next_action:'TEST ONLY fold'}},item]}).field,'changes[1].question.blocks_action');
  writeFileSync(file,JSON.stringify({base_revision:ctx.base_revision,request_id:'test-only-invalid',authorization,changes:[item]}));
  assert.equal(rejected(['prepare','--store',mem,'--project',id,'--input',file,'--out',out]).field,'changes[0].question.blocks_action');
  assert.deepEqual(readFileSync(db),before);
});

test('TEST ONLY ordinary prepare routes CR revisions to change-plan and keeps explicit legacy raw replacements compatible',t=>{
  const {s,mem,root,rev,db}=fixture(t),ctx=s.handoff(id,{});
  assert.ok('context_token' in ctx);
  const before=readFileSync(db),file=join(root,'delta.json'),out=join(root,'new.json');
  const legacy={request_id:'test-only-revise',base_revision:rev,authorization};
  const delta={context_token:ctx.context_token,authorization,source_ref:'same_message',review:'TEST ONLY reviewed'};
  for(const origin of [legacy,delta])for(const change of [{type:'revise_requirement'},{operation:'revise_requirement'},
      {type:'replace_requirement',patch:{}},{type:'amend_routing'}]){
    writeFileSync(file,JSON.stringify({...origin,changes:[change]}));
    const error=rejected(['prepare','--store',mem,'--project',id,'--input',file,'--out',out,...(origin===delta?['--preview-resume']:[])]);
    assert.equal(error.code,'INVALID_EVENT');
    assert.equal(error.field,'changes[0].'+('type' in change?'type':'operation'));
    assert.equal(error.retry_policy,'review_context');
    assert.match(error.next_step,/change-plan .*change-prepare .*append .*--verify/);
    assert.match(error.next_step,change.type==='amend_routing'?/amend_routing/:/revise_requirement/);
    assert.equal(existsSync(out),false);
  }
  const old=s.exportStream(id).stream!.events.find(e=>e.type==='record_requirement')!;
  assert.equal(old.type,'record_requirement');
  const raw={type:'replace_requirement',replaces:old.requirement.id,source_ref,
    requirement:{...old.requirement,id:'rib-v2',statement:'TEST ONLY revised fold'}};
  assert.equal(s.prepare(id,{...legacy,changes:[raw]}).events[0].type,'replace_requirement');
  assert.throws(()=>s.prepareHandoff(id,{...delta,changes:[raw]}),{code:'INVALID_EVENT',details:{route:'change-plan',operation:'revise_requirement',field:'changes[0].type'}});
  assert.deepEqual(readFileSync(db),before);
});
