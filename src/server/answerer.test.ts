import { expect, spyOn, test } from 'bun:test';
import { Answerer, type Backend, FallbackAnswerer, TALKER_MODELS, type Talker, type Unanswered } from './answerer';
import { FakeRuntime, until } from './testing';

spyOn(console, 'warn').mockImplementation(() => {});

/** A talker that answers `reply`, or fails with what `fail` says, and keeps what it was asked. */
function scripted(label: string, o: { fail?: () => Unanswered | undefined; reply?: string; partial?: string } = {}) {
  const inbox: string[] = [];
  let closed = false;
  const talker: Talker = {
    read: 0,
    label,
    async ask(_by, text, delta) {
      inbox.push(text()!);
      if (o.partial) delta?.(o.partial);
      const failed = o.fail?.();
      if (failed) return failed;
      delta?.(o.reply ?? `@say ${label}.`);
      return undefined;
    },
    interrupt() {},
    close() {
      closed = true;
    },
  };
  return { talker, inbox, closed: () => closed };
}

test('the harnesses answer in their order: Claude Haiku, Codex Luna, Gemini Hydrogen', () => {
  expect(TALKER_MODELS.map((m) => [m.harness, m.model])).toEqual([
    ['claude', 'claude-haiku-5-5'],
    ['codex', 'gpt-#-luna'],
    ['gemini', 'gemini-#-hydrogen'],
  ]);
});

test('an Answerer starts a talker session on its harness and model, and hears its text in pieces', async () => {
  const runtime = new FakeRuntime();
  const a = new Answerer(runtime, 'Be brief.', TALKER_MODELS[1]);
  expect(a.label).toBe('Codex Luna');
  const s = runtime.last;
  expect(s.spec).toMatchObject({ harness: 'codex', model: 'gpt-#-luna', system: 'Be brief.', tools: [], talker: true, untrusted: true });
  let out = '';
  const answer = a.ask({}, () => 'Hello?', (d) => (out += d));
  await until(() => s.inbox.length === 1);
  s.emit({ type: 'delta', text: '@say ' });
  s.emit({ type: 'delta', text: 'Hi.' });
  s.emit({ type: 'idle' });
  expect(await answer).toBeUndefined();
  expect(out).toBe('@say Hi.');
});

test('a harness that is not usable is passed over; one at its limit hands the same message on and is left alone', async () => {
  const claude = scripted('Haiku', { fail: () => ({ limit: true }) });
  const codex = scripted('Codex Luna');
  const gemini = scripted('Gemini Hydrogen');
  let codexReady = false;
  let clock = 0;
  const made: string[] = [];
  const backend = (s: ReturnType<typeof scripted>, usable?: () => boolean): Backend => ({
    label: s.talker.label!,
    make: () => (made.push(s.talker.label!), s.talker),
    ...(usable ? { usable } : {}),
  });
  const chain = new FallbackAnswerer([backend(claude), backend(codex, () => codexReady), backend(gemini)], () => '[The cards now: K1]\n', () => clock, { limit: 1000 });

  let out = '';
  expect(await chain.ask({}, () => 'Status?', (d) => (out += d))).toBeUndefined();
  // Codex is not set up: Gemini answers what Claude could not
  expect(out).toBe('@say Gemini Hydrogen.');
  expect(chain.label).toBe('Gemini Hydrogen');
  expect(claude.inbox).toEqual(['Status?']);
  expect(claude.closed()).toBe(true);
  expect(gemini.inbox).toEqual(['Status?']);
  expect(made).toEqual(['Haiku', 'Gemini Hydrogen']);

  // Claude is left alone for a while; Codex, logged in meanwhile, comes before Gemini and hears the cards first
  codexReady = true;
  out = '';
  expect(await chain.ask({}, () => 'More?', (d) => (out += d))).toBeUndefined();
  expect(out).toBe('@say Codex Luna.');
  expect(claude.inbox).toHaveLength(1);
  expect(codex.inbox).toEqual(['[The cards now: K1]\nMore?']);

  // the next goes to Codex without the cards again
  await chain.ask({}, () => 'And?');
  expect(codex.inbox.at(-1)).toBe('And?');

  // once its while is over, Claude is tried again first, as a new session that hears the cards
  clock += 1000;
  await chain.ask({}, () => 'Again?');
  expect(claude.inbox.at(-1)).toBe('[The cards now: K1]\nAgain?');
  expect(made.filter((m) => m === 'Haiku')).toHaveLength(2);
});

test('an answer that failed after it began is not given again by another', async () => {
  const claude = scripted('Haiku', { partial: '@say Half', fail: () => ({ error: 'cut off' }) });
  const codex = scripted('Codex Luna');
  const chain = new FallbackAnswerer([
    { label: 'Haiku', make: () => claude.talker },
    { label: 'Codex Luna', make: () => codex.talker },
  ]);
  let out = '';
  expect(await chain.ask({}, () => 'Status?', (d) => (out += d))).toEqual({ error: 'cut off' });
  expect(out).toBe('@say Half');
  expect(codex.inbox).toHaveLength(0);
});

test('where none may answer, the first is asked, and its failure says why there is no answer', async () => {
  const claude = scripted('Haiku', { fail: () => ({ error: 'Claude Code is not logged in' }) });
  const codex = scripted('Codex Luna');
  const chain = new FallbackAnswerer([
    { label: 'Haiku', make: () => claude.talker, usable: () => false },
    { label: 'Codex Luna', make: () => codex.talker, usable: () => false },
  ]);
  expect(await chain.ask({}, () => 'Status?')).toEqual({ error: 'Claude Code is not logged in' });
  expect(codex.inbox).toHaveLength(0);
});
