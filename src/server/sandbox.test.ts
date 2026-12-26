import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { testingReady } from '../../plugin/lib/browsers.ts';
import { registerHost, sh } from './hosts';
import { cachesIn, hostSandbox, osSandbox, seatbeltProfile } from './sandbox';
import { spawnOutput } from './spawn';
import { executable, fakeSsh, removeDir, until } from './testing';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await removeDir(d);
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
    // a process of its own, which it waits for by what that writes
    await run(`(bash -c 'echo x > ${other}/late.txt; echo y > ${work}/late.txt' &) ; until [ -s ${work}/late.txt ]; do sleep 0.02; done`, [work]);
    expect(existsSync(join(other, 'late.txt'))).toBe(false);
    expect(readFileSync(join(work, 'late.txt'), 'utf8')).toBe('y\n');
  });

  test('its network and the temporary directory its environment names are the machine’s', async () => {
    const work = scratch('in');
    const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('reached') });
    try {
      const r = await run(`curl -s http://127.0.0.1:${server.port}; printf ' %s' "\${TMPDIR:-none}"`, [work]);
      expect(r.stdout).toBe(`reached ${process.env.TMPDIR ?? 'none'}`);
    } finally {
      await server.stop(true);
    }
  });

  // the browser an agent's checks and demos run in; a Mac fetches it with the first launch outside a sandbox
  test.skipIf(process.platform !== 'darwin' || !testingReady(chromium.executablePath()))('Chrome for Testing runs in it and takes a screenshot right after its start, under the profile for a host too', async () => {
    const work = scratch('in');
    // where agents may write too, and Chrome puts a socket whatever TMPDIR says
    const write = [work, realpathSync(execFileSync('getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim())];
    const lib = join(import.meta.dir, '../../plugin/lib/chromium.ts');
    writeFileSync(join(work, 'launch.ts'), `const { launchChromium } = await import(${JSON.stringify(lib)});
      const b = await launchChromium();
      const page = await b.newPage();
      await page.setContent('<p>drawn</p>');
      const shot = await page.screenshot().then((png) => png.length > 0, (e) => e.message);
      const metal = await page.evaluate(() => {
        const gl = document.createElement('canvas').getContext('webgl');
        return !!gl && /Metal/.test(gl.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL));
      });
      console.log(await page.innerText('p'), metal ? 'on the graphics card,' : 'in software,', shot);
      await b.close();
`);
    const { DEMO_CHROME: _, ...env } = process.env;
    const inside = { cwd: work, env: { ...env, TMPDIR: work }, timeout: 30_000 };
    const here = await osSandbox.start({ argv: [process.execPath, 'launch.ts'], write, cwd: work, env: inside.env });
    try {
      const argv = [process.execPath, 'launch.ts'];
      const [outside, ...within] = await Promise.all([argv, here.argv, ['/usr/bin/sandbox-exec', '-p', seatbeltProfile(write), ...argv]].map((a) => spawnOutput(a, inside)));
      // where Chrome has no graphics card to draw on (a virtual Intel Mac), its first screenshot fails outside a sandbox too
      const card = outside!.stdout.startsWith('drawn on the graphics card,');
      for (const r of within) expect(r.stdout, r.stderr).toMatch(card ? /^drawn on the graphics card, true\n$/ : /^drawn in software, /);
    } finally {
      here.ended();
    }
  }, 60_000);

  test("a start that fails says so", async () => {
    const work = scratch('in');
    const start = osSandbox.start({ argv: ['true'], write: [work], cwd: join(work, 'gone'), env: process.env });
    await expect(start).rejects.toThrow('The sandbox did not start, so the agent did not start');
  });
});

test("package managers' caches all lie in the directory given", () => {
  expect(Object.values(cachesIn('/caches')).filter((d) => !d!.replaceAll('\\', '/').startsWith('/caches/'))).toEqual([]);
});

/** A host that is this machine (`fakeSsh`), with programs of its own there first on its PATH. */
function fakeHost(programs: Record<string, string> = {}) {
  const dir = scratch('host');
  for (const [name, script] of Object.entries(programs)) executable(join(dir, 'home', '.local', 'bin', name), `#!/bin/sh\n${script}\n`);
  const name = `box${Math.random().toString(36).slice(2, 8)}`;
  return { name, dir, host: registerHost({ name, ssh: 'me@box', home: join(dir, 'obeya'), program: fakeSsh(dir) }) };
}

describe.skipIf(process.platform === 'win32')("a host's sandbox", () => {
  test.skipIf(!works || process.platform !== 'darwin')('a Mac there: a command writes in the places it may, and the system refuses it any other', async () => {
    const { host } = fakeHost();
    const sandbox = hostSandbox(host);
    expect(await sandbox.available()).toBe(true);
    const work = join(scratch('in'), "a b's [x]*");
    mkdirSync(work);
    const other = scratch('out');
    const { argv } = await sandbox.start({ argv: ['bash', '-c', `echo in > a.txt; echo out > ${other}/b.txt; cat a.txt`], write: [work], cwd: work, env: {} });
    const r = await host.run(argv, { cwd: work });
    expect(r.stdout).toBe('in\n');
    expect(r.stderr).toContain('Operation not permitted');
    expect(existsSync(join(other, 'b.txt'))).toBe(false);
  }, 20_000);

  /** bubblewrap as far as these tests need it: what it was started with goes to `log`, then it runs what follows `--`. */
  const bwrap = (log: string, refuses = 'false') => `[ "$1" = --new-session ] || exit 1\necho "$@" >> ${sh(log)}\ncase "$*" in ${refuses}) echo "bwrap: refused" >&2; exit 1 ;; esac\nwhile [ "$1" != -- ]; do shift; done; shift; exec "$@"`;

  test('Linux there: bubblewrap, where it runs something, with what keeps it from user namespaces where it takes that', async () => {
    const log = join(scratch('log'), 'bwrap');
    const { host, dir } = fakeHost({ uname: 'echo Linux', bwrap: bwrap(log) });
    // what a start-up file there prints is not taken for it
    executable(join(dir, 'ssh'), readFileSync(join(dir, 'ssh'), 'utf8').replace('#!/bin/sh', '#!/bin/sh\necho Welcome'));
    expect(await hostSandbox(host).available()).toBe(true);
    const { argv } = await hostSandbox(host).start({ argv: ['opencode', 'acp'], write: ['/w s', '/tmp'], cwd: '/', env: {} });
    // beside the graphics cards' devices
    expect(argv.filter((a, i) => a !== '--dev-bind-try' && argv[i - 1] !== '--dev-bind-try' && argv[i - 2] !== '--dev-bind-try')).toEqual([...'bwrap --new-session --die-with-parent --ro-bind / /'.split(' '), '--bind-try', '/w s', '/w s', '--bind-try', '/tmp', '/tmp', ...'--dev /dev --unshare-pid --unshare-user --cap-drop ALL --proc /proc --disable-userns -- opencode acp'.split(' ')]);
    expect(argv.join(' ')).toContain(' --dev /dev --dev-bind-try /dev/dri /dev/dri ');
    const old = fakeHost({ uname: 'echo Linux', bwrap: bwrap(log, '*--disable-userns*') });
    expect(await hostSandbox(old.host).available()).toBe(true);
    expect((await hostSandbox(old.host).start({ argv: ['true'], write: [], cwd: '/', env: {} })).argv).not.toContain('--disable-userns');
  }, 20_000);

  test('none there: Linux without bubblewrap, or where it may make no namespaces, and any other system', async () => {
    expect(await hostSandbox(fakeHost({ uname: 'echo Linux', bwrap: 'exit 127' }).host).available()).toBe(false);
    expect(await hostSandbox(fakeHost({ uname: 'echo FreeBSD' }).host).available()).toBe(false);
  }, 20_000);

  test('once found, the host counts as having it, for who asked before and finds none as well', async () => {
    const dir = scratch('asked');
    const asked = join(dir, 'once');
    const go = join(dir, 'go');
    const { host } = fakeHost({ uname: `if mkdir ${sh(asked)} 2>/dev/null; then until [ -e ${sh(go)} ]; do sleep 0.02; done; echo FreeBSD; else echo Darwin; fi` });
    await host.reachable();
    const first = hostSandbox(host).available();
    await until(() => existsSync(asked));
    expect(await hostSandbox(host).available()).toBe(true);
    // the first hears its own answer only now
    writeFileSync(go, '');
    expect(await first).toBe(true);
  }, 20_000);

  test('one that does not start there says so, on which host and why; a host that does not answer is no reason of the sandbox', async () => {
    const { host, name, dir } = fakeHost({ uname: 'echo Linux', bwrap: bwrap('/dev/null', '*/nowhere*') });
    const sandbox = hostSandbox(host);
    expect(await sandbox.available()).toBe(true);
    await expect(sandbox.start({ argv: ['true'], write: ['/nowhere'], cwd: '/', env: {} })).rejects.toThrow(`The sandbox on ${name} did not start, so the agent did not start: without it, nothing would keep what the agent runs inside its workspace (bwrap: refused)`);
    writeFileSync(join(dir, 'down'), '');
    await expect(sandbox.start({ argv: ['true'], write: [], cwd: '/', env: {} })).rejects.toThrow(`${name} does not answer`);
  }, 20_000);
});

/** A Seatbelt profile's rules, an operation with one filter each, without those a wider rule of the profile covers. */
function rulesOf(profile: string): Set<string> {
  // its expressions, as nested lists
  const tokens = profile.replace(/^;.*$/gm, '').match(/\(|\)|#?"(?:[^"\\]|\\.)*"|[^\s()"]+/g)!;
  type Expr = string | Expr[];
  const read = (): Expr[] => {
    const list: Expr[] = [];
    for (let t = tokens.shift(); t !== undefined && t !== ')'; t = tokens.shift()) list.push(t === '(' ? read() : t);
    return list;
  };
  const text = (e: Expr): string => (typeof e === 'string' ? e : `(${e.map(text).join(' ')})`);
  const rules = new Set<string>();
  for (const e of read() as Expr[][]) {
    // `(with message …)` only tags the log
    const filters = e.filter((f) => Array.isArray(f) && !(f[0] === 'with' && f[1] === 'message'));
    const ops = e.slice(1).filter((f) => typeof f === 'string');
    for (const op of ops) for (const f of filters.length ? filters : ['']) rules.add(`${text(e[0]!)} ${text(op)} ${text(f)}`.trim());
  }
  for (const r of rules) if (rules.has(r.split(' ').slice(0, 2).join(' ')) && r.split(' ').length > 2) rules.delete(r);
  return rules;
}

// an update of the sandbox runtime that changes its profile has the one for hosts changed as well
test.skipIf(!works || process.platform !== 'darwin')("the profile for a Mac there has the rules of the sandbox runtime's here", async () => {
  const { argv, ended } = await osSandbox.start({ argv: ['true'], write: ['/w'], cwd: '/', env: process.env });
  ended();
  // the shell undoes the quoting: the profile follows `-p`
  const said = await spawnOutput(['bash', '-c', `words() { while [ "$1" != -p ]; do shift; done; printf %s "$2"; }; words ${argv[2]!}`]);
  const runtime = rulesOf(said.stdout);
  // what it adds for itself, what it protects below its own directory, and the write rule it repeats for unlinking
  const own = (r: string) => /^(allow \S+ \(subpath "(\/private)?\/tmp\/claude"\)|allow \S+ \(subpath ".*\/(\.npm\/_logs|\.claude\/debug)"\)|deny file-write\S* \(|allow file-write-(unlink|create) )/.test(r);
  expect([...rulesOf(seatbeltProfile(['/w']))].sort()).toEqual([...runtime].filter((r) => !own(r)).sort());
});
