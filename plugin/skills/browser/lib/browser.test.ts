import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { program, removeDir } from '../../../../src/server/testing';
import { connect } from './browser.ts';

// Real browsers, run with plain Node as the skill's commands are; each start takes about a second.
const SCRIPT = join(import.meta.dir, 'browser.ts');

let dir: string;
let sessions: ChildProcess[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'obeya-browser-test-'));
  sessions = [];
});
afterEach(async () => {
  for (const s of sessions) s.kill();
  // the browser lets go of its profile there a moment after its session ends
  await removeDir(dir);
});

/** A stand-in for a Claude Code session's process: the browser lives as long as it does. */
function session(): number {
  const s = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  sessions.push(s);
  return s.pid!;
}

/** The skill's command in a session, with the temp directory of this test for its state. */
const browser = (pid: number | null, ...args: string[]) => browserWith({}, pid, ...args);

/** The same, with `extra` in its environment. */
async function browserWith(extra: Record<string, string>, pid: number | null, ...args: string[]): Promise<string> {
  const env: Record<string, string | undefined> = { ...process.env, TMPDIR: dir, TEMP: dir, TMP: dir, CLAUDE_PID: pid ? String(pid) : undefined, ...extra };
  // not spawnSync: a page this test serves has to be answered while the command waits for it
  const p = Bun.spawn(['node', SCRIPT, ...args], { env, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${args[0]} failed: ${err}${out}`);
  return out.trim();
}

const state = (pid: number) => join(dir, 'obeya-browser', `${pid}.json`);
const readState = (pid: number) => JSON.parse(readFileSync(state(pid), 'utf8')) as { port: number; pid: number; owner: number };

async function until(check: () => boolean | Promise<boolean>, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out');
    await Bun.sleep(100);
  }
}

const answers = (port: number) =>
  fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) }).then(
    (r) => r.ok,
    () => false,
  );

/** The pid and command line of the browser the process `holder` launched (POSIX `ps`; chrome://version is empty in Playwright's headless shell). */
function browserProcess(holder: number): { pid: number; command: string } {
  if (process.platform === 'win32') {
    const query = `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${holder}' | Where-Object { $_.CommandLine -like '*--remote-debugging-port*' } | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`;
    const [pid, ...command] = (Bun.spawnSync(['powershell', '-NoProfile', '-Command', query]).stdout.toString().trim().split(/\r?\n/)[0] ?? '').split(' ');
    return { pid: Number(pid), command: command.join(' ') };
  }
  const ps = Bun.spawnSync(['ps', '-A', '-o', 'pid=,ppid=,args=']).stdout.toString();
  const [pid, , ...command] = ps.split('\n').find((line) => line.trim().split(/\s+/)[1] === String(holder) && line.includes('--remote-debugging-port'))?.trim().split(/\s+/) ?? [];
  return { pid: Number(pid), command: command.join(' ') };
}

/** A mono 16-bit WAV of a 440 Hz tone. */
function tone(file: string, seconds = 1, rate = 48_000) {
  const samples = seconds * rate;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 16_000), 44 + i * 2);
  writeFileSync(file, buf);
}

/** Runs `use` with a server on 127.0.0.1 that answers every path with the HTML `page` gives for it. */
async function serving(page: (url: URL) => string, use: (port: number) => Promise<void>) {
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => new Response(page(new URL(req.url)), { headers: { 'content-type': 'text/html' } }) });
  try {
    await use(server.port!);
  } finally {
    server.stop(true);
  }
}

/** Waits in the page until its `log` has `n` entries, and gives them. */
const logged = (pid: number, tab: string, n: number) =>
  browser(pid, 'eval', `while (log.length < ${n}) await new Promise((r) => setTimeout(r, 20)); log`, '--tab', tab).then((out) => JSON.parse(out));

const PAGE = `data:text/html,<title>-</title><button id=b style="margin:200px" onclick="this.textContent='clicked '+event.isTrusted">go</button>
<script>addEventListener('keydown', e => document.title = 'down ' + e.code); addEventListener('keyup', e => document.title = 'up ' + e.code)</script>`;

/** A page's speechSynthesis speaks nothing in the session's browser, from its first script on, in its frames and the windows it opens too. */
const speaksNothing = (pid: number) =>
  serving(
    ({ pathname, port }) =>
      ({
        '/frame': `<script>parent.postMessage('frame ' + !!speechSynthesis.__silent, '*')</script>`,
        '/window': `<script>opener.log.push('window ' + !!speechSynthesis.__silent)</script>`,
      })[pathname] ??
      // the frame from another site (localhost, not 127.0.0.1) runs in a process of its own
      `<button id="go">go</button><button id="open" onclick="window.open('/window')">open</button><script>window.log = ['first ' + !!speechSynthesis.__silent]; addEventListener('message', (e) => log.push(e.data))</script><iframe src="http://localhost:${port}/frame"></iframe>`,
    async (port) => {
      const tab = await browser(pid, 'open', `http://127.0.0.1:${port}/`);
      expect(await logged(pid, tab, 2)).toEqual(['first true', 'frame true']);
      // spoken after a trusted click, it goes on as if said
      const said = await browser(pid, 'input', 'click:@#go', `eval:await new Promise((r) => { const u = new SpeechSynthesisUtterance('Lena'); u.onend = () => r('said'); u.onerror = (e) => r(e.error); speechSynthesis.speak(u) })`, '--tab', tab);
      expect(said).toBe('said');
      // a window the page opens has it from its first script on too
      await browser(pid, 'input', 'click:@#open', '--tab', tab);
      expect((await logged(pid, tab, 3))[2]).toBe('window true');
      await browser(pid, 'nav', 'data:text/html,<p>next</p>', '--tab', tab);
      expect(await browser(pid, 'eval', '!!speechSynthesis.__silent', '--tab', tab)).toBe('true');
    },
  );

describe('browser skill', () => {
  test('a session drives its own muted browser with trusted input, whose pages speak nothing, and it closes with the session', async () => {
    const pid = session();
    expect(await browser(pid, 'start', '--window-size', '1000,700')).toContain('muted');
    const { port, pid: holder } = readState(pid);
    const held = program(holder);
    expect(browserProcess(holder).command).toContain('--mute-audio');
    // start again in the same session: the same browser
    expect(await browser(pid, 'start')).toContain(`Already running on CDP port ${port}`);

    const tab = await browser(pid, 'open', PAGE);
    expect(await browser(pid, 'tabs')).toContain(tab);
    // on Windows the window's size holds its frame, whose width varies with the machine's settings
    const width = Number(await browser(pid, 'eval', 'innerWidth'));
    if (process.platform === 'win32') expect(width).toBeWithin(960, 1001);
    else expect(width).toBe(1000);
    // a key held with down: stays down until up:, across steps of one input
    const shot = join(dir, 'shot.png');
    const steps = await browser(pid, 'input', 'click:@#b', 'down:Space', 'wait:100', 'eval:document.title', 'up:Space', 'eval:document.title', `shot:${shot}`, '--tab', tab.slice(0, 6));
    expect(steps.split('\n')).toEqual(['down Space', 'up Space', `Screenshot saved to ${shot}.`]);
    expect(await browser(pid, 'text')).toBe('clicked true');
    expect(readFileSync(shot).subarray(1, 4).toString()).toBe('PNG');

    await speaksNothing(pid);

    // the session ends: its browser goes with it
    sessions[0]!.kill();
    await until(() => !held.runs());
    expect(await answers(port)).toBe(false);
    expect(existsSync(state(pid))).toBe(false);
    expect(existsSync(state(pid).replace('.json', '.log'))).toBe(false);
  }, 60_000);

  // hidden behind another tab, a page draws no frames and Chrome took 5 s to answer each click
  test('input brings its tab to the front: the page is visible and draws while it gets it', async () => {
    const pid = session();
    await browser(pid, 'start');
    const page = `data:text/html,<title>A</title><button id=b onclick="this.textContent+=' '+document.visibilityState">got</button><button id=open onclick="window.open('about:blank')">open</button>`;
    const a = await browser(pid, 'open', page);
    await browser(pid, 'open', 'data:text/html,<title>B</title>');
    // reading a tab leaves it where it is
    expect(await browser(pid, 'eval', 'document.visibilityState', '--tab', a)).toBe('hidden');
    expect(await browser(pid, 'eval', 'document.title')).toBe('B');

    const frame = 'eval:await new Promise((r) => requestAnimationFrame(() => r("drew")))';
    const hidden = 'eval:while (document.visibilityState !== "hidden") await new Promise((r) => setTimeout(r, 20)); "behind"';
    // the second click comes after the page has put a tab of its own in front
    const steps = await browser(pid, 'input', 'click:@#b', frame, 'click:@#open', hidden, 'click:@#b', frame, 'eval:b.textContent', '--tab', a);
    expect(steps.split('\n')).toEqual(['drew', 'behind', 'drew', 'got visible visible']);
    // the tab that got the input is now the one commands go to
    expect(await browser(pid, 'eval', 'document.title')).toBe('A');
    // a tab its last click opens stays in front
    await browser(pid, 'input', 'click:@#open', hidden, '--tab', a);
    expect(await browser(pid, 'eval', 'location.href')).toBe('about:blank');
    await browser(pid, 'stop');
  }, 60_000);

  // 30 s unless the environment says otherwise, which shortens it here
  test('an input step the page does not answer gives up in time, as eval does', async () => {
    const pid = session();
    const impatient = (...args: string[]) => browserWith({ OBEYA_BROWSER_TIMEOUT_MS: '500' }, pid, ...args).catch((e: Error) => e.message);
    await browser(pid, 'start');
    await browser(pid, 'open', 'data:text/html,<p>stuck</p>');
    // a page busy for good: neither command gets an answer from it
    expect(await impatient('input', 'eval:for (;;) {}')).toContain('input failed: Timeout waiting for Runtime.evaluate');
    expect(await impatient('eval', 'document.title')).toContain('Timeout waiting for Runtime.evaluate');
    await browser(pid, 'stop');
  }, 30_000);

  // as Chrome on Windows did at times while ending at `Browser.close`: `stop` waited its 30 s
  test('a command whose connection closes before the answer fails at once, and so does one sent after', async () => {
    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response('no', { status: 400 })),
      websocket: { message: (ws) => ws.close(1000) },
    });
    try {
      const connection = await connect(`ws://127.0.0.1:${server.port}/`);
      const started = performance.now();
      await expect(connection.send('Browser.close')).rejects.toThrow('closed');
      await expect(connection.send('Browser.getVersion')).rejects.toThrow('closed');
      expect(performance.now() - started).toBeLessThan(5000);
    } finally {
      server.stop(true);
    }
  });

  test('two sessions never share a browser; stop closes only its own', async () => {
    const a = session();
    const b = session();
    await Promise.all([browser(a, 'start'), browser(b, 'start')]);
    const [sa, sb] = [readState(a), readState(b)];
    const held = program(sa.pid);
    expect(sa.port).not.toBe(sb.port);
    await Promise.all([browser(a, 'open', 'data:text/html,<p>a</p>'), browser(b, 'open', 'data:text/html,<p>b</p>')]);
    expect(await Promise.all([browser(a, 'text'), browser(b, 'text')])).toEqual(['a', 'b']);

    expect(await browser(a, 'stop')).toBe('Browser stopped.');
    expect(held.runs()).toBe(false);
    expect(await answers(sa.port)).toBe(false);
    await expect(browser(a, 'text')).rejects.toThrow('run `start` first');
    expect(await browser(b, 'text')).toBe('b');
    await browser(b, 'stop');
  }, 30_000);

  test('a fake microphone plays the WAV into the page', async () => {
    const pid = session();
    const wav = join(dir, 'tone.wav');
    tone(wav);
    await browser(pid, 'start', '--fake-mic', wav);
    // the microphone is only there for a secure context, such as a page from localhost
    await serving(
      () => '<p>mic</p>',
      async (port) => {
        await browser(pid, 'open', `http://127.0.0.1:${port}/`);
        // the loudest frequency the page hears: the WAV's tone, not the fake device's own beep
        const heard = await browser(
          pid,
          'eval',
          `const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
           const ctx = new AudioContext(); await ctx.resume();
           const analyser = ctx.createAnalyser(); analyser.fftSize = 4096; ctx.createMediaStreamSource(stream).connect(analyser);
           const bins = new Float32Array(analyser.frequencyBinCount); let peak = -Infinity, at = 0;
           for (let i = 0; i < 20 && peak < -40; i++) {
             await new Promise(r => setTimeout(r, 100)); analyser.getFloatFrequencyData(bins);
             peak = Math.max(...bins); at = bins.indexOf(peak) * ctx.sampleRate / analyser.fftSize;
           }
           at`,
        );
        expect(Math.abs(Number(heard) - 440)).toBeLessThan(20);
      },
    );
    await browser(pid, 'stop');
  }, 30_000);

  test("playwright names the import of the Playwright it launches with, which a script anywhere runs, and the browsers", async () => {
    const out = (await browser(null, 'playwright')).split('\n');
    expect(out[0]).toMatch(/^import \{ chromium, firefox, webkit \} from "file:\/\/.+plugin\/lib\/playwright\.mjs";$/);
    expect(out.slice(1).map((l) => l.split(':')[0])).toEqual(['chromium', 'webkit', 'firefox']);
    expect(out[1]).toMatch(/^chromium: \S/);
    expect(out[1]).not.toContain('no browser');
    // a script outside any project with node_modules (the test's temp directory)
    const script = join(dir, 'probe.mjs');
    const phone = join(dir, 'phone.png');
    writeFileSync(
      script,
      `${out[0]}
console.log(typeof webkit.launch, typeof chromium.connectOverCDP);
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
await page.goto('data:text/html,<p>phone</p>');
await page.screenshot({ path: ${JSON.stringify(phone)} });
await browser.close();
`,
    );
    const p = Bun.spawnSync(['node', script], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
    expect({ code: p.exitCode, out: p.stdout.toString().trim(), err: p.stderr.toString() }).toEqual({ code: 0, out: 'function function', err: '' });
    const png = readFileSync(phone);
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([390, 844]);
  }, 60_000);
});
