// Tries the release's signing with the real keys, without a release: before the first release after
// a change to the keys or to how the workflow signs (docs/release.md, Trying it before a release).
//
//   bun scripts/try-signing.ts
//
// The keys reach only runs of a version tag (the environment `signing`), so it tags GitHub's main as
// v<version>-try, which starts no run by itself (build.yml leaves those tags out), runs the build
// workflow on that tag with "sign", follows the run until it ends and deletes the tag again. The
// run signs and notarises everything as a release would and makes none. Exits with 1 when the run
// failed; its address is printed at the start. Takes about half an hour.

import { spawnSync } from 'node:child_process';
import pkg from '../package.json';
import { CHECKOUT, ghEnv } from './gh';
import { script } from './common';

const { fail, run } = script('try-signing');
const { env } = ghEnv(CHECKOUT);
const gh = (...args: string[]) => run(['gh', ...args], { env, quiet: true }).trim();
const TAG = `v${pkg.version}-try`;

const main = run(['git', 'ls-remote', 'origin', 'refs/heads/main'], { quiet: true }).split('\t')[0];
if (!main) fail("GitHub's main could not be read");
run(['git', 'push', '--quiet', 'origin', `${main}:refs/tags/${TAG}`]);
let failed = true;
try {
  gh('workflow', 'run', 'build.yml', '--ref', TAG, '-f', 'sign=true');
  let id = '';
  for (let i = 0; i < 30 && !id; i++) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
    id = gh('run', 'list', '--workflow', 'build.yml', '--branch', TAG, '--event', 'workflow_dispatch', '--limit', '1', '--json', 'databaseId', '--jq', '.[0].databaseId // ""');
  }
  if (!id) fail(`no run of build.yml for ${TAG} started`);
  console.log(gh('run', 'view', id, '--json', 'url', '--jq', '.url'));
  failed = spawnSync('gh', ['run', 'watch', id, '--exit-status', '--interval', '30'], { env, stdio: 'inherit' }).status !== 0;
  console.log(failed ? `try-signing: the run failed: bun scripts/gh.ts run view ${id} --log-failed` : 'try-signing: everything signed, notarised and checked');
} finally {
  run(['git', 'push', '--quiet', 'origin', '--delete', `refs/tags/${TAG}`]);
}
process.exit(failed ? 1 : 0);
