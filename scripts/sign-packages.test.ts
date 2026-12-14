import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { type Minisign, publicKey, sign, toSign } from './sign-packages';
import { TARGETS } from './targets';

const tmp = mkdtempSync(join(tmpdir(), 'obeya-sign-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const base64 = (s: string) => Buffer.from(s).toString('base64');
const KEY = 'untrusted comment: a key\nSECRET\n';

/** The files of a release, all but `without`. */
function release(name: string, without?: string) {
  const dir = join(tmp, name);
  mkdirSync(dir);
  for (const f of toSign()) if (f.name !== without) writeFileSync(join(dir, f.name), f.name);
  return dir;
}

/** A minisign that writes a signature naming the file and the comment, and notes what it was asked. */
function fake(verify = true) {
  const calls: { args: string[]; input?: string; key?: string }[] = [];
  const minisign: Minisign = (args, input) => {
    const of = (flag: string) => args[args.indexOf(flag) + 1]!;
    if (args[0] === '-S') {
      calls.push({ args, input, key: of('-s') });
      expect(readFileSync(of('-s'), 'utf8')).toBe(KEY);
      if (process.platform !== 'win32') expect(statSync(of('-s')).mode & 0o077).toBe(0);
      writeFileSync(of('-x'), `signature of ${basename(of('-m'))}\ntrusted comment: ${of('-t')}\n`);
    } else {
      calls.push({ args });
      if (!verify) throw new Error('minisign -V failed: another key');
    }
  };
  return { calls, minisign };
}

test('what people install by hand on Windows and Linux gets a signature to check, every update one for the updater', () => {
  const files = new Map(toSign().map((f) => [f.name, f]));
  for (const [target, { installers, update }] of Object.entries(TARGETS)) {
    // Apple's signature is on the Mac installers
    for (const { name } of installers) expect([name, !!files.get(name)?.minisig]).toEqual([name, !target.startsWith('darwin')]);
    expect([update.name, files.get(update.name)?.sig]).toEqual([update.name, true]);
  }
  expect(toSign().filter((f) => f.sig)).toHaveLength(new Set(Object.values(TARGETS).map((t) => t.update.name)).size);
});

test('writes both kinds from one signature, naming the file and the version, and leaves no key behind', () => {
  const dir = release('whole');
  const out = join(tmp, 'signatures');
  const { calls, minisign } = fake();
  const written = sign(dir, out, '0.18.0', { key: base64(KEY), password: 'pass' }, minisign, 'PUBLIC');
  expect(readdirSync(out).sort()).toEqual(written.sort());
  expect(written).toHaveLength(10);
  const text = readFileSync(join(out, 'Obeya-Windows-x64-setup.exe.minisig'), 'utf8');
  expect(text).toMatch(/^signature of Obeya-Windows-x64-setup\.exe\ntrusted comment: timestamp:\d+\tfile:Obeya-Windows-x64-setup\.exe\tversion:0\.18\.0\n$/);
  expect(readFileSync(join(out, 'Obeya-Windows-x64-setup.exe.sig'), 'utf8')).toBe(base64(text));
  expect(existsSync(join(out, 'Obeya-macOS-arm64.app.tar.gz.minisig'))).toBe(false);
  // each signed with the password on standard input, then checked against the public key
  expect(calls.filter((c) => c.args[0] === '-S').every((c) => c.input === 'pass\n')).toBe(true);
  expect(calls.filter((c) => c.args[0] === '-V' && c.args.includes('PUBLIC'))).toHaveLength(toSign().length);
  expect(existsSync(calls[0]!.key!)).toBe(false);
});

test('a file missing, or a key other than the one installed apps trust, stops it', () => {
  const key = { key: base64(KEY) };
  expect(() => sign(release('partial', 'obeya_arm64.deb'), join(tmp, 'a'), '0.18.0', key, fake().minisign)).toThrow('obeya_arm64.deb');
  const { calls, minisign } = fake(false);
  expect(() => sign(release('other-key'), join(tmp, 'b'), '0.18.0', key, minisign)).toThrow('another key');
  expect(existsSync(calls[0]!.key!)).toBe(false);
});

test('a signature that does not name the version, which the updater would turn down, stops it', () => {
  const minisign: Minisign = (args) => {
    // a minisign that drops the trusted comment it was given
    if (args[0] === '-S') writeFileSync(args[args.indexOf('-x') + 1]!, 'signature\ntrusted comment: timestamp:1\n');
  };
  expect(() => sign(release('unversioned'), join(tmp, 'c'), '0.18.0', { key: base64(KEY) }, minisign, 'PUBLIC')).toThrow('does not name version 0.18.0');
});

test('the key the site and the docs give for checking a download is the one installed apps trust', () => {
  const key = publicKey();
  expect(key).toMatch(/^RW[0-9A-Za-z+/]{54}$/);
  for (const file of ['site/code-signing/index.html', 'docs/release.md']) expect(readFileSync(join(import.meta.dir, '..', file), 'utf8'), file).toContain(key);
});
