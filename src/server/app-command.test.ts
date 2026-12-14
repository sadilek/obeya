import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAppCommand } from './app-command';
import { spawnOutput } from './spawn';

const WINDOWS = process.platform === 'win32';
const ROOT = join(import.meta.dir, '../..');

let ws: string;
beforeEach(() => {
  ws = realpathSync(mkdtempSync(join(tmpdir(), 'obeya-app-test-')));
});
afterEach(() => rmSync(ws, { recursive: true, force: true }));

describe('an app command', () => {
  test("gets none of Obeya's environment but what a program needs, and the card's mark", async () => {
    process.env.OBEYA_TEST_TOKEN = 'ghp_secret';
    try {
      const { output } = await runAppCommand(ws, WINDOWS ? 'set' : 'env', { card: 'card-1' });
      expect(output).not.toContain('ghp_secret');
      expect(output).toMatch(/^OBEYA_CARD=card-1/m);
      expect(output).toMatch(/^PATH=/im);
    } finally {
      delete process.env.OBEYA_TEST_TOKEN;
    }
  });

  test('does not run where the workspace has another program than the owner trusted', async () => {
    writeFileSync(join(ws, 'stop.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync('ran', '');`);
    const trusted = async () => ({ 'stop.mjs': 'console.log("stopped")' });
    expect(await runAppCommand(ws, 'node stop.mjs', { trusted })).toEqual({ ok: false, output: '', refused: 'changed' });
    expect(existsSync(join(ws, 'ran'))).toBe(false);
    writeFileSync(join(ws, 'stop.mjs'), 'console.log("stopped")\n');
    expect(await runAppCommand(ws, 'node stop.mjs', { trusted })).toEqual({ ok: true, output: 'stopped' });
  });

  test('a hung one ends, and leaves nothing behind', async () => {
    const before = readdirSync(tmpdir()).filter((f) => /^obeya-app-[^t]/.test(f));
    expect(await runAppCommand(ws, WINDOWS ? 'ping -n 30 127.0.0.1 >nul' : 'sleep 30', { timeout: 300 })).toMatchObject({ ok: false });
    expect(readdirSync(tmpdir()).filter((f) => /^obeya-app-[^t]/.test(f) && !before.includes(f)).length).toBeLessThanOrEqual(1);
  });
});

/** Whether this machine's sandbox starts: not within another (an agent's, running these tests). */
const boxed = !WINDOWS && (await spawnOutput(process.platform === 'darwin' ? ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)', '/usr/bin/true'] : ['bwrap', '--ro-bind', '/', '/', '--unshare-user', 'true']).then((r) => r.code === 0, () => false));

describe.skipIf(!boxed)("an app command in this machine's sandbox", () => {
  test('writes in the workspace and the temporary directory, nowhere else', async () => {
    // the temporary directory is open: what is not lies in this checkout
    const closed = mkdtempSync(join(ROOT, '.obeya-app-test-'));
    try {
      mkdirSync(join(closed, 'ws'));
      const r = await runAppCommand(join(closed, 'ws'), 'echo in > in.txt; f=$(mktemp) && echo tmp > "$f" && cat in.txt "$f" && rm "$f"; echo out > ../out.txt');
      expect(r.ok).toBe(false);
      expect(r.output).toContain('in\ntmp');
      expect(r.output).toMatch(/Operation not permitted|Read-only file system/);
      expect(readdirSync(closed)).toEqual(['ws']);
    } finally {
      rmSync(closed, { recursive: true, force: true });
    }
  });

  test('ends a process that runs outside, and reaches a server there', async () => {
    const app = Bun.spawn(['sleep', '100']);
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('reached') });
    try {
      expect(await runAppCommand(ws, `ps -p ${app.pid} -o comm= && kill ${app.pid} && curl -s http://127.0.0.1:${server.port}`)).toEqual({ ok: true, output: 'sleep\nreached' });
      await app.exited;
      expect(app.signalCode).toBe('SIGTERM');
    } finally {
      app.kill();
      void server.stop(true);
    }
  });

  test('runs where Obeya cannot tell what it runs', async () => {
    writeFileSync(join(ws, 'built.mjs'), 'console.log("ran")');
    expect(await runAppCommand(ws, 'node built.mjs', { trusted: async () => ({}) })).toEqual({ ok: true, output: 'ran' });
  });
});

describe.skipIf(WINDOWS)('an app command on a machine without a sandbox', () => {
  const path = process.env.PATH;
  beforeEach(() => {
    // a system of which Obeya knows no sandbox
    const bin = join(ws, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'uname'), '#!/bin/sh\necho Other\n');
    chmodSync(join(bin, 'uname'), 0o755);
    process.env.PATH = `${bin}:${path}`;
  });
  afterEach(() => {
    process.env.PATH = path;
  });

  test('runs only where its program is known to be the one the owner trusted', async () => {
    writeFileSync(join(ws, 'stop.mjs'), 'console.log("stopped")');
    expect(await runAppCommand(ws, 'node stop.mjs', { trusted: async () => ({ 'stop.mjs': 'console.log("stopped")' }) })).toEqual({ ok: true, output: 'stopped' });
    expect(await runAppCommand(ws, 'echo stopped', { trusted: async () => ({}) })).toEqual({ ok: true, output: 'stopped' });
    for (const trusted of [{}, { 'stop.mjs': 'console.log("stopped")' }]) expect(await runAppCommand(ws, 'node stop.mjs && npx other', { trusted: async () => trusted as Record<string, string> })).toEqual({ ok: false, output: '', refused: 'open' });
  });
});
