// Signs a Mac build of Obeya and has Apple notarise it: takes the DMG scripts/build-app.ts left (the
// app inside signed ad hoc) and writes the release's, with the updater's archive of the same app
// beside it. Nothing is built here and nothing of the DMG's is run, so the certificate and the
// notary key are out of reach of what a build runs (packages, build scripts, GitHub Actions).
//
//   node scripts/sign-mac.ts <unsigned DMG> <dir> [--no-notarise]
//       writes <dir>/<name>.dmg and <dir>/<name>.app.tar.gz, <name> being the DMG's.
//
// It signs the server and the shell with the hardened runtime and app/entitlements.plist, then the
// DMG, with a Developer ID Application certificate: the one in the keychain that
// APPLE_SIGNING_IDENTITY names ("Developer ID Application: Name (TEAMID)"), or (in CI)
// APPLE_CERTIFICATE, a base64 .p12 with APPLE_CERTIFICATE_PASSWORD, imported into a keychain that
// goes again at the end. One submission of the DMG has Apple notarise it with the app and the
// server inside; the ticket is stapled to the DMG and to the archived app, and Gatekeeper has to
// accept both. That takes an App Store Connect API key: APPLE_NOTARY_KEY (the .p8, its contents or
// its path), APPLE_NOTARY_KEY_ID, and APPLE_NOTARY_ISSUER for a team key (an individual key has
// none). docs/release.md says how to get them. Plain Node, without packages.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { ROOT, script } from './common.ts';

const { fail, args } = script('sign-mac');
const { values, positionals } = args({ 'no-notarise': { type: 'boolean' } });
const [from, to] = positionals.map((p) => resolve(p));
if (!from || !to || positionals.length > 2) fail('usage: node scripts/sign-mac.ts <unsigned DMG> <dir> [--no-notarise]');
if (!existsSync(from!) || !from!.endsWith('.dmg')) fail(`no DMG ${from}`);

/** A secret, taken out of the environment, so no program started here gets to see it. */
const secret = (name: string) => {
  const value = process.env[name];
  delete process.env[name];
  return value || undefined;
};
const identityName = secret('APPLE_SIGNING_IDENTITY');
const certificate = secret('APPLE_CERTIFICATE');
const password = secret('APPLE_CERTIFICATE_PASSWORD');
const notaryKey = secret('APPLE_NOTARY_KEY');
const notaryKeyId = secret('APPLE_NOTARY_KEY_ID');
const notaryIssuer = secret('APPLE_NOTARY_ISSUER');
const notarised = !values['no-notarise'];
if (!identityName && !certificate) fail('no certificate: set APPLE_CERTIFICATE (and APPLE_CERTIFICATE_PASSWORD) or APPLE_SIGNING_IDENTITY');
if (notarised && !(notaryKey && notaryKeyId)) fail('no notary key: set APPLE_NOTARY_KEY and APPLE_NOTARY_KEY_ID, or give --no-notarise');

/** Why a command failed: thrown rather than ending the process, so that what is mounted or imported goes again. */
class Failed extends Error {}

/** What `cmd` prints; a failure names the program and what it said, not the arguments (a password among them). */
function output(...cmd: string[]): string {
  const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 });
  const said = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (r.status !== 0) throw new Failed(`${cmd.slice(0, 2).join(' ')} failed (${r.error?.message ?? `exit ${r.status}`})\n${said}`);
  return said;
}

/** `output`, again after each pause (seconds) while it fails. */
function persist(pauses: number[], ...cmd: string[]): string {
  for (const pause of pauses) {
    try {
      return output(...cmd);
    } catch (e) {
      console.warn(`sign-mac: ${(e as Error).message.trim()}\nagain in ${pause} s`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, pause * 1000);
    }
  }
  return output(...cmd);
}

const step = (what: string) => console.log(`sign-mac: ${what}`);
const tmp = mkdtempSync(join(tmpdir(), 'obeya-sign-'));
/** What undoes the steps so far, the last first. */
const undo: (() => void)[] = [];

/** The codesign arguments that name who signs. */
function identity(): string[] {
  if (!certificate) return ['--sign', identityName!];
  const keychain = join(tmp, 'signing.keychain-db');
  const p12 = join(tmp, 'certificate.p12');
  const pass = randomBytes(24).toString('hex');
  output('security', 'create-keychain', '-p', pass, keychain);
  undo.push(() => output('security', 'delete-keychain', keychain));
  output('security', 'set-keychain-settings', '-lut', '7200', keychain);
  output('security', 'unlock-keychain', '-p', pass, keychain);
  writeFileSync(p12, Buffer.from(certificate, 'base64'), { mode: 0o600 });
  output('security', 'import', p12, '-k', keychain, '-P', password ?? '', '-T', '/usr/bin/codesign');
  rmSync(p12);
  // else macOS asks on the screen whether codesign may use the key
  output('security', 'set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', pass, keychain);
  // codesign looks for the certificate, and for the chain it attaches, in the user's keychains
  const before = [...output('security', 'list-keychains', '-d', 'user').matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
  undo.push(() => output('security', 'list-keychains', '-d', 'user', '-s', ...before));
  output('security', 'list-keychains', '-d', 'user', '-s', keychain, ...before);
  const found = /\b([0-9A-F]{40})\b "Developer ID Application:/.exec(output('security', 'find-identity', '-v', '-p', 'codesigning', keychain));
  if (!found) throw new Failed('APPLE_CERTIFICATE holds no valid Developer ID Application certificate with its key');
  return ['--sign', found[1]!, '--keychain', keychain];
}

try {
  sign();
} catch (e) {
  console.error(e instanceof Failed ? e.message : e);
  process.exitCode = 1;
} finally {
  for (const u of undo.reverse()) {
    try {
      u();
    } catch (e) {
      console.error(`sign-mac: ${(e as Error).message}`);
    }
  }
  rmSync(tmp, { recursive: true, force: true });
}
if (process.exitCode) process.exit();

function sign() {
  const who = identity();
  const codesign = (...more: string[]) => output('codesign', '--force', '--timestamp', ...who, ...more);

  step(`opening ${basename(from!)}`);
  // a DMG is read-only and as large as what it holds: signed in a writable, larger copy of it
  const copy = join(tmp, 'writable.dmg');
  output('hdiutil', 'convert', from!, '-quiet', '-format', 'UDRW', '-o', copy);
  output('hdiutil', 'resize', '-size', '1g', copy);
  const volume = join(tmp, 'volume');
  output('hdiutil', 'attach', '-quiet', '-nobrowse', '-noautoopen', '-mountpoint', volume, copy);
  let mounted = true;
  undo.push(() => mounted && output('hdiutil', 'detach', '-force', volume));

  const app = join(volume, 'Obeya.app');
  const programs = join(app, 'Contents', 'MacOS');
  for (const dir of [app, join(app, 'Contents'), programs]) if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new Failed(`${basename(from!)} holds no ${dir.slice(volume.length + 1)}`);
  const runtime = ['--options', 'runtime', '--entitlements', join(ROOT, 'app', 'entitlements.plist')];
  // the server first: signing the app seals it
  for (const program of readdirSync(programs)) codesign(...runtime, join(programs, program));
  codesign(...runtime, app);
  output('codesign', '--verify', '--deep', '--strict', app);
  step('signed the app');

  const packed = join(tmp, 'Obeya.app');
  output('ditto', app, packed);
  // Spotlight may look at it just then
  persist([2, 5, 10], 'hdiutil', 'detach', volume);
  mounted = false;
  mkdirSync(to!, { recursive: true });
  const name = basename(from!, '.dmg');
  const dmg = join(to!, `${name}.dmg`);
  rmSync(dmg, { force: true });
  output('hdiutil', 'convert', copy, '-quiet', '-format', 'UDZO', '-imagekey', 'zlib-level=9', '-o', dmg);
  codesign(dmg);
  step('signed the DMG');
  if (notarised) notarise(dmg, packed);

  // the app at the archive's top, as Tauri's updater expects it, without macOS's ._ files
  const archive = spawnSync('tar', ['-czf', join(to!, `${name}.app.tar.gz`), 'Obeya.app'], { cwd: tmp, env: { ...process.env, COPYFILE_DISABLE: '1' }, stdio: 'inherit' });
  if (archive.status !== 0) throw new Failed('tar failed');
  step(`wrote ${name}.dmg and ${name}.app.tar.gz to ${to}`);
}

/** Has Apple notarise the DMG and staples the ticket to it and to the app, which it covers too. */
function notarise(dmg: string, app: string) {
  const key = notaryKey!.includes('BEGIN PRIVATE KEY') ? join(tmp, 'key.p8') : notaryKey!;
  if (key !== notaryKey) writeFileSync(key, notaryKey!, { mode: 0o600 });
  const auth = ['--key', key, '--key-id', notaryKeyId!, ...(notaryIssuer ? ['--issuer', notaryIssuer] : [])];
  step('waiting for Apple to notarise the DMG');
  const answer = JSON.parse(spawnOut('xcrun', 'notarytool', 'submit', dmg, ...auth, '--wait', '--timeout', '1h', '--output-format', 'json')) as { id: string; status: string };
  if (answer.status !== 'Accepted') throw new Failed(`notarisation ${answer.id}: ${answer.status}\n${output('xcrun', 'notarytool', 'log', answer.id, ...auth)}`);
  step(`notarised (${answer.id})`);
  // stapler fetches the ticket from Apple's CloudKit, which now and then drops the connection for a
  // quarter of an hour (NSURLErrorDomain -1005, the Intel Mac runner twice for v0.2.0, 2026-10-13);
  // stapling or validating again is harmless
  for (const file of [dmg, app]) for (const verb of ['staple', 'validate']) persist([30, 60, 120, 240, 300], 'xcrun', 'stapler', verb, file);
  // what Gatekeeper says on the user's Mac, of the DMG and of the app: "source=Notarized Developer ID"
  for (const check of [
    ['--type', 'open', '--context', 'context:primary-signature', dmg],
    ['--type', 'execute', app],
  ]) {
    const said = output('spctl', '--assess', '-vv', ...check);
    if (!said.includes('Notarized Developer ID')) throw new Failed(`Gatekeeper: ${said}`);
    console.log(said.trim());
  }
}

/** What `cmd` prints on its standard output alone. */
function spawnOut(...cmd: string[]): string {
  const r = spawnSync(cmd[0]!, cmd.slice(1), { encoding: 'utf8' });
  if (r.status !== 0) throw new Failed(`${cmd.slice(0, 3).join(' ')} failed (exit ${r.status})\n${r.stdout}${r.stderr}`);
  return r.stdout;
}
