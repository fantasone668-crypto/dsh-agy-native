import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSwarmManager } from '../src/swarm.js';

async function setup(t, rootId, state) {
  const dir = await mkdtemp(join(tmpdir(), 'agy-swarm-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const swarmDir = join(dir, 'swarm');
  if (state) {
    const rootDir = join(swarmDir, rootId);
    await mkdir(rootDir, { recursive: true });
    await writeFile(join(rootDir, 'members.json'), typeof state === 'string' ? state : JSON.stringify({ rootId, ...state }), 'utf8');
  }
  const mounted = [];
  const warnings = [];
  const registered = new Map();
  const ctx = {
    agents: { get: () => undefined, list: () => [] },
    logger: { warn: (message) => warnings.push(String(message)) },
    tools: {
      register: (definition) => {
        registered.set(definition.name, definition);
        return () => registered.delete(definition.name);
      },
    },
  };
  const manager = createSwarmManager(
    ctx,
    {
      swarmDir,
      defineTool: (definition) => definition,
      createUserMessage: (fields) => ({ role: 'user', ...fields }),
      mount: (feature, specs, promptTextFor) => mounted.push({ feature, specs, promptTextFor }),
      unmount: () => {},
    },
    {
      setInterval: () => ({ unref() {} }),
      clearInterval: () => {},
    },
  );
  return { manager, mounted, warnings, dir };
}

const rootAgent = { id: 'root-1', session: { id: 'root-1', header: { origin: 'user' } } };

test('ready restores an enabled swarm and mounts its lazy tools once', async (t) => {
  const { manager, mounted } = await setup(t, 'root-1', {
    enabled: true,
    monitorEnabled: true,
    title: 'resume after reload',
    members: {},
    board: [],
  });
  assert.equal(mounted.length, 0, 'constructor stays lazy until ready resolves');
  const restored = await manager.ready;
  assert.deepEqual(restored, ['root-1']);
  assert.equal(mounted.length, 1);
  assert.equal(mounted[0].feature, 'swarm');
  assert.equal(mounted[0].specs.length, 4);
  assert.match(manager.promptTextFor({ agent: rootAgent }), /Native Swarm Coordinator/u);
  const status = await manager.toolSpecs.find((tool) => tool.name === 'swarm').execute({ action: 'status' }, { agent: rootAgent });
  assert.match(status, /resume after reload/u);
  assert.match(status, /ON/u);
  await manager.disposeAll();
});

test('ready keeps tools lazy for disabled or corrupt state and reports no rejection', async (t) => {
  const disabled = await setup(t, 'root-1', { enabled: false, members: {}, board: [] });
  assert.deepEqual(await disabled.manager.ready, []);
  assert.equal(disabled.mounted.length, 0);
  await disabled.manager.disposeAll();

  const corrupt = await setup(t, 'root-1', '{not valid json');
  assert.deepEqual(await corrupt.manager.ready, []);
  assert.equal(corrupt.mounted.length, 0);
  assert.ok(corrupt.warnings.some((line) => /could not read state/u.test(line)));
  await corrupt.manager.disposeAll();
});

test('ready skips a mismatched directory and never mounts after disposeAll', async (t) => {
  const mismatched = await setup(t, 'wrong-dir', { rootId: 'root-1', enabled: true, members: {}, board: [] });
  assert.deepEqual(await mismatched.manager.ready, []);
  assert.equal(mismatched.mounted.length, 0);
  assert.ok(mismatched.warnings.some((line) => /mismatched swarm state directory/u.test(line)));
  await mismatched.manager.disposeAll();

  const disposed = await setup(t, 'root-1', { enabled: true, monitorEnabled: true, members: {}, board: [] });
  await disposed.manager.disposeAll();
  await disposed.manager.ready;
  assert.equal(disposed.mounted.length, 0, 'teardown raced with recovery must not remount tools');
});
