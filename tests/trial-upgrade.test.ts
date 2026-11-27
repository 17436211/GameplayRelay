import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileDigest } from './batch2-helpers.ts';
import { runTrialUpgrade, trialSource } from './trial-upgrade-scenario.ts';

const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const audit = fileURLToPath(new URL('../scripts/audit-trial-upgrade.mjs', import.meta.url));

for (const oldVersion of ['v021', 'v022'] as const) {
  test(`trial gate: ${oldVersion} event parity, safe upgrade/rollback, and A → B → C on the same copy`, async t => {
    const origin = JSON.parse(readFileSync(new URL(`fixtures/${oldVersion}-cli/origin.json`, import.meta.url), 'utf8'));
    for (const [file, hash] of Object.entries(origin.sha256)) {
      assert.equal(createHash('sha256').update(readFileSync(new URL(`fixtures/${oldVersion}-cli/${file}`, import.meta.url))).digest('hex'), hash);
    }
    const { Store: FrozenStore } = await import(new URL(`fixtures/${oldVersion}-cli/store.js`, import.meta.url).href);
    const { Store: CompiledStore } = await import(new URL('../dist/store.js', import.meta.url).href);
    const root = mkdtempSync(join(tmpdir(), 'relay trial 中文 '));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const memory = join(root, '隔离 Memory'), workspace = join(root, '合成 项目');
    const old = new FrozenStore(memory);
    const compiled = new CompiledStore(memory);
    const processResult = (program: string, args: string[], failure: boolean) => {
      const result = spawnSync(process.execPath, [program, ...args], { encoding: 'utf8' });
      assert.equal(result.status, failure ? 1 : 0, result.stdout + result.stderr);
      return JSON.parse(result.stdout);
    };
    const report = runTrialUpgrade({
      oldVersion, root, workspace, memory,
      invoke(command, args, expectedError) {
        const result = processResult(cli, [command, ...args], !!expectedError);
        if (expectedError) assert.equal(result.error.code, expectedError);
        return result;
      },
      audit: (before, after, plan, shouldFail) => processResult(audit, [before, after, plan], !!shouldFail),
      snapshot: () => fileDigest(memory),
      afterSeed(project) {
        if (oldVersion === 'v022') old.configureUpgrade(project, {
          automatic: true, entry_confirmation: { ...old.cliEntry(), source_ref: trialSource },
          authorization: { action: 'configure_upgrade', project_id: project, user_text: trialSource.quote, source_ref: trialSource },
        });
      },
      interrupt(project, request) {
        compiled.beforeCommit = () => { throw new Error('TEST ONLY interrupted before publishing CURRENT'); };
        try { assert.throws(() => compiled.upgrade(project, request), /TEST ONLY interrupted/); }
        finally { compiled.beforeCommit = undefined; }
      },
      checkOld(project, revision, readable) {
        if (readable) { assert.equal(old.snapshot(project).revision, revision); return; }
        assert.throws(() => old.snapshot(project));
        assert.throws(() => old.append(project, { base_revision: revision, request_id: 'must-not-write',
          authorization: { action: 'write_memory', project_id: project, user_text: trialSource.quote, source_ref: trialSource },
          events: [{ type: 'record_state', id: 'legacy-invalid-after-upgrade', recorded_at: '2026-10-03T00:00:00Z', source_ref: trialSource,
            state: { id: 'legacy-after-upgrade', feature_id: 'observatory', module_id: 'layout', requirement_id: 'layout-drag',
              source_ref: trialSource, fact: 'TEST ONLY old client must reject', verification_status: 'unknown', observed_at: null } }],
        }));
      },
    });
    t.diagnostic(JSON.stringify(report));
  });
}
