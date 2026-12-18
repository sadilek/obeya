// The routing eval of the conversation mode, live: asks the real answerers where the owner's words
// of each case in `src/server/converse-routes.ts` go, with the prompt Obeya gives them, and prints
// the route each gave (as the server takes it), whether it is right, and how long it took. Both
// answerers are asked, the fast cloud model and Claude Haiku, since a rate limit switches from one
// to the other in the middle of a conversation and both have to route the same way. Each case
// starts a fresh answerer and gives it the cards first; the time measured is from sending the
// words to the first of the reply (the core, which `converse-models.ts` shares, is in
// `route-eval.ts`).
//
//   bun scripts/converse-routes.ts [--only cloud|haiku] [--grep <words>] [--runs <n>] [--home <dir>] [--verbose]
//
// The cloud model is the one the conversation mode is set to in `<home>/voice.json` (`OBEYA_HOME`,
// else ~/.obeya; only read); without one, only Haiku is asked, on the machine's Claude login.
// --grep asks only the cases whose words hold these. --runs asks each case that often (models answer differently now and then). Exits 1 when a route
// was wrong.

import { homedir } from 'node:os';
import { join } from 'node:path';
import { Answerer, ANSWERER_NAME, type AnswererSelf } from '../src/server/answerer';
import { sdkRuntime } from '../src/server/claude';
import { CloudAnswerer } from '../src/server/converse-cloud';
import { answererPrompt } from '../src/server/converse';
import { ROUTE_CASES } from '../src/server/converse-routes';
import { converseCloudInUse, converseServiceName } from '../src/server/voice-cloud';
import { script } from './common';
import { type Backend, evalRoutes, firsts, median, printResults, right } from './route-eval';

const { fail, args } = script('converse-routes');
const { values } = args({ only: { type: 'string' }, grep: { type: 'string' }, runs: { type: 'string' }, home: { type: 'string' }, verbose: { type: 'boolean' } });
const home = values.home ?? process.env.OBEYA_HOME ?? join(homedir(), '.obeya');
const runs = Number(values.runs ?? 1);
if (!(runs >= 1)) fail('--runs takes a number from 1');
if (values.only && values.only !== 'cloud' && values.only !== 'haiku') fail('--only takes cloud or haiku');

const backends: Backend[] = [];
const cloud = converseCloudInUse(home);
const fast = cloud ? `${cloud.model} on ${converseServiceName(cloud)}` : undefined;
if (cloud && values.only !== 'haiku') backends.push({ name: fast!, make: () => new CloudAnswerer(cloud, answererPrompt('en', { model: fast!, standIn: ANSWERER_NAME })), parallel: 1, paced: true });
if (values.only === 'cloud' && !cloud) fail(`no fast cloud model is set for the conversation mode in ${join(home, 'voice.json')}`);
if (values.only !== 'cloud') {
  const self: AnswererSelf = fast ? { model: ANSWERER_NAME, standsInFor: fast } : { model: ANSWERER_NAME };
  backends.push({ name: ANSWERER_NAME, make: () => new Answerer(sdkRuntime, answererPrompt('en', self)), parallel: 4 });
}

let wrong = 0;
for (const b of backends) {
  console.log(`\n${b.name}`);
  const cases = Array.from({ length: runs }, () => ROUTE_CASES.filter((c) => !values.grep || c.said.toLowerCase().includes(values.grep.toLowerCase()))).flat();
  const results = await evalRoutes(b, cases);
  printResults(results, values.verbose);
  const good = results.filter(right).length;
  wrong += results.length - good;
  const times = firsts(results);
  const handed = results.filter((r) => r.route === 'ask' || r.route === 'obeya').length;
  console.log(`${b.name}: ${good} of ${results.length} routed right; first of the reply after ${median(times).toFixed(2)} s (median), at most ${Math.max(...times).toFixed(2)} s; ${handed} handed on to the Coordinator`);
}
process.exit(wrong ? 1 : 0);
