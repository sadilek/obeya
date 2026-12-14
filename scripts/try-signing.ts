// Tries the release's signing with the real keys, without a release: before the first release after
// a change to the keys or to how the workflow signs (docs/release.md, Trying it before a release).
//
//   bun scripts/try-signing.ts
//
// The keys reach only runs of a version tag (the environment `signing`), so it tags GitHub's main as
// v<version>-try, which starts no run by itself (build.yml leaves those tags out), runs the build
// workflow on that tag with "sign", follows the run until it ends and deletes the tag again. The
// run signs and notarises everything as a release would and makes none. Exits with 1 when the run
// failed; its address is printed at the start. Takes about half an hour. The tag is made through
// GitHub's API, which refuses one that is there already (a try still running), and only the tag this
// run made is deleted.

import { spawnSync } from 'node:child_process';
import pkg from '../package.json';
import { CHECKOUT, ghEnv } from './gh';

const TAG = `v${pkg.version}-try`;
const { env } = ghEnv(CHECKOUT);

/** What `gh` prints; throws with what it said when it fails. */
function gh(...args: string[]): string {
  const r = spawnSync('gh', args, { env, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${r.error?.message ?? `${r.stdout}${r.stderr}`.trim()}`);
  return r.stdout.trim();
}

let made = '';
let ok = false;
try {
  const main = gh('api', 'repos/{owner}/{repo}/git/ref/heads/main', '--jq', '.object.sha');
  gh('api', '-X', 'POST', 'repos/{owner}/{repo}/git/refs', '-f', `ref=refs/tags/${TAG}`, '-f', `sha=${main}`);
  made = main;
  console.log(`try-signing: ${TAG} on ${main.slice(0, 8)} (GitHub's main)`);
  // gh prints the run it started
  const started = gh('workflow', 'run', 'build.yml', '--ref', TAG, '-f', 'sign=true');
  const id = /\/actions\/runs\/(\d+)/.exec(started)?.[1];
  if (!id) throw new Error(`gh named no run it started: ${started}`);
  console.log(`try-signing: ${started.match(/https:\S+\/actions\/runs\/\d+/)?.[0]}`);
  ok = spawnSync('gh', ['run', 'watch', id, '--exit-status', '--interval', '30'], { env, stdio: 'inherit' }).status === 0;
  console.log(ok ? 'try-signing: everything signed, notarised and checked' : `try-signing: the run failed: bun scripts/gh.ts run view ${id} --log-failed`);
} catch (e) {
  console.error(`try-signing: ${(e as Error).message}`);
} finally {
  // only the tag this run made, and only while it is where this run put it
  if (made) {
    try {
      if (gh('api', `repos/{owner}/{repo}/git/ref/tags/${TAG}`, '--jq', '.object.sha') === made) gh('api', '-X', 'DELETE', `repos/{owner}/{repo}/git/refs/tags/${TAG}`);
      else console.error(`try-signing: ${TAG} moved meanwhile and stays`);
    } catch (e) {
      console.error(`try-signing: ${TAG} stays: ${(e as Error).message}`);
      ok = false;
    }
  }
}
process.exit(ok ? 0 : 1);
