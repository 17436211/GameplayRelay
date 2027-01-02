import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkQuestionResume } from './question-resume-scenario.ts';
import { runTrialUpgrade } from './trial-upgrade-scenario.ts';
import { checkFieldFeedback } from './field-feedback-scenario.ts';

const repository = fileURLToPath(new URL('../', import.meta.url));
const release = join(repository, 'release', 'gameplay-relay');
const version = JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8')).version;
const archive = join(repository, 'release', `GameplayRelay-${version}-win-x64.zip`);
const skipReason = process.platform !== 'win32'
  ? 'Windows x64 portable launcher integration requires Windows.'
  : !existsSync(release) && !existsSync(archive)
    ? `Portable release is absent; create GameplayRelay-${version}-win-x64.zip before running test:portable.`
    : false;

type Child = { status: number | null; stdout: string; stderr: string };
type Launcher = { name: string; invoke: (args: string[], cwd?: string) => Child };

/** Quote cmd.exe arguments as data. All integration paths are created by this test. */
function cmdQuote(value: string): string {
  assert.ok(!/["\r\n%]/u.test(value), 'This harness does not admit shell expansion or embedded quotes.');
  return `"${value}"`;
}

function snapshotFiles(directory: string): string {
  const walk = (current: string): unknown[] => readdirSync(current, { withFileTypes: true })
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
    .map(entry => {
      const target = join(current, entry.name);
      if (entry.isDirectory()) return [entry.name, walk(target)];
      const stat = statSync(target, { bigint: true });
      return [entry.name, stat.size.toString(), stat.mtimeNs.toString(), createHash('sha256').update(readFileSync(target)).digest('hex')];
    });
  return JSON.stringify(walk(directory));
}

function successJSON(child: Child): any {
  assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
  return JSON.parse(child.stdout.replace(/^\uFEFF/u, ''));
}

function executionPolicyBlocked(probe: Child): boolean {
  if (probe.status === null || probe.status === 0) return false;
  // PowerShell 5.1 can wrap even the help topic or exception name. Require
  // both the security error and a policy-specific hint in the same stream.
  return [probe.stderr, probe.stdout].some(stream => {
    const compact = stream.replace(/\s+/gu, '');
    return /PSSecurityException|FullyQualifiedErrorId:UnauthorizedAccess(?!\w)/iu.test(compact) &&
      /runningscriptsisdisabled|about_Execution_Policies|LinkID=135170(?!\d)|执行策略|禁止运行脚本/iu.test(compact);
  });
}

test('PowerShell probe distinguishes wrapped execution-policy refusals from launcher errors', () => {
  // TEST ONLY. Simulate GBK bytes decoded as UTF-8 and line wraps inside ASCII identifiers.
  const garbled = Buffer.from('d6d0cec4', 'hex').toString('utf8');
  const probe = (stderr: string, status = 1) => executionPolicyBlocked({ status, stdout: '', stderr });
  assert.equal(probe(garbled + ' relay.ps1 ' + garbled + ' about_Execution_Poli\r\n  cies\r\n' +
    '+ CategoryInfo : ' + garbled + ' PSSe\r\ncurityException'), true);
  assert.equal(probe(garbled + ' https://go.microsoft.com/fwlink/?LinkI\nD=135170\n' +
    '+ FullyQualifiedErrorId : Unautho\r\nrizedAccess'), true);
  assert.equal(probe('relay.ps1 禁止运行脚本\n+ CategoryInfo : SecurityError: (:) [], PSSecurityException'), true);
  assert.equal(probe('running scripts is disabled\n+ FullyQualifiedErrorId : UnauthorizedAccess'), true);
  assert.equal(probe('about_Execution_Policies\n+ FullyQualifiedErrorId : UnauthorizedAccess', 0), false);
  assert.equal(probe('relay.ps1: Access denied\n+ FullyQualifiedErrorId : UnauthorizedAccess'), false);
  assert.equal(probe('relay.ps1: about_Execution_Policies\n+ CategoryInfo : RuntimeException'), false);
  assert.equal(probe('relay.ps1: LinkID=135170\n+ CategoryInfo : UnauthorizedAccessException'), false);
  assert.equal(probe('about_Execution_Policies\n+ FullyQualifiedErrorId : UnauthorizedAccessException'), false);
  assert.equal(probe('relay.ps1: The portable Node runtime is missing.'), false);
});

test('Windows portable product survives relocation without installed Node, npm or Python', { skip: skipReason }, async t => {
  // Extract the actual deliverable only once; no mutation or cleanup of release artifacts.
  const temporary = mkdtempSync(join(tmpdir(), 'gameplay-relay-portable-'));
  t.after(() => {
    const absolute = resolve(temporary);
    const expectedParent = resolve(tmpdir());
    const rel = relative(expectedParent, absolute);
    assert.ok(!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
    assert.ok(basename(absolute).startsWith('gameplay-relay-portable-'));
    rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const product = join(temporary, '搬迁后 产品目录 空格');
  const runtime = join(product, 'runtime', 'node.exe');
  const cli = join(product, 'dist', 'cli.js');
  const commandLauncher = join(product, 'relay.cmd');
  const powerShellLauncher = join(product, 'relay.ps1');
  const verifier = join(product, 'scripts', 'verify-package.mjs');
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR ?? 'C:\\Windows';
  const system32 = join(systemRoot, 'System32');
  const cmd = join(system32, 'cmd.exe');
  const windowsPowerShell = join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const environment: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !['PATH', 'NODE_PATH', 'NODE_OPTIONS', 'GAMEPLAY_RELAY_HOME', 'GAMEPLAY_RELAY_NODE'].includes(key.toUpperCase())));
  environment.PATH = [system32, systemRoot, dirname(windowsPowerShell)].join(';');
  environment.GAMEPLAY_RELAY_NODE = join(temporary, '故意不存在的 外部 Node', 'node.exe');
  environment.npm_config_offline = 'true';
  const neutralDirectory = join(temporary, '中立 调用目录');
  mkdirSync(neutralDirectory);
  const execute = (program: string, args: string[], cwd = neutralDirectory, windowsVerbatimArguments = false, windowsHide = true): Child => {
    const result = spawnSync(program, args, { cwd, env: environment, encoding: 'utf8', windowsHide, windowsVerbatimArguments, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
    assert.equal(result.error, undefined, `${program}: ${result.error?.message}`);
    assert.equal(result.signal, null, `${program} was interrupted`);
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  assert.ok(existsSync(archive), 'The final portable ZIP is missing even though the release directory exists.');
  const tar = join(system32, 'tar.exe');
  assert.ok(existsSync(tar), 'Native Windows tar.exe is required to validate the delivered ZIP.');
  const listing = execute(tar, ['-t', '-f', archive]);
  assert.equal(listing.status, 0, `${listing.stdout}\n${listing.stderr}`);
  const entries = listing.stdout.trim().split(/\r?\n/u).map(entry => entry.replace(/\\/gu, '/'));
  assert.ok(entries.length > 0);
  for (const entry of entries) {
    assert.ok(entry === 'gameplay-relay' || entry.startsWith('gameplay-relay/'), `Unexpected ZIP root layout: ${entry}`);
    assert.ok(!entry.split('/').includes('..') && !entry.includes(':'), `Unsafe ZIP member: ${entry}`);
  }
  const extracted = execute(tar, ['-x', '-f', archive, '-C', temporary]);
  assert.equal(extracted.status, 0, `${extracted.stdout}\n${extracted.stderr}`);
  const extractedRoot = join(temporary, 'gameplay-relay');
  assert.ok(existsSync(extractedRoot), 'ZIP does not contain the expected gameplay-relay root.');
  renameSync(extractedRoot, product);
  for (const target of [runtime, cli, commandLauncher, powerShellLauncher, verifier]) assert.ok(existsSync(target), `Missing portable component: ${target}`);
  const launchers: Launcher[] = [
    { name: 'bundled-node', invoke: (args, cwd) => execute(runtime, [cli, ...args], cwd) },
    {
      name: 'cmd',
      invoke: (args, cwd) => {
        // /s strips one enclosing pair, leaving the quoted script path and each argument intact.
        const command = `"${[commandLauncher, ...args].map(cmdQuote).join(' ')}"`;
        return execute(cmd, ['/d', '/s', '/c', command], cwd, true);
      },
    },
    { name: 'powershell-5.1', invoke: (args, cwd) => execute(windowsPowerShell, ['-NoProfile', '-NonInteractive', '-File', powerShellLauncher, ...args], cwd) },
  ];

  await t.test('isolated PATH cannot discover globally installed developer runtimes', () => {
    for (const command of ['node', 'npm', 'python', 'python3']) {
      const result = execute(join(system32, 'where.exe'), [command]);
      assert.equal(result.status, 1, `${command} unexpectedly visible on stripped PATH: ${result.stdout}`);
    }
    assert.equal(existsSync(environment.GAMEPLAY_RELAY_NODE!), false);
    const host = execute(windowsPowerShell, ['-NoProfile', '-NonInteractive', '-Command', '$PSVersionTable.PSVersion.ToString()']);
    assert.equal(host.status, 0, host.stderr);
    assert.match(host.stdout, /^5\.1\./u, 'Exercise native Windows PowerShell 5.1, not pwsh.');
  });

  for (const launcher of launchers) {
    const powerShellProbe = launcher.name === 'powershell-5.1' ? launcher.invoke(['--version']) : undefined;
    const policyBlocked = powerShellProbe && executionPolicyBlocked(powerShellProbe);
    const launcherSkip = policyBlocked
      ? 'Windows PowerShell 5.1 blocked relay.ps1 under the existing execution policy; script behavior is unverified, and no policy change or bypass was attempted.'
      : false;
    await t.test(`${launcher.name}: help/version and errors preserve stdout and exit status`, { skip: launcherSkip }, () => {
      const version = successJSON(powerShellProbe ?? launcher.invoke(['--version']));
      assert.equal(version.version, JSON.parse(readFileSync(join(repository, 'package.json'), 'utf8')).version);
      assert.ok(Number(String(version.node).replace(/^v/u, '').split('.')[0]) >= 24);
      const help = launcher.invoke(['--help']);
      assert.equal(help.status, 0, help.stderr);
      assert.match(help.stdout, /GameplayRelay/u);
      assert.match(help.stdout, /build/u);
      const error = launcher.invoke(['unknown-portable-command']);
      assert.equal(error.status, 1, `${launcher.name} must propagate CLI exit code 1`);
      assert.equal(JSON.parse(error.stdout.replace(/^\uFEFF/u, '')).error.code, 'invalid_command');
    });

    if (launcher.name !== 'powershell-5.1') {
      await t.test(`${launcher.name}: Windows PowerShell 5.1 code page 936 captures UTF-8 JSON and restores encoding`, () => {
        // TEST ONLY. Use the packaged instructions verbatim. Invoke the
        // native program directly, so a blocked .ps1 does not skip this case.
        const core = readFileSync(join(product, 'SKILL.md'), 'utf8').replaceAll('\r\n', '\n');
        const reference = readFileSync(join(product, 'references', 'cli.md'), 'utf8').replaceAll('\r\n', '\n');
        const capture = core.match(/```powershell\n([\s\S]*?)\n```/u)?.[1];
        assert.ok(capture && reference.includes(capture), 'Expected matching PowerShell capture examples.');
        const root = join(temporary, `${launcher.name} 编码场景`);
        const memory = join(root, '独立记忆');
        const workspace = join(root, '测试 工作区');
        mkdirSync(workspace, { recursive: true });
        const write = join(product, 'examples', 'synthetic-write.json');
        const query = join(product, 'examples', 'query-layout.json');
        const project = JSON.parse(readFileSync(write, 'utf8')).stream.project_id;
        const original = JSON.parse(readFileSync(query, 'utf8')).raw_task;
        assert.match(original, /\p{Script=Han}/u);
        const common = ['--store', memory, '--project', project];
        successJSON(launcher.invoke(['register', ...common, '--workspace', workspace]));
        successJSON(launcher.invoke(['write', ...common, '--input', write]));
        const before = snapshotFiles(memory);
        const ps = (s: string) => "'" + s.replaceAll("'", "''") + "'";
        const bundled = launcher.name === 'bundled-node';
        const argv = (...args: string[]) => '@(' + [...(bundled ? [cli] : []), ...args].map(ps).join(', ') + ')';
        const probe = `
$ErrorActionPreference = 'Stop'
$program = ${ps(bundled ? runtime : commandLauncher)}
$initial = [Console]::OutputEncoding
try {
    [Console]::OutputEncoding = [Text.Encoding]::GetEncoding(936)
    if ([Console]::OutputEncoding.CodePage -ne 936) { throw 'Expected CP936' }
    $argv = ${argv('build', ...common, '--query', query)}
    ${capture}
    if ($code -ne 0 -or $result.context.task_constraints -cne ${ps(original)}) { throw 'Unexpected Chinese JSON' }
    if ([Console]::OutputEncoding.CodePage -ne 936) { throw 'Success path lost CP936' }
    $argv = ${argv('unknown-portable-command')}
    ${capture}
    if ($code -ne 1 -or $result.error.code -cne 'invalid_command') { throw 'Unexpected error JSON' }
    if ([Console]::OutputEncoding.CodePage -ne 936) { throw 'Error path lost CP936' }
    $argv = ${argv('--help')}
    $parseFailed = $false
    try {
        ${capture}
    } catch { $parseFailed = $true }
    if (!$parseFailed -or $code -ne 0 -or [Console]::OutputEncoding.CodePage -ne 936) { throw 'Parse failure lost CP936' }
    'TEST_ONLY_936_OK'
} finally {
    [Console]::OutputEncoding = $initial
}`;
        // Windows PowerShell 5.1 uses the console for OutputEncoding even
        // when stdout is piped. Allow a console, preserving argument quoting.
        const result = execute(windowsPowerShell, ['-NoProfile', '-NonInteractive', '-Command', probe], neutralDirectory, false, false);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.equal(result.stdout.trim(), 'TEST_ONLY_936_OK');
        assert.equal(snapshotFiles(memory), before);
      });
    }

    await t.test(`${launcher.name}: Chinese/space paths, Unicode JSON and readonly round trip`, { skip: launcherSkip }, () => {
      const base = join(temporary, `${launcher.name} 独立场景`);
      const workspace = join(base, '开发 项目');
      const nested = join(workspace, 'Source 中文 子目录');
      const memory = join(base, 'Memory 记忆');
      const inputs = join(base, '输入 文件');
      mkdirSync(nested, { recursive: true });
      mkdirSync(inputs);
      const writeInput = join(inputs, '合成 写入请求.json');
      const queryInput = join(inputs, '采样器 查询.json');
      const historyInput = join(inputs, '历史 请求.json');
      for (const [from, to] of [
        ['synthetic-write.json', writeInput], ['query-layout.json', queryInput], ['synthetic-history.json', historyInput],
      ]) cpSync(join(product, 'examples', from), to);
      const rawQuery = JSON.parse(readFileSync(queryInput, 'utf8'));
      const writeRequest = JSON.parse(readFileSync(writeInput, 'utf8'));
      const projectId = writeRequest.stream.project_id;
      const registered = successJSON(launcher.invoke(['--store', memory, 'register', '--project', projectId, '--workspace', workspace]));
      assert.equal(registered.id, projectId);
      assert.equal(resolve(registered.workspace), resolve(workspace), 'Paths containing spaces must stay a single argument.');
      const written = successJSON(launcher.invoke(['write', '--store', memory, '--project', projectId, '--input', writeInput]));
      assert.equal(written.changed, true);
      assert.match(written.revision, /^[a-f0-9]{64}$/u);
      const before = snapshotFiles(memory);

      // No --project: the launcher must preserve caller cwd for automatic project binding.
      const result = successJSON(launcher.invoke(['build', '--store', memory, '--query', relative(nested, queryInput)], nested));
      assert.equal(result.context.scope.project_id, projectId);
      assert.equal(result.context.status, 'ready');
      assert.equal(result.context.task_constraints, rawQuery.raw_task, 'Native launchers must preserve Unicode JSON output.');
      assert.equal(result.context.current_requirements.length, 1);
      const canonicalNested = realpathSync.native(nested);
      const sameWorkspace = successJSON(launcher.invoke(['build', '--store', memory, '--workspace', canonicalNested, '--query', queryInput]));
      assert.equal(sameWorkspace.context.scope.project_id, projectId, 'Long and short paths must resolve to the same project.');
      if (canonicalNested.toLowerCase() !== nested.toLowerCase()) {
        const duplicate = launcher.invoke(['register', '--store', memory, '--project', 'duplicate-binding', '--workspace', realpathSync.native(workspace)]);
        assert.equal(duplicate.status, 1);
        assert.equal(JSON.parse(duplicate.stdout).error.code, 'PROJECT_ALREADY_BOUND');
        const overlap = launcher.invoke(['register', '--store', join(nested, 'uncreated-memory'), '--project', 'overlap', '--workspace', realpathSync.native(workspace)]);
        assert.equal(overlap.status, 1);
        assert.equal(JSON.parse(overlap.stdout).error.code, 'STORE_OVERLAPS_WORKSPACE');
      }
      assert.equal(result.trace.budget.used_bytes, Buffer.byteLength(JSON.stringify(result.context), 'utf8'));
      if (result.trace.logical_reads) {
        assert.ok(result.trace.reads.some((target: string) => target.endsWith(`${sep}memory.db`)));
        assert.equal(result.trace.logical_reads.filter((target: string) => target.startsWith('module:')).length, 1);
        assert.ok(result.trace.reads.every((target: string) => !target.includes(`${sep}revisions${sep}`)));
      } else {
        assert.equal(result.trace.reads.filter((target: string) => target.includes(`${sep}modules${sep}`)).length, 1);
      }
      assert.ok(result.trace.reads.every((target: string) => existsSync(target)));
      assert.ok(result.trace.reads.every((target: string) => !target.includes(`${sep}history${sep}`) && !target.endsWith('events.json')));
      assert.equal(snapshotFiles(memory), before, 'build must not create caches or change Memory files.');
      const onlyContext = successJSON(launcher.invoke(['build', '--store', memory, '--project', projectId, '--query', queryInput, '--context-only']));
      assert.equal(onlyContext.task_constraints, rawQuery.raw_task);
      assert.equal(Object.hasOwn(onlyContext, 'trace'), false);

      const history = successJSON(launcher.invoke(['get-history', '--store', memory, '--project', projectId, '--input', historyInput]));
      const requested = JSON.parse(readFileSync(historyInput, 'utf8')).ids;
      assert.deepEqual(history.records.map((record: any) => record.id), requested);
      assert.ok(history.records.every((record: any) => record.versions.length > 0));
      assert.equal(snapshotFiles(memory), before, 'history retrieval must remain readonly.');
      const listed = successJSON(launcher.invoke(['list', '--store', memory]));
      assert.equal(listed.projects.length, 1);
      assert.equal(resolve(listed.projects[0].workspace), resolve(workspace));

      // Exercise the v0.4 workflow through the extracted launchers, not the source CLI.
      const projectArgs = ['--store', memory, '--project', projectId];
      const invoke = (command: string, ...args: string[]) => successJSON(launcher.invoke([command, ...projectArgs, ...args]));
      const input = (name: string, value: unknown) => {
        const filename = join(inputs, `${name}.json`);
        writeFileSync(filename, JSON.stringify(value), { encoding: 'utf8', flag: 'wx' });
        return filename;
      };
      const plan = invoke('upgrade-plan');
      assert.equal(plan.base_revision, written.revision);
      assert.equal(plan.required_entry.cli_version, version);
      assert.equal(realpathSync.native(plan.required_entry.cli_path), realpathSync.native(cli));
      const bundledPlan = successJSON(launchers[0].invoke(['upgrade-plan', ...projectArgs]));
      assert.equal(plan.plan_id, bundledPlan.plan_id, 'Launchers for the same CLI must produce the same migration plan.');
      assert.equal(snapshotFiles(memory), before);
      const authorization = writeRequest.authorization;
      const upgraded = invoke('upgrade', '--input', input('升级 请求', {
        base_revision: plan.base_revision, plan_id: plan.plan_id,
        authorization: { ...authorization, action: 'upgrade_memory' },
        entry_confirmation: { ...plan.required_entry, cli_path: cli, source_ref: authorization.source_ref },
      }));
      assert.equal(upgraded.revision, plan.target_revision);
      assert.ok(upgraded.backup_id);
      const sqliteBuild = invoke('build', '--query', queryInput);
      assert.equal(sqliteBuild.context.current_requirements[0].id, result.context.current_requirements[0].id);
      assert.ok(sqliteBuild.trace.reads.some((target: string) => target.endsWith(`${sep}memory.db`)));
      assert.ok(sqliteBuild.trace.reads.every((target: string) => existsSync(target) && !target.includes(`${sep}revisions${sep}`)));
      assert.equal(sqliteBuild.trace.logical_reads.filter((target: string) => target.startsWith('module:')).length, 1);
      assert.equal(sqliteBuild.trace.budget.used_bytes, Buffer.byteLength(JSON.stringify(sqliteBuild.context), 'utf8'));

      const source_ref = authorization.source_ref;
      const common = { scopes: [], requirement_refs: [], source_ref, code_refs: [] };
      const knowledge = {
        ...common, id: 'portable-router', summary: '第三关采样配置切换可复用共享输入路由',
        kind: 'capability', body: '使用 InputRouter 统一消费输入。',
        applies_when: ['本地采样器'], not_for: ['多人同步'], aliases: [],
        evidence: { kind: 'user_confirmed', source_ref, observed_at: null },
      };
      const decision = {
        ...common, id: 'portable-decision', summary: '由共享路由统一消费输入',
        status: 'accepted', rationale: '避免视图重复消费。', alternatives: [],
      };
      const task = {
        ...common, id: 'portable-task', summary: '接续采样器工作', status: 'active',
        goal: '核对共享输入路由', last_completed: ['已确认复用入口'], in_progress: '等待检查',
        next_action: '检查 InputRouter 消费标志', preconditions: [],
        record_refs: [{ id: knowledge.id, version: 1 }, { id: decision.id, version: 1 }],
        capture: Object.fromEntries(['requirements', 'states', 'decisions', 'questions', 'knowledge', 'pointers'].map(key =>
          [key, { status: ['decisions', 'knowledge'].includes(key) ? 'changed' : 'unchanged', reason: 'TEST ONLY' }])),
      };
      const changes = [
        { type: 'put_knowledge', expected_version: null, knowledge, source_ref },
        { type: 'put_scoped_decision', expected_version: null, decision, source_ref },
        { type: 'put_task', expected_version: null, task, source_ref },
        { type: 'select_task', task_id: task.id, expected_task_id: null, source_ref },
      ];
      const preparedFile = join(inputs, '生成的 追加请求.json');
      const upgradedSnapshot = snapshotFiles(memory);
      const prepared = invoke('prepare', '--input', input('交接 输入', {
        request_id: 'portable-continuation', base_revision: upgraded.revision, authorization, changes,
      }), '--out', preparedFile);
      assert.equal(prepared.events, changes.length);
      assert.equal(prepared.memory_written, false);
      assert.equal(snapshotFiles(memory), upgradedSnapshot);
      const appended = invoke('append', '--input', preparedFile);
      assert.equal(appended.changed, true);
      const afterAppend = snapshotFiles(memory);
      const found = invoke('discover', '--input', input('自然 说法', { query: '观测站第 3 关页面换样式', kinds: ['knowledge'] }));
      assert.ok(found.items.slice(0, 5).some((row: { id: string }) => row.id === knowledge.id));
      const detail = invoke('records', '--input', input('定点 正文', { ids: [knowledge.id] }));
      assert.equal(detail.items[0].data.body, knowledge.body);
      const resumed = invoke('resume');
      assert.equal(resumed.status, 'ready');
      assert.equal(resumed.revision, appended.revision);
      assert.equal(resumed.task.id, task.id);
      assert.equal(resumed.task.data.next_action, task.next_action);
      assert.ok(resumed.required_records.some((row: any) => row.id === decision.id && row.data.rationale === decision.rationale));
      assert.ok(resumed.required_records.some((row: any) => row.id === knowledge.id && row.data.body === knowledge.body));
      assert.ok(Buffer.byteLength(JSON.stringify(resumed), 'utf8') <= 20_000);
      assert.equal(snapshotFiles(memory), afterAppend, 'discover, records and resume must be readonly.');
      checkQuestionResume({
        invoke, input, output: name => join(inputs, `${name}.json`), query: rawQuery,
        authorization, revision: appended.revision, selectedTask: task.id,
      });
      // The relocated runtime also reads and reviews a selected session without a network or SDK.
      const session_id = 'portable-review-fixture', file = join(inputs, `${session_id}.jsonl`);
      const quote = '确认：便携回顾：保留实际原话作为补录证据';
      writeFileSync(file, JSON.stringify({
        type: 'user', uuid: 'portable-user', sessionId: session_id, cwd: workspace,
        message: { role: 'user', content: quote },
      }) + '\r\n', { flag: 'wx' });
      const selectedSource = { file, session_id };
      const unchanged = snapshotFiles(memory);
      const review = invoke('session-review', '--input', input('会话回顾 输入', selectedSource));
      const candidate = review.candidates[0];
      assert.equal(candidate.status, 'missing');
      assert.equal(candidate.source_ref.quote, quote);
      const out = join(inputs, '回顾补录 输出.json');
      invoke('session-review-prepare', '--input', input('确认补录 输入', {
        source: selectedSource, review_id: review.review_id, candidate_id: candidate.id,
        request_id: 'portable-review', authorization,
      }), '--out', out);
      assert.equal(snapshotFiles(memory), unchanged);
      assert.equal(invoke('append', '--input', out).changed, true);
      assert.equal(invoke('append', '--input', out).changed, false);
      assert.ok(invoke('resume').required_records.some((r: { id: string }) => r.id === candidate.record_id));
    });
  }

  for (const oldVersion of ['v021', 'v022'] as const) {
    await t.test(`CMD and bundled audit: ${oldVersion} upgrades into a fresh A → B → C handoff`, () => {
      const root = join(temporary, `${oldVersion} 试用验收`);
      mkdirSync(root);
      const memory = join(root, '隔离 Memory');
      const auditScript = join(product, 'scripts', 'audit-trial-upgrade.mjs');
      assert.ok(existsSync(join(product, 'docs', 'trial-runbook.md')));
      const report = runTrialUpgrade({
        oldVersion, root, memory, workspace: join(root, '合成 工作区'),
        snapshot: () => snapshotFiles(memory),
        invoke(command, args, expectedError) {
          const child = launchers[1].invoke([command, ...args]);
          if (!expectedError) return successJSON(child);
          assert.equal(child.status, 1, child.stdout + child.stderr);
          const result = JSON.parse(child.stdout.replace(/^\uFEFF/u, ''));
          assert.equal(result.error.code, expectedError);
          return result;
        },
        audit(before, after, plan, shouldFail) {
          const child = execute(runtime, [auditScript, before, after, plan]);
          assert.equal(child.status, shouldFail ? 1 : 0, child.stdout + child.stderr);
          return JSON.parse(child.stdout);
        },
      });
      t.diagnostic(JSON.stringify(report));
      if(oldVersion==='v022') {
        const projectArgs=['--store',memory,'--project','synthetic-orbit'];
        checkFieldFeedback({
          root,workspace:join(root,'合成 工作区'),revision:report.sessionB,selectedTask:'trial-drag-task',
          authorization:{action:'write_memory',project_id:'synthetic-orbit',user_text:'TEST ONLY packaged field acceptance',source_ref:{uri:'fixture:packaged-fields',anchor:'synthetic',quote:'TEST ONLY packaged field acceptance'}},
          invoke:(command,...args)=>successJSON(launchers[1].invoke([command,...projectArgs,...args])),
          input:(name,value)=>{const file=join(root,name+'.json');writeFileSync(file,JSON.stringify(value),{flag:'wx'});return file;},
        });
      }
    });
  }

  await t.test('relocated Skill resolves reference documents and the program from its own package root', () => {
    const skill = join(product, 'SKILL.md');
    assert.ok(existsSync(skill), 'Portable Skill must be directly discoverable at package root.');
    const contents = readFileSync(skill, 'utf8');
    const links = [...contents.matchAll(/\[[^\]]+\]\(([^)]+)\)/gu)].map(match => match[1]).filter(target => !/^[a-z]+:/iu.test(target) && !target.startsWith('#'));
    assert.ok(links.length > 0, 'Skill must link to its local CLI reference.');
    for (const link of links) {
      const target = resolve(dirname(skill), link.split('#')[0]);
      const local = relative(product, target);
      assert.ok(!isAbsolute(local) && local !== '..' && !local.startsWith(`..${sep}`), `Skill reference escapes portable package: ${link}`);
      assert.ok(existsSync(target), `Broken relocated Skill reference: ${link}`);
    }
    for (const entry of ['runtime/node.exe', 'dist/cli.js', 'relay.cmd', 'relay.ps1']) assert.ok(existsSync(resolve(dirname(skill), entry)), `Skill-local program component is absent: ${entry}`);
    assert.equal(successJSON(execute(resolve(dirname(skill), 'runtime', 'node.exe'), [resolve(dirname(skill), 'dist', 'cli.js'), '--version'])).version, version);
  });

  await t.test('bundled integrity verification succeeds after relocation and detects local tampering', () => {
    const valid = execute(runtime, [verifier]);
    assert.equal(valid.status, 0, `${valid.stdout}\n${valid.stderr}`);
    const original = readFileSync(cli);
    try {
      writeFileSync(cli, Buffer.concat([original, Buffer.from('\n// isolated portable integrity test\n', 'utf8')]));
      const tampered = execute(runtime, [verifier]);
      assert.notEqual(tampered.status, 0, 'Integrity verifier accepted modified packaged CLI.');
    } finally { writeFileSync(cli, original); }
    const restored = execute(runtime, [verifier]);
    assert.equal(restored.status, 0, `${restored.stdout}\n${restored.stderr}`);
  });
});

