// The signatures a release comes with, made with Obeya's own key (the updater's, minisign's format):
// of what the updater installs, and of the Windows and Linux packages people install by hand, which
// neither system vouches for as Apple does for the Mac app. It signs what the build jobs left and
// builds nothing, so the key is out of reach of what a build runs.
//
//   node scripts/sign-packages.ts <dir> <out>
//       signs the files of a release in <dir> (scripts/release.ts collect, scripts/sign-mac.ts) into
//       <out>: <file>.minisig, as minisign writes it, for a Windows or Linux package, and
//       <file>.sig, the same in base64 as Tauri's updater reads it, for an update.
//
// Takes the key from TAURI_SIGNING_PRIVATE_KEY (and TAURI_SIGNING_PRIVATE_KEY_PASSWORD, if it has
// one) and signs with `minisign`, which is to be installed (Debian and Ubuntu have the package).
// Every signature is checked against the public key in app/tauri.conf.json, the one installed apps
// carry: one made with another key would cut them off from updates. The signed comment names the
// file and the version, so an older package passed off as the new one shows; the updater turns down
// one that names no version, so each is read back before it goes out. Plain Node.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ROOT, script } from './common.ts';
import { TARGETS } from './targets.ts';

/** minisign with `args`, `input` on its standard input (the key's password). */
export type Minisign = (args: string[], input?: string) => void;

/** The files of a release to sign, and which signatures each gets. */
export function toSign(): { name: string; minisig: boolean; sig: boolean }[] {
  const files = new Map<string, { name: string; minisig: boolean; sig: boolean }>();
  for (const [target, { installers, update }] of Object.entries(TARGETS)) {
    // Apple's signature is on the Mac installers
    if (!target.startsWith('darwin')) for (const { name } of installers) files.set(name, { name, minisig: true, sig: false });
    files.set(update.name, { ...(files.get(update.name) ?? { name: update.name, minisig: false }), sig: true });
  }
  return [...files.values()];
}

/** The file inside Tauri's base64 of a minisign file (a key, a signature). */
const plain = (base64: string) => Buffer.from(base64.trim(), 'base64').toString('utf8');

/** The public key installed apps check updates with, as `minisign -P` takes it. */
export function publicKey(): string {
  const config = JSON.parse(readFileSync(join(ROOT, 'app', 'tauri.conf.json'), 'utf8'));
  return plain(config.plugins.updater.pubkey).trim().split('\n').at(-1)!;
}

/** Signs the release's files in `dir` into `out`; returns the names of what it wrote. */
export function sign(dir: string, out: string, version: string, secret: { key: string; password?: string }, minisign: Minisign, pubkey = publicKey()): string[] {
  const files = toSign();
  const missing = files.filter((f) => !existsSync(join(dir, f.name)));
  if (missing.length) throw new Error(`not in ${dir}: ${missing.map((f) => f.name).join(', ')}`);
  mkdirSync(out, { recursive: true });
  const tmp = mkdtempSync(join(tmpdir(), 'obeya-sign-'));
  try {
    const key = join(tmp, 'key');
    writeFileSync(key, plain(secret.key), { mode: 0o600 });
    const written: string[] = [];
    for (const f of files) {
      const file = join(dir, f.name);
      const signature = join(tmp, `${f.name}.minisig`);
      // `version:` in this form is also what the updater holds against latest.json's
      const comment = `timestamp:${Math.floor(Date.now() / 1000)}\tfile:${f.name}\tversion:${version}`;
      minisign(['-S', '-s', key, '-m', file, '-x', signature, '-c', 'Obeya release signature', '-t', comment], `${secret.password ?? ''}\n`);
      minisign(['-V', '-q', '-P', pubkey, '-m', file, '-x', signature]);
      const text = readFileSync(signature, 'utf8');
      // the updater turns down a signature that does not name the version (requireSignedVersion)
      const trusted = /^trusted comment: (.*)$/m.exec(text)?.[1]?.split('\t') ?? [];
      if (!trusted.includes(`version:${version}`)) throw new Error(`the signature of ${f.name} does not name version ${version}: ${trusted.join(' ')}`);
      const put = (name: string, content: string) => {
        writeFileSync(join(out, name), content);
        written.push(name);
      };
      if (f.minisig) put(`${f.name}.minisig`, text);
      if (f.sig) put(`${f.name}.sig`, Buffer.from(text).toString('base64'));
    }
    return written;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { fail, args } = script('sign-packages');
  const { positionals } = args({});
  if (positionals.length !== 2) fail('usage: node scripts/sign-packages.ts <dir> <out>');
  const [key, password] = ['TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD'].map((name) => {
    const value = process.env[name];
    // minisign needs neither in its environment
    delete process.env[name];
    return value;
  });
  if (!key) fail('no key: set TAURI_SIGNING_PRIVATE_KEY (docs/release.md)');
  const { version } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
  const minisign: Minisign = (cmd, input) => {
    const r = spawnSync('minisign', cmd, { input, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`minisign ${cmd[0]} failed: ${r.error?.message ?? `${r.stdout}${r.stderr}`}`);
  };
  try {
    for (const name of sign(resolve(positionals[0]!), resolve(positionals[1]!), version, { key: key!, password }, minisign)) console.log(name);
  } catch (e) {
    fail((e as Error).message);
  }
}
