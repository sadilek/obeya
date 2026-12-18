// Which of the models a cloud service offers would serve the conversation mode better than the one
// its preset defaults to (Cerebras's free tier gains models now and then): lists the models the
// service names on the conversation mode's key, reads each one's free-tier limits from the
// rate-limit headers of a short request, runs the routing eval (`route-eval.ts`) on each whose
// limits are none of them lower than the default's, and prints a comparison: requests and tokens
// a minute, an hour, a day; cases routed right; time to the first of the reply (median).
//
//   bun scripts/converse-models.ts [--model <id>]… [--all] [--home <dir>] [--verbose]
//
// The service and key are the conversation mode's in `<home>/voice.json` (`OBEYA_HOME`, else
// ~/.obeya; only read), whether the mode answers through it right now or not. --model compares only
// these (the default is always compared); --all runs the eval on models with lower limits, too
// (at five requests a minute, that takes 20 minutes a model). A model counts as better where it
// routes at least as many cases right, is at most 0.05 s slower to its first word, allows at least
// as much in every window, and beats the default on one of these. Exits 0 either way; the last
// line names the better models, or that there are none.

import { homedir } from 'node:os';
import { join } from 'node:path';
import { CONVERSE_MODELS } from '../src/core/types';
import { ANSWERER_NAME } from '../src/server/answerer';
import { budgetOf, CloudAnswerer } from '../src/server/converse-cloud';
import { answererPrompt } from '../src/server/converse';
import { ROUTE_CASES } from '../src/server/converse-routes';
import { type CloudConverse, converseServiceName, readVoiceFile } from '../src/server/voice-cloud';
import { script } from './common';
import { evalRoutes, firsts, median, printResults, type Result, right } from './route-eval';

const { fail, args } = script('converse-models');
const { values } = args({ model: { type: 'string', multiple: true }, all: { type: 'boolean' }, home: { type: 'string' }, verbose: { type: 'boolean' } });
const home = values.home ?? process.env.OBEYA_HOME ?? join(homedir(), '.obeya');
const set = readVoiceFile(home).converse ?? fail(`no cloud service is set for the conversation mode in ${join(home, 'voice.json')}`);
if (!set.key) fail(`the conversation mode's cloud service has no key in ${join(home, 'voice.json')}`);
const service = converseServiceName(set);
const preset = CONVERSE_MODELS[set.preset];
const at = (model: string): CloudConverse => ({ ...set, model });

/** Seconds to wait for the service. */
const TIMEOUT = 30_000;

const WINDOWS = ['minute', 'hour', 'day'] as const;
type Window = (typeof WINDOWS)[number];
type LimitKey = `${'requests' | 'tokens'}-${Window}`;
type Limits = Partial<Record<LimitKey, number>>;

/** The limits the headers name; without a window, Groq's: requests a day and tokens a minute. */
function limitsOf(headers: Headers): Limits {
  const out: Limits = {};
  for (const [name, value] of headers) {
    const m = /^x-ratelimit-limit-(requests|tokens)(?:-(minute|hour|day))?$/.exec(name.toLowerCase());
    const n = Number(value);
    if (m && Number.isFinite(n)) out[`${m[1]}-${m[2] ?? (m[1] === 'requests' ? 'day' : 'minute')}` as LimitKey] = n;
  }
  return out;
}

interface Model {
  id: string;
  limits?: Limits;
  /** Why it could not be asked (a model that takes no chat, a refusal). */
  failed?: string;
  results?: Result[];
}

const auth = { authorization: `Bearer ${set.key}` };
const listed = await fetch(`${set.baseUrl}/models`, { headers: auth, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT) });
if (!listed.ok) fail(`${service} did not list its models: ${listed.status} ${(await listed.text()).slice(0, 200).replaceAll(set.key, '[redacted]')}`);
const ids = ((await listed.json()) as { data?: { id?: unknown }[] }).data?.flatMap((m) => (typeof m.id === 'string' ? [m.id] : [])) ?? [];
const reference = ids.includes(preset.model) ? preset.model : set.model;
if (!ids.includes(reference)) fail(`${service} no longer lists ${preset.model} (the preset's default) or ${set.model} (the one set): it lists ${ids.join(', ')}`);
const wanted = values.model?.length ? ids.filter((id) => id === reference || values.model!.includes(id)) : ids;
for (const m of values.model ?? []) if (!ids.includes(m)) console.warn(`converse-models: ${service} does not list ${m}`);

/** A short request, for the limits its answer's headers name; counted in the model's budget, so the eval's pacing knows of it. */
async function probe(id: string): Promise<Model> {
  const budget = budgetOf(at(id));
  const sent = budget.sending(40);
  try {
    const res = await fetch(`${set.baseUrl}/chat/completions`, {
      method: 'POST',
      redirect: 'manual',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ model: id, messages: [{ role: 'user', content: 'Say OK.' }], max_tokens: 16 }),
      signal: AbortSignal.timeout(TIMEOUT),
    });
    budget.read(res.headers, sent);
    const limits = limitsOf(res.headers);
    if (res.ok) return { id, limits };
    if (res.status === 429) budget.refused(sent);
    return { id, limits, failed: `${res.status} ${(await res.text()).slice(0, 160).replaceAll(set.key, '[redacted]')}` };
  } catch (e) {
    return { id, failed: (e as Error).message };
  }
}

const models: Model[] = [];
for (const id of wanted) models.push(await probe(id));
const ref = models.find((m) => m.id === reference)!;
if (ref.failed) fail(`${reference} could not be asked: ${ref.failed}`);

/** The windows in which `m` allows less than the default; empty where none (or where neither names one). */
const lower = (m: Model) => (Object.keys(ref.limits!) as LimitKey[]).filter((k) => (m.limits?.[k] ?? Infinity) < ref.limits![k]!);

for (const m of models) {
  if (m.failed || (m.id !== reference && !values.all && lower(m).length)) continue;
  const name = `${m.id} on ${service}`;
  console.log(`\n${name}`);
  m.results = await evalRoutes({ name, make: () => new CloudAnswerer(at(m.id), answererPrompt('en', { model: name, standIn: ANSWERER_NAME })), parallel: 1, paced: true }, ROUTE_CASES);
  printResults(m.results, values.verbose);
}

/** A limit's key as words: "requests a minute". */
const words = (k: LimitKey) => k.replace('-', ' a ');
const marks = (m: Model) => {
  const of = [m.id === preset.model ? 'default' : '', m.id === set.model ? 'set' : ''].filter(Boolean);
  return of.length ? ` (${of.join(', ')})` : '';
};
const n = (x: number | undefined) => (x === undefined ? '–' : x.toLocaleString('en-US'));
const good = (m: Model) => m.results?.filter(right).length;
const first = (m: Model) => (m.results ? median(firsts(m.results)) : undefined);
const columns: [string, (m: Model) => string][] = [
  ['model', (m) => `${m.id}${marks(m)}`],
  ...(['requests', 'tokens'] as const).flatMap((what) => WINDOWS.map((w): [string, (m: Model) => string] => [`${what}/${w}`, (m) => n(m.limits?.[`${what}-${w}`])])),
  ['routed right', (m) => (m.results ? `${good(m)} of ${m.results.length}` : m.failed ? 'failed' : 'not asked')],
  ['first word', (m) => (first(m) === undefined || Number.isNaN(first(m)) ? '–' : `${first(m)!.toFixed(2)} s`)],
];
const rows = [columns.map(([h]) => h), ...models.map((m) => columns.map(([, f]) => f(m)))];
const widths = columns.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
console.log(`\nThe models ${service} offers on this key, against ${reference}:`);
for (const r of rows) console.log(`  ${r.map((c, i) => (i ? c.padStart(widths[i]!) : c.padEnd(widths[i]!))).join('  ')}`);
for (const m of models) {
  if (m.failed) console.log(`  ${m.id}: ${m.failed}`);
  else if (!m.results) console.log(`  ${m.id}: not asked, it allows less than ${reference} in ${lower(m).map(words).join(', ')} (--all asks it anyway)`);
}

/** What `m` does better than the default, where it does nothing worse; undefined where it does something worse. */
function gains(m: Model): string[] | undefined {
  if (!m.results || m.id === reference || lower(m).length) return undefined;
  const [a, b] = [first(m)!, first(ref)!];
  if (good(m)! < good(ref)! || !(a <= b + 0.05)) return undefined;
  const more = (Object.keys(m.limits ?? {}) as LimitKey[]).filter((k) => m.limits![k]! > (ref.limits![k] ?? Infinity));
  return [
    ...(good(m)! > good(ref)! ? [`routes ${good(m)} of ${m.results.length} right against ${good(ref)}`] : []),
    ...(a < b - 0.05 ? [`first word after ${a.toFixed(2)} s against ${b.toFixed(2)} s`] : []),
    ...more.map((k) => `${n(m.limits![k])} ${words(k)} against ${n(ref.limits![k])}`),
  ];
}
const better = models.flatMap((m) => {
  const g = gains(m);
  return g?.length ? [`${m.id} (${g.join('; ')})`] : [];
});
console.log(better.length ? `\nBetter than ${reference}: ${better.join(', ')}` : `\nNo model ${service} offers is better than ${reference}.`);
