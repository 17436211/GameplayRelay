// TEST ONLY. Independent paper lantern workshop. No external inputs or user sessions.
import {mkdtempSync,mkdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.ts';
export const source_ref={uri:'fixture:lantern',anchor:'seed',quote:'TEST ONLY isolated lantern update'};
export const id='test-lantern',authorization={action:'write_memory',project_id:id,source_ref};
export const manage={...authorization,action:'manage_project'};
export const scope={feature_id:'shade',module_id:'fold'};
export const cats=['requirements','states','decisions','questions','knowledge','pointers','cr_statuses'];
export const capture=(changed:string[]=[])=>Object.fromEntries(cats.map(k=>[k,{status:changed.includes(k)?'changed':'unchanged',reason:'TEST ONLY reviewed'}]));
export const shared={scopes:[scope],source_ref,code_refs:[],requirement_refs:[]};
export function seed(n=0,refs=0,regular=false){
 const recorded_at='2025-01-02T00:00:00Z';
 const features=(regular?['shade','wax']:['shade']).map(id=>({id,name:id,terms:[id],modules:(regular?['fold','paint']:['fold']).map(id=>({id,name:id,terms:[id],entities:['paper'],source_ref})),source_ref}));
 const changes:any[]=[{type:'define_catalog',features}];
 for(let i=0;i<(regular?24:1);i++){
  const cr={feature_id:features[Math.floor(i/12)].id,module_id:features[0].modules[Math.floor(i%12/6)].id,id:'rib-'+i,statement:'Fold paper edge '+i,acceptance:[{id:'flat',precondition:'Paper open',action:'Press',expected:'Edge stays flat',method:'manual',source_ref}],authority:{kind:'approved_document',source_ref},concept_groups:[['edge'+i]],min_groups:1,effective_at:recorded_at,effective_source_ref:source_ref,source_ref};
  changes.push({type:'record_requirement',requirement:cr});
 }
 changes.push({type:'record_state',state:{...scope,id:'edge-probe',requirement_id:'rib-0',fact:'Crease marked',observed_at:recorded_at,verification_status:'implemented_unverified',verification:[],source_ref}});
 for(let i=0;i<n;i++)changes.push({type:'put_knowledge',expected_version:null,knowledge:{...shared,id:'paper-'+i,summary:'Paper '+i,kind:'constraint',body:'x'.repeat(1024),applies_when:[],not_for:[],aliases:[],evidence:{kind:'user_confirmed',source_ref,observed_at:null}}});
 const task={...shared,id:'lamp',summary:'Fold the lantern',requirement_refs:Array.from({length:regular?3:1},(_,i)=>({key:'rib-'+i,version_id:'rib-'+i})),status:'active',goal:'Crease paper',last_completed:['Marked'],in_progress:'Fold',next_action:'Inspect',preconditions:['Keep dry'],record_refs:Array.from({length:refs},(_,i)=>({id:'paper-'+i,version:1})),capture:capture()};
 if(regular)changes.push({type:'put_task',expected_version:null,task:{...task,id:'other'}});
 changes.push({type:'put_task',expected_version:null,task},{type:'select_task',task_id:'lamp',expected_task_id:null});
 return {request_id:'seed',base_revision:null,authorization,events:changes.map((c,i)=>({...c,id:'seed-'+i,source_ref,recorded_at}))};
}
export function fixture(t:{after:(fn:()=>void)=>unknown},n=0,refs=0,regular=false) {
 const root=mkdtempSync(join(tmpdir(),'relay-lantern-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const work=join(root,'work'),aux=join(root,'aux'),mem=join(root,'memory');
 for(const w of [work,aux]){mkdirSync(w);writeFileSync(join(w,'fold.txt'),w===work?'paper':'foil');}
 const s=new Store(mem);s.register(id,work);const rev=s.append(id,seed(n,refs,regular)).revision;
 const project=(change:object)=>s.manageProject(id,{change,plan_id:s.planProject(id,change).plan_id,authorization:manage});
 return {root,mem,work,aux,s,rev,project,db:join(mem,'projects',id,'memory.db')};
}
export function delta(context_token:string,patch:object={next_action:'Seal'}){
 return {context_token,authorization,source_ref,changes:[{type:'put_task',patch}],review:'TEST ONLY reviewed'};
}
