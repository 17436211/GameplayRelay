import { cpSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { TestContext } from 'node:test';
import { Store } from '../src/store.ts';
import type { Event, Query, StateRecord } from '../src/model.ts';
export const source = {uri:'fixture:batch2-test-only',anchor:'synthetic-message',quote:'TEST ONLY'};
export const now = '2026-10-03T00:00:00Z';
export const code = (code:string) => (e:unknown) => (e as {code?:string}).code === code;
export function fixture(t:TestContext) {
  const dir = mkdtempSync(join(tmpdir(),'relay-batch2-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const workspace = join(dir,'workspace'); mkdirSync(workspace); const store = new Store(join(dir,'memory'));
  const meta = JSON.parse(readFileSync(new URL('fixtures/v01/metadata.json',import.meta.url),'utf8'));
  const id:string = meta.project_id; store.register(id,workspace); const projectDir = join(store.root,'projects',id);
  cpSync(new URL('fixtures/v01/revision',import.meta.url),join(projectDir,'revisions',meta.revision),{recursive:true}); writeFileSync(join(projectDir,'CURRENT'),meta.revision+'\n');
  const query:Query = JSON.parse(readFileSync(new URL('../examples/query-layout.json',import.meta.url),'utf8'));
  const auth=(action:string)=>({action,project_id:id,user_text:source.quote,source_ref:source});
  const append=(events:Event[])=>store.append(id,{request_id:events[0].id,base_revision:store.snapshot(id).revision,authorization:auth('write_memory'),events});
  const entry={...store.cliEntry(),source_ref:source};
  const upgrade=()=>{const p=store.planUpgrade(id);return store.upgrade(id,{base_revision:p.base_revision,plan_id:p.plan_id,authorization:auth('upgrade_memory'),entry_confirmation:entry});};
  const selected=(requirement_id:string):Query=>({...query,schema_version:'0.3',selection:{project_id:id,revision:store.snapshot(id).revision!,requirement_id,source_ref:source}});
  return {dir,workspace,store,id,meta,projectDir,query,auth,append,upgrade,selected,entry};
}
export function fileDigest(dir:string):string {
  const walk=(p:string):unknown[]=>readdirSync(p,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name)).map(d=>d.isDirectory()?[d.name,walk(join(p,d.name))]:[d.name,readFileSync(join(p,d.name),'utf8')]);
  return JSON.stringify(walk(dir));
}
export function state(id:string, requirement_id='layout-v2', observed_at:string|null=now):StateRecord {
  return {id,feature_id:'observatory',module_id:'layout',requirement_id,fact:'TEST ONLY observed behavior',source_ref:source,observed_at,verification_status:'user_tested',verification:[{criterion_id:'size',outcome:'failed',source_ref:source,observed_at}]};
}
