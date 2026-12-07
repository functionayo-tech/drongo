import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GateRunner, git, resolveCommandInvocation, runManagedProcess, WorktreeManager } from './index.js';
test('literal arguments and streaming both channels, including an unterminated line', async () => {
  const text = 'a & b | c "quoted"',
    out: string[] = [],
    err: string[] = [];
  const r = await runManagedProcess({
    command: process.execPath,
    args: ['-e', 'console.log(process.argv[1]);process.stderr.write("tail")', text],
    onStdout: s => out.push(s),
    onStderr: s => err.push(s)
  });
  assert.equal(r.exitCode, 0);
  assert.deepEqual(out, [text]);
  assert.deepEqual(err, ['tail']);
  assert.equal(resolveCommandInvocation(process.execPath).shell, false);
});
test('npm shims resolve their JavaScript entry with shell disabled', {
  skip: process.platform !== 'win32'
}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'drongo-shim-'));
  t.after(() => rmSync(dir, {
    recursive: true,
    force: true
  }));
  const nodeDir = mkdtempSync(join(tmpdir(), 'drongo-node-'));
  t.after(() => rmSync(nodeDir, {
    recursive: true,
    force: true
  }));
  const mockNode = join(nodeDir, 'node.exe');
  writeFileSync(mockNode, '');
  writeFileSync(join(dir, 'entry.js'), '');
  for (const [file, script] of [['agent.cmd', '@"%dp0%\\node.exe" "%dp0%\\entry.js" %*'], ['agent.ps1', '& node "$basedir/entry.js" $args']]) {
    writeFileSync(join(dir, file), script);
    // Prefers system node.exe from PATH instead of process.execPath (critical when running inside Electron Drongo.exe).
    assert.deepEqual(resolveCommandInvocation(join(dir, file), ['x'], {
      PATH: nodeDir
    }), {
      command: mockNode,
      args: [join(dir, 'entry.js'), 'x'],
      shell: false
    });
    const fallback = resolveCommandInvocation(join(dir, file), ['x']);
    assert.equal(fallback.shell, false);
    assert.deepEqual(fallback.args, [join(dir, 'entry.js'), 'x']);
    assert.match(fallback.command, /node\.exe$/i);
  }
  // Prefers side-by-side node.exe in the shim directory before PATH.
  const localNode = join(dir, 'node.exe');
  writeFileSync(localNode, '');
  assert.equal(resolveCommandInvocation(join(dir, 'agent.ps1'), ['x'], {
    PATH: nodeDir
  }).command, localNode);
  writeFileSync(join(dir, 'agent.exe'), '');
  assert.equal(resolveCommandInvocation('agent', [], {
    PATH: dir
  }).command, join(dir, 'agent.exe'));
});
test('abort terminates the child and its long-running descendant', {
  timeout: 15000
}, async () => {
  const controller = new AbortController();
  let descendant = 0;
  const r = await runManagedProcess({
    command: process.execPath,
    args: ['-e', 'const c=require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});console.log(c.pid);setInterval(()=>{},1000)'],
    signal: controller.signal,
    onStdout: s => {
      descendant = Number(s);
      controller.abort();
    },
    timeoutMs: 8000
  });
  assert.equal(r.cancelled, true);
  assert.ok(descendant > 0);
  assert.throws(() => process.kill(descendant, 0), {
    code: 'ESRCH'
  });
});
test('timeout and pre-abort', async () => {
  const r = await runManagedProcess({
    command: process.execPath,
    args: ['-e', 'setInterval(()=>{},1000)'],
    timeoutMs: 80
  });
  assert.equal(r.timedOut, true);
  await assert.rejects(runManagedProcess({
    command: 'missing',
    signal: AbortSignal.abort()
  }), {
    name: 'AbortError'
  });
});
test('gate strips provider secrets and records failure and output', async t => {
  for (const k of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY']) {
    const old = process.env[k];
    process.env[k] = 'test-secret';
    t.after(() => {
      if (old === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = old;
      }
    });
  }
  const results = await new GateRunner().run(process.cwd(), [{
    id: 'env',
    command: process.execPath,
    args: ['-e', 'console.log(Object.keys(process.env).filter(k=>/^(OPENAI|ANTHROPIC|GEMINI)_API_KEY$/.test(k)).length)']
  }, {
    id: 'failed',
    command: process.execPath,
    args: ['-e', 'console.error("bad patch");process.exit(4)']
  }]);
  assert.equal(results[0].outputSnippet.trim(), '0');
  assert.equal(results[0].source, 'host_observed');
  assert.equal(results[1].exitCode, 4);
  assert.equal(results[1].passed, false);
  assert.match(results[1].outputSnippet, /bad patch/);
});
for (const repo of ['committed', 'unborn', 'plain']) {
  test('candidate and integration preserve caller checkout: ' + repo, async t => {
    const root = mkdtempSync(join(tmpdir(), 'drongo-tree-'));
    t.after(() => rmSync(root, {
      recursive: true,
      force: true
    }));
    if (repo !== 'plain') git(root, ['init', '-q']);
    writeFileSync(join(root, 'file'), 'base\n');
    writeFileSync(join(root, 'AGENTS.md'), 'native\n');
    if (repo === 'committed') {
      git(root, ['add', '.']);
      git(root, ['commit', '-qm', 'base']);
    }
    const trees = new WorktreeManager(root),
      w = trees.create('run-1');
    assert.equal(w.copy, repo !== 'committed');
    writeFileSync(join(w.path, 'AGENTS.md'), 'bad\n');
    assert.throws(() => trees.commit(w), /Protected/);
    writeFileSync(join(w.path, 'AGENTS.md'), 'native\n');
    writeFileSync(join(w.path, 'file'), 'next\n');
    const sha = trees.commit(w);
    assert.equal(trees.changes(w, sha)[0].path, 'file');
    assert.match(trees.diff(w, sha), /\+next/);
    await trees.inspect(w, sha, async cwd => {
      writeFileSync(join(cwd, 'file'), 'gate mutation');
    });
    assert.equal(readFileSync(join(w.path, 'file'), 'utf8'), 'next\n');
    assert.equal(trees.publish(w, sha), 'drongo/run-1');
    trees.merge(w, sha);
    assert.equal(git(repo === 'plain' ? w.path : root, ['show', 'drongo/integration:file']).trim(), 'next');
    assert.equal(readFileSync(join(root, 'file'), 'utf8'), 'base\n');
    assert.equal(readFileSync(join(root, 'AGENTS.md'), 'utf8'), 'native\n');
    trees.cleanup(w);
    assert.equal(existsSync(w.path), false);
  });
}
