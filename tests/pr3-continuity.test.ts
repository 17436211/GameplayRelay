import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixture } from './batch2-helpers.ts';
import { checkQuestionResume } from './question-resume-scenario.ts';

test('reviewed questions preserve provenance and only gate the requested action after resume', t => {
  const s = fixture(t);
  s.upgrade();
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  const output = (name: string) => join(s.dir, `${name}.json`);
  checkQuestionResume({
    invoke(command, ...args) {
      const result = spawnSync(process.execPath, [cli, command, '--store', s.store.root, '--project', s.id, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return JSON.parse(result.stdout);
    },
    input(name, data) {
      const filename = output(name);
      writeFileSync(filename, JSON.stringify(data), { flag: 'wx' });
      return filename;
    },
    output, query: s.query, authorization: s.auth('write_memory'), revision: s.store.snapshot(s.id).revision!, selectedTask: null,
  });
});
