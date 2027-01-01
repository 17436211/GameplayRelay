import {canonical} from './data.ts';
import {bytes, moduleKey, RelayError} from './model.ts';
import type {CompiledSnapshot, DerivedIndexName, HistoryRef, SqliteHistoryVersion} from './sqlite-store.ts';

type Component = 'manifest' | 'derived' | DerivedIndexName | 'modules' | 'records' | 'history' | 'revision_metadata';
type Target = {component: Component; record_id?: string; module_key?: string; ancestor_revision?: string;
  leaf_checksum?: string; version_ordinal?: number};
type Problem = Target & {
  check: 'integrity'; code: 'projection_mismatch'; reason: string;
  events_intact: true; next_step: 'preserve_and_review';
  expected_count?: number; actual_count?: number;
};
type Readers = {
  manifest: () => unknown;
  map: (name: 'derived'|'modules'|'records'|'history') => unknown;
  matches: (name: DerivedIndexName, key: string) => boolean;
  object: (key: string) => unknown;
  versions: (ref: HistoryRef, id: string, noncanonical: (key: string, ordinal?: number) => void) => SqliteHistoryVersion[];
};

const pattern = /^[a-f0-9]{64}$/;
const digest = (x: unknown): x is string => typeof x === 'string' && pattern.test(x);
export function isHistoryRef(ref: unknown): ref is HistoryRef {
  return Array.isArray(ref)
    ? ref.length >= 2 && ref.length <= 100000 && ref.every(digest) && new Set(ref).size === ref.length
    : digest(ref);
}

// Entry capabilities and the references actually present in a snapshot are
// different facts. CLI_VERSION and projection_version cannot identify these builds.
export const historyCompatibility = {
  inspect: 'doctor --checks integrity',
  note: 'Check every CLI entry. f61b09a cannot read version_checksums. 7c2c14c supports them even without a capability field.'
};

// Called only AFTER full event verification. A bad map blocks its own children,
// never its siblings. Only recognized data faults become findings. In particular
// do not turn an interrupted SQLite read or an internal error into a clean bill.
export function compareProjections(expected: CompiledSnapshot, revision: string,
    names: readonly DerivedIndexName[], read: Readers, budget: number, partialRetirements: readonly string[]) {
  const items: Problem[] = [];
  const unchecked = new Set<Component>();
  const history_refs = {array_checksum: 0, version_checksums: 0};
  let total = 0;
  function report(target: Target, reason: string, counts?: {expected_count: number; actual_count: number}) {
    total++;
    // Bound retained diagnostics even if every row in a large map differs.
    if (items.length < 20) items.push({...target,check:'integrity',code:'projection_mismatch',
      reason,events_intact:true,next_step:'preserve_and_review',...counts});
  }
  function attempt<T>(target: Target, action: () => T): T | undefined {
    try { return action(); }
    catch (e) {
      if (!(e instanceof RelayError && e.code === 'CORRUPT_STORE')) throw e;
      unchecked.add(target.component);
      report(target,'unreadable_object');
    }
  }
  function map(component: 'derived'|'modules'|'records'|'history') {
    const value = attempt({component}, () => read.map(component));
    if (value === undefined) return;
    if (!value || Array.isArray(value) || typeof value !== 'object') {
      unchecked.add(component);
      report({component},'invalid_map');
      return;
    }
    return value as Record<string, unknown>;
  }
  function checkKey(target: Target, ref: unknown, compare: (key: string) => boolean) {
    if (!digest(ref)) {
      report(target,ref === undefined ? 'missing_reference' : 'invalid_reference');
      return;
    }
    if (attempt(target, () => compare(ref)) === false) report(target,'content_mismatch');
  }
  const {compiled,history} = expected;
  for (const ancestor_revision of partialRetirements)
    report({component:'revision_metadata',ancestor_revision},'inconsistent_retirement');
  if (attempt({component:'manifest'}, () => canonical(read.manifest()) === canonical(compiled.manifest)) === false)
    report({component:'manifest'},'content_mismatch');

  const derived = map('derived');
  if (derived) {
    for (const name of names) {
      if (compiled[name] !== undefined)
        checkKey({component:name},Object.hasOwn(derived,name) ? derived[name] : undefined,key => read.matches(name,key));
    }
    for (const key of Object.keys(derived))
      if (!names.includes(key as DerivedIndexName) || compiled[key as DerivedIndexName] === undefined)
        report({component:'derived'},'unexpected_reference');
  }
  for (const component of ['modules','records'] as const) {
    const refs = map(component);
    if (!refs) continue;
    const wanted = new Set<string>();
    const target = (id: string): Target => component === 'modules'
      ? {component,module_key:id} : {component,record_id:id};
    const compare = (id: string, value: unknown) => {
      wanted.add(id);
      checkKey(target(id),Object.hasOwn(refs,id) ? refs[id] : undefined,
        key => canonical(read.object(key)) === canonical(value));
    };
    if (component === 'modules') {
      for (const m of Object.values(compiled.modules)) compare(moduleKey(m.feature_id,m.module_id),m);
    } else {
      for (const record of compiled.current_records ?? []) compare(record.id,record);
    }
    for (const key of Object.keys(refs)) if (!wanted.has(key))
      report(target(safeKey(key)),'unexpected_reference');
  }
  const refs = map('history');
  if (refs) {
    for (const [key,ref] of Object.entries(refs)) {
      if (Array.isArray(ref)) history_refs.version_checksums++;
      else if (typeof ref === 'string') history_refs.array_checksum++;
      if (!history.has(key)) report({component:'history',record_id:safeKey(key)},'unexpected_reference');
    }
    for (const [id,versions] of history) {
      const target: Target = {component:'history',record_id:id};
      const ref = Object.hasOwn(refs,id) ? refs[id] : undefined;
      if (!isHistoryRef(ref)) {
        report(target,ref === undefined ? 'missing_reference' : 'invalid_reference');
        continue;
      }
      const actual = attempt(target, () => read.versions(ref,id,(leaf_checksum,ordinal) =>
        report({...target,leaf_checksum,...(ordinal === undefined ? {} : {version_ordinal:ordinal})},
          'noncanonical_history_leaf')));
      if (!actual) continue;
      if (actual.length !== versions.length)
        report(target,'version_count_mismatch',{expected_count:versions.length,actual_count:actual.length});
      else if (actual.some((v,i) => canonical(v) !== canonical(versions[i]))) report(target,'content_mismatch');
    }
  }
  const warnings = history_refs.version_checksums ? ['requires_version_checksums'] : [];
  const summary = {
    project_id:expected.stream.project_id,revision,checks:['integrity'],coverage:'current_revision',
    status:total ? 'failed' : 'ok',integrity_passed:total === 0,events_intact:true,
    unchecked_components:[...unchecked],total,next_cursor:null,
    memory_written:false,execution_authority:false,
    ...(total ? {next_step:'preserve_and_review'} : {})
  };
  const output = (compact = false) => ({...summary,complete:unchecked.size === 0 && items.length === total,
    truncated:items.length < total,omitted_count:total-items.length,items,
    ...(compact ? {} : {history_refs:refs ? history_refs : null,event_count:expected.stream.events.length}),
    warnings,
    ...(total && !compact ? {guidance:'Stop writes. Preserve the database and backups. Check CLI compatibility and review recovery on an isolated copy.'} : {}),
    ...(warnings.length && !compact ? {history_compatibility:historyCompatibility} : {})});
  // The short form retains the actionable stop code. Prefer showing a real
  // mismatch over a longer explanation when even one item is a tight fit.
  while (items.length && bytes(output()) > budget && (items.length > 1 || bytes(output(true)) > budget))
    items.pop();
  const result = output();
  if (bytes(result) <= budget) return result;
  // Warnings remain mandatory even when the optional compatibility explanation
  // does not fit a healthy report.
  const compact = output(true);
  if (bytes(compact) <= budget) return compact;
  throw new RelayError('BUDGET_TOO_SMALL','Increase max_bytes for the integrity summary.',
    {check:'integrity',revision,status:'failed',complete:false,total,integrity_passed:false,events_intact:true,truncated:true,omitted_count:total,
      unchecked_components:[...unchecked],next_step:total ? 'preserve_and_review' : 'increase_budget'});
}

// Unexpected map keys are not trusted record identifiers. Never echo arbitrary
// strings from the database into diagnostics.
function safeKey(key: string) {
  return /^[A-Za-z0-9_.\/-]{1,161}$/.test(key) ? key : '<invalid-key>';
}
