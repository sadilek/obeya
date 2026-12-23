// Starts a build again that failed only because GitHub found no runner for some of its jobs, for
// the workflow that runs whenever a build ends (.github/workflows/build-again.yml). A build in which
// anything else went wrong stays as it is, and so does one a newer push or a person cancelled. Node
// runs it, with no libraries but Node's own, since its token may start runs.
//
//   node scripts/build-again.ts
//       takes the build that ended from RUN, ATTEMPT, CONCLUSION and REF (its branch or tag), and
//       runs its failed jobs again, each attempt's end starting this anew, up to ATTEMPTS in all

import { must, ROOT, type Run, runIn, script } from './common.ts';
import { BUILD, withoutRunner } from './libraries-land.ts';

/** An attempt of the build workflow that ended. */
export type Ended = { id: string; attempt: number; conclusion: string; ref: string };

/**
 * How many attempts a build gets in all. In the American working day a job finds no runner about
 * every other time, and each of a tag's six Mac jobs needs one (a push has a single one): ten are
 * as good as certain to do, in three to four hours.
 */
export const ATTEMPTS = 10;

const aMoment = () => new Promise<void>((done) => setTimeout(done, 20_000));

/** Runs the jobs again that found no runner, if nothing else went wrong; returns what it did or why not. */
export async function again({ id, attempt, conclusion, ref }: Ended, run: Run, pause = aMoment): Promise<string> {
  // nothing looks at this build again, so a call that fails (GitHub hiccups) is asked again
  const ask = async (cmd: string[]) => {
    for (let i = 0; i < 4; i++) {
      const { code, out } = run(cmd);
      if (code === 0) return out;
      await pause();
    }
    return must(run, cmd);
  };
  const { jobs } = JSON.parse(await ask(['gh', 'run', 'view', id, '--attempt', String(attempt), '--json', 'jobs']));
  const none = withoutRunner(conclusion, jobs);
  if (!none) return 'left as it is: more went wrong than a missing runner';
  const missing = `no runner for ${none.join(', ')}`;
  if (attempt >= ATTEMPTS) return `left as it is after ${attempt} attempts: ${missing}`;
  // both would be in one concurrency group, where this one, started last, would cancel the newer
  const [newest] = JSON.parse(await ask(['gh', 'run', 'list', '--workflow', BUILD, '--branch', ref, '--limit', '1', '--json', 'databaseId']));
  if (newest && String(newest.databaseId) !== id) return `left as it is: ${ref} has a newer build`;
  await ask(['gh', 'run', 'rerun', id, '--failed']);
  return `attempt ${attempt + 1} of ${ATTEMPTS} started: ${missing}`;
}

if (import.meta.main) {
  const { fail } = script('build-again');
  const { RUN, ATTEMPT, CONCLUSION, REF } = process.env;
  if (!RUN || !Number(ATTEMPT) || !CONCLUSION || !REF) fail('needs RUN, ATTEMPT, CONCLUSION and REF of the build that ended');
  try {
    console.log(`build-again: ${await again({ id: RUN!, attempt: Number(ATTEMPT), conclusion: CONCLUSION!, ref: REF! }, runIn(ROOT))}`);
  } catch (e) {
    fail((e as Error).message);
  }
}
