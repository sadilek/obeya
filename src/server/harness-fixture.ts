// What the tests of agents on another program than Claude Code share (codex.test.ts, gemini.test.ts,
// opencode.test.ts, opencode-hosts.test.ts): a session on the stand-in for that program.

import { afterEach } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { AgentEvent, AgentSession, AgentSpec } from './runtime';
import type { Sandbox } from './sandbox';
import { removeDir } from './testing';

/** A machine without a sandbox: what most of these tests run on. */
export const NO_SANDBOX: Sandbox = { available: async () => false, start: () => Promise.reject(new Error('there is none')) };

/** The sessions and directories a test makes: closed, then removed after it. `scratch` makes a directory named with `prefix`. */
export function sessionsAndDirs(prefix: string) {
  const sessions: AgentSession[] = [];
  const dirs: string[] = [];
  afterEach(async () => {
    for (const s of sessions.splice(0)) s.close();
    for (const d of dirs.splice(0)) await removeDir(d);
  });
  const scratch = () => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
  return { sessions, dirs, scratch };
}

/** What a test's agent is started with (`o` goes before the defaults), with readers of what it reported and of what the stand-in was asked, which it writes to `log`. */
export function testAgent(o: Partial<AgentSpec> & { cwd: string }, log: string) {
  const events: AgentEvent[] = [];
  const spec: AgentSpec = {
    system: 'You are a test agent.',
    tools: [{ name: 'report', description: 'A status line.', schema: { status: z.string() }, run: (a) => `shown: ${a.status}` }],
    onEvent: (e) => events.push(e),
    ...o,
  };
  const requests = () => {
    try {
      return readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as { method: string; params: Record<string, any> });
    } catch {
      return [];
    }
  };
  const texts = () => events.flatMap((e) => (e.type === 'text' ? [e.text] : []));
  const idles = () => events.filter((e) => e.type === 'idle').length;
  return { spec, events, requests, texts, idles };
}
