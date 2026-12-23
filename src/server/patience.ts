// Imported by the tests (`testing.ts`) and by `scripts/test.ts`, which runs them: nothing else.

/** Whether this is a machine of a CI service, which sets `CI`, as GitHub's runners do. */
const CI = !/^(|0|false)$/i.test(process.env.CI ?? '');

/**
 * Whether tests compare how long the code itself computes. Not in CI: how fast a runner computes changes
 * from one to the next and within a run, and the budgets had to be set anew at least seven times
 * from November 2026 on. What a test can count (rows read, synchronous calls, turns of the event
 * loop) it checks everywhere; the clock is for a developer's own machine.
 */
export const MEASURES = !CI;

/**
 * How many times as long as elsewhere a test may take on a machine that runs the test files side by
 * side slower than they are written for. On Windows (five) starting a process (git, above all) costs
 * ten times as much and more: a virus scanner looks at each. Tests that pass in a second elsewhere
 * took over five there with the other test files running beside them. On macOS in CI (two, where
 * `CI` is set, as GitHub's runners set it) the runner is mostly a virtual M1 with three cores, and
 * the processes the tests start keep its load at 20 to 35 through the run (memory stays four-fifths
 * free): a test that takes half a second on a developer's Mac took up to three and a half there,
 * and a different one failed a deadline in about one run in four (2026-12-14). With the patience
 * every run passed there, whether two, three, four or six files ran at a time (2026-12-15), so the
 * number of files at a time stays a matter of speed (`scripts/test.ts`).
 * `OBEYA_TEST_PATIENCE` sets it; `bun run test` gives Bun's timeout by it (`scripts/test.ts`).
 */
export const PATIENCE = Number(process.env.OBEYA_TEST_PATIENCE) || (process.platform === 'win32' ? 5 : process.platform === 'darwin' && CI ? 2 : 1);

/**
 * The patience of a run that starts while the machine is busy with other work: `load` is its load
 * average (always 0 on Windows, which has none), `cores` its cores. Where several agents run the
 * suite at once, or a computation takes the cores, each process gets a fraction of one and a test of
 * a second takes five; a deadline it misses then says nothing of the code. At most Windows' five.
 */
export const patienceAt = (load: number, cores: number) => Math.min(5, Math.max(1, Math.ceil(load / cores)));
