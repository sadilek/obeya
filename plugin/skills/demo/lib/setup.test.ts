import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserPaths, checkSetup, describeSetup, installHint, linuxFamily, type SetupCheck } from './setup.ts';

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'obeya-demo-setup-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/**
 * Programs that answer `out` for their version, without a process: a probe of programs written
 * moments ago hung on macOS runners past every timeout, while macOS checked them before their first run.
 */
const answering =
  (programs: Record<string, string>) =>
  async (cmd: string): Promise<string | null> =>
    programs[cmd] ?? null;

describe('demo setup', () => {
  test('says how to install each piece on each platform', () => {
    for (const id of ['node', 'playwright', 'browser', 'ffmpeg', 'uv', 'voice'] as const)
      for (const [platform, arch, family] of [['darwin', 'arm64', null], ['win32', 'x64', null], ['linux', 'x64', 'apt'], ['linux', 'arm64', 'dnf'], ['linux', 'x64', null]] as const) {
        const hint = installHint(id, platform, arch, family);
        expect([id, platform, arch, family, !!hint && (hint.commands.length > 0 || !!hint.url)]).toEqual([id, platform, arch, family, true]);
      }
    // Fedora's own ffmpeg has no libx264
    expect(installHint('ffmpeg', 'linux', 'x64', 'dnf')?.url).toContain('rpmfusion');
    // no Chrome for Linux on ARM: Playwright's own Chromium
    expect(installHint('browser', 'linux', 'arm64')).toEqual({ commands: [expect.stringContaining('playwright-core install --with-deps chromium')] });
  });

  test('tells the Linux family by /etc/os-release', () => {
    expect(linuxFamily('ID=ubuntu\nID_LIKE=debian\n')).toBe('apt');
    expect(linuxFamily('ID="fedora"\n')).toBe('dnf');
    expect(linuxFamily('ID=rocky\nID_LIKE="rhel centos fedora"\n')).toBe('dnf');
    expect(linuxFamily('ID=arch\n')).toBe('pacman');
    expect(linuxFamily('ID=alpine\n')).toBeNull();
    expect(linuxFamily('')).toBeNull();
  });

  test('looks for Chrome and Edge where Playwright does: on Windows the user\'s install first', () => {
    const edge = browserPaths('msedge', 'win32', { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local', PROGRAMFILES: 'C:\\Program Files' });
    expect(edge.map((p) => p.split('\\Microsoft')[0])).toEqual(['C:\\Users\\a\\AppData\\Local', 'C:\\Program Files']);
    expect(browserPaths('chrome', 'freebsd', {})).toEqual([]);
  });

  test('finds nothing on an empty PATH, and says how to install each', async () => {
    const check = await checkSetup({ language: 'de', voice: 'piper' }, { env: { PATH: join(dir, 'none'), HOME: dir, DEMO_CHROME: join(dir, 'no-chrome') }, home: dir });
    const by = Object.fromEntries(check.items.map((i) => [i.id, i]));
    for (const id of ['node', 'ffmpeg', 'uv', 'browser', 'voice'] as const) {
      expect(by[id]?.state).toBe('missing');
      expect(by[id]?.install).toBeDefined();
    }
    expect(by.voice?.found).toContain('Piper');
    expect(by.voice?.mb).toBeGreaterThan(0);
    expect(by.playwright?.state).toBe('ok');
  });

  test('a silent demo needs neither uv nor a voice', async () => {
    const check = await checkSetup({ language: 'de', voice: 'none' }, { env: { PATH: join(dir, 'none'), HOME: dir }, home: dir, narrationOnly: true });
    expect(check.items.map((i) => i.id)).toEqual(['node', 'ffmpeg']);
  });

  test('a voice Obeya holds on its own machine counts as there for a worker on another one', async () => {
    const env = { PATH: join(dir, 'none'), HOME: dir, DEMO_CHROME: join(dir, 'no-chrome') };
    const voice = async (more: Record<string, string>, voice: 'qwen3' | 'piper' = 'qwen3') =>
      (await checkSetup({ language: 'de', voice }, { env: { ...env, ...more }, home: dir, narrationOnly: true })).items.find((i) => i.id === 'voice');
    expect((await voice({}))?.state).toBe('missing');
    expect(await voice({ OBEYA_HOLDS_VOICE: '1', OBEYA_URL: 'http://127.0.0.1:41234' })).toMatchObject({ state: 'ok', found: 'qwen3 (held by Obeya)' });
    // Piper is not held: it runs with each render
    expect((await voice({ OBEYA_HOLDS_VOICE: '1', OBEYA_URL: 'http://127.0.0.1:41234' }, 'piper'))?.state).toBe('missing');
  });

  test('takes an old Node and an ffmpeg without libx264 as missing', async () => {
    const run = answering({ node: 'v20.11.0', ffmpeg: 'ffmpeg version 6.1 Copyright\n V..... libopenh264', uv: 'uv 0.8.0 (abc)' });
    const check = await checkSetup({ language: 'de', voice: 'say' }, { env: { HOME: dir }, home: dir, narrationOnly: true, run });
    expect(check.items.map((i) => i.id)).toEqual(['node', 'ffmpeg', 'uv', 'voice']);
    const by = Object.fromEntries(check.items.map((i) => [i.id, i]));
    expect(by.node).toMatchObject({ state: 'missing', found: 'v20.11.0', need: '>= 22.18' });
    expect(by.ffmpeg).toMatchObject({ state: 'missing', found: '6.1', need: 'libx264' });
    expect(by.uv).toMatchObject({ state: 'ok', found: '0.8.0' });
    expect(by.voice).toMatchObject({ state: 'ok', found: 'say' });
  });

  test('takes a current Node and an ffmpeg with libx264', async () => {
    const run = answering({ node: 'v24.1.0', ffmpeg: 'ffmpeg version 7.1 Copyright\n V....D libx264  H.264', uv: 'uv 0.8.0' });
    const check = await checkSetup({ language: 'de', voice: 'say' }, { env: { HOME: dir }, home: dir, narrationOnly: true, run });
    expect(check.items.filter((i) => i.state === 'missing')).toEqual([]);
  });

  test('prints what is missing with the commands under it', () => {
    const check: SetupCheck = {
      platform: 'linux',
      arch: 'x64',
      items: [
        { id: 'node', state: 'ok', found: 'v24.1.0' },
        { id: 'ffmpeg', state: 'missing', found: '6.1', need: 'libx264', install: { commands: ['sudo apt install ffmpeg'] } },
        { id: 'uv', state: 'ok', found: '0.8.0' },
      ],
    };
    const lines = describeSetup(check).split('\n');
    // the command right under what it installs, and the missing pieces named at the end
    expect(lines[lines.findIndex((l) => l.includes('✗ ffmpeg')) + 1]!.trim()).toBe('sudo apt install ffmpeg');
    expect(lines.filter((l) => l.includes('✓')).map((l) => l.trim().split(/\s+/)[1])).toEqual(['node', 'uv']);
    expect(lines.at(-1)).toStartWith('Missing: ffmpeg.');
  });
});
