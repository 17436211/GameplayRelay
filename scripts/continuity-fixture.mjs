// Reproducible TEST ONLY source corpus. Run after npm run build.
import {mkdirSync,writeFileSync,cpSync,existsSync} from 'node:fs';
import {resolve,join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Store} from '../dist/store.js';
const repo=resolve(dirname(fileURLToPath(import.meta.url)),'..');
export const topics=[
 ['layout','观测站第3关采样配置切换','观测站第三关从低频切到高频。','采样配置切换',''],
 ['input','共享输入路由','单机本地界面共用 InputRouter，避免同一输入被消费两次。','单玩家本地界面','多人网络同步'],
 ['drag','无效端口转接回退','传感器尝试连接不可用端口时保留原连接。','传感器在有效端口之间转接','远程多节点转接'],
 ['save','原子存档','存档先写临时文件，成功后原子替换，避免断电损坏。','本地文件系统','远程对象存储事务'],
 ['load','旧版读档迁移','读档时旧版本数据经过迁移并保留备份。','已知版本格式','未知格式'],
 ['reward','结算奖励去重','结算奖励只发一次，重复请求用 rewardId 去重。','重复结算请求','交易系统退款'],
 ['audio','音乐跨场景连续播放','音乐跨场景连续播放，由 AudioService 持有实例。','场景切换','音频网络流'],
 ['localization','多语言文本','UI 文本通过 LocalizationService 按语言查找，不硬编码。','已有语言词典','自动翻译'],
 ['texture','图片缓存淘汰','图片加载使用 TextureCache，并可按内存预算淘汰。','本地纹理缓存','几何网格缓存'],
 ['score','连击计分顺序','计分先计算基础分，再乘连击倍率，最后四舍五入。','正常连击结算','排行榜最终排名']
];
export function createFixture(target){
 target=resolve(target);if(existsSync(target))throw Error('Fixture target must not already exist.');mkdirSync(target,{recursive:true});
 const workspace=join(target,'workspace'),product=join(target,'product');mkdirSync(workspace);mkdirSync(product);
 cpSync(join(repo,'dist'),join(product,'dist'),{recursive:true});cpSync(join(repo,'skills/gameplay-relay/SKILL.md'),join(product,'SKILL.md'));cpSync(join(repo,'skills/gameplay-relay/references'),join(product,'references'),{recursive:true});writeFileSync(join(product,'package.json'),'{"type":"module"}');
 // Source distribution layout for the same Skill entry, with an actual Node runtime.
 mkdirSync(join(product,'runtime'));cpSync(process.execPath,join(product,'runtime/node.exe'));
 writeFileSync(join(workspace,"sampler.mjs"),"import {once} from './InputRouter.mjs';\nexport function rateForStage(stage) { return 'low'; }\nexport function onSamplerInput(event, action) { return once(event, action); }\n");
 writeFileSync(join(workspace,"sampler.test.mjs"),"import test from 'node:test'; import assert from 'node:assert/strict'; import {rateForStage,onSamplerInput} from './sampler.mjs';\ntest('rate changes on stage three',()=>{assert.equal(rateForStage(2),'low');assert.equal(rateForStage(3),'high');assert.equal(rateForStage(4),'high');});\ntest('consume input once',()=>{let n=0;const event={consumed:false};onSamplerInput(event,()=>n++);onSamplerInput(event,()=>n++);assert.equal(n,1);});\n");
 writeFileSync(join(workspace,"InputRouter.mjs"),"export function once(event, action) { if(event.consumed) return false; event.consumed=true; action(); return true; }\n");
 const id='continuity-demo',store=new Store(join(target,'memory'));store.register(id,workspace);
 const source={uri:'fixture:continuity-corpus',anchor:'synthetic-business-notes',quote:'TEST ONLY synthetic corpus'};
 const auth={action:'write_memory',project_id:id,user_text:source.quote,source_ref:source},at='2026-01-02T00:00:00Z';
 const scopes=i=>[{feature_id:'game',module_id:'module-'+i}];
 const shared=(id,summary)=>({id,summary,scopes:[],requirement_refs:[],source_ref:source,code_refs:[]});
 const events=[{id:'catalog',type:'define_catalog',recorded_at:at,source_ref:source,features:[{id:'game',name:'合成玩法项目',terms:['玩法'],source_ref:source,modules:Array.from({length:8},(_,i)=>({id:'module-'+i,name:'功能 '+i,terms:['功能'+i],entities:[],source_ref:source}))}]}];
 const requirement=(id,i)=>({id,feature_id:'game',module_id:'module-'+(i%8),statement:'TEST ONLY independent requirement '+i,acceptance:[{id:'accept-'+i,precondition:'synthetic setup',action:'run relevant test',expected:'specific outcome '+i,method:'automated',source_ref:source}],authority:{kind:'user_confirmed',source_ref:source},source_ref:source,concept_groups:[['requirement'+i]],min_groups:1,effective_at:'2026-01-01T00:00:00Z',effective_source_ref:source});
 for(let i=0;i<80;i++){
   if(i<10)events.push({id:'old-event-'+i,type:'record_requirement',recorded_at:at,source_ref:source,requirement:requirement('old-'+i,i)});
   events.push({id:'event-'+i,type:i<10?'replace_requirement':'record_requirement',recorded_at:at,source_ref:source,...(i<10?{replaces:'old-'+i}:{}),requirement:requirement('current-'+i,i)});
 }
 for(const [i,[key,summary,body,applies,notFor]]of topics.entries()){
   events.push({id:'knowledge-'+key,type:'put_knowledge',recorded_at:at,source_ref:source,expected_version:null,knowledge:{...shared('knowledge-'+key,summary),kind:'capability',body,applies_when:[applies],not_for:notFor?[notFor]:[],aliases:[],evidence:{kind:'user_confirmed',source_ref:source,observed_at:null}}});
   events.push({id:'decision-'+key,type:'put_scoped_decision',recorded_at:at,source_ref:source,expected_version:null,decision:{...shared('decision-'+key,summary+'采用决定'),scopes:scopes(i%8),status:'accepted',rationale:body,alternatives:['TEST ONLY 未采用的替代方案，不代表已验证失败']}});
   events.push({id:'distractor-'+i,type:'put_knowledge',recorded_at:at,source_ref:source,expected_version:null,knowledge:{...shared('distractor-'+i,'独立架构条目 '+i),kind:'architecture',body:'TEST ONLY 其他系统待核查设想 '+i,applies_when:['尚未确认'],not_for:['生产复用'],aliases:[],evidence:{kind:'hypothesis',source_ref:source,observed_at:null}}});
 }
 const capture=Object.fromEntries(['requirements','states','decisions','questions','knowledge','pointers'].map(k=>[k,{status:'unchanged',reason:'TEST ONLY baseline preexisting records'}]));
 for(let i=0;i<3;i++)events.push({id:'task-event-'+i,type:'put_task',recorded_at:at,source_ref:source,expected_version:null,task:{...shared('background-'+i,'独立暂停任务 '+i),scopes:scopes(5+i),status:'paused',goal:'其他后台功能 '+i,last_completed:[],in_progress:'等待下一轮',next_action:'核对用户提供的规范',preconditions:['规范可用'],record_refs:[],capture}});
 const feedback=['Validate a cold start','Confirm an index refresh','Review scope boundaries','Check stale evidence','Confirm stable identifiers','Check write error reporting','Review unresolved items','Check context budget'];
 for(const [i,text]of feedback.entries())events.push({id:'feedback-event-'+i,type:'record_question',recorded_at:at,source_ref:source,question:{id:'feedback-'+i,project_id:id,feature_id:null,module_id:null,requirement_key:null,requirement_version_id:null,text:'TEST ONLY 本轮反馈映射：'+text,blocks_actions:[],source_ref:{uri:'fixture:synthetic-review-checklist',anchor:'item-'+(i+1)}}});
 store.append(id,{request_id:'seed',base_revision:null,authorization:auth,events});
 const result={project_id:id,store:store.root,workspace,product,revision:store.snapshot(id).revision};writeFileSync(join(target,'entry.json'),JSON.stringify(result,null,2)+'\n');return result;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))console.log(JSON.stringify(createFixture(process.argv[2])));
