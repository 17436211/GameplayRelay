import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,readdirSync,existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve,sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root=fileURLToPath(new URL('../',import.meta.url));
const entry=join(root,'src','cli.ts');
function invoke(args:string[],cwd=root) {
  const child=spawnSync(process.execPath,[entry,...args],{cwd,encoding:'utf8'});
  assert.equal(child.error,undefined);
  return {status:child.status,body:JSON.parse(child.stdout),stderr:child.stderr};
}
function setup(t:any) {
  const dir=mkdtempSync(join(tmpdir(),'gameplay-relay-cli-'));
  t.after(()=>{const resolved=resolve(dir);assert.ok(resolved.startsWith(resolve(tmpdir())+sep)&&resolved.includes('gameplay-relay-cli-'));rmSync(resolved,{recursive:true,force:true});});
  const memory=join(dir,'memory'),workspace=join(dir,'workspace');mkdirSync(workspace);
  const request=JSON.parse(readFileSync(join(root,'examples','synthetic-write.json'),'utf8'));
  const file=join(dir,'write.json');writeFileSync(file,JSON.stringify(request));
  return {dir,memory,workspace,request,file};
}
function digestFiles(dir:string):string {
  const walk=(p:string):unknown[]=>readdirSync(p,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name)).map(e=>e.isDirectory()?[e.name,walk(join(p,e.name))]:[e.name,readFileSync(join(p,e.name),'utf8')]);
  return JSON.stringify(walk(dir));
}
test('CLI end-to-end register/write/build/history remains readonly for retrieval',t=>{
  const s=setup(t),id=s.request.stream.project_id;
  assert.equal(invoke(['--store',s.memory,'register','--project',id,'--workspace',s.workspace]).status,0);
  const written=invoke(['write','--store',s.memory,'--project',id,'--input',s.file]);assert.equal(written.status,0,JSON.stringify(written.body));
  assert.match(written.body.revision,/^[a-f0-9]{64}$/);
  const before=digestFiles(s.memory);
  const built=invoke(['build','--store',s.memory,'--project',id,'--query',join(root,'examples','query-layout.json')]);
  assert.equal(built.status,0,JSON.stringify(built.body));
  assert.equal(built.body.context.status,'ready');
  assert.ok(built.body.context.current_requirements.length===1);
  assert.ok(built.body.trace.reads.filter((x:string)=>x.includes(`${sep}modules${sep}`)).length<=1);
  assert.ok(!built.body.trace.reads.some((x:string)=>x.endsWith('events.json')||x.includes(`${sep}history${sep}`)));
  assert.equal(digestFiles(s.memory),before);
  const req=s.request.stream.events.find((e:any)=>e.type==='record_requirement').requirement.id;
  const hist=join(s.dir,'history.json');writeFileSync(hist,JSON.stringify({raw_task:`查看 ${req} 的历史`,quote:`查看 ${req} 的历史`,ids:[req]}));
  const result=invoke(['get-history','--store',s.memory,'--project',id,'--input',hist]);assert.equal(result.status,0,JSON.stringify(result.body));
  assert.equal(result.body.records[0].id,req);assert.equal(digestFiles(s.memory),before);
  const listed=invoke(['list','--store',s.memory]);assert.equal(listed.body.projects.length,1);
});
test('CLI resolves registered nested workspace but rejects explicit wrong workspace',t=>{
  const s=setup(t),id=s.request.stream.project_id;
  invoke(['register','--store',s.memory,'--project',id,'--workspace',s.workspace]);
  const child=join(s.workspace,'nested');mkdirSync(child);
  const built=invoke(['build','--store',s.memory,'--query',join(root,'examples','query-layout.json')],child);
  assert.equal(built.status,0);assert.equal(built.body.context.status,'incomplete');
  assert.equal(invoke(['build','--store',s.memory,'--project',id,'--workspace',root,'--query',join(root,'examples','query-layout.json')]).status,1);
});
test('CLI import creates review drafts only and refuses accidental overwrite',t=>{
  const s=setup(t),out=join(s.dir,'review');
  const args=['review-import','--input',join(root,'examples','synthetic-candidates.json'),'--out',out];
  const result=invoke(args);assert.equal(result.status,0,JSON.stringify(result.body));assert.equal(result.body.memory_written,false);
  assert.match(readFileSync(join(out,'requirements-review.md'),'utf8'),/待审核/);
  assert.equal(invoke(args).body.error.code,'output_exists');
});
test('CLI rejects unknown/duplicate flags, malformed JSON and missing Memory path',t=>{
  assert.equal(invoke(['list','--unknown','x']).status,1);
  assert.equal(invoke(['list','--store','x','--store','y']).status,1);
  const s=setup(t);const file=join(s.dir,'bad.json');writeFileSync(file,'{bad');
  assert.equal(invoke(['review-import','--input',file,'--out',join(s.dir,'out')]).body.error.code,'invalid_json');
  assert.equal(invoke(['--store','list','nonsense']).status,1);
});
test('CLI review/promote/write round trip binds review digest and does not write Memory during preparation',t=>{
  const s=setup(t),project=s.request.stream.project_id;
  assert.equal(invoke(['register','--store',s.memory,'--project',project,'--workspace',s.workspace]).status,0);
  const requirement=s.request.stream.events.find((e:any)=>e.type==='record_requirement').requirement;
  const candidate={temp_id:'fixture-candidate',classification:'requirement',...requirement,boundaries:['Synthetic-only test.'],uncertainties:[]};
  delete candidate.id;delete candidate.authority;
  const doc={schema_version:'0.1',project_id:project,features:s.request.stream.events.find((e:any)=>e.type==='define_catalog').features,candidates:[candidate]};
  const candidates=join(s.dir,'candidates.json');writeFileSync(candidates,JSON.stringify(doc));
  const reviewed=invoke(['review-import','--input',candidates,'--out',join(s.dir,'reviewed')]);assert.equal(reviewed.status,0,JSON.stringify(reviewed.body));
  const auth=s.request.authorization;
  const review=join(s.dir,'approval.json');writeFileSync(review,JSON.stringify({schema_version:'0.1',candidate_digest:reviewed.body.candidate_digest,user_text:auth.user_text,source_ref:auth.source_ref,approvals:[{temp_id:candidate.temp_id,requirement_id:'reviewed-fixture'}],authorization:auth}));
  const prepared=join(s.dir,'prepared.json');
  const result=invoke(['promote','--store',s.memory,'--project',project,'--input',candidates,'--review',review,'--out',prepared]);
  assert.equal(result.status,0,JSON.stringify(result.body));assert.equal(result.body.memory_written,false);
  assert.equal(existsSync(join(s.memory,'projects',project,'CURRENT')),false);
  const committed=invoke(['write','--store',s.memory,'--project',project,'--input',prepared]);assert.equal(committed.status,0,JSON.stringify(committed.body));
  assert.equal(existsSync(join(s.memory,'projects',project,'CURRENT')),true);
  doc.candidates[0].statement='Edited since approval';writeFileSync(candidates,JSON.stringify(doc));
  const stale=invoke(['promote','--store',s.memory,'--project',project,'--input',candidates,'--review',review,'--out',join(s.dir,'stale.json')]);
  assert.equal(stale.status,1);assert.match(stale.body.error.message,/candidate_digest/);
});
