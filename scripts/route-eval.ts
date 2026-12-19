// The routing eval's core, shared by `converse-routes.ts` (one answerer against the cases) and
// `converse-models.ts` (every model a cloud service offers): asks an answerer where the owner's
// words of each case in `src/server/converse-routes.ts` go, with the prompt Obeya gives it, and
// tells the route it gave (as the server takes it), whether that is right, and how long it took.
// Each case starts a fresh answerer and gives it the cards first; the time measured is from sending
// the words to the first of the reply.

import { brokenOff, routeOf, sentences, settledOn, startsOver, type Take } from '../src/core/converse';
import type { Talker } from '../src/server/answerer';
import { fieldNote } from '../src/server/converse';
import { ROUTE_CARDS, type RouteCardKey, type RouteCase, routeCardLines, takesRight } from '../src/server/converse-routes';

const numbers = Object.fromEntries(ROUTE_CARDS.map((c, n) => [c.key, 3 + 2 * n])) as Record<RouteCardKey, number>;
const cards = routeCardLines((k) => numbers[k]);

/** What a new answerer is sent first, as `Conversation.warm` sends it: the cards, which later messages leave out while they stay the same. */
const WARM = `[The cards now:\n${cards}]\n[The canvases of this Obeya: “Shop” (shown now), “Irrigation Controller”, “Website”]\n[It is 14:05. No card is open]\n[The conversation begins. Reply with "@none".]`;

/** The message the conversation sends with the words of `c`, in the shape `Conversation.take` gives it. */
function message(c: RouteCase): string {
  const open = c.open ? ROUTE_CARDS.find((x) => x.key === c.open)! : undefined;
  return [
    open ? `[The open card, K${numbers[open.key]} “${open.title}”:\nIts task: ${open.title}.\nNothing was said on it yet.]` : '',
    c.before ? `[What was said last:\nThe owner: ${c.before.said} → You: ${c.before.reply}]` : '',
    c.field ? fieldNote({ where: open ? 'card' : 'obeya', shots: c.field.shots ?? [], ...(c.field.text ? { text: c.field.text } : {}), ...(c.field.quote ? { quote: c.field.quote } : {}) }).trim() : '',
    c.note ?? '',
    `[It is 14:05. ${open ? `Open card: “${open.title}”, its agent listens` : 'No card is open'}]`,
    `The owner says (in English): ${c.said}`,
  ]
    .filter(Boolean)
    .join('\n');
}

export interface Backend {
  name: string;
  make: () => Talker;
  /** At most so many cases at once. */
  parallel: number;
  /** Its requests wait while the service's rate limit leaves no room (some free tiers take five a minute). */
  paced?: boolean;
}

export interface Result {
  c: RouteCase;
  route?: string;
  /** What of the field its tag took. */
  take?: Take;
  text: string;
  /** It started over after its tag (talked about its tags, wrote another one), which the server does not speak. */
  over?: true;
  /** Seconds until the first of the reply, and until it was whole. */
  first?: number;
  whole: number;
  error?: string;
}

/** `t`, each request waiting until its rate limit has room for it; the wait is not counted in the time measured, which begins with the request. */
function paced(t: Talker): Talker {
  return {
    get read() {
      return t.read;
    },
    label: t.label,
    ask: async (by, text, delta) => {
      while ((t.room?.() ?? Infinity) < 1) await Bun.sleep(1000);
      return t.ask(by, text, delta);
    },
    room: () => t.room?.() ?? Infinity,
    interrupt: (by) => t.interrupt(by),
    close: () => t.close(),
  };
}

/** Asks again after a rate limit (the cloud's free tiers allow few requests a minute), up to `tries` times. */
async function ask(b: Backend, c: RouteCase, tries = 6): Promise<Result> {
  const r = await askOnce(b, c);
  if (!r.error?.includes('429') || tries <= 1) return r;
  await Bun.sleep(20_000);
  return ask(b, c, tries - 1);
}

async function askOnce(b: Backend, c: RouteCase): Promise<Result> {
  const talker = b.paced ? paced(b.make()) : b.make();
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
    const read = routeOf(text, true);
    // as the server takes it: where it starts over after @say, the tag it settles on, if one that changes nothing
    const done = read?.route.to === 'say' ? sentences(read.rest, true).done : [];
    const at = done.findIndex(startsOver);
    const over = at >= 0 || undefined;
    const tag = (at >= 0 && settledOn(done.slice(at).join(' '))) || read?.route;
    // words that plainly break off it never asks about
    const route = brokenOff(c.said) ? 'wait' : tag?.to;
    return { c, text, whole, ...(over ? { over } : {}), ...(first !== undefined ? { first } : {}), ...(route ? { route } : {}), ...(tag?.take ? { take: tag.take } : {}) };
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

/** Asks `b` each of `cases`, in their order. */
export const evalRoutes = (b: Backend, cases: RouteCase[]): Promise<Result[]> =>
  pool(
    cases.map((c) => () => ask(b, c)),
    b.parallel,
  );

/** The route is one of the case's, and where the words go on, it takes what the case wants of the field. */
export const right = (r: Result) => !r.error && !!r.route && r.c.routes.includes(r.route as never) && (!['agent', 'obeya', 'ask'].includes(r.route) || takesRight(r.c, r.take));

/** What a case wants taken of the field, as the tag names it. */
const takeText = (t: Take | undefined) => (t ? `[${[...t.shots, ...(t.text ? ['text'] : []), ...(t.quote ? ['quote'] : [])].join(' ')}]` : '');

export const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)]! : NaN;
};

/** Seconds to the first of the reply, of the cases that got one. */
export const firsts = (results: Result[]) => results.flatMap((r) => (r.first !== undefined ? [r.first] : []));

/** A line per case: right or wrong, the time to the first of the reply, the route; with `verbose` (and where wrong) the reply. */
export function printResults(results: Result[], verbose = false) {
  for (const r of results) {
    const ok = right(r);
    const time = r.first !== undefined ? `${r.first.toFixed(2)} s` : '   –  ';
    const got = r.error ? `failed: ${r.error}` : `${r.route ?? '(no tag)'}${takeText(r.take)}${r.over ? ' (started over)' : ''}`;
    console.log(`${ok ? '  ok ' : 'WRONG'}  ${time}  ${got.padEnd(7)} ${ok ? '' : `(wants ${r.c.routes.join(' or ')}${takeText(r.c.takes)}) `}“${r.c.said}”${verbose || !ok ? `\n        → ${r.text.trim().replaceAll('\n', ' ')}` : ''}`);
  }
}
