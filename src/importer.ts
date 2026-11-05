import { createHash } from 'node:crypto';
import { RelayError } from './model.ts';
import type { Authorization, Criterion, FeatureDefinition, SourceRef, Stream, WriteRequest } from './model.ts';
import { canonical, compileStream } from './store.ts';

export type CandidateDraft = {
  temp_id: string; classification: 'requirement' | 'suggestion' | 'background' | 'conflict';
  feature_id: string; module_id: string; statement: string; acceptance: Criterion[];
  concept_groups: string[][]; min_groups: number; source_ref: SourceRef;
  boundaries: string[]; uncertainties: string[];
};
export type CandidateDocument = { schema_version: '0.1'; project_id: string; features: FeatureDefinition[]; candidates: CandidateDraft[] };
export type Review = {
  schema_version: '0.1'; candidate_digest: string; user_text: string; source_ref: SourceRef;
  approvals: { temp_id: string; requirement_id: string }[]; authorization: Authorization;
};

function fail(message: string): never { throw new RelayError('invalid_review', message); }
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
function keys(v: object, allowed: string[], label: string): void {
  for (const key of Object.keys(v)) if (!allowed.includes(key)) fail(`Unknown ${label} field: ${key}`);
}
function source(v: unknown): asserts v is SourceRef {
  if (!object(v) || !str(v.uri) || !str(v.anchor) || (v.quote !== undefined && !str(v.quote))) fail('Source requires uri and precise anchor; optional quote must be nonempty.');
  keys(v,['uri','anchor','quote'],'source');
}
function stringArray(v: unknown): v is string[] { return Array.isArray(v) && v.every(str); }
const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(v);

export function validateCandidates(raw: unknown): CandidateDocument {
  if (!object(raw) || raw.schema_version !== '0.1' || !id(raw.project_id) || !Array.isArray(raw.features) || !Array.isArray(raw.candidates)) fail('Expected candidate document schema_version 0.1, project_id, features and candidates.');
  const doc = raw as unknown as CandidateDocument;
  keys(doc,['schema_version','project_id','features','candidates'],'candidate document');
  // Reuse canonical catalog validation without promoting any candidate to Memory.
  compileStream({ schema_version: '0.1', project_id: doc.project_id, events: [{ id: 'validate-catalog', type: 'define_catalog', at: '2000-01-01T00:00:00.000Z', source_ref: { uri: 'relay:review', anchor: 'catalog-validation' }, features: doc.features }] });
  const seen = new Set<string>();
  for (const c of doc.candidates) {
    if (!object(c) || !id(c.temp_id) || seen.has(c.temp_id)) fail('Candidate temp_id must be unique and path-safe.');
    keys(c,['temp_id','classification','feature_id','module_id','statement','acceptance','concept_groups','min_groups','source_ref','boundaries','uncertainties'],'candidate');
    seen.add(c.temp_id);
    if (!['requirement', 'suggestion', 'background', 'conflict'].includes(c.classification) || !str(c.statement)) fail(`Invalid candidate ${c.temp_id}.`);
    source(c.source_ref);
    if (!doc.features.some(f => f.id === c.feature_id && f.modules.some(m => m.id === c.module_id))) fail(`Unknown candidate scope ${c.temp_id}.`);
    if (!stringArray(c.boundaries) || !stringArray(c.uncertainties) || !Array.isArray(c.acceptance) || !Array.isArray(c.concept_groups)) fail(`Invalid candidate arrays ${c.temp_id}.`);
    if (!Number.isInteger(c.min_groups) || c.min_groups < 0 || c.min_groups > c.concept_groups.length || !c.concept_groups.every(g => stringArray(g) && g.length > 0)) fail(`Invalid concept groups ${c.temp_id}.`);
    const criterionIds = new Set<string>();
    for (const a of c.acceptance) {
      if (!object(a) || !id(a.id) || criterionIds.has(a.id) || !str(a.precondition) || !str(a.action) || !str(a.expected) || !['manual','automated','inspection'].includes(a.method)) fail(`Invalid criterion ${c.temp_id}.`);
      keys(a,['id','precondition','action','expected','method','source_ref'],'criterion');
      criterionIds.add(a.id); source(a.source_ref);
    }
    if (c.classification === 'requirement' && (!c.acceptance.length || c.min_groups < 1)) fail(`Requirement candidate ${c.temp_id} needs acceptance and routing concepts.`);
  }
  return doc;
}

export function reviewMarkdown(doc: CandidateDocument): string {
  const clean = (s: string) => s.replace(/\r/g, '');
  const lines = ['# GameplayRelay 需求候选审核', '', `项目：${doc.project_id}`, `候选内容摘要（candidate_digest）：${candidateDigest(doc)}`, '', '**全部为待审核候选；本文件不表示需求已经 active，也不构成写入授权。**', ''];
  for (const f of doc.features) for (const m of f.modules) {
    const cs = doc.candidates.filter(c => c.feature_id === f.id && c.module_id === m.id);
    if (!cs.length) continue;
    lines.push(`## ${f.name} / ${m.name}`, '');
    for (const c of cs) {
      lines.push(`### ${c.temp_id} · ${c.classification}`, '', clean(c.statement), '', `来源：${c.source_ref.uri} — ${c.source_ref.anchor}`, '');
      if (c.source_ref.quote) lines.push(`原文：${clean(c.source_ref.quote)}`, '');
      for (const a of c.acceptance) lines.push(`- ${a.id}：前置 ${a.precondition}；操作 ${a.action}；预期 ${a.expected}；验证方式 ${a.method}`);
      lines.push('', `边界：${c.boundaries.join('；') || '无额外声明'}`, `不确定项：${c.uncertainties.join('；') || '未标注；仍须审核来源与当前适用性'}`, '');
    }
  }
  return lines.join('\n');
}

export const candidateDigest = (doc: CandidateDocument): string => createHash('sha256').update(canonical(doc)).digest('hex');

export function prepareWrite(doc: CandidateDocument, rawReview: unknown, previous: { revision: string | null; stream: Stream | null }, now = new Date().toISOString()): WriteRequest {
  if (!object(rawReview) || rawReview.schema_version !== '0.1' || !str(rawReview.user_text) || !Array.isArray(rawReview.approvals) || !rawReview.approvals.length) fail('Review requires user_text, source_ref and explicit nonempty approvals.');
  source(rawReview.source_ref);
  const review = rawReview as unknown as Review;
  keys(review,['schema_version','candidate_digest','user_text','source_ref','approvals','authorization'],'review');
  if (review.candidate_digest !== candidateDigest(doc)) fail('candidate_digest is missing or stale; review the exact current candidate document again.');
  if (review.source_ref.quote !== review.user_text) fail('Review source quote must exactly preserve the reviewer user_text.');
  if (!object(review.authorization) || review.authorization.action !== 'write_memory' || review.authorization.project_id !== doc.project_id || !str(review.authorization.user_text)) fail('Separate explicit write_memory authorization is required.');
  source(review.authorization.source_ref);
  keys(review.authorization,['action','project_id','user_text','source_ref'],'authorization');
  if (review.authorization.source_ref.quote !== review.authorization.user_text) fail('Authorization source quote must exactly preserve user_text.');
  if (previous.stream && previous.stream.project_id !== doc.project_id) fail('Project mismatch.');
  const chosen: { draft: CandidateDraft; requirement_id: string }[] = [];
  const approved = new Set<string>(); const ids = new Set<string>();
  for (const approval of review.approvals) {
    if (!object(approval) || !id(approval.temp_id) || !id(approval.requirement_id) || approved.has(approval.temp_id) || ids.has(approval.requirement_id)) fail('Duplicate or invalid approval IDs.');
    keys(approval,['temp_id','requirement_id'],'approval');
    const draft = doc.candidates.find(c => c.temp_id === approval.temp_id);
    if (!draft || draft.classification !== 'requirement' || draft.uncertainties.length) fail(`Candidate ${approval.temp_id} is absent, non-requirement, or unresolved.`);
    approved.add(approval.temp_id); ids.add(approval.requirement_id); chosen.push({ draft, requirement_id: approval.requirement_id });
  }
  const events = structuredClone(previous.stream?.events ?? []);
  const oldCatalog = [...events].reverse().find(e => e.type === 'define_catalog');
  const features: FeatureDefinition[] = structuredClone(oldCatalog?.features ?? []);
  for (const incoming of doc.features) {
    const needed = incoming.modules.filter(m => chosen.some(c => c.draft.feature_id === incoming.id && c.draft.module_id === m.id));
    if (!needed.length) continue;
    const existing = features.find(f => f.id === incoming.id);
    if (!existing) features.push({ ...incoming, modules: needed });
    else for (const mod of needed) if (!existing.modules.some(m => m.id === mod.id)) existing.modules.push(mod);
  }
  const modern = previous.stream && previous.stream.schema_version !== '0.1';
  const clock = modern ? {recorded_at:now} : {at:now};
  const seed = createHash('sha256').update(JSON.stringify({ doc, review, base: previous.revision })).digest('hex').slice(0,20);
  if (!oldCatalog || JSON.stringify(features) !== JSON.stringify(oldCatalog.features)) events.push({ id: `catalog-${seed}`, ...clock, type: 'define_catalog', source_ref: review.source_ref, features });
  for (const { draft: c, requirement_id } of chosen) {
    events.push({ id: `requirement-${seed}-${chosen.findIndex(x => x.draft === c)}`, ...clock, type: 'record_requirement', source_ref: review.source_ref,
      requirement: { id: requirement_id, feature_id: c.feature_id, module_id: c.module_id, statement: c.statement + (c.boundaries.length ? `\n适用边界：${c.boundaries.join('；')}` : ''), acceptance: c.acceptance,
        authority: { kind: 'user_confirmed', source_ref: review.source_ref }, source_ref: c.source_ref, concept_groups: c.concept_groups, min_groups: c.min_groups, ...(modern ? {effective_at:null} : {}) } });
  }
  const stream: Stream = { ...(previous.stream ?? {schema_version: '0.1', project_id: doc.project_id}), events };
  compileStream(stream);
  return { base_revision: previous.revision, authorization: review.authorization, stream };
}
