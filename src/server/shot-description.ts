// What a screenshot shows, in words, for the conversation mode's answerer: none of the models that
// answer there sees images (the fast cloud models read text alone), so a screenshot the owner pasted
// into the field is described once, by a short request to Claude Haiku on the Claude login, and the
// answerer reads the description to decide whether the owner's words are about it.

import { tmpdir } from 'node:os';
import { ANSWERER_MODEL } from './answerer';
import type { AgentRuntime, AgentSession } from './runtime';

/** How long a description may take; after that the screenshot's content stays unknown. */
export const DESCRIBE_MS = 30_000;

const SYSTEM = `You describe a screenshot for a voice assistant that cannot see it and has to tell what the user's spoken words refer to. In two or three short sentences (at most 60 words), in English: what it shows (which app, page or dialog, which part of it, what stands out: an error, a highlighted or marked spot, an odd layout), and the visible text that matters (an error message, a title, a label, a value), quoted exactly; the rest only as much as tells what it is. Plain sentences: no preamble, no lists, no markdown.`;

/** The descriptions by file, once asked for: each screenshot is described once. */
const described = new Map<string, Promise<string | null>>();

/** What the screenshot `file` shows, in two or three sentences; null where no description came (Claude not logged in, an error, too slow). */
export function describeShot(runtime: AgentRuntime, file: string, ms = DESCRIBE_MS): Promise<string | null> {
  let d = described.get(file);
  if (d) return d;
  d = ask(runtime, file, ms);
  described.set(file, d);
  // one that failed may be asked for again, by a later conversation
  void d.then((text) => text === null && described.get(file) === d && described.delete(file));
  return d;
}

function ask(runtime: AgentRuntime, file: string, ms: number): Promise<string | null> {
  return new Promise((resolve) => {
    let text = '';
    let done = false;
    let session: AgentSession | undefined;
    const end = (result: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      session?.close();
      resolve(result);
    };
    const timer = setTimeout(() => end(null), ms);
    try {
      session = runtime.start(
        {
          cwd: tmpdir(),
          system: SYSTEM,
          harness: 'claude',
          model: ANSWERER_MODEL,
          tools: [],
          // a short answer as fast as it comes, with no settings of any repository's
          talker: true,
          untrusted: true,
          onEvent: (e) => {
            if (e.type === 'delta') text += e.text;
            else if (e.type === 'error') end(null);
            else if (e.type === 'idle') end(text.trim() || null);
          },
        },
        'Describe this screenshot.',
        [file],
      );
    } catch {
      // the harness did not start: not known, and asked for again later
      return end(null);
    }
    if (done) session.close();
  });
}
