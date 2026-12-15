import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { preview } from './preview';

let dir: string;
let language: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'obeya-theme-'));
  language = process.env.DEMO_LANGUAGE;
  process.env.DEMO_LANGUAGE = 'en';
});
afterEach(() => {
  if (language === undefined) delete process.env.DEMO_LANGUAGE;
  else process.env.DEMO_LANGUAGE = language;
  rmSync(dir, { recursive: true, force: true });
});

/** The preview of a checkout (`repo`, by default `shop`) with these files of `.obeya/`, into `out`. */
function shown(files: Record<string, string>, o: { repo?: string; out?: string; args?: string[] } = {}): string {
  const repo = join(dir, o.repo ?? 'shop');
  mkdirSync(join(repo, '.obeya'), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, '.obeya', name), text);
  return preview([o.out ?? join(dir, 'out'), ...(o.args ?? [])], repo);
}

const THEME = { 'theme.css': ':root { --accent: #5b3fd1; }\n' };

test("writes sample pages with the checkout's theme as Obeya puts it in, beside the same pages in Obeya's own look", () => {
  const logo = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';
  const theme = ":root { --accent: #5b3fd1; }\nmain::before { content: ''; background: url('logo.svg'); }\nbody { background: url('https://tracker.example/x.png'); }\n";
  expect(shown({ 'theme.css': theme, 'logo.svg': logo })).toContain('overview:');
  const overview = readFileSync(join(dir, 'out', 'index.html'), 'utf8');
  const page = readFileSync(join(dir, 'out', 'first', 'index.html'), 'utf8');
  for (const html of [overview, page]) {
    expect(html).toContain('--accent: #5b3fd1');
    // the logo in .obeya/ goes in, the address on the internet does not
    expect(html).toContain(`data:image/svg+xml;base64,${Buffer.from(logo).toString('base64')}`);
    expect(html).not.toContain('tracker.example');
  }
  expect(overview).toContain('shop demos');
  expect(page).toContain('Invoices export as PDF');
  expect(existsSync(join(dir, 'out', 'second', 'index.html'))).toBe(true);
  const plain = readFileSync(join(dir, 'out', 'without-theme', 'first', 'index.html'), 'utf8');
  expect(plain).not.toContain('#5b3fd1');
});

test('without a theme in the checkout, it says to write one first', () => {
  // as a worker runs it
  const repo = join(dir, 'shop');
  mkdirSync(repo);
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, 'preview.ts'), join(dir, 'out')], { cwd: repo });
  expect(r.exitCode).toBe(1);
  expect(r.stderr.toString()).toContain('preview: no .obeya/theme.css');
});

test('it empties only a directory an earlier preview wrote, and refuses one with other files, the checkout itself too', () => {
  shown(THEME);
  // again into the same directory: it is the preview's, and written afresh
  writeFileSync(join(dir, 'out', 'stale.html'), '');
  shown(THEME);
  expect(existsSync(join(dir, 'out', 'stale.html'))).toBe(false);
  // a directory with other files stays as it is
  mkdirSync(join(dir, 'notes'));
  writeFileSync(join(dir, 'notes', 'todo.md'), 'keep\n');
  expect(() => shown(THEME, { out: join(dir, 'notes') })).toThrow('holds other files');
  expect(readFileSync(join(dir, 'notes', 'todo.md'), 'utf8')).toBe('keep\n');
  // so does the checkout
  expect(() => shown(THEME, { out: '.' })).toThrow('holds other files');
  expect(existsSync(join(dir, 'shop', '.obeya', 'theme.css'))).toBe(true);
});

test("with --video, every version's player has it, the later version's in its own directory too", () => {
  const video = join(dir, 'app.mp4');
  writeFileSync(video, 'mp4');
  shown(THEME, { args: ['--video', video] });
  const page = readFileSync(join(dir, 'out', 'second', 'index.html'), 'utf8');
  expect(page).toContain('src="v2/demo.mp4"');
  for (const version of ['', 'v2']) {
    expect(readFileSync(join(dir, 'out', 'second', version, 'demo.mp4'), 'utf8')).toBe('mp4');
    expect(existsSync(join(dir, 'out', 'second', version, 'captions.vtt'))).toBe(true);
  }
});

test("in a worker's workspace, the overview is named after the repository, not the workspace's directory", () => {
  const repo = join(dir, 'b5cb5da6');
  mkdirSync(repo);
  Bun.spawnSync(['git', 'init', '--quiet'], { cwd: repo });
  Bun.spawnSync(['git', 'remote', 'add', 'origin', 'git@github.com:acme/storefront.git'], { cwd: repo });
  shown(THEME, { repo: 'b5cb5da6' });
  expect(readFileSync(join(dir, 'out', 'index.html'), 'utf8')).toContain('storefront demos');
});
