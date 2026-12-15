// Imported by the tests (`testing.ts`) and by `scripts/test.ts`, which runs them: nothing else.

/**
 * How many times as long as elsewhere a test may take on a machine that runs the test files side by
 * side slower than they are written for. On Windows (five) starting a process (git, above all) costs
 * ten times as much and more: a virus scanner looks at each. Tests that pass in a second elsewhere
 * took over five there with the other test files running beside them. On macOS in CI (two, where
 * `CI` is set, as GitHub's runners set it) the runner is mostly a virtual M1 with three cores, and
 * the processes the tests start keep its load at 20 to 35 through the run (memory stays four-fifths
 * free): a test that takes half a second on a developer's Mac took up to three and a half there,
 * and a different one failed a deadline in about one run in four (2026-12-14). Fewer test files
 * at a time are a workable alternative or addition: with two instead of three, the mean load there
 * was about 17 instead of 27, the runs took 428 s instead of 393 s on average, and all four passed
 * (too few runs to tell which of the two helps more).
 * `OBEYA_TEST_PATIENCE` sets it; `bun run test` gives Bun's timeout by it (`scripts/test.ts`).
 */
export const PATIENCE = Number(process.env.OBEYA_TEST_PATIENCE) || (process.platform === 'win32' ? 5 : process.platform === 'darwin' && !/^(|0|false)$/i.test(process.env.CI ?? '') ? 2 : 1);

/**
 * The patience of a run that starts while the machine is busy with other work: `load` is its load
 * average (always 0 on Windows, which has none), `cores` its cores. Where several agents run the
 * suite at once, or a computation takes the cores, each process gets a fraction of one and a test of
 * a second takes five; a deadline it misses then says nothing of the code. At most Windows' five.
 */
export const patienceAt = (load: number, cores: number) => Math.min(5, Math.max(1, Math.ceil(load / cores)));
