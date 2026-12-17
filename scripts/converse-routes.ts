// The routing eval of the conversation mode, live: asks the real answerers where the owner's words
// of each case in `src/server/converse-routes.ts` go, with the prompt Obeya gives them, and prints
// the route each gave (as the server takes it), whether it is right, and how long it took. Both
// answerers are asked, the fast cloud model and Claude Haiku, since a rate limit switches from one
// to the other in the middle of a conversation and both have to route the same way. Each case
// starts a fresh answerer and gives it the cards first; the time measured is from sending the
// words to the first of the reply.
//
//   bun scripts/converse-routes.ts [--only cloud|haiku] [--grep <words>] [--runs <n>] [--home <dir>] [--verbose]
//
// The cloud model is the one the conversation mode is set to in `<home>/voice.json` (`OBEYA_HOME`,
// else ~/.obeya; only read); without one, only Haiku is asked, on the machine's Claude login.
// --grep asks only the cases whose words hold these. --runs asks each case that often (models answer differently now and then). Exits 1 when a route
// was wrong.

import { homedir } from 'node:os';
import { join } from 'node:path';
import { brokenOff, routeOf } from '../src/core/converse';
import { Answerer, ANSWERER_NAME, type AnswererSelf, type Talker } from '../src/server/answerer';
import { sdkRuntime } from '../src/server/claude';
import { CloudAnswerer } from '../src/server/converse-cloud';
import { answererPrompt } from '../src/server/converse';
import { ROUTE_CARDS, ROUTE_CASES, type RouteCardKey, type RouteCase, routeCardLines } from '../src/server/converse-routes';
import { converseCloudInUse, converseServiceName } from '../src/server/voice-cloud';
import { script } from './common';

const { fail, args } = script('converse-routes');
const { values } = args({ only: { type: 'string' }, grep: { type: 'string' }, runs: { type: 'string' }, home: { type: 'string' }, verbose: { type: 'boolean' } });
const home = values.home ?? process.env.OBEYA_HOME ?? join(homedir(), '.obeya');
const runs = Number(values.runs ?? 1);
if (!(runs >= 1)) fail('--runs takes a number from 1');
if (values.only && values.only !== 'cloud' && values.only !== 'haiku') fail('--only takes cloud or haiku');

const numbers = Object.fromEntries(ROUTE_CARDS.map((c, n) => [c.key, 3 + 2 * n])) as Record<RouteCardKey, number>;
const cards = routeCardLines((k) => numbers[k]);

/** What a new answerer is sent first, as `Conversation.warm` sends it: the cards, which later messages leave out while they stay the same. */
const WARM = `[The cards now:\n${cards}]\n[It is 14:05. No card is open]\n[The conversation begins. Reply with "@none".]`;

/** The message the conversation sends with the words of `c`, in the shape `Conversation.take` gives it. */
function message(c: RouteCase): string {
  const open = c.open ? ROUTE_CARDS.find((x) => x.key === c.open)! : undefined;
  return [
    open ? `[The open card, K${numbers[open.key]} “${open.title}”:\nIts task: ${open.title}.\nNothing was said on it yet.]` : '',
    c.before ? `[What was said last:\nThe owner: ${c.before.said} → You: ${c.before.reply}]` : '',
    c.note ?? '',
    `[It is 14:05. ${open ? `Open card: “${open.title}”, its agent listens` : 'No card is open'}]`,
    `The owner says (in English): ${c.said}`,
  ]
    .filter(Boolean)
    .join('\n');
}

interface Backend {
  name: string;
  make: () => Talker;
  /** At most so many cases at once. */
  parallel: number;
  /** At least so long between two requests (ms): Cerebras's free tier takes five a minute. */
  paced?: number;
}

let lastRequest = 0;
/** `t`, its requests at least `ms` apart; the wait is not counted in the time measured, which begins with the request. */
function paced(t: Talker, ms: number): Talker {
  return {
    get read() {
      return t.read;
    },
    label: t.label,
    ask: async (by, text, delta) => {
      const wait = lastRequest + ms - Date.now();
      if (wait > 0) await Bun.sleep(wait);
      lastRequest = Date.now();
      return t.ask(by, text, delta);
    },
    interrupt: (by) => t.interrupt(by),
    close: () => t.close(),
  };
}

const backends: Backend[] = [];
const cloud = converseCloudInUse(home);
const fast = cloud ? `${cloud.model} on ${converseServiceName(cloud)}` : undefined;
if (cloud && values.only !== 'haiku') backends.push({ name: fast!, make: () => new CloudAnswerer(cloud, answererPrompt('en', { model: fast!, standIn: ANSWERER_NAME })), parallel: 1, paced: 12_500 });
if (values.only === 'cloud' && !cloud) fail(`no fast cloud model is set for the conversation mode in ${join(home, 'voice.json')}`);
if (values.only !== 'cloud') {
  const self: AnswererSelf = fast ? { model: ANSWERER_NAME, standsInFor: fast } : { model: ANSWERER_NAME };
  backends.push({ name: ANSWERER_NAME, make: () => new Answerer(sdkRuntime, answererPrompt('en', self)), parallel: 4 });
}

interface Result {
  c: RouteCase;
  route?: string;
  text: string;
  /** Seconds until the first of the reply, and until it was whole. */
  first?: number;
  whole: number;
  error?: string;
}

/** Asks again after a rate limit (the cloud's free tiers allow few requests a minute), up to `tries` times. */
async function ask(b: Backend, c: RouteCase, tries = 6): Promise<Result> {
  const r = await askOnce(b, c);
  if (!r.error?.includes('429') || tries <= 1) return r;
  await Bun.sleep(20_000);
  return ask(b, c, tries - 1);
}

async function askOnce(b: Backend, c: RouteCase): Promise<Result> {
  const talker = b.paced ? paced(b.make(), b.paced) : b.make();
  // started and given the cards first, as a conversation does before it listens: what is measured is the answer alone
  const warm = await talker.ask(c, () => WARM);
  if (warm) {
    talker.close();
    return { c, text: '', whole: 0, error: 'limit' in warm ? 'usage limit' : warm.error };
  }
  let started = performance.now();
  let first: number | undefined;
  let text = '';
  try {
    // timed from when the words go out, after any wait for the rate limit
    const failed = await talker.ask(c, () => ((started = performance.now()), message(c)), (d) => {
      first ??= (performance.now() - started) / 1000;
      text += d;
    });
    const whole = (performance.now() - started) / 1000;
    if (failed) return { c, text, whole, error: 'limit' in failed ? 'usage limit' : failed.error };
    const tag = routeOf(text, true)?.route.to;
    // as the server takes it: words that plainly break off it never asks about
    const route = brokenOff(c.said) ? 'wait' : tag;
    return { c, text, whole, ...(first !== undefined ? { first } : {}), ...(route ? { route } : {}) };
  } finally {
    talker.close();
  }
}

/** Runs `jobs` with at most `n` at once, in their order. */
async function pool<T>(jobs: (() => Promise<T>)[], n: number): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, jobs.length) }, async () => {
      while (next < jobs.length) {
        const i = next++;
        out[i] = await jobs[i]!();
      }
    }),
  );
  return out;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)]! : NaN;
};

let wrong = 0;
for (const b of backends) {
  console.log(`\n${b.name}`);
  const cases = Array.from({ length: runs }, () => ROUTE_CASES.filter((c) => !values.grep || c.said.toLowerCase().includes(values.grep.toLowerCase()))).flat();
  const results = await pool(
    cases.map((c) => () => ask(b, c)),
    b.parallel,
  );
  for (const r of results) {
    const ok = !r.error && !!r.route && r.c.routes.includes(r.route as never);
    if (!ok) wrong++;
    const time = r.first !== undefined ? `${r.first.toFixed(2)} s` : '   –  ';
    const got = r.error ? `failed: ${r.error}` : (r.route ?? '(no tag)');
    console.log(`${ok ? '  ok ' : 'WRONG'}  ${time}  ${got.padEnd(7)} ${ok ? '' : `(wants ${r.c.routes.join(' or ')}) `}“${r.c.said}”${values.verbose || !ok ? `\n        → ${r.text.trim().replaceAll('\n', ' ')}` : ''}`);
  }
  const good = results.filter((r) => !r.error && r.route && r.c.routes.includes(r.route as never)).length;
  const firsts = results.flatMap((r) => (r.first !== undefined ? [r.first] : []));
  const handed = results.filter((r) => r.route === 'ask' || r.route === 'obeya').length;
  console.log(`${b.name}: ${good} of ${results.length} routed right; first of the reply after ${median(firsts).toFixed(2)} s (median), at most ${Math.max(...firsts).toFixed(2)} s; ${handed} handed on to the Coordinator`);
}
process.exit(wrong ? 1 : 0);
