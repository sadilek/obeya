// What every demo of Obeya's conversation mode needs beside the demo skill's own helpers: the skill
// records what the page plays and speaks the owner's lines (`sound` in the spec, `d.ownerSays`);
// here is what only Obeya's page knows, the words of each of its clips and when an answer is over.
//
//   import { ask, startConversation } from '<checkout>/scripts/conversation-demo.ts';
//   sound: { app: 'Obeya' },
//   login: async () => { voice = await ownerLines({ what: 'What is waiting for me?' }, `${here}/voice`); … }
//   open: async (d) => { await d.page.goto(url); await startConversation(d); },
//   run: async (d) => { await d.untilSpoken(1); await ask(d, voice.what); }
//
// Runs in the demo's Node: only imports Node resolves, no `bun:` modules.
import type { Director } from '../plugin/skills/demo/lib/director.ts';
import type { OwnerLine } from '../plugin/skills/demo/lib/owner-voice.ts';

/** How long an answer may take: the Coordinator looks things up. */
const ANSWER_MS = 120_000;

type Talk = { ready: boolean; answers: number };
type Listening = { __talk: Talk; __sound: { says: (wav: string, text: string) => void } };

/** Reads along in the page with what the server sends the conversation: the words of a clip, the end of an answer. */
function readAlong() {
  const w = window as unknown as Listening;
  if (w.__talk) return;
  const talk: Talk = (w.__talk = { ready: false, answers: 0 });
  const clip = (c?: { wav?: string; text?: string }) => {
    if (c?.wav && c.text) w.__sound.says(c.wav, c.text);
  };
  const { parse } = JSON;
  JSON.parse = (...args: Parameters<typeof parse>) => {
    const e = parse(...args);
    if (e?.type === 'audio' || e?.type === 'bridge') clip(e);
    else if (e?.type === 'ready' && e.greeting) {
      clip(e.greeting);
      clip(e.bridge);
      talk.ready = true;
    } else if (e?.type === 'end' && typeof e.turn === 'number') talk.answers++;
    return e;
  };
}

const answers = (d: Director) => d.page.evaluate(() => (window as unknown as Listening).__talk.answers);

/**
 * Turns the conversation mode on and waits until its greeting is over. Call it in `open`, or in a
 * quiet `d.skip` for another Obeya within the video, to keep the greeting out of it.
 */
export async function startConversation(d: Director) {
  await d.page.evaluate(readAlong);
  // by the keyboard: on a busy machine a click took long enough to count as holding the button to talk
  const mic = d.page.locator('#mic');
  await mic.press('Enter');
  await d.page.locator('#mic[aria-pressed="true"]').waitFor();
  await mic.blur();
  await d.page.waitForFunction(() => (window as unknown as Listening).__talk.ready, undefined, { timeout: ANSWER_MS });
  // the greeting is decoded first, then played
  await d.wait(1000);
  await d.untilQuiet();
}

/**
 * The owner says `line`, and Obeya answers it to its end; `meanwhile` runs while it does (a ring
 * around what it says, say). The narration waits all the while.
 */
export async function ask(d: Director, line: OwnerLine, meanwhile?: () => Promise<unknown>) {
  await d.interlude(async () => {
    const before = await answers(d);
    await d.ownerSays(line);
    await meanwhile?.();
    await d.page.waitForFunction((n) => (window as unknown as Listening).__talk.answers > n, before, { timeout: ANSWER_MS });
    // its last sentence may still be on its way to the speakers
    await d.wait(500);
  });
}

/** The line in the strip above the microphone in which Obeya's answer shows. */
export const answer = (d: Director) => d.page.locator('.cv-line.obeya').last();
