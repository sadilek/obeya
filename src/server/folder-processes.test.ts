import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { endLine, endProcessesIn, interactive, listing, localProcesses, ownLine, parsePosix, type Running, runsFrom, toEnd } from './folder-processes';
import { onHost, registerHost } from './hosts';
import { spawnOutput } from './spawn';
import { fakeSsh, leftBehind, type Program, removeDir, until, withListing } from './testing';

const proc = (o: Partial<Running>): Running => ({ pid: 1, ppid: 0, exe: '', cmd: '', cwd: '', card: '', ...o });

describe('runsFrom', () => {
  const dir = 'D:\\obeya\\workspaces\\campus\\3c79a644';
  test('a program in the folder, a working directory in it, a script it names', () => {
    expect(runsFrom(proc({ exe: `${dir}\\pocketbase\\pocketbase.exe` }), [dir], true)).toBe(true);
    expect(runsFrom(proc({ exe: 'C:\\Program Files\\nodejs\\node.exe', cwd: `${dir}\\server\\`, cmd: 'node index.mjs' }), [dir], true)).toBe(true);
    expect(runsFrom(proc({ exe: 'C:\\Program Files\\nodejs\\node.exe', cmd: `"C:\\Program Files\\nodejs\\node.exe" ${dir.replace(/\\/g, '/')}/node_modules/vite/bin/vite.js` }), [dir], true)).toBe(true);
    expect(runsFrom(proc({ cwd: dir.toUpperCase() }), [dir], true)).toBe(true);
  });

  test('not a folder whose name begins the same, nor one that names it in passing', () => {
    expect(runsFrom(proc({ cwd: `${dir}0\\` }), [dir], true)).toBe(false);
    expect(runsFrom(proc({ cmd: `grep x ${dir}0\\file` }), [dir], true)).toBe(false);
    expect(runsFrom(proc({ cmd: `echo foo${dir}` }), [dir], true)).toBe(false);
    expect(runsFrom(proc({ cwd: '/home/me/ws/1/', cmd: 'vite' }), ['/home/me/ws/1'], false)).toBe(true);
    expect(runsFrom(proc({ cwd: '/home/me/ws/10' }), ['/home/me/ws/1'], false)).toBe(false);
  });

  test('a command line that only names a file there is not the folder\'s: an editor, an ssh session', () => {
    const ws = '/home/me/ws/1';
    expect(runsFrom(proc({ cwd: '/home/me', cmd: `vim ${ws}/app.ts /home/me/notes.md` }), [ws], false)).toBe(false);
    expect(runsFrom(proc({ cwd: '/home/me', cmd: `ssh other 'cd ${ws} && node server.js'` }), [ws], false)).toBe(false);
    expect(runsFrom(proc({ cwd: '/', cmd: `${ws}/bin/server --port 3000` }), [ws], false)).toBe(true);
    expect(runsFrom(proc({ cwd: '/', cmd: `node --inspect ${ws}/server.js` }), [ws], false)).toBe(true);
    expect(runsFrom(proc({ cwd: 'C:\\Users\\me', cmd: `"C:\\Program Files\\nodejs\\node.exe" "${dir}\\server.mjs"` }), [dir], true)).toBe(true);
  });

  test('a folder whose path has a space, which ps gives without quotes', () => {
    const ws = '/home/me/My Work/1';
    expect(runsFrom(proc({ cwd: '/', cmd: `node ${ws}/server.js` }), [ws], false)).toBe(true);
  });

  test('the folder by the path its links lead to (macOS: /var is /private/var)', () => {
    const dirs = ['/var/folders/x/ws', '/private/var/folders/x/ws'];
    expect(runsFrom(proc({ cwd: '/private/var/folders/x/ws' }), dirs, false)).toBe(true);
    expect(runsFrom(proc({ cwd: '/', cmd: 'node /private/var/folders/x/ws/server.js' }), dirs, false)).toBe(true);
  });

  test("a runtime's words are what it runs, after flags that take one of their own", () => {
    const ws = '/home/me/ws/1';
    expect(runsFrom(proc({ cwd: '/', cmd: `node --require /opt/preload.js ${ws}/server.js` }), [ws], false)).toBe(true);
    expect(runsFrom(proc({ cwd: '/', cmd: `node --title myapp ${ws}/server.js` }), [ws], false)).toBe(true);
    expect(runsFrom(proc({ cwd: '/', cmd: `node --import=${ws}/setup.mjs app` }), [ws], false)).toBe(true);
    expect(runsFrom(proc({ cwd: '/', cmd: 'node /opt/other/server.js' }), [ws], false)).toBe(false);
  });

  test("a terminal opened in the folder is someone's, a shell running a script there the app's", () => {
    const ws = '/home/me/ws/1';
    for (const cmd of ['-zsh', '/bin/bash -l', 'zsh -i', '/bin/bash --init-file /dev/null -i', '"C:\\Windows\\system32\\cmd.exe"', 'pwsh.exe -NoLogo']) expect(interactive(proc({ cmd }))).toBe(true);
    for (const cmd of ['sh -c npm run dev', 'bash /srv/run.sh', 'sh ./run.sh', 'cmd.exe /c start.cmd', 'node index.mjs']) expect(interactive(proc({ cmd }))).toBe(false);
    expect(runsFrom(proc({ cwd: ws, cmd: '-zsh' }), [ws], false)).toBe(false);
    expect(runsFrom(proc({ cwd: ws, cmd: 'sh ./run.sh' }), [ws], false)).toBe(true);
  });
});

test("a host's listing: the folder's real path, the listing's own shell, though its command line in ps names the markers again", () => {
  const out = ['/private/srv/ws/1', '--- self 50', `   50     9 sh -c cd /srv/ws/1; echo "--- self $$"; ps; echo '--- dirs'`, '   51    50 ps axww', '--- dirs', 'p50', 'n/', ''].join('\n');
  expect(listing(out)).toEqual({
    real: '/private/srv/ws/1',
    self: 50,
    all: [
      { pid: 50, ppid: 9, exe: '', cmd: `sh -c cd /srv/ws/1; echo "--- self $$"; ps; echo '--- dirs'`, cwd: '/', card: '' },
      { pid: 51, ppid: 50, exe: '', cmd: 'ps axww', cwd: '', card: '' },
    ],
  });
});

test('what a process from the folder started ends with it, wherever it works; Obeya\'s own line stays', () => {
  const ws = '/home/me/ws/1';
  const all = [
    proc({ pid: 10, ppid: 1, cmd: 'obeya', cwd: '/home/me' }),
    proc({ pid: 11, ppid: 10, cmd: 'claude', cwd: ws }),
    proc({ pid: 20, ppid: 1, cmd: 'node server.js', cwd: ws }),
    proc({ pid: 21, ppid: 20, cmd: '/usr/bin/postgres -D /tmp/db', cwd: '/tmp' }),
    proc({ pid: 22, ppid: 21, cmd: 'postgres: writer', cwd: '/tmp' }),
    proc({ pid: 30, ppid: 1, cmd: 'node other.js', cwd: '/home/me/ws/2' }),
  ];
  expect(toEnd(all, [ws], false, new Set([10, 11])).toSorted()).toEqual([20, 21, 22]);
});

test('a process older than the one whose ID its parent had is no child of that one: Windows gave the ID to another', () => {
  const ws = 'C:\\ws\\1';
  const all = [
    proc({ pid: 4, ppid: 12, cmd: 'obeya', started: 300 }),
    // what Obeya's own ID and its parent's belonged to before
    proc({ pid: 8, ppid: 4, cmd: 'node server.js', cwd: ws, started: 200 }),
    proc({ pid: 12, cmd: 'node server.js', cwd: ws, started: 400 }),
    proc({ pid: 16, ppid: 12, cmd: 'esbuild', started: 400 }),
    proc({ pid: 20, ppid: 12, cmd: "the owner's", started: 100 }),
    // one Windows does not tell of
    proc({ pid: 24, ppid: 16, cmd: 'cmd /c' }),
  ];
  const own = ownLine(all, 4);
  expect([...own]).toEqual([4]);
  expect(toEnd(all, [ws], true, own).toSorted((a, b) => a - b)).toEqual([8, 12, 16, 24]);
});

test("with a card: what it started there ends, the owner's and another card's stay", () => {
  const ws = '/home/me/ws/1';
  const all = [
    proc({ pid: 20, cmd: 'node server.js', cwd: ws, card: 'a' }),
    // what it started, its environment cleared
    proc({ pid: 21, ppid: 20, cmd: 'postgres', cwd: '/tmp' }),
    proc({ pid: 30, cmd: 'node server.js', cwd: ws }),
    proc({ pid: 31, ppid: 30, cmd: 'esbuild', cwd: ws }),
    proc({ pid: 40, cmd: 'node server.js', cwd: ws, card: 'b' }),
    // the card's, at work elsewhere
    proc({ pid: 50, cmd: 'node server.js', cwd: '/home/me/ws/2', card: 'a' }),
    // a shell macOS tells no environment of, known by what it started; the owner's is not
    proc({ pid: 60, cmd: 'sh dev.sh', cwd: ws, card: null }),
    proc({ pid: 61, ppid: 60, cmd: 'sh serve.sh', cwd: ws, card: null }),
    proc({ pid: 62, ppid: 61, cmd: 'node server.js', cwd: ws, card: 'a' }),
    proc({ pid: 70, cmd: 'sh dev.sh', cwd: ws, card: null }),
    proc({ pid: 71, ppid: 70, cmd: 'node server.js', cwd: ws }),
  ];
  const ends = (card?: string) => toEnd(all, [ws], false, new Set(), card).toSorted();
  expect(ends('a')).toEqual([20, 21, 60, 61, 62]);
  expect(ends('b')).toEqual([40]);
  expect(ends('c')).toEqual([]);
  expect(ends()).toEqual([20, 21, 30, 31, 40, 60, 61, 62, 70, 71]);
});

test('parsePosix reads ps, /proc and lsof', () => {
  const out = [
    '  101     1 /usr/bin/node /srv/ws/1/node_modules/.bin/vite',
    '  102     1 node index.mjs',
    '  103   102 -bash',
    '--- dirs',
    'lrwxrwxrwx 1 me me 0 Nov  6 10:00 /proc/102/cwd -> /srv/ws/1/server',
    'lrwxrwxrwx 1 me me 0 Nov  6 10:00 /proc/101/exe -> /usr/bin/node (deleted)',
    'p103',
    'fcwd',
    'n/home/me',
    '--- programs',
    '  103 /bin/bash',
    '--- cards',
    '/proc/101/environ:OBEYA_CARD=card-a',
    '102 card-b',
    '103 ?',
    '',
  ].join('\n');
  expect(parsePosix(out)).toEqual([
    { pid: 101, ppid: 1, exe: '/usr/bin/node', cmd: '/usr/bin/node /srv/ws/1/node_modules/.bin/vite', cwd: '', card: 'card-a' },
    { pid: 102, ppid: 1, exe: '', cmd: 'node index.mjs', cwd: '/srv/ws/1/server', card: 'card-b' },
    { pid: 103, ppid: 102, exe: '/bin/bash', cmd: '-bash', cwd: '/home/me', card: null },
  ]);
});

test("ends what a card started in the folder, not the owner's or another card's; a folder that goes, what runs from it, whoever started it, and nothing outside it", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cards-')));
  const ws = join(root, 'ws');
  mkdirSync(join(ws, 'server'), { recursive: true });
  mkdirSync(join(root, 'ws2'));
  // Windows is no host
  const hosted = process.platform !== 'win32';
  if (hosted) registerHost({ name: 'cardbox', ssh: 'me@box', home: join(root, 'home'), program: fakeSsh(join(root, 'net')) });
  const ready = join(ws, 'ready');
  const [mine, retitled, others, owners, outside] = await Promise.all([
    leftBehind(join(ws, 'server'), { card: 'card-a' }),
    // as Next's dev server does: on macOS `ps` then no longer shows its environment
    leftBehind(ws, { card: 'card-a', code: `process.title = 'next-server (v14)'; require('fs').writeFileSync(${JSON.stringify(ready)}, ''); setInterval(() => {}, 1000)` }),
    leftBehind(ws, { card: 'card-b' }),
    leftBehind(ws),
    leftBehind(join(root, 'ws2')),
  ]);
  const all = [mine, retitled, others, owners, outside];
  const ends = async (path: string, programs: Program[], card?: string) => {
    expect((await endProcessesIn(path, card)).toSorted()).toEqual(programs.map((p) => p.pid).toSorted());
    await until(() => !programs.some((p) => p.runs()), 5000);
  };
  try {
    await until(() => existsSync(ready), 5000);
    // on Windows each is told apart from an earlier process of its ID by its start
    if (!hosted) {
      const now = Date.now();
      const started = (await localProcesses()).filter((p) => all.some((q) => q.pid === p.pid)).map((p) => Math.abs(now - (p.started ?? 0)) < 60_000);
      expect(started).toEqual(all.map(() => true));
    }
    await ends(hosted ? onHost('cardbox', ws) : ws, [others], 'card-b');
    expect([mine, retitled, owners, outside].map((p) => p.runs())).toEqual([true, true, true, true]);
    await ends(ws, [mine, retitled], 'card-a');
    expect([owners, outside].map((p) => p.runs())).toEqual([true, true]);
    await ends(ws, [owners]);
    expect(outside.runs()).toBe(true);
  } finally {
    // the run's temp directory goes after the tests: on Windows not while a process works in it
    for (const p of all) p.end();
    for (let i = 0; i < 50 && all.some((p) => p.runs()); i++) await Bun.sleep(100);
    // Windows lets go of a dead process's working directory a moment later
    await removeDir(root);
  }
}, 30_000);

test.skipIf(process.platform !== 'win32')('on Windows a program is left alone that got the number of a listed one since', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'since-')));
  const [listed, since] = await Promise.all([leftBehind(root), leftBehind(root)]);
  try {
    const ended = await withListing((p) => (p.pid === since.pid ? { started: p.started! - 1000 } : {}), () => endProcessesIn(root));
    expect(ended).toEqual([listed.pid]);
    expect([listed.runs(), since.runs()]).toEqual([false, true]);
  } finally {
    for (const p of [listed, since]) p.end();
    await removeDir(root);
  }
}, 30_000);

test.skipIf(process.platform === 'win32')('a host ends processes as soon as they go, and kills what does not go in time', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'ends-')));
  const ready = join(root, 'ready');
  const [goes, stays] = await Promise.all([
    leftBehind(root),
    leftBehind(root, { code: `process.on('SIGTERM', () => {}); require('fs').writeFileSync(${JSON.stringify(ready)}, ''); setInterval(() => {}, 1000)` }),
  ]);
  try {
    await until(() => existsSync(ready), 5000);
    // with the whole minute it would wait for one that stays
    expect((await spawnOutput(['sh', '-c', endLine([goes.pid], 60_000)], { timeout: 20_000 })).code).toBe(0);
    expect(goes.runs()).toBe(false);
    // one of them gone already does not cut the other's time short
    const start = performance.now();
    await spawnOutput(['sh', '-c', endLine([goes.pid, stays.pid], 300)], { timeout: 20_000 });
    expect(performance.now() - start).toBeGreaterThan(300);
    await until(() => !stays.runs(), 5000);
  } finally {
    for (const p of [goes, stays]) p.end();
    await removeDir(root);
  }
}, 30_000);
