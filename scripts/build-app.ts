// Obeya as an app: the compiled server (scripts/build.ts) as the sidecar of the Tauri shell in app/,
// bundled into what installs on this platform: a DMG on macOS (the app inside signed ad hoc), an NSIS
// installer on Windows, an AppImage and a .deb on Linux, all unsigned.
//
//   bun scripts/build-app.ts [<target>] [--bundles <dmg,app,nsis,appimage,deb>] [--config <json>] [--debug] [--verbose]
//
// --config merges into app/tauri.conf.json for this build (scripts/check-update.ts gives the app
// another version and another updater that way).
//
// The target is this machine's by default (scripts/targets.ts lists them); another needs Rust's target for it
// and Tauri's tools for cross-building. Needs Rust (rustup) and, on Linux, WebKitGTK's development
// files (libwebkit2gtk-4.1-dev and the rest Tauri lists). The bundles end up in
// app/target/[<triple>/]release/bundle/.
//
// It signs with nobody's identity and reads no key: the Apple secrets Tauri would sign with do not
// reach it. What a release signs, it signs afterwards, in jobs that build nothing: the Mac app and
// its DMG with scripts/sign-mac.ts, the updates and the packages with scripts/sign-packages.ts.

import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import pkg from '../package.json';
import { ROOT, script } from './common';
import { here, isTarget, TARGETS, unknownTarget } from './targets';

const { fail, args, run, retry } = script('build-app');
const APP = join(ROOT, 'app');
const { values, positionals } = args({ bundles: { type: 'string' }, config: { type: 'string' }, debug: { type: 'boolean' }, verbose: { type: 'boolean' } });
if (positionals.length > 1) fail(`one target at a time, not ${positionals.join(' ')}`);
const target = positionals[0] ?? here();
const { triple } = isTarget(target) ? TARGETS[target] : fail(unknownTarget(target));
const os = target.split('-')[0];
const bundles = values.bundles ?? (os === 'darwin' ? 'dmg' : os === 'windows' ? 'nsis' : 'appimage,deb');

// Tauri signs with these where they are set, and the updater's key needs no build to see it
const KEYS = ['APPLE_SIGNING_IDENTITY', 'APPLE_CERTIFICATE', 'APPLE_CERTIFICATE_PASSWORD', 'TAURI_SIGNING_PRIVATE_KEY', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD'];
for (const name of KEYS) delete process.env[name];

const started = Date.now();
const dist = join(ROOT, 'dist');
run([process.execPath, 'scripts/build.ts', target, '--out', dist]);
const built = join(dist, `obeya-${pkg.version}-${target}`);
const exe = os === 'windows' ? '.exe' : '';

// where tauri.conf.json takes them from: the sidecar by Tauri's naming, the resources as they are
mkdirSync(join(APP, 'binaries'), { recursive: true });
cpSync(join(built, `obeya${exe}`), join(APP, 'binaries', `obeya-server-${triple}${exe}`));
rmSync(join(APP, 'staged'), { recursive: true, force: true });
cpSync(join(built, 'resources'), join(APP, 'staged', 'resources'), { recursive: true });
// on Linux the server goes among the resources (app/tauri.linux.conf.json), not into usr/bin
if (os === 'linux') cpSync(join(built, 'obeya'), join(APP, 'staged', 'obeya-server'));

const cross = target !== here();
const out = join(APP, 'target', ...(cross ? [triple] : []), values.debug ? 'debug' : 'release', 'bundle');
// a bundle of an earlier build is no part of this one (the AppImage's AppDir would be reused)
rmSync(out, { recursive: true, force: true });
const tauri = (bundles: string, ...more: string[]) => {
  const cmd = (attempt: number) => [process.execPath, 'x', 'tauri', 'build', '--bundles', bundles, ...(cross ? ['--target', triple] : []), ...(values.debug ? ['--debug'] : []), ...(values.verbose || attempt > 0 ? ['--verbose'] : []), ...(values.config ? ['--config', values.config] : []), ...more];
  // Tauri's bundle_dmg.sh now and then fails on GitHub's Intel Mac runner where the same commit
  // builds on the next try (2026-11-05 and -06); Tauri says why only with --verbose, which the
  // tries after the first add. Bundling again reuses what Rust compiled.
  const pauses = os === 'darwin' && bundles.split(',').includes('dmg') ? [10, 30] : [];
  retry(cmd, pauses, { cwd: APP, env: { CI: 'true' }, between: () => rmSync(join(out, 'dmg'), { recursive: true, force: true }) });
};
const wanted = bundles.split(',');
if (wanted.includes('appimage')) {
  if (wanted.length > 1) tauri(wanted.filter((b) => b !== 'appimage').join(','));
  // linuxdeploy sets the library path of every program in the AppDir, which breaks Bun's compiled
  // binary (its code sits after the ELF's end): the AppImage is built without the server, which goes
  // into the AppDir afterwards, and packed again
  tauri('appimage', '--config', JSON.stringify({ bundle: { resources: { 'staged/obeya-server': null } } }));
  const appdir = join(out, 'appimage', `Obeya.AppDir`);
  const server = join(appdir, 'usr', 'lib', 'Obeya', 'obeya-server');
  cpSync(join(APP, 'staged', 'obeya-server'), server);
  chmodSync(server, 0o755);
  // the one Tauri has just packed it with, which its bundler (2.13) leaves beside the AppDir
  const packer = join(out, 'appimage', 'tools', 'linuxdeploy-plugin-appimage.AppImage');
  if (!existsSync(packer)) fail(`Tauri left no ${packer}`);
  const image = readdirSync(join(out, 'appimage')).find((f) => f.endsWith('.AppImage')) ?? fail('Tauri wrote no AppImage');
  run([packer, '--appdir', appdir], { cwd: join(out, 'appimage'), env: { OUTPUT: image, ARCH: triple.split('-')[0]!, APPIMAGE_EXTRACT_AND_RUN: '1' } });
} else tauri(wanted.join(','));

if (!existsSync(out)) fail(`${out} was not written`);

console.log(`\n${out}\nbuilt in ${((Date.now() - started) / 1000).toFixed(0)} s`);
