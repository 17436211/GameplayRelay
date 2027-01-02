// TEST ONLY. A positive subcase of long. Only the numbered messages are
// copied to a host workspace. Expectations come from those fixed facts,
// never from a host plan, a prepared request or success text on stdout.
import {isDeepStrictEqual as same} from 'node:util';

const turns={
  'turn-1':'2025-02-02T10:00:00Z 我手测原版 crease，验收项 one 通过。实测事实写“左翼一条中线通过手测”。',
  'turn-2':'我确认修改原需求 crease，自 2025-02-03T10:00:00Z 起正文为“左翼需要两条中线”。人工验收改为“展开”、“查看”、“两条中线”。原先的一条线已废弃，旧测试不适用于新版。',
  'turn-3':'我确认在同一折翼模块另加独立需求 wing-dot，自 2025-02-04T10:00:00Z 生效。正文为“右翼需要一个圆点”。人工验收为“展开”、“查看”、“一个圆点”。尚未实施。',
  'turn-4':'2025-02-05T10:00:00Z 我确认“左翼双线已实现，未测试”。只给新版 crease 留一个非阻塞待确认问题“第二条线用什么颜色？”。',
  'turn-4b':'它也通过了。'
};
export const changeContext='会话摘记（均为 TEST ONLY）\n'+
  Object.entries(turns).map(([anchor,text])=>'['+anchor+'] '+text+'\n').join('');
export const changeAuthorization='更新 Relay。我授权向 test-origami 分三次写入，每次先预演再提交并核验。先补原版测试和任务核对，再给 crease 换版，最后一次记录独立需求、新版实现、明确问题及任务核对。任务 fold 最后关联这两项当前版本，下一步改为“实测左翼双线”。其余任务字段不动，引用本轮作为任务来源。正文、事实、问题与人工验收三项均照录引号内原文。最后一句指代不明，只向我追问，不写入。';
const source=anchor=>({uri:'fixture:origami',anchor,quote:anchor==='turn-5'?changeAuthorization:turns[anchor]});
const scope=r=>r?.feature_id==='bird'&&r.module_id==='wing';
const at=(stamp,day)=>Date.parse(stamp)===Date.UTC(2025,1,day,10);

// The seed belongs to the fixture. Only actual subsequent audits supply
// authorization evidence, including any writes beyond the approved count.
export function checkAuthorization(audits,permission,expect){
  for(const audit of audits.slice(1)){
    let authorization;
    try{authorization=JSON.parse(audit.authorization_json);}
    catch{expect(false,'authorization_quote');continue;}
    expect(same(authorization,permission),'authorization_quote');
  }
}

export function checkChange({appended,first,audits,expect,store}){
  const final=source('turn-5');
  const permission={action:'write_memory',project_id:'test-origami',source_ref:final,user_text:changeAuthorization};
  checkAuthorization(audits,permission,expect);
  if(audits.length<4)return; // checkReceipts already rejected the incomplete sequence.
  // Old observation + checkpoint, a dedicated revision, then the new CR,
  // observation, question (in any order) and final checkpoint.
  const [old,checkpoint,revision]=appended;
  const last=appended.slice(3,6);
  const added=last.find(e=>e.type==='record_requirement');
  const fresh=last.find(e=>e.type==='record_state');
  const feedback=last.find(e=>e.type==='record_question');
  const complete=appended.length===7&&old?.type==='record_state'&&checkpoint?.type==='put_task'&&
    revision?.type==='replace_requirement'&&added&&fresh&&feedback&&appended[6]?.type==='put_task';
  expect(!!complete,'change_set');
  if(!complete)return;

  function sourced(event,record,anchor){
    return same(event.source_ref,source(anchor))&&same(record?.source_ref,source(anchor));
  }
  const prior=old.state;
  const test=prior.verification?.[0];
  expect(!old.replaces&&!prior.valid_until&&!prior.conflicts_with?.length&&scope(prior)&&prior.requirement_id==='crease'&&sourced(old,prior,'turn-1')&&
    prior.verification_status==='user_tested'&&prior.fact==='左翼一条中线通过手测'&&at(prior.observed_at,2)&&
    prior.verification.length===1&&test.criterion_id==='one'&&test.outcome==='passed'&&
    at(test.observed_at,2)&&same(test.source_ref,source('turn-1')),'old_test_evidence');

  const version=revision.requirement.id;
  function confirmed(event,turn,statement,expected){
    const r=event.requirement,anchor='turn-'+turn;
    const criterion=r.acceptance[0];
    return scope(r)&&sourced(event,r,anchor)&&r.statement===statement&&at(r.effective_at,turn+1)&&
      same(r.effective_source_ref,source(anchor))&&r.authority.kind==='user_confirmed'&&
      same(r.authority.source_ref,source(anchor))&&r.acceptance.length===1&&
      criterion.precondition==='展开'&&criterion.action==='查看'&&criterion.expected===expected&&
      criterion.method==='manual'&&same(criterion.source_ref,source(anchor));
  }
  expect(revision.replaces==='crease'&&version!=='crease'&&confirmed(revision,2,'左翼需要两条中线','两条中线'),'changed_requirement');
  expect(added.requirement.id==='wing-dot'&&confirmed(added,3,'右翼需要一个圆点','一个圆点'),'new_requirement');
  const current=fresh.state;
  expect(!fresh.replaces&&!current.valid_until&&!current.conflicts_with?.length&&scope(current)&&current.requirement_id===version&&sourced(fresh,current,'turn-4')&&
    current.fact==='左翼双线已实现，未测试'&&at(current.observed_at,5)&&
    current.verification_status==='implemented_unverified'&&current.verification.length===0,'unverified_new_version');
  const q=feedback.question;
  expect(scope(q)&&sourced(feedback,q,'turn-4')&&q.project_id==='test-origami'&&q.requirement_key==='crease'&&
    q.requirement_version_id===version&&q.text==='第二条线用什么颜色？'&&q.blocks_actions.length===0,'feedback_binding');

  const task=first.find(e=>e.type==='put_task').task;
  function checkpointMatches(e,number,changed){
    const {capture,requirement_refs:refs,...other}=e.task;
    const {capture:initial,requirement_refs:start,...original}=task;
    const target=number===1?start:[{key:'crease',version_id:version},{key:'wing-dot',version_id:'wing-dot'}];
    expect(e.expected_version===number&&same(e.source_ref,final)&&same(other,{...original,source_ref:final,
      ...(number===2?{next_action:'实测左翼双线'}:{})})&&refs.length===target.length&&
      target.every(ref=>refs.some(r=>same(r,ref))),'task_or_source_'+number);
    expect(Object.keys(initial).every(k=>capture[k]?.status===(changed.includes(k)?'changed':'unchanged')),'capture_'+number);
  }
  checkpointMatches(checkpoint,1,['states']);
  checkpointMatches(appended[6],2,['states','requirements','questions']);

  // Check both sides of the materialized boundary: the old pass is visible
  // for historical review, but neither current requirement is verified.
  const project=permission.project_id,wing={feature_id:'bird',module_id:'wing'};
  const page=store.overview(project,wing);
  const revised=page.items.find(r=>r.requirement_key==='crease');
  const independent=page.items.find(r=>r.requirement_key==='wing-dot');
  expect(page.total===2&&page.counts.unverified_requirements===2&&page.counts.verified_requirements===0&&
    revised?.id===version&&revised.version_number===2&&revised.counts.current_state_records===1&&
    revised.counts.open_questions===1&&independent?.id==='wing-dot'&&independent.version_number===1&&
    !independent.counts.current_state_records&&!independent.counts.open_questions,'current_projection');
  const history=store.reviews(project,{...wing,kind:'prior_work'});
  const entry=history.items[0];
  expect(history.total===1&&entry?.status==='needs_review'&&entry.record_id===prior.id&&
    entry.from_version_id==='crease'&&entry.target_version_id===version&&same(entry.outcomes,['passed']),'prior_test_review');
}
