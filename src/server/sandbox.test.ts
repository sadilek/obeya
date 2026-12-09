import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { cachesIn, osSandbox } from './sandbox';
import { spawnOutput } from './spawn';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const scratch = (name: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `obeya-${name}-`)));
  dirs.push(dir);
  return dir;
};

/** Runs a shell line in the sandbox. */
async function run(line: string, write: string[], cwd = write[0]!) {
  const { argv, ended } = await osSandbox.start({ argv: ['bash', '-c', line], write, cwd, env: process.env });
  try {
    return await spawnOutput(argv, { cwd, timeout: 20_000 });
  } finally {
    ended();
  }
}

// not within another sandbox (an agent's, running these tests)
const works = (await osSandbox.available()) && (await run('true', [tmpdir()]).then((r) => r.code === 0, () => false));

describe.skipIf(!works)("this machine's sandbox", () => {
  test('a command writes in the places it may, and the system refuses it any other', async () => {
    const work = scratch('in');
    const other = scratch('out');
    const r = await run(`echo in > ${work}/a.txt; echo out > ${other}/b.txt; echo out > ${homedir()}/.obeya-sandbox-test; cat ${work}/a.txt`, [work]);
    expect(r.stdout).toBe('in\n');
    expect(r.stderr).toMatch(/Operation not permitted|Read-only file system/);
    expect(existsSync(join(other, 'b.txt'))).toBe(false);
    expect(existsSync(join(homedir(), '.obeya-sandbox-test'))).toBe(false);
  });

  test('everything in the workspace is writable, what the sandbox runtime protects below its own directory too', async () => {
    const work = join(scratch('odd'), "a b's [x]*");
    mkdirSync(work);
    const r = await run('git init -q . && git config a.b c && mkdir .vscode && echo "{}" | tee .mcp.json > .vscode/settings.json && touch .git/hooks/x && echo done', [work]);
    expect([r.stdout, r.stderr]).toEqual(['done\n', '']);
  });

  test('what it starts writes no further than it does', async () => {
    const work = scratch('in');
    const other = scratch('out');
    await run(`(bash -c 'sleep 0.1; echo x > ${other}/late.txt; echo y > ${work}/late.txt' &) ; sleep 0.5`, [work]);
    expect(existsSync(join(other, 'late.txt'))).toBe(false);
    expect(readFileSync(join(work, 'late.txt'), 'utf8')).toBe('y\n');
  });

  test('its network and the temporary directory its environment names are the machine’s', async () => {
    const work = scratch('in');
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('reached') });
    const r = await run(`curl -s http://127.0.0.1:${server.port}; printf ' %s' "\${TMPDIR:-none}"`, [work]);
    void server.stop(true);
    expect(r.stdout).toBe(`reached ${process.env.TMPDIR ?? 'none'}`);
  });

  test("a start that fails says so", async () => {
    const work = scratch('in');
    const start = osSandbox.start({ argv: ['true'], write: [work], cwd: join(work, 'gone'), env: process.env });
    expect(start).rejects.toThrow('The sandbox did not start, so the agent did not start');
  });
});

test("package managers' caches all lie in the directory given", () => {
  expect(Object.values(cachesIn('/caches')).filter((d) => !d!.replaceAll('\\', '/').startsWith('/caches/'))).toEqual([]);
});
