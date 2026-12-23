// What a demo needs on this machine, checked: Node, Playwright and a browser to record with,
// ffmpeg (with libx264) to cut, uv for the Python parts (it brings Python itself), and the voice of
// the settings; a silent demo (voice `none`) needs neither of the last two. Each missing piece comes with how to install it on this platform. Obeya's configuration dialog shows the check, and a render runs it before anything
// else, so it stops at once with the whole list instead of minutes in.
//
// Run on its own (`node setup.ts`), it prints the check and exits 1 when something is missing.
// Plain Node with type stripping, like the director; Obeya's server (Bun) imports it too.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { installedBrowser, TESTING_MB, testingReady } from '../../../lib/browsers.ts';
import { isMain } from '../../../lib/process.ts';
import { lib } from './here.ts';
import { type DemoSettings, demoSettingsHere, withVoice } from './settings.ts';
import { installState, voiceSpec } from './voices.ts';

/** The Obeya checkout the skill lives in (or the app's resources): Playwright comes from its `node_modules`. */
const root = () => lib('..', '..', '..', '..');

/** Node runs the director's TypeScript without flags from here on. */
export const NODE_MIN = [22, 18] as const;

export type SetupId = 'node' | 'playwright' | 'browser' | 'ffmpeg' | 'uv' | 'voice';

export interface SetupItem {
  id: SetupId;
  /**
   * `ok`: there. `missing`: it does not work without it. `later`: fetched on first use, which
   * takes a while (Obeya's speech recognition, on a Mac the browser).
   */
  state: 'ok' | 'missing' | 'later';
  /** What was found: a version, a path, the voice's missing parts. */
  found?: string;
  /** What it lacks when something is there but does not do (Node too old, ffmpeg without libx264). */
  need?: string;
  /** About this many megabytes still to download (`later`, a voice to install). */
  mb?: number;
  /** How to install it here: commands to run in a terminal, and a page that says more. */
  install?: { commands: string[]; url?: string };
}

export interface SetupCheck {
  platform: string;
  arch: string;
  items: SetupItem[];
}

/** Which Linux a package hint is for, from `/etc/os-release`. */
export type LinuxFamily = 'apt' | 'dnf' | 'pacman' | null;

export function linuxFamily(osRelease = readOsRelease()): LinuxFamily {
  const ids = (osRelease.match(/^ID(?:_LIKE)?=(.*)$/gm) ?? []).flatMap((l) => l.split('=')[1]!.replace(/"/g, '').split(/\s+/));
  if (ids.some((id) => ['debian', 'ubuntu'].includes(id))) return 'apt';
  if (ids.some((id) => ['fedora', 'rhel', 'centos'].includes(id))) return 'dnf';
  if (ids.includes('arch')) return 'pacman';
  return null;
}

function readOsRelease() {
  try {
    return fs.readFileSync('/etc/os-release', 'utf8');
  } catch {
    return '';
  }
}

/** How to install a missing piece on a platform. */
export function installHint(id: SetupId, platform: string, arch: string, family: LinuxFamily = null): SetupItem['install'] {
  const mac = platform === 'darwin';
  const win = platform === 'win32';
  switch (id) {
    case 'node':
      return {
        commands: mac ? ['brew install node'] : win ? ['winget install OpenJS.NodeJS'] : [],
        url: 'https://nodejs.org/en/download',
      };
    case 'playwright':
      return { commands: [`bun install --cwd "${root()}"`] };
    case 'browser': {
      if (mac) return { commands: ['brew install --cask google-chrome'], url: 'https://www.google.com/chrome/' };
      if (win) return { commands: ['winget install Google.Chrome'], url: 'https://www.google.com/chrome/' };
      // Google builds Chrome for Linux on x64 only; elsewhere Playwright's own Chromium records.
      const chromium = `cd "${root()}" && npx playwright-core install --with-deps chromium`;
      return arch === 'x64' ? { commands: [chromium], url: 'https://www.google.com/chrome/' } : { commands: [chromium] };
    }
    case 'ffmpeg':
      if (mac) return { commands: ['brew install ffmpeg'], url: 'https://ffmpeg.org/download.html' };
      if (win) return { commands: ['winget install Gyan.FFmpeg'], url: 'https://ffmpeg.org/download.html' };
      if (family === 'apt') return { commands: ['sudo apt install ffmpeg'] };
      // Fedora's own ffmpeg-free has no libx264; RPM Fusion's ffmpeg has.
      if (family === 'dnf') return { commands: ['sudo dnf install ffmpeg --allowerasing'], url: 'https://rpmfusion.org/Configuration' };
      if (family === 'pacman') return { commands: ['sudo pacman -S ffmpeg'] };
      return { commands: [], url: 'https://ffmpeg.org/download.html' };
    case 'uv':
      return {
        commands: mac ? ['brew install uv'] : win ? ['winget install --id=astral-sh.uv -e'] : ['curl -LsSf https://astral.sh/uv/install.sh | sh'],
        url: 'https://docs.astral.sh/uv/getting-started/installation/',
      };
    case 'voice':
      return { commands: [`node "${lib('voices.ts')}" install`] };
  }
}

/** Runs a program; `null` when it is not there or fails. */
export function output(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { env, timeout: 30_000, maxBuffer: 1 << 22, windowsHide: true }, (error, stdout, stderr) => resolve(error ? null : `${stdout}${stderr}`));
  });
}

const atLeast = (version: string, [major, minor]: readonly [number, number]) => {
  const [a = 0, b = 0] = version.replace(/^v/, '').split('.').map(Number);
  return a > major || (a === major && b >= minor);
};

/**
 * The browser the director would record with, in its order: `DEMO_CHROME`, on a Mac Chrome for
 * Testing, then Chrome, Edge, Playwright's Chromium. On a Mac, `later` where Chrome for Testing is
 * still to be fetched: `path` is then the one that stands in for it, if there is one.
 */
async function browser(platform: string, env: NodeJS.ProcessEnv, playwright: string | null): Promise<{ path?: string; later?: true } | null> {
  if (env.DEMO_CHROME) return fs.existsSync(env.DEMO_CHROME) ? { path: env.DEMO_CHROME } : null;
  const installed = installedBrowser(platform, env);
  const mac = platform === 'darwin';
  if (installed && !mac) return installed;
  const own = playwright && (await chromiumOf(playwright));
  if (own && (mac ? testingReady(own) : fs.existsSync(own))) return { path: own };
  if (mac && own) return { ...(installed ? { path: installed.path } : {}), later: true };
  return installed;
}

/** Where the Playwright at `playwright` has its own Chromium, there or not. */
async function chromiumOf(playwright: string): Promise<string | null> {
  try {
    // the CommonJS module by its path: Node gives its exports as `default` only, Bun by name too
    const mod = (await import(pathToFileURL(playwright).href)) as typeof import('playwright-core') & { default?: typeof import('playwright-core') };
    return (mod.chromium ?? mod.default?.chromium)?.executablePath() || null;
  } catch {
    return null;
  }
}

function resolvePlaywright(): string | null {
  try {
    return createRequire(lib('director.ts')).resolve('playwright-core');
  } catch {
    return null;
  }
}

export interface SetupOptions {
  env?: NodeJS.ProcessEnv;
  /** Leave out what only the recording needs (browser, Playwright): `node demo.ts --narration`. */
  narrationOnly?: boolean;
  home?: string;
  /** How a program is run for its version (`output`); tests answer for it without starting one. */
  run?: typeof output;
}

/** Checks everything a render of a demo with these settings needs, side by side. */
export async function checkSetup(s: DemoSettings, o: SetupOptions = {}): Promise<SetupCheck> {
  const env = o.env ?? process.env;
  const run = o.run ?? output;
  const { platform, arch } = process;
  const family = platform === 'linux' ? linuxFamily() : null;
  const hint = (id: SetupId) => installHint(id, platform, arch, family);
  const missing = (id: SetupId, rest: Partial<SetupItem> = {}): SetupItem => ({ id, state: 'missing', install: hint(id), ...rest });

  const [nodeOut, ffmpegOut, encoders, uvOut] = await Promise.all([
    run('node', ['--version'], env),
    run('ffmpeg', ['-hide_banner', '-version'], env),
    run('ffmpeg', ['-hide_banner', '-encoders'], env),
    run('uv', ['--version'], env),
  ]);
  const items: SetupItem[] = [];

  const node = nodeOut?.trim();
  if (!node) items.push(missing('node'));
  else if (!atLeast(node, NODE_MIN)) items.push(missing('node', { found: node, need: `>= ${NODE_MIN.join('.')}` }));
  else items.push({ id: 'node', state: 'ok', found: node });

  if (!o.narrationOnly) {
    const playwright = resolvePlaywright();
    items.push(playwright ? { id: 'playwright', state: 'ok' } : missing('playwright'));
    const found = await browser(platform, env, playwright);
    const at = found?.path ? { found: found.path } : {};
    if (found) items.push(found.later ? { id: 'browser', state: 'later', ...at, mb: TESTING_MB } : { id: 'browser', state: 'ok', ...at });
    else items.push(missing('browser', env.DEMO_CHROME ? { found: env.DEMO_CHROME } : {}));
  }

  const ffmpeg = ffmpegOut?.match(/ffmpeg version (\S+)/)?.[1];
  if (!ffmpeg) items.push(missing('ffmpeg'));
  else if (!/\blibx264\b/.test(encoders ?? '')) items.push(missing('ffmpeg', { found: ffmpeg, need: 'libx264' }));
  else items.push({ id: 'ffmpeg', state: 'ok', found: ffmpeg });

  // a silent demo synthesises nothing: neither uv nor a voice
  if (s.voice === 'none') return { platform, arch, items };

  const uv = uvOut?.match(/uv (\S+)/)?.[1];
  items.push(uv ? { id: 'uv', state: 'ok', found: uv } : missing('uv'));

  const voice = installState(s, o.home);
  // a worker on another machine than Obeya: Obeya holds a voice that stays loaded on its own machine (OBEYA_URL)
  const spec = voiceSpec(s, o.home);
  const held = env.OBEYA_HOLDS_VOICE === '1' && !!env.OBEYA_URL && spec.kind === 'command' && !!spec.host;
  if (held) items.push({ id: 'voice', state: 'ok', found: `${s.voice} (held by Obeya)` });
  else items.push(voice.installed ? { id: 'voice', state: 'ok', found: s.voice } : missing('voice', { found: `${s.voice}: ${voice.missing.join(', ')}`, mb: voice.mb }));
  return { platform, arch, items };
}

const PLATFORM_NAMES: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };
export const platformName = (platform: string) => PLATFORM_NAMES[platform] ?? platform;

/** The check as the agent reads it, one line per piece and the commands under a missing one. */
export function describeSetup(check: SetupCheck): string {
  const mark = { ok: '✓', missing: '✗', later: '…' };
  const what = (i: SetupItem) => {
    const found = [i.found, i.need && `needs ${i.need}`].filter(Boolean).join(', ');
    if (i.state === 'missing') return found ? `${found} — ${i.id === 'voice' ? 'not installed' : 'not usable'}` : 'not found';
    if (i.state === 'later') return `Chrome for Testing is fetched on first use (about ${i.mb} MB)${i.found ? `; until it is there: ${i.found}` : ', which waits for it'}`;
    return found;
  };
  const lines = [`Demo setup on ${platformName(check.platform)} (${check.arch}):`];
  for (const i of check.items) {
    lines.push(`  ${mark[i.state]} ${i.id.padEnd(12)} ${what(i)}`.trimEnd());
    if (i.state !== 'missing' || !i.install) continue;
    for (const c of i.install.commands) lines.push(`      ${c}`);
    if (i.install.url) lines.push(`      see ${i.install.url}`);
    if (i.id === 'voice') lines.push("      or install it in Obeya's settings (Configuration → Demos)");
  }
  const missing = check.items.filter((i) => i.state === 'missing');
  lines.push(missing.length ? `Missing: ${missing.map((i) => i.id).join(', ')}. A render stops until they are installed.` : 'Ready to record.');
  return lines.join('\n');
}

if (isMain(import.meta.filename)) {
  const check = await checkSetup(withVoice(demoSettingsHere(), process.env.DEMO_VOICE));
  console.log(describeSetup(check));
  process.exitCode = check.items.some((i) => i.state === 'missing') ? 1 : 0;
}
