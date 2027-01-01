// TEST ONLY. Instrument just the compiled modules of this process. No disk
// edits, product hooks, SQLite schema changes or maintenance budget changes.
import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';

// Exclusive transitions in one synchronous append. Nested queries inside
// daily and post-commit verification are included in their respective phase.
let marks;
export function phase(name) {
  if (!marks) return;
  const prior = marks.at(-1)[0];
  if (prior === 'verify' || (prior === 'daily' && name !== 'unlock')) return;
  marks.push([name, performance.now()]);
}

export function measure(action) {
  assert.equal(marks, undefined);
  const cpu = process.cpuUsage();
  const start = performance.now();
  marks = [['preflight', start]];
  try {
    const value = action();
    const end = performance.now(), ms = end - start;
    const used = process.cpuUsage(cpu);
    const rssBytes = process.resourceUsage().maxRSS * 1024;
    const phases = {};
    if (marks.length > 1) {
      for (let i = 0; i < marks.length; i++) {
        const [name, from] = marks[i];
        phases[name] = (phases[name] ?? 0) + ((marks[i + 1]?.[1] ?? end) - from);
      }
      assert.ok(Math.abs(Object.values(phases).reduce((s,x)=>s+x,0)-ms) < 1e-5);
      if (value.changed) {
        for (const name of ['compileReplay','stream','parse','commit','inherited','daily','discoveryParent'])
          assert.ok(Object.hasOwn(phases,name), 'Missing append phase ' + name);
      }
    }
    return {value,ms,phases,rssBytes,cpuMs:(used.user+used.system)/1000};
  } finally {
    marks = undefined;
  }
}

// Refuse to attribute timings if anchors move, disappear or become ambiguous.
function inject(source, begin, end, anchors) {
  const from = source.indexOf(begin);
  assert.ok(from >= 0 && source.lastIndexOf(begin) === from, 'Missing or ambiguous section ' + begin);
  const to = source.indexOf(end, from + begin.length);
  assert.ok(to > from, 'Missing end of ' + begin);
  let text = source.slice(from, to), last = -1;
  for (const [name,anchor] of anchors) {
    const pos = text.indexOf(anchor);
    assert.ok(pos > last && text.lastIndexOf(anchor) === pos, 'Missing, moved or ambiguous anchor ' + name);
    const start = text.lastIndexOf('\n', pos) + 1;
    const indent = text.slice(start, pos);
    assert.match(indent, /^\s*$/);
    text = text.slice(0,pos) + "__profilePhase('" + name + "');\n" + indent + text.slice(pos);
    last = pos;
  }
  return source.slice(0,from) + text + source.slice(to);
}

const transforms = {
  'store.js'(s) {
    const owned=s.includes('function compile(value, ownedPrefix = 0) {');
    s = inject(s, owned ? 'function compile(value, ownedPrefix = 0) {' : 'function compile(value) {', 'export function compileStream(', [
      ['compileProject', 'if (!hasCatalog)\n        fail'],
      ['compileContinuity', 'if (continuityStream)\n        continuity.project'],
      ['compileCR', 'if (crStatuses) {\n        compiled.cr_statuses']
    ]);
    s = inject(s, '    commit(projectId, request, incremental, onCompiled) {', '    persistRevision(dir, compiled, token) {', [
      ['lock', 'const unlock = this.acquireLocks(projectId, needsRegistry'],
      ['open', 'let staging;'],
      ['guard', 'const view = this.handoffView(projectId);'],
      ['compileReplay', owned ? 'const compiled = compile(candidate, incremental ? current.stream.events.length : 0);' : 'const compiled = compile(candidate);\n                        if'],
      ['constraints', 'if (compiled.stream.schema_version !== \'0.1\' && !compiled.compiled.manifest.legacy_write_guard)\n                            fail'],
      ['daily', 'const maintenance = receipt.changed ? this.daily'],
      ['unlock', 'unlock();']
    ]);
    return inject(s, '    appendVerified(projectId, value) {', '    prepare(projectId, request, options)', [
      ['verify', 'const committed_revision = receipt.committed_revision']
    ]);
  },
  'sqlite-store.js'(s) {
    s = inject(s, '    reconstructStreamInDb(db, revision) {', '    persistStreamOnlyRevisionInDb(db, stream,', [
      ['parse', 'stream = JSON.parse(streamCanonical);']
    ]);
    s = inject(s, '    commit(params) {', '    commitUpgradeInSqlite(params)', [
      ['begin', "db.exec('BEGIN IMMEDIATE;');"],
      ['txnChecks', 'const currentRevision = this.requireCurrentRevisionInDb(db);'],
      ['stream', 'const { row: currentRow, stream: currentStream,'],
      ['candidate', 'const compiled = params.buildCandidate('],
      ['newStream', 'const deltaSlice = compiled.stream.events.slice('],
      ['parentMaps', 'this.persistCompiledRevisionInDb(db, compiled, currentRevision,'],
      ['commit', "db.exec('COMMIT;');"],
      ['close', 'committedTx = true;\n                return { revision: newRevision, changed: true']
    ]);
    return inject(s, '    persistCompiledRevisionInDb(db, compiled, parentRevision, options) {', '    verifyRevisionInDb(db, revision, precompiled)', [
      ['eventWrite', 'const deltaSlice = resolvedParent'],
      ['checkpoint', 'const fullEventsJson = '],
      ['derived', 'const manifestEncoded = '],
      ['discoveryParent', 'const read = this.discoveryReader(db);'],
      ['discoveryRetained', 'checkRetainedDiscovery(this.retainedDiscoveryRoots('],
      ['derived', 'derivedMap[name] = candidate;'],
      ['modules', 'const modulesMap = Object.create(null);'],
      ['history', 'const deltaHasReplaceReq = '],
      ['records', 'const recordsMap = Object.create(null);'],
      ['inherited', 'this.verifyInherited(db, inherited);'],
      ['publish', 'const derivedMapJson = canonical(derivedMap);']
    ]);
  },
  'discovery-storage.js'(s) {
    return inject(s, 'export function encodeDiscovery(index, put, previous) {', '    return save(root);', [
      ['discoveryEncode', 'const groups = Array.from(']
    ]);
  }
};

export function instrument({tagged = false} = {}) {
  // Use a tagged graph for interleaved plain and instrumented runs.
  const suffix = tagged ? '?m3-test-only' : '';
  const files = new Map(Object.entries(transforms).map(([name, apply]) =>
    [new URL('../dist/' + name, import.meta.url).href, apply]));
  return registerHooks({
    resolve(specifier, context, resolve) {
      const result = resolve(specifier, context);
      if (tagged && context.parentURL?.endsWith(suffix) && files.has(result.url))
        return {...result,url:result.url + suffix};
      return result;
    },
    load(url, context, load) {
      const loaded = load(url, context);
      if (!url.endsWith(suffix)) return loaded;
      const apply = files.get(url.slice(0, url.length - suffix.length));
      if (!apply) return loaded;
      const source = String(loaded.source).replaceAll('\r\n', '\n');
      return {...loaded, source: 'import {phase as __profilePhase} from ' +
        JSON.stringify(import.meta.url) + ';\n' + apply(source)};
    }
  });
}
