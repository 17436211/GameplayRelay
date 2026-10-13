import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture, fileDigest, source, now, state } from './batch2-helpers.ts';
const entry=fileURLToPath(new URL('../dist/cli.js',import.meta.url));
function cli(s:ReturnType<typeof fixture>,command:string,input?:unknown,extra:string[]=[]) {
  const args=[entry,command,'--store',s.store.root,'--project',s.id];
  if(input!==undefined){const file=join(s.dir,'cli-request.json');writeFileSync(file,JSON.stringify(input));args.push('--input',file);}
  args.push(...extra);const child=spawnSync(process.execPath,args,{encoding:'utf8'});assert.equal(child.error,undefined);return {status:child.status,body:JSON.parse(child.stdout)};
}
test('compiled CLI performs policy/upgrade, read-only recovery, new progress and guarded rollback with bounded outputs',t=>{
  const s=fixture(t);assert.equal(cli(s,'compatibility').body.memory_schema,'0.1');const p=cli(s,'upgrade-plan');assert.equal(p.status,0);assert.ok(JSON.stringify(p.body).length<2000);
  assert.equal(cli(s,'upgrade-policy',{automatic:true,authorization:s.auth('configure_upgrade'),entry_confirmation:{...s.entry,cli_path:entry}}).status,0);const ensured=cli(s,'ensure-ready');assert.equal(ensured.body.upgraded,true);assert.equal(ensured.body.read_only,false);assert.equal(ensured.body.memory_written,true);assert.equal(ensured.body.memory_schema,'0.2');
  const before=fileDigest(s.store.root);const query=fileURLToPath(new URL('../examples/query-layout.json',import.meta.url));const built=cli(s,'build',undefined,['--query',query]);assert.equal(built.status,0);assert.equal(built.body.context.current_requirements[0].id,'layout-v2');assert.equal(fileDigest(s.store.root),before);
  const append={request_id:'cli-temporal',base_revision:ensured.body.revision,authorization:s.auth('write_memory'),events:[{id:'cli-temporal-event',recorded_at:now,source_ref:source,type:'record_state',state:state('cli-state')}]};const written=cli(s,'append',append);assert.equal(written.status,0);assert.equal(cli(s,'append',append).body.changed,false);
  const failed=cli(s,'build',undefined,['--query',query]);assert.ok(failed.body.context.gaps.some((g:any)=>g.code==='verification_failed'));
  const rollback=cli(s,'rollback-upgrade',{base_revision:written.body.revision,backup_id:`upgrade-${p.body.plan_id}`,authorization:s.auth('rollback_upgrade')});assert.equal(rollback.status,1);assert.equal(rollback.body.error.code,'ROLLBACK_HAS_NEW_WRITES');
});
test('compiled CLI project preview/apply, deactivate/list/reactivate and display rename preserve the stable ID',t=>{
  const s=fixture(t);const target=join(s.dir,'relocated');mkdirSync(target);const change={operation:'rebind',workspace:target};const p=cli(s,'project-plan',change);assert.equal(p.status,0);
  assert.equal(cli(s,'project-apply',{change,plan_id:p.body.plan_id,authorization:s.auth('manage_project')}).status,0);
  for(const change of [{operation:'rename',display_name:'Moved test project'},{operation:'unregister'},{operation:'reregister'}]) {
    const plan=cli(s,'project-plan',change);const result=cli(s,'project-apply',{change,plan_id:plan.body.plan_id,authorization:s.auth('manage_project')});assert.equal(result.status,0);assert.equal(result.body.project.id,s.id);
    if(change.operation==='unregister'){const child=spawnSync(process.execPath,[entry,'list','--include-unregistered','--store',s.store.root],{encoding:'utf8'});assert.equal(JSON.parse(child.stdout).projects[0].registered,false);}
  }
  assert.equal(s.store.snapshot(s.id).revision,s.meta.revision);assert.equal(s.store.resolveProject(s.id).workspace,target);
});
test('compiled CLI can promote requirements into upgraded Memory without changing prior events or inventing effective dates',t=>{
  const s=fixture(t);s.upgrade();const old=s.store.exportStream(s.id);const doc=JSON.parse(readFileSync(new URL('../examples/synthetic-candidates.json',import.meta.url),'utf8'));doc.candidates[0].uncertainties=[]; // Synthetic review has resolved this fixture's scope before approval.
  const input=join(s.dir,'candidates.json');writeFileSync(input,JSON.stringify(doc));
  const reviewOut=join(s.dir,'review');let child=spawnSync(process.execPath,[entry,'review-import','--input',input,'--out',reviewOut],{encoding:'utf8'});assert.equal(child.status,0);const draft=JSON.parse(child.stdout);
  const candidate=doc.candidates.find((c:any)=>c.classification==='requirement'&&!c.uncertainties.length);assert.ok(candidate);
  const review={schema_version:'0.1',candidate_digest:draft.candidate_digest,user_text:source.quote,source_ref:source,approvals:[{temp_id:candidate.temp_id,requirement_id:'new-promoted'}],authorization:s.auth('write_memory')};const reviewFile=join(s.dir,'review.json');writeFileSync(reviewFile,JSON.stringify(review));const out=join(s.dir,'prepared.json');
  const result=cli(s,'promote',undefined,['--input',input,'--review',reviewFile,'--out',out]);assert.equal(result.status,0,JSON.stringify(result.body));const request=JSON.parse(readFileSync(out,'utf8'));assert.equal(request.stream.schema_version,'0.2');assert.deepEqual(request.stream.events.slice(0,old.stream!.events.length),old.stream!.events);assert.equal(request.stream.events.at(-1).requirement.effective_at,null);assert.equal(cli(s,'write',request).status,0);
});
