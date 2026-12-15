import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claim, INSTANCE_FILE, recorded, release, restarting, running, takenOver } from './instance';
import { ownerHeaders } from './owner';
import { gitRepo, removeDir, until } from './testing';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'obeya-instance-'));
});
afterEach(() => removeDir(dir));

const entry = (pid: number, port: number) => ({ pid, port, url: `http://127.0.0.1:${port}`, version: '0.1.0' });

test('an entry is given up only by the process that wrote it', () => {
  claim(dir, entry(4242, 4417));
  expect(recorded(dir)).toEqual(entry(4242, 4417));
  release(dir, 1);
  expect(recorded(dir)?.pid).toBe(4242);
  release(dir, 4242);
  expect(recorded(dir)).toBeNull();
});

test('an Obeya that ended for the app to take it over leaves its entry marked, which runs on no more', async () => {
  claim(dir, { ...entry(4242, 4417), app: true });
  takenOver(dir, 1);
  expect(recorded(dir)?.takenOver).toBeUndefined();
  takenOver(dir, 4242);
  expect(recorded(dir)).toEqual({ ...entry(4242, 4417), app: true, takenOver: true });
  // its process is gone: a start serves the home
  expect(await running(dir, process.pid, 100)).toBeNull();
});

test('runs: a live process whose URL answers; not a dead one, not this one, nor a live one that stays silent', async () => {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json([]) });
  const other = Bun.spawn(['sleep', '30']);
  try {
    claim(dir, entry(other.pid, server.port!));
    expect(await running(dir)).toMatchObject({ pid: other.pid });
    // the server itself finds its own entry, which is no other Obeya
    expect(await running(dir, other.pid)).toBeNull();
    server.stop(true);
    // alive but silent past the grace, as when another program got the pid of an Obeya long gone
    expect(await running(dir, process.pid, 100)).toBeNull();
    other.kill();
    await other.exited;
    claim(dir, entry(other.pid, server.port!));
    expect(await running(dir)).toBeNull();
  } finally {
    server.stop(true);
    other.kill();
  }
});

test('an Obeya starting again is waited for past the grace, until its server answers', async () => {
  const other = Bun.spawn(['sleep', '30']);
  let server: ReturnType<typeof Bun.serve> | undefined;
  try {
    claim(dir, entry(other.pid, 1));
    restarting(dir, 1);
    // only the supervisor that wrote the entry marks it
    expect(recorded(dir)?.restarting).toBeUndefined();
    restarting(dir, other.pid);
    expect(recorded(dir)?.restarting).toBe(true);
    const found = running(dir, process.pid, 100, 5000);
    // past the look a quarter of a second on, when the usual grace is over
    await Bun.sleep(300);
    // the restarted server answers on another port and writes its own entry
    server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => Response.json([]) });
    claim(dir, entry(other.pid, server.port!));
    expect(await found).toMatchObject({ pid: other.pid, port: server.port });
    // one that does not come back counts as gone once the longer grace is over
    server.stop(true);
    restarting(dir, other.pid);
    expect(await running(dir, process.pid, 100, 200)).toBeNull();
  } finally {
    server?.stop(true);
    other.kill();
  }
});

test('a second Obeya on the same home ends and says where the first runs; the first stops over HTTP and gives up its entry', async () => {
  const repo = gitRepo(join(dir, 'repo'));
  const home = join(dir, 'home');
  const env = { ...process.env, OBEYA_HOME: home, OBEYA_SUPERVISED: '' };
  const main = join(import.meta.dir, 'main.ts');
  const first = Bun.spawn([process.execPath, main, repo, '--port', '0', '--idle-workers'], { env, stdout: 'pipe', stderr: 'pipe' });
  try {
    await until(() => recorded(home), 20_000);
    const i = recorded(home)!;
    // the supervisor, which stays across restarts
    expect(i.pid).toBe(first.pid);
    // only with the owner's key from its home (owner.ts)
    expect((await fetch(`${i.url}/api/canvases`)).status).toBe(401);
    expect((await fetch(`${i.url}/api/canvases`, { headers: ownerHeaders(home) })).ok).toBe(true);

    const second = Bun.spawn([process.execPath, main, repo, '--port', '0'], { env, stdout: 'pipe', stderr: 'pipe' });
    expect(await second.exited).toBe(1);
    const said = await new Response(second.stderr).text();
    expect(said).toContain(`already runs on ${home}, at ${i.url}`);
    // with a new link that signs a browser in
    const link = said.match(/Open it signed in: (\S+)/)![1]!;
    const signed = await fetch(link, { redirect: 'manual' });
    expect(signed.status).toBe(200);
    expect(await signed.text()).toContain('obeya-session');

    expect(await (await fetch(`${i.url}/api/stop`, { method: 'POST', headers: ownerHeaders(home) })).json()).toEqual({ stopping: true });
    expect(await first.exited).toBe(0);
    expect(existsSync(join(home, INSTANCE_FILE))).toBe(false);
  } finally {
    first.kill('SIGKILL');
  }
}, 30_000);
