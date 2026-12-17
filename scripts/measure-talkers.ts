// Measures the conversation mode's answerer on each harness: how long a talker session takes to
// start, and how long each message takes to its first piece of text and to its end. Runs against
// the machine's own logins. Usage: bun scripts/measure-talkers.ts <harness>:<model> [...] [--rounds n]
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexRuntime } from '../src/server/codex';
import { sdkRuntime } from '../src/server/claude';
import { geminiRuntime } from '../src/server/gemini';
import { opencodeRuntime } from '../src/server/opencode';
import type { AgentRuntime } from '../src/server/runtime';
import type { Harness } from '../src/core/agents';

// a scratch home of Obeya's own, never the one of a running Obeya
const home = mkdtempSync(join(tmpdir(), 'obeya-talkers-'));
const runtimes: Record<Harness, AgentRuntime> = {
  claude: sdkRuntime,
  codex: codexRuntime,
  gemini: geminiRuntime({ dir: join(home, 'gemini') }),
  opencode: opencodeRuntime({ dir: join(home, 'opencode') }),
};
const args = process.argv.slice(2);
const roundsAt = args.indexOf('--rounds');
const rounds = roundsAt >= 0 ? Number(args.splice(roundsAt, 2)[1]) : 3;
const SYSTEM = 'You are the voice of a project board. Answer in one or two short spoken sentences, no markdown. Start every reply with "@say".';
const QUESTIONS = ['What can you do for me?', 'Which cards are waiting for me?', 'Thanks, that is all.'];

for (const target of args) {
  const [harness, ...rest] = target.split(':') as [Harness, ...string[]];
  const model = rest.join(':');
  let delta: ((t: string) => void) | undefined;
  let idle: (() => void) | undefined;
  let failed: string | undefined;
  const t0 = performance.now();
  let ready: () => void = () => {};
  const started = new Promise<void>((r) => (ready = r));
  const session = runtimes[harness].start({
    cwd: tmpdir(),
    system: SYSTEM,
    tools: [],
    talker: true,
    untrusted: true,
    harness,
    ...(model ? { model } : {}),
    onEvent: (e) => {
      if (e.type === 'session') ready();
      else if (e.type === 'delta') delta?.(e.text);
      else if (e.type === 'error') failed = e.message;
      else if (e.type === 'idle') idle?.();
    },
  });
  // Claude Code names its session only with the first answer: its start-up is in the first turn's time
  if (harness !== 'claude') await Promise.race([started, new Promise((r) => setTimeout(r, 60_000))]);
  const start = (performance.now() - t0) / 1000;
  const firsts: number[] = [];
  for (let i = 0; i < rounds && !failed; i++) {
    const q = QUESTIONS[i % QUESTIONS.length]!;
    let text = '';
    let first: number | undefined;
    const t = performance.now();
    await new Promise<void>((done) => {
      delta = (d) => ((first ??= performance.now() - t), (text += d));
      idle = done;
      session.send(q);
      setTimeout(done, 60_000);
    });
    firsts.push(first ?? NaN);
    console.log(`${target} turn ${i + 1}: first ${((first ?? NaN) / 1000).toFixed(2)} s, end ${((performance.now() - t) / 1000).toFixed(2)} s: ${JSON.stringify(text.slice(0, 120))}${failed ? ` FAILED ${failed}` : ''}`);
  }
  const later = firsts.slice(1).sort((a, b) => a - b);
  console.log(`== ${target}: start ${start.toFixed(2)} s, first word median (after the first) ${later.length ? (later[Math.floor(later.length / 2)]! / 1000).toFixed(2) : '-'} s${failed ? `, failed: ${failed}` : ''}`);
  session.close();
}
process.exit(0);
