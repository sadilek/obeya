import { expect, setSystemTime, test } from 'bun:test';
import type { HarnessHost, HarnessModel } from '../core/agents';
import { type HostHarness, type ClaudeListed, Harnesses } from './harnesses';
import { heard, until } from './testing';

test('a group without a harness of its own runs on Claude Code, unless only Codex is ready; Codex counts once a look says so', async () => {
  let claude: { version: string; loggedIn: boolean } | null = { version: '2.1.300', loggedIn: true };
  const h = new Harnesses({ cwd: '/tmp', claude: async () => claude, codex: async () => ({ version: '0.159.2', loggedIn: true }), codexModels: async () => [] });
  expect([h.ready('claude'), h.ready('codex'), h.preferred()]).toEqual([true, false, 'claude']);
  let changes = 0;
  h.onChange(() => changes++);
  await h.refresh();
  expect([h.ready('claude'), h.ready('codex'), h.preferred()]).toEqual([true, true, 'claude']);
  claude = null;
  await h.refresh();
  expect(h.preferred()).toBe('codex');
  // the same look again changes nothing
  await h.refresh();
  expect(changes).toBe(2);
});

test("the configuration's harnesses: Claude Code's aliases, Codex's models without a default of their own, none while Codex is not ready", async () => {
  let asked = 0;
  const h = new Harnesses({
    cwd: '/tmp',
    codexModels: async () => (asked++, [{ id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', isDefault: true, efforts: ['low', 'high'] }, { id: 'gpt-6-luna', name: 'GPT-6-Luna' }]),
  });
  h.set({ codex: null });
  const before = await h.view();
  expect(before[1]).toEqual({ id: 'codex', ready: false, models: [] });
  expect(before[0]!.models.map((m) => m.id)).toEqual(['fable', 'opus', 'sonnet', 'haiku']);
  h.set({ codex: { version: '0.159.2', loggedIn: true } });
  const [, codex] = await h.view();
  expect(codex).toEqual({
    id: 'codex',
    ready: true,
    version: '0.159.2',
    models: [
      { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', isDefault: true, efforts: ['low', 'high'] },
      { id: 'gpt-6-luna', name: 'GPT-6-Luna' },
    ],
  });
  // asked once for a while
  await h.view();
  expect(asked).toBe(1);
});

test('the menus wait for no harness: one still asked for its models is loading, with the others there to choose from', async () => {
  let look = (_: { version: string; loggedIn: boolean } | null) => {};
  let list = (_: HarnessModel[]) => {};
  let asked = 0;
  const h = new Harnesses({
    cwd: '/tmp',
    claude: async () => ({ version: '2.1.338', loggedIn: true }),
    codex: () => new Promise((done) => (look = done)),
    codexModels: () => (asked++, new Promise((done) => (list = done))),
    gemini: async () => ({ version: '1.5.14', loggedIn: true }),
    geminiModels: async () => [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
    opencode: async () => null,
  });
  // Codex has not even been looked at
  const looked = h.refresh();
  const before = await h.now();
  expect([before[0]!.ready, before[0]!.loading, before[0]!.models.length]).toEqual([true, undefined, 4]);
  expect(before[1]).toEqual({ id: 'codex', ready: false, models: [], loading: true, pending: true });
  look({ version: '0.167.0', loggedIn: true });
  await looked;
  await heard();
  const [, codex, gemini] = await h.now();
  expect(codex).toEqual({ id: 'codex', ready: true, version: '0.167.0', models: [], loading: true, pending: true });
  expect(gemini).toEqual({ id: 'gemini', ready: true, version: '1.5.14', models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] });
  list([{ id: 'gpt-6.1-sol' }]);
  await heard();
  expect((await h.now())[1]).toEqual({ id: 'codex', ready: true, version: '0.167.0', models: [{ id: 'gpt-6.1-sol' }] });
  // ten minutes on, the models heard stay there while they are asked again
  setSystemTime(new Date(Date.now() + 11 * 60_000));
  try {
    h.set({ codex: { version: '0.167.0', loggedIn: true } });
    const again = (await h.now())[1]!;
    expect([again.models, again.loading, again.pending, asked]).toEqual([[{ id: 'gpt-6.1-sol' }], undefined, true, 2]);
    list([{ id: 'gpt-6.2-sol' }]);
    await heard();
    expect((await h.now())[1]!.models).toEqual([{ id: 'gpt-6.2-sol' }]);
  } finally {
    setSystemTime();
  }
});

test('a harness that did not list its models says so, and is asked again a while later', async () => {
  let asked = 0;
  const h = new Harnesses({
    cwd: '/tmp',
    codexModels: async () => {
      if (!asked++) throw new Error('no network');
      return [{ id: 'gpt-6.1-sol' }];
    },
  });
  h.set({ codex: { version: '0.167.0', loggedIn: true } });
  await heard();
  // a page that asks while it waits does not start the next try
  for (let i = 0; i < 2; i++) expect((await h.now())[1]).toEqual({ id: 'codex', ready: true, version: '0.167.0', models: [], failed: true });
  expect(asked).toBe(1);
  setSystemTime(new Date(Date.now() + 25_000));
  try {
    expect((await h.now())[1]!.loading).toBe(true);
    await heard();
    expect((await h.now())[1]!.models).toEqual([{ id: 'gpt-6.1-sol' }]);
  } finally {
    setSystemTime();
  }
});

test("OpenCode's models on a host are loading until the host has listed them", async () => {
  let list = (_: HarnessModel[]) => {};
  const box: HostHarness = { name: 'box', harness: 'opencode', reachable: () => true, look: async () => ({ version: '1.2.0', sandboxed: true }), catalog: () => new Promise((done) => (list = done)) };
  const h = new Harnesses({ cwd: '/tmp', opencodeModels: async () => [{ id: 'zen/free' }], sandbox: async () => true, hosts: () => [box] });
  h.set({ opencode: { version: '1.2.0', loggedIn: true } });
  await h.now();
  await heard();
  const opencode = (await h.now())[3]!;
  expect([opencode.models, opencode.loading, opencode.pending, opencode.hosts]).toEqual([[{ id: 'zen/free' }], undefined, true, [{ name: 'box', version: '1.2.0', sandboxed: true, loading: true }]]);
  list([{ id: 'ollama/qwen', provider: { id: 'ollama', name: 'Ollama', local: 'localhost:11434', host: 'box' } }]);
  await heard();
  const after = (await h.now())[3]!;
  expect([after.models.map((m) => m.id), after.pending, after.hosts]).toEqual([['zen/free', 'ollama/qwen'], undefined, [{ name: 'box', version: '1.2.0', sandboxed: true }]]);
});

test("Claude Code's aliases go with the model each stands for, asked in the background and again once Claude Code changed", async () => {
  let asked = 0;
  let opus = 'claude-opus-5-5';
  const h = new Harnesses({
    cwd: '/tmp',
    claudeModels: async () => (asked++, [{ value: 'opus', resolvedModel: opus }, { value: 'haiku', resolvedModel: 'claude-haiku-4-5-20251001' }]),
  });
  h.set({ claude: { version: '2.1.300', loggedIn: true }, codex: null });
  // the menus do not wait for Claude Code: the first answer comes with a later look
  await until(async () => (await h.view())[0]!.models[1]!.resolved);
  const [claude] = await h.view();
  expect(claude!.models).toEqual([{ id: 'fable' }, { id: 'opus', resolved: 'claude-opus-5-5' }, { id: 'sonnet' }, { id: 'haiku', resolved: 'claude-haiku-4-5-20251001' }]);
  await h.view();
  expect(asked).toBe(1);
  opus = 'claude-opus-5-6';
  h.set({ claude: { version: '2.1.301', loggedIn: true } });
  await until(async () => (await h.view())[0]!.models[1]!.resolved !== 'claude-opus-5-5');
  expect((await h.view())[0]!.models[1]).toEqual({ id: 'opus', resolved: 'claude-opus-5-6' });
  expect(asked).toBe(2);
});

test("an agent on an alias is given the newer model of its family that Claude Code lists by its id, else the alias", async () => {
  const h = new Harnesses({
    cwd: '/tmp',
    claudeModels: async () => [
      { value: 'opus', resolvedModel: 'claude-opus-5-5' },
      { value: 'claude-fable-5-2', resolvedModel: 'claude-fable-5-2' },
      { value: 'fable', resolvedModel: 'claude-fable-5-1' },
      { value: 'claude-sonnet-5-5' },
      // by number, not as text
      { value: 'haiku', resolvedModel: 'claude-haiku-9-5' },
      { value: 'claude-haiku-10' },
    ],
  });
  // before Claude Code has said, every alias goes as it is
  expect(h.claudeModel('fable')).toBe('fable');
  h.set({ claude: { version: '2.1.318', loggedIn: true }, codex: null });
  await until(() => h.claudeModel('fable') !== 'fable');
  expect([h.claudeModel('fable'), h.claudeModel('opus'), h.claudeModel('sonnet'), h.claudeModel('haiku'), h.claudeModel('default')]).toEqual([
    'claude-fable-5-2',
    'opus',
    // listed by its id only, under no alias
    'claude-sonnet-5-5',
    'claude-haiku-10',
    'default',
  ]);
  expect((await h.view())[0]!.models[0]).toEqual({ id: 'fable', resolved: 'claude-fable-5-2' });
});

test('an agent on an alias is given a minor version of two digits over one of a single digit, whichever of them the alias names', async () => {
  const given = async (listed: { value: string; resolvedModel?: string }[]) => {
    const h = new Harnesses({ cwd: '/tmp', claudeModels: async () => listed });
    h.set({ claude: { version: '2.1.340', loggedIn: true }, codex: null });
    await until(async () => (await h.view())[0]!.models[1]!.resolved);
    return [h.claudeModel('opus'), (await h.view())[0]!.models[1]!.resolved];
  };
  expect(await given([{ value: 'opus', resolvedModel: 'claude-opus-5-9' }, { value: 'claude-opus-5-10' }])).toEqual(['claude-opus-5-10', 'claude-opus-5-10']);
  expect(await given([{ value: 'claude-opus-5-9' }, { value: 'opus', resolvedModel: 'claude-opus-5-10' }])).toEqual(['opus', 'claude-opus-5-10']);
});

test('a newer Claude Code that is out is offered as an update, which runs in the background and brings the new version and its models', async () => {
  let version = '2.1.285';
  let updates = 0;
  let finish = () => {};
  const h = new Harnesses({
    cwd: '/tmp',
    claude: async () => ({ version, loggedIn: true }),
    codex: async () => null,
    claudeModels: async () => (version === '2.1.285' ? [{ value: 'fable', resolvedModel: 'claude-fable-5-1' }] : [{ value: 'fable', resolvedModel: 'claude-fable-5-1' }, { value: 'claude-fable-5-2' }]),
    claudeNewest: async () => '2.1.322',
    updateClaude: () => (updates++, new Promise<void>((done) => (finish = () => ((version = '2.1.322'), done())))),
  });
  // npm is asked in the background as Claude Code is first looked at: no view waits for it
  await h.refresh();
  await until(async () => (await h.view())[0]!.update);
  expect((await h.view())[0]!.update).toEqual({ version: '2.1.322' });
  h.update('claude');
  // a second click while it runs starts no second update
  h.update('claude');
  expect((await h.view())[0]!.update).toEqual({ version: '2.1.322', running: true });
  finish();
  await until(async () => !(await h.view())[0]!.update);
  const [claude] = await h.view();
  expect([claude!.version, claude!.update, claude!.models[0]]).toEqual(['2.1.322', undefined, { id: 'fable', resolved: 'claude-fable-5-2' }]);
  expect(updates).toBe(1);
});

test('an update that fails says why, and is offered again', async () => {
  const h = new Harnesses({
    cwd: '/tmp',
    claude: async () => ({ version: '2.1.300', loggedIn: true }),
    codex: async () => null,
    claudeNewest: async () => '2.1.322',
    updateClaude: async () => {
      throw new Error('claude update exited with 1: no network');
    },
  });
  await h.refresh();
  await until(async () => (await h.view())[0]!.update);
  h.update('claude');
  await until(async () => !(await h.view())[0]!.update?.running);
  expect((await h.view())[0]!.update).toEqual({ version: '2.1.322', error: 'claude update exited with 1: no network' });
});

test('a newer Codex that is out is offered as an update, after which the menus have the new version and its models', async () => {
  let version = '0.159.2';
  let finish = () => {};
  let updates = 0;
  const h = new Harnesses({
    cwd: '/tmp',
    claude: async () => ({ version: '2.1.338', loggedIn: true }),
    codex: async () => ({ version, loggedIn: true }),
    codexModels: async () => (version === '0.159.2' ? [{ id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol' }] : [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }, { id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol' }]),
    claudeNewest: async () => '2.1.338',
    codexNewest: async () => '0.167.0',
    updateCodex: () => (updates++, new Promise<void>((done) => (finish = () => ((version = '0.167.0'), done())))),
  });
  await h.refresh();
  await until(async () => (await h.view())[1]!.update);
  const [claude, codex] = await h.view();
  // only Codex is behind
  expect([claude!.update, codex!.update, codex!.models.map((m) => m.id)]).toEqual([undefined, { version: '0.167.0' }, ['gpt-6.1-sol']]);
  h.update('codex');
  h.update('codex');
  expect((await h.view())[1]!.update).toEqual({ version: '0.167.0', running: true });
  finish();
  await until(async () => !(await h.view())[1]!.update);
  const after = (await h.view())[1]!;
  expect([after.version, after.update, after.models.map((m) => m.id)]).toEqual(['0.167.0', undefined, ['gpt-6.2-sol']]);
  expect(updates).toBe(1);
});

test('Codex is not asked about updates where it is not installed, and a Codex at the newest has none', async () => {
  let asked = 0;
  const h = new Harnesses({ cwd: '/tmp', claude: async () => null, codex: async () => null, codexNewest: async () => (asked++, '0.167.0') });
  await h.refresh();
  await heard();
  expect([(await h.view())[1]!.update, asked]).toEqual([undefined, 0]);
  h.set({ codex: { version: '0.167.0', loggedIn: true } });
  await until(() => asked);
  expect([(await h.view())[1]!.update, asked]).toEqual([undefined, 1]);
});

test("a host's Codex that is behind gets a line of its own and is updated there; its Claude Code is another", async () => {
  let codexThere = '0.159.2';
  let updated = 0;
  const codexHost: HostHarness = {
    name: 'box',
    harness: 'codex',
    reachable: () => true,
    look: async () => ({ version: codexThere }),
    update: async () => void (updated++, (codexThere = '0.167.0')),
  };
  const claudeHost = fakeHost('box', { version: '2.1.338' });
  const h = new Harnesses({
    cwd: '/tmp',
    claude: async () => ({ version: '2.1.338', loggedIn: true }),
    codex: async () => ({ version: '0.167.0', loggedIn: true }),
    codexModels: async () => [],
    claudeNewest: async () => '2.1.338',
    codexNewest: async () => '0.167.0',
    hosts: () => [claudeHost.claude, codexHost],
  });
  await h.refresh();
  const codexOf = async () => (await h.view())[1]!.hosts ?? [];
  await until(async () => (await codexOf())[0]?.update);
  expect(await codexOf()).toEqual([{ name: 'box', version: '0.159.2', update: { version: '0.167.0' } }]);
  expect((await h.view())[0]!.hosts).toEqual([{ name: 'box', version: '2.1.338' }]);
  h.update('codex', 'box');
  await until(async () => !(await codexOf())[0]?.update);
  expect([await codexOf(), updated, claudeHost.updates]).toEqual([[{ name: 'box', version: '0.167.0' }], 1, 0]);
});

test("a host's Gemini is listed with its version, says where it is not logged in there, and gets no update line: agy updates itself", async () => {
  let loggedIn = false;
  let looks = 0;
  const geminiHost: HostHarness = { name: 'box', harness: 'gemini', reachable: () => true, look: async () => (looks++, { version: '1.5.14', loggedIn }) };
  const h = new Harnesses({ cwd: '/tmp', claude: async () => ({ version: '2.1.338', loggedIn: true }), codex: async () => null, gemini: async () => ({ version: '1.5.14', loggedIn: true }), geminiModels: async () => [], codexNewest: async () => '99.0.0', hosts: () => [geminiHost] });
  await h.refresh();
  const geminiOf = async () => (await h.view())[2]!.hosts ?? [];
  await until(async () => (await geminiOf()).length);
  expect(await geminiOf()).toEqual([{ name: 'box', version: '1.5.14', loggedIn: false }]);
  // logged in there meanwhile: a host not logged in is looked at again within half a minute, not ten
  loggedIn = true;
  const now = Date.now();
  setSystemTime(new Date(now + 25_000));
  try {
    await until(async () => (await geminiOf())[0]?.loggedIn !== false);
  } finally {
    setSystemTime();
  }
  expect([await geminiOf(), looks]).toEqual([[{ name: 'box', version: '1.5.14' }], 2]);
});

/** A host's Claude Code as `Harnesses` asks it, at `version` there, listing `models`. */
function fakeHost(name: string, o: { version: string | null; channel?: 'latest' | 'stable'; models?: ClaudeListed[]; newest?: string }) {
  const host: typeof o & { up: boolean; looks: number; updates: number; claude: HostHarness } = {
    ...o,
    up: true,
    looks: 0,
    updates: 0,
    claude: {
      name,
      harness: 'claude',
      reachable: () => host.up,
      look: async () => {
        host.looks++;
        if (!host.up) throw new Error(`${name}: Connection refused`);
        return host.version === null ? null : { version: host.version, channel: host.channel ?? 'latest' };
      },
      models: async () => host.models ?? [],
      update: async () => {
        host.updates++;
        host.version = host.newest ?? host.version;
      },
    },
  };
  return host;
}

/** The view's hosts once they satisfy `ok`. */
async function viewUntil(h: Harnesses, ok: (hosts: HarnessHost[]) => boolean) {
  let hosts: HarnessHost[] = [];
  await until(async () => ok((hosts = (await h.view())[0]!.hosts ?? [])));
  return hosts;
}

test("a host whose Claude Code is behind its channel's newest says so in the view, and is updated there at a click", async () => {
  const box = fakeHost('box', { version: '2.1.300', channel: 'stable', newest: '2.1.322' });
  const current = fakeHost('current', { version: '2.1.338' });
  const none = fakeHost('none', { version: null });
  const asked: (string | undefined)[] = [];
  const h = new Harnesses({
    cwd: '/tmp',
    claude: async () => ({ version: '2.1.338', loggedIn: true }),
    codex: async () => null,
    claudeNewest: async (channel) => (asked.push(channel), channel === 'stable' ? '2.1.322' : '2.1.338'),
    hosts: () => [box.claude, current.claude, none.claude],
  });
  await h.refresh();
  // looked at in the background: the first view has none of them yet
  expect((await h.view())[0]!.hosts).toBeUndefined();
  const hosts = await viewUntil(h, (hosts) => !!hosts.find((x) => x.name === 'box')?.update);
  // a host without Claude Code is not listed; one at the newest of its channel has no update
  expect(hosts).toEqual([{ name: 'box', version: '2.1.300', update: { version: '2.1.322' } }, { name: 'current', version: '2.1.338' }]);
  // this machine's channel, read here, and the host's own
  expect(asked).toContain(undefined);
  expect(asked).toContain('stable');
  expect((await h.view())[0]!.update).toBeUndefined();
  h.update('claude', 'box');
  expect((await h.view())[0]!.hosts![0]!.update).toEqual({ version: '2.1.322', running: true });
  const after = await viewUntil(h, (hosts) => !hosts[0]!.update);
  expect(after[0]).toEqual({ name: 'box', version: '2.1.322' });
  expect([box.updates, current.updates]).toEqual([1, 0]);
});

test('a host that does not answer is looked at again once it does, and one the configuration no longer names goes', async () => {
  const box = fakeHost('box', { version: '2.1.300' });
  box.up = false;
  let named = [box.claude];
  const h = new Harnesses({ cwd: '/tmp', claude: async () => ({ version: '2.1.338', loggedIn: true }), codex: async () => null, claudeNewest: async () => '2.1.338', hosts: () => named });
  await h.refresh();
  await h.view();
  expect(box.looks).toBe(0);
  box.up = true;
  await viewUntil(h, (hosts) => hosts.length === 1);
  expect(box.looks).toBe(1);
  named = [];
  expect((await h.view())[0]!.hosts).toBeUndefined();
});

test("an agent on a host is given the newest of its alias's family that the host's Claude Code lists", async () => {
  const box = fakeHost('box', { version: '2.1.338', models: [{ value: 'fable', resolvedModel: 'claude-fable-5-1' }, { value: 'claude-fable-5-2' }] });
  const old = fakeHost('old', { version: '2.1.300', models: [{ value: 'fable', resolvedModel: 'claude-fable-5-1' }] });
  const h = new Harnesses({
    cwd: '/tmp',
    claude: async () => ({ version: '2.1.338', loggedIn: true }),
    codex: async () => null,
    claudeModels: async () => [{ value: 'fable', resolvedModel: 'claude-fable-5-1' }],
    hosts: () => [box.claude, old.claude],
  });
  await h.refresh();
  await until(async () => (await h.view(), h.claudeModel('fable', 'box') !== 'fable'));
  expect([h.claudeModel('fable', 'box'), h.claudeModel('fable', 'old'), h.claudeModel('fable'), h.claudeModel('fable', 'unknown')]).toEqual(['claude-fable-5-2', 'fable', 'fable', 'fable']);
});

test('what is on this machine is told once the look under way has said so', async () => {
  let there!: (codex: { version: string; loggedIn: boolean }) => void;
  const h = new Harnesses({ cwd: '/tmp', claude: async () => null, codex: () => new Promise((r) => (there = r)), gemini: async () => null, opencode: async () => null });
  const looked = h.refresh();
  const here = h.onMachine();
  there({ version: '0.179.0', loggedIn: false });
  expect(await here).toEqual(['codex']);
  await looked;
});
