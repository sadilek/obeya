# Test suite: prune redundant tests, stabilise under load, cut runtime by 30 %

> Plan doc for cleaning up, stabilising and speeding up Obeya's test suite (`bun run test`),
> following up on recurring parallel-load failures on GitHub Actions' macOS runners. Deleted when
> its last workstream ships. Nothing here changes user-facing behaviour; any runner or production
> detail that passes the design's rebuild test updates the chapter it touches in the same change.

## Goal

Useless, vacuous, duplicate and overly brittle tests are gone; the remaining suite passes reliably
under full parallel load locally and across GitHub Actions (`macos-latest`, `ubuntu-latest`,
`windows-latest`) without load-dependent flakes; and `bun run test` runs at least 30 % faster than
the baseline (at most 49 s wall-clock and 500 s summed test time locally, down from 71.0 s and
716.5 s, with matching or larger reductions on macOS, Linux and Windows CI).

## Where it stands

Measured on 2026-12-14 at commit `d527effe` (`bun run test`, Bun 1.4.4):

- **Local Mac (14 cores, `14x PARALLEL`)**: **71.00 s** wall-clock, **716.46 s** summed test time
  across **205 files** (2,936 pass, 12 skip, 0 fail, 14,682 `expect()` calls; theoretical 14-core
  floor = 51.18 s).
- **GitHub Actions (recent runs on `main`, runs `49394755687`, `49356164356`, `49325950456`,
  `49280570900`)**:
  - `ubuntu-latest`: **116–154 s** test time (job 3 min 15 s – 3 min 35 s), intermittent parallel-load
    failure in `src/server/long-history.test.ts`.
  - `macos-latest`: **364 s** test time (job 2 min 44 s – 7 min 29 s — ~5× slower than a local Mac),
    intermittent parallel-load failures on changing files (e.g. `src/server/codex.test.ts` timing
    out at 3,372 ms against `until()`'s 3,000 ms default in run `49356164356`).
  - `windows-latest`: **748–1,016 s** test time (job 15 min 35 s – 19 min 10 s).

### Where the time goes

The runtime is heavily concentrated: **9 files (>= 30 s each) take 335.6 s (46.8 % of summed time)**,
**37 files (>= 5 s) take 619.5 s (86.5 %)**, and **132 files (< 1 s) take only 15.2 s (2.1 %)**.

| # | File | Summed time | Tests | Avg / test | Main driver |
| ---: | --- | ---: | ---: | ---: | --- |
| 1 | `plugin/skills/browser/lib/browser.test.ts` | 55.83 s | 8 | 6,978 ms | Single 32.90 s hardcoded 30 s CDP timeout test; 7 sequential Chromium launches; 37+ `node` spawns |
| 2 | `src/server/review.test.ts` | 39.31 s | 69 | 570 ms | `beforeEach` runs 7 git calls/test (483 spawns); 12 unprimed `git clone`s; 3× `openssl` |
| 3 | `src/server/hosts.test.ts` | 38.01 s | 47 | 809 ms | 14 MB `playwright-core` tar/untar per session test; sequential `bun forward.ts` proxies; repeated remote clones |
| 4 | `src/server/workers-landing.test.ts` | 37.25 s | 84 | 443 ms | Real git clones/worktrees for pure state-machine tests; 11 redundant mid-test `setup()` rebuilds |
| 5 | `src/server/canvas.test.ts` | 35.52 s | 100 | 355 ms | ~112 unprimed real `git clone`s + 82 `git worktree add`s + ~820 `readRepos` git spawns |
| 6 | `src/server/workspaces.test.ts` | 34.15 s | 74 | 461 ms | ~25+ unprimed `ensureClones`; overlapping process-cleanup tests; 1.15 s of fixed sleeps |
| 7 | `scripts/scratch-obeya.test.ts` | 33.10 s | 10 | 3,310 ms | 12 full server boots; 5× 1.5 s `--stop` waits; 10+ unawaited background `ps`/`lsof` `--sweep` scans; cold `--code HEAD` boot |
| 8 | `src/server/workers-worktrees.test.ts` | 31.54 s | 41 | 769 ms | Non-worktree tests running real git worktrees; `sleep 0.3` git hooks (1.2 s) |
| 9 | `src/server/opencode-hosts.test.ts` | 30.89 s | 16 | 1,931 ms | Same 14 MB `playwright-core` tar + multi-proxy `fakeSsh` + 3.0 s `curl --max-time 3` |
| 10 | `src/server/coordinator.test.ts` | 19.46 s | 81 | 240 ms | ~70 of 81 tests never need git; ~200× `Bun.sleep(5)` in `settle()` |

On a Mac, a program whose text the system has not seen takes about 130 ms to start the first time
and 3 ms after that (measured 2026-12-15 with 25 shell scripts; GitHub's macOS runners show little
of it). A test that writes a stand-in with its own directory in the text pays that each time:
`executable` in `testing.ts` writes each text once per test file and links it into place, and the
script finds its directory by `$0`.

`browser.test.ts` alone (55.83 s) imposes a hard 56-second wall-clock floor on the entire suite
regardless of core count.

### Why tests flake under parallel load (especially on macOS CI)

1. **Subprocess storm saturating CI runners**: Across one run, the suite spawns ~394 unprimed real
   `git clone`s, >1,500 git processes in pure state-machine tests, >215 `bun deploy.ts` processes,
   ~100 `fakeTailscale` Bun processes, ~150+ sequential `bun forward.ts` SSH proxies, 15+ 14 MB
   `tar` streams of `playwright-core`, 10+ unawaited background `ps`/`lsof` `--sweep` scans, ~40
   `uv run` + ~45 `ffmpeg` spawns, and 7 sequential headless Chromium launches. On GitHub's 3-vCPU
   `macos-latest` runners, this pushes routine 300 ms tests past 3–5 s.
2. **Runner timeout mismatch**: `src/server/patience.ts` sets `PATIENCE = 5` on Windows and `1`
   everywhere else, and `scripts/test.ts` throttles `--parallel` only on Windows. On `macos-latest`
   CI runners (~5× slower than a local Mac), `until()` still times out at 3,000 ms and Bun tests at
   5,000 ms.
3. **Hardcoded sleeps, tight margins and noisy CPU-ratio checks**: Fixed sleeps (`Bun.sleep(5..3000)`,
   `setTimeout(50..1500)`, shell `sleep 0.3..3`) and unscaled wall-clock / CPU-ratio assertions in
   `runtime.test.ts`, `silent-speech.test.ts`, `harnesses.test.ts`, `usage.test.ts`,
   `workers.test.ts`, `workers-demo.test.ts`, `canvas.test.ts`, `server.test.ts`,
   `pr-watcher.test.ts`, `long-history.test.ts`, `board-size.test.ts`, `folder.test.ts` and
   `site-stalls.test.ts`.
4. **Concrete bugs, process leaks and missing teardowns found in the audit**:
   - `src/server/sandbox.test.ts:70`: `expect(start).rejects.toThrow(...)` is not awaited.
   - `src/server/claude.test.ts:250`: `while (out.length < 2) await Bun.sleep(20)` has no timeout.
   - `src/server/stalls.test.ts:212,214`: asserts `0.\d s` for `sleep 0.7`, failing whenever load
     pushes it to `1.0 s`.
   - `src/ui/strings.test.ts:111-118`: `now.getDate() - 1` crosses into the previous year on 1
     January and fails every New Year's Day.
   - `src/server/hosts.ts:68`: `terminalPath` kills only the wrapper subshell, leaking an orphaned
     `sleep 15` process on every `readPath()` (~60+ leaked `sleep` processes per run).
   - `src/server/folder-processes.ts:203`: remote `endProcessesIn` executes an unconditional
     `sleep 3` even when the process dies immediately on `SIGTERM` (production and test slowdown).
   - `src/server/hosts.ts:642-647`: `portThere()` picks a random port in `[10_000, 30_000)` without
     checking availability, risking `EADDRINUSE` / SSH exit 255 collisions when parallel host test
     files forward on loopback.
   - Missing `await workers.freed()` or `await removeDir(...)` in `afterEach` of 11 test files
     (`review.test.ts`, `coordinator.test.ts`, `pr-watcher.test.ts`, `upstream.test.ts`,
     `adopted.test.ts`, `read-tree.test.ts`, `new-repo.test.ts`, `server.test.ts`,
     `work-retro.test.ts`, `follow-prs.test.ts`, `opencode-hosts.test.ts`), plus unclosed servers
     or processes outside `try/finally` (`awake.test.ts:86-93`, `browser.test.ts:225,251`,
     `listeners.test.ts:101-106`, `remote.test.ts:143,392`, `sandbox.test.ts:63`,
     `workers-demo.test.ts:215`).
   - Temp files created inside the repo root (`app-command.test.ts:52`) and real `$HOME`
     (`opencode.test.ts:187,201,217,254`, `opencode-hosts.test.ts:142`).

### What is already good and stays untouched

Most tests in the repository are genuine behavioural and regression tests. Do not delete or weaken:

- `src/core/*.test.ts` (all 16 files: domain logic, parsers, CSP/XSS boundaries, layout math —
  <10 ms total, apart from trimming one copy-pinning test in `locale.test.ts`).
- `scripts/workflows.test.ts`, `scripts/sign-packages.test.ts` (security/signing checks),
  `scripts/node-imports.test.ts`, `scripts/test-summary.test.ts`, `scripts/scratch/wait.test.ts`.
- `src/adapters/index.test.ts` and `src/server/sync-calls.test.ts` (documented decision in
  `docs/design/running-obeya.md`).
- Real integration smoke tests for every external boundary (git clone/worktree/rebase/landing,
  real Chromium, real `bun deploy.ts`, real `fakeTailscale`, real `uv`/Python, real OpenSSH): when
  a workstream moves bulk cases to primed templates or in-process fakes, at least one real
  end-to-end test for that boundary stays.

## Rules for every workstream

1. **Preserve real coverage.** Never delete a test that guards a user-facing invariant or a past
   regression unless another test already covers it at least as directly. Name every deleted or
   merged test in the handover with the reason.
2. **Measure before and after.** Run `bun run test` before and after the workstream's changes, and
   report exact measured numbers (touched file times and full suite wall-clock/summed time) in the
   handover.
3. **Stress-test stability.** Verify every touched test file passes both standalone and under full
   `bun run test` parallel load, and run stabilised flaky files 5 times in a row.
4. **No leaks.** No test may leave background processes, unawaited `removeDir`/`freed()` cleanups,
   or scratch files in the repository root or real `$HOME`.
5. **Cross-platform.** Every change must work on macOS, Linux and Windows (`path.join`, no POSIX
   `mkdir -p` / `sleep` binaries where Node/Bun equivalents work).

## Workstreams

- [x] **W1:** Delete useless, vacuous, duplicate and overly brittle tests. Exclude
  `scripts/hero-video/tipjar/` from `bun run test` so the hero-video fixture `calc.test.js` no
  longer runs as a test worker. Delete tautological and trivial micro-files (`src/ui/barFit.test.ts`,
  `src/ui/pasteHint.test.ts`, `src/ui/aside.test.ts`, `src/ui/selection.test.ts`,
  `src/ui/tell.test.ts`; fold `src/ui/groups.test.ts` into `territory.test.ts`,
  `src/ui/keep.test.ts` into `draft.test.ts`, `src/ui/archive.test.ts:10-21` into `search.test.ts`,
  and `scripts/site-counter.test.ts` into `site-sitemap.test.ts`). Delete dead, tautological or
  duplicated cases (`src/server/walkthrough.test.ts:208-211`, `src/server/harnesses.test.ts:338-341`,
  `src/server/spawn.test.ts:10-15`, `src/server/self-update.test.ts:44-46`,
  `src/server/forge.test.ts:449-450,531-532`, `src/server/workers.test.ts:116-117`,
  `plugin/skills/browser/lib/browser.test.ts:125-139`, `plugin/skills/demo/lib/range.test.ts:47-51`,
  `src/server/site.test.ts:1049-1071,1104-1110`, `src/server/share.test.ts:1050-1061,1626-1632`,
  `src/server/hosts.test.ts:186-194,320-327`, `src/server/board-size.test.ts:89-144,220-240`,
  `src/server/workers-worktrees.test.ts:692-733`, `src/ui/strings.test.ts:33-47`,
  `src/ui/configDraft.test.ts:106-129`, `src/ui/zoomBox.test.ts:19-21`; fix or delete the vacuous
  `~` test in `src/server/config.test.ts:669-673`). Trim copy-pinning and overly granular tests
  without losing invariants (`src/ui/talk.test.ts` table-driven `MESSAGES` cases,
  `src/ui/strings.test.ts`, `src/ui/reach.test.ts:45-70`, `src/core/locale.test.ts:23-27`,
  `plugin/skills/demo/lib/setup.test.ts:21-34,45-52,98-118`, `scripts/sign-packages.test.ts:39-55`,
  `scripts/release.test.ts:30-35`, `scripts/release-status.test.ts:55-59,165`,
  `scripts/hero-video/load.test.ts:48-52`, `src/server/site.test.ts` & `share.test.ts` exact
  asset-count checks, `src/server/workers.test.ts:367-413`, `src/server/canvas.test.ts:1624-1634`).
  Expected win: ~15–20 fewer Bun worker processes, ~50+ useless/duplicate tests gone, ~15–20 s
  summed saved.
  Done (measured 2026-12-15, same machine, per-file times from Bun's JUnit report): 205 → 195
  test files, 2,948 → 2,900 tests, summed file time 765.4 s → 749.3 s (−16.1 s); wall-clock
  71.9 s → 70.3 s, still bound by `browser.test.ts` (W2). Kept rather than deleted, as each guards
  an invariant nothing else tests: `scripts/release.test.ts`'s check that the Mac update is named
  after its DMG (as `sign-mac.ts` names it), the save-with-problems case of
  `src/ui/configDraft.test.ts`, and the overlapping `site.test.ts` / `share.test.ts` tests whose
  plan line numbers fell mid-test (only the duplicated whole tests went). The `~` test in
  `config.test.ts` now stubs `homedir()` and runs everywhere.
  Brought back afterwards, as nothing else tested them directly: that a run of changes rebuilds the
  canvas view once (`board-size.test.ts`, now a count of rebuilds instead of CPU time), that
  `spawnOutput` settles for `expect(…).resolves` and `.rejects` (first in `spawn.test.ts`; Bun
  1.4.4 still hangs without the timer in `spawn.ts`), and the cases of `selection`, `aside`,
  `pasteHint` and `tell`, folded into `territory`, `setAside`, `draft` and `voice.test.ts`.
  `barFit` stays without a test: whether the bar's buttons fit is decided by the measured page.
  Line numbers in the later workstreams refer to `d527effe`; W1 shifted some by a few lines.
- [x] **W2:** Cut the 55.8 s browser and Playwright critical path. Touches `plugin/skills/browser/`,
  `plugin/lib/` and `plugin/skills/demo/lib/overlay.test.ts`; after W1. Add an optional
  `OBEYA_BROWSER_TIMEOUT_MS` override (default 30 s) in `plugin/skills/browser/lib/browser.ts` so
  the stuck-page timeout test finishes in ~1.5 s instead of 32.9 s; fold the `speechSynthesis`
  iframe/`window.open` checks into the first test's already-running browser and wait in-page
  instead of polling with `node browser.ts eval` every 100 ms; start the two-session test's
  browsers in parallel; wrap `Bun.serve` in `try/finally`. Replace `plugin/lib/silent-speech.test.ts`'s
  real-clock Chromium timing assertions with fake-timer unit tests of `silent-speech.js` plus one
  fast browser smoke test for `userActivation` and cross-frame silencing. Reuse the browser in
  `plugin/lib/chromium.test.ts` with a shorter test `CLOSE_GRACE_MS` and wider upper bound; trim
  fixed sleeps in `plugin/lib/playwright.test.ts`; fix `overlay.test.ts`'s screenshot clock window
  and `waitForTimeout(300)` (`requestAnimationFrame`). Expected win: `browser.test.ts` 55.8 s →
  ~11 s (−50+ s summed, removes the #1 wall-clock floor).
  Done (measured 2026-12-15 on a Mac busy with other work, so old and new ran side by side, five
  times, at load averages of 48–79; medians): the five files 75.1 s → 34.1 s, `browser.test.ts`
  57.9 s → 22.4 s, `silent-speech.test.ts` 5.2 s → 2.7 s, `chromium.test.ts` 5.2 s → 0.9 s. In the
  full suite `browser.test.ts` is no longer among the five slowest files (28.7 s; `canvas.test.ts`
  leads with 47.8 s); wall-clock 92.4 s → 85.4 s in the pair of runs started at a load of 11–12
  (107.6 s → 113.7 s in another, where the new code started at a load of 78 and the old at 56).
  The projected ~11 s for `browser.test.ts` was not reached under that load: what is left is real
  browsers starting and closing and a Node process per command. `playwright.test.ts`'s WebKit test
  runs only where Playwright's WebKit is installed (neither on a fresh Mac nor in CI).
- [x] **W3:** Speed up scratch-Obeya, demo-voice and script tests. Touches `scripts/`,
  `plugin/skills/demo/lib/{tts,kokoro}.test.ts` and `plugin/skills/{settings,theme}/`; after W1. In
  `scripts/scratch/`, add `OBEYA_NO_SWEEP=1` (eliminating 10+ background `ps`/`lsof` `--sweep`
  storms per test run), `OBEYA_SCRATCH_BASE` (isolating tests from global `/tmp` and port 49998)
  and `OBEYA_STOP_GRACE_MS` (cutting 5× 1.5 s stop waits); refactor `scratch-obeya.test.ts`'s
  4-server `--list`/ownership test and cold `--code HEAD` archive boot into fast stub-process/unit
  tests, fix its test-order dependencies and non-portable `spawn('sleep', ['60'])`. In `tts.test.ts`
  and `kokoro.test.ts`, resolve `uv`'s Python path once in `beforeAll` (−40 `uv run` spawns), reuse
  one temp numpy venv for `qwen3.py` (−11 ephemeral `uv --with numpy` setups), fast-path copy
  already-PCM mono 16-bit WAVs in `tts.py:to_wav()` (−45 `ffmpeg` spawns in tests and faster real
  renders), fix `tts.test.ts:349,357` and shorten `time.sleep(1)`. In `scripts/libraries.test.ts`
  and `release-status.test.ts`, copy a `beforeAll` git+bare-origin template (and skip git in
  non-git `receive()`/mock tests, −125+ git spawns); fix `app-replace.test.ts`'s `tail -f` +
  `sleep(200)` race, make `wait-up.test.ts`'s poll interval injectable, clean up
  `android-phone.test.ts`'s leaked temp dir, and run CLI parser/check helpers in-process where one
  smoke spawn suffices (`build`, `check-app`, `settings/check`, `theme/preview`). Expected win:
  `scratch-obeya.test.ts` 33.1 s → ~9 s, −38 to −42 s summed, and far lower runner contention.
  Done (measured 2026-12-15, each file on its own, old and new in turn, median of three rounds on a
  machine at a load of 131 to 291 from other work): the twelve touched files 159.2 s → 76.8 s
  (−82.4 s summed), among them `scratch-obeya.test.ts` 86.5 s → 39.9 s (with the new
  `scratch/process.test.ts`), `tts.test.ts` 33.6 s → 18.6 s, `libraries.test.ts` 16.6 s → 4.3 s. On
  GitHub, one run each (the new `scratch-obeya` five): `scratch-obeya` (with `process`) Ubuntu 28.3 →
  13.8 s, macOS 32.0 → 15.7 s, Windows 33.5 → 21.1 s; `tts` 9.1 → 5.2 s, 9.5 → 4.9 s, 12.8 → 6.8 s; `libraries` 1.4 → 0.5 s,
  3.9 → 0.8 s, 13.6 → 2.5 s. `scratch-obeya` stays above the planned 9 s: it boots five servers
  instead of twelve, and those boots are what is left. Its old version failed on Ubuntu and Windows in
  that run (the `--list` test, now split up).
  What differed from the plan: every command of `scratch-obeya.ts` loaded the whole server code, also
  `--list` or `--say`; it now loads it only to stage or restart (0.3–0.6 s → 0.03 s per command).
  Two stagings could take the same port: `--restart` and stagings on a given port claimed none, and a
  staging that ended deleted another's claim of a port it had looked at before; both are fixed. Running a server with `--code` is no longer
  tested end to end, only which files and libraries it takes.
- [x] **W4:** Speed up and stabilise SSH host tests. Touches `src/server/hosts.ts`, `testing.ts`,
  `hosts.test.ts`, `opencode-hosts.test.ts` and `hosts-openssh.test.ts`; after W1. Allow host tests
  to omit the 14 MB / 125-file `node_modules/playwright-core` bundle from `sessionFiles()` while
  keeping one test that verifies `playwright-core` is copied (cuts >210 MB of repeated tar/untar/rm
  churn); collapse `fakeSsh`'s sequential `bun forward.ts` spawns into one multi-forward Bun
  process; cache `readPath()` per `SshHost` and fix the leaked `sleep 15` child in `terminalPath`
  (`hosts.ts:68`); make `portThere()` (`hosts.ts:642-647`) avoid local loopback port collisions;
  pre-seed local clone directories for non-clone-creation host tests (−150 sequential SSH+git
  spawns); make `OLLAMA_PS_THERE`'s `curl --max-time` configurable (`opencode.ts:856`, −2.8 s);
  await `removeDir(dir)` (`opencode-hosts.test.ts:66`) and `session.done` (`hosts.test.ts:660`) and
  keep temp dirs out of real `$HOME` (`opencode-hosts.test.ts:142`). In `hosts-openssh.test.ts`,
  set `SHELL=/bin/sh` so `readPath()` does not stall 5 s on an interactive login shell without a
  TTY, keep `ControlPath` inside `dir`, and cleanly stop `ControlMaster` + await `sshd` in
  `afterAll`. Expected win: `hosts.test.ts` 38.0 s → ~9 s, `opencode-hosts.test.ts` 30.9 s → ~7 s,
  `hosts-openssh.test.ts` 11.1 s → ~2 s (−60 to −65 s summed).
  Done (measured 2026-12-15, each file on its own, old and new in turn, median of five rounds on a
  machine at a load of 35 to 160 from other work): `hosts.test.ts` 41.1 s → 16.8 s,
  `opencode-hosts.test.ts` 33.6 s → 13.1 s, `hosts-openssh.test.ts` 13.3 s → 1.0 s (−57.1 s
  summed). On GitHub: Ubuntu 10 → 6 s, 19 → 7 s, 13 → under 1 s; macOS 23 → 19 s, 25 → 11 s,
  13 → 1 s; on Windows nearly all of them are skipped. No test deleted, two added (the real
  `playwright-core` is found from the plugin there; a login shell's limit leaves no `sleep`).
  Two causes were others than planned. `hosts-openssh.test.ts` did not wait for a login shell
  (0.2 s) but for its own `fetch`, whose kept-alive connection through the forward held `ssh` open
  until the server dropped it. And macOS looks at every new program before its first start (see
  Where the time goes), which every host test paid for two to three times. `readPath()` stays as it
  was: it is kept per host already, and read again only at a look at the host's harnesses, which is
  what finds a program installed since. Beyond the plan: OpenCode's and Gemini's sessions got
  a fixed 1.5 s to close, which tests now shorten (`closeMs`).
- [x] **W5:** Prime canvas clones and remove unneeded git setups. Touches
  `src/server/canvas-fixture.ts`, `canvas.test.ts`, `ideas.test.ts`, `answers.test.ts`,
  `snooze.test.ts`, `revisions.test.ts`, `workspaces.test.ts`, `config.test.ts`,
  `canvas-delete.test.ts`, `new-repo.test.ts`, `server.test.ts`, `fixtures/history.ts`,
  `long-history.test.ts` and `board-size.test.ts`; after W1.
  Add `primeCanvasClones()` in `testing.ts` and wire it into `canvas-fixture.ts` and
  `canvas.test.ts`; switch non-git canvas tests (`answers`, `revisions`, `snooze`, default `server`
  canvas, non-worker describes of `ideas` and `canvas`) from `clones: 1`/`land: 'pr'` to `git:
  false` or lazy worktrees. Switch non-cloning tests in `workspaces.test.ts` to `primedClones`,
  merge overlapping process-cleanup tests (`1272`, `1293`, `1332`), and replace `sleep 0.3` /
  `Bun.sleep(300/600)` waits with signal-file barriers. Remove unused `clones: 2` from
  `fixtures/history.ts:21`, reduce `long-history.test.ts` from `SCALE = 10` to `SCALE = 2` (still
  catching O(N) scans) with deterministic spy/query assertions where CPU ratios flake, share demo
  folders in `board-size.test.ts` (−2,800 FS syscalls), lazy-copy repos and skip `CanvasRuntime`
  for stateless HTTP routes in `config.test.ts`, replace `sleep 1`/`sleep 2` git hooks in
  `server.test.ts:1459,1490` with signal-file barriers, and use `gitClone` in `new-repo.test.ts`.
  Expected win: −80 to −100 s summed (~394 unprimed `git clone`s and ~3,000+ git spawns eliminated).
  Done (measured 2026-12-15, full suite before, after, after, at a load of 32 to 53 from other
  work): the twelve files 194.1 s → 95.7 s and 104.9 s, the suite 809.9 s → 666.3 s and 718.7 s
  summed, 80.8 s → 70.3 s and 73.3 s wall-clock, still bound by `browser.test.ts` (W2). Over the
  twelve files git runs 19,065 → 10,939 times and clones 434 → 49 times. At a load of 117 to 259,
  three rounds of each file on its own had 17 failures before and 1 after, whose cause is fixed (a
  usage limit of 20 ms in `answers.test.ts`).
  Merged: three tests of `workspaces.test.ts` on ending what a card ran in a clone it gives back
  into one, which covers release, abandon, evict and leaving the pool. Nothing else deleted.
  For the later workstreams, in `testing.ts`: `primeCanvasClones()` copies the clones a canvas
  makes, `plainFolder()` with `git: false` runs a canvas without git, and `searchOnlyForPrograms()`
  skips the search for leftover programs where a test left none. That search was not in the plan:
  it lists every process of the machine, a third of a second per workspace given back, 22 s of the
  50 s of `workspaces.test.ts`. `long-history.test.ts` counts the rows each round reads and the
  indexes it reads them by; ten deliberate breakages (an index dropped, a cache bypassed) each fail
  it, and its time budgets stay as a backstop. `config.test.ts` gained little (1,746 → 1,686 git
  processes): most of its checks are about what git says of a repository.
- [x] **W6:** Template multi-repo setups for review and git-sync suites. Touches
  `src/server/review.test.ts`, `upstream.test.ts`, `adopted.test.ts`, `read-tree.test.ts`,
  `follow-prs.test.ts` and `source-update.test.ts`; after W1. Build each suite's
  multi-repo topology (`origin` + `main` + `ws/1` + initial PR/branch refs) once in `beforeAll` and
  `cpSync` + rewrite `.git/config` URLs in `beforeEach`. In `review.test.ts`, scope top-level
  `workers`/`primedClones` out of the canvas describe (and prime its clone), generate the
  `gitHttpsServer` TLS cert once in `beforeAll`, and track `prHead` instead of calling synchronous
  `git rev-parse` per lookup. Move non-git tests (`upstream.test.ts:319`, `read-tree.test.ts:345`)
  outside git `beforeEach`, drop the unused bare `origin` in `follow-prs.test.ts`, and add missing
  `await workers.freed()` to `afterEach` in all five files. Expected win: `review.test.ts` 39.3 s →
  ~18–22 s, −32 to −40 s summed.
  Done (measured 2026-12-15, each file on its own, old and new in turn, median of five rounds on a
  machine under load from other work): `review.test.ts` 45.7 s → 20.7 s, `upstream` 12.4 → 7.0 s,
  `adopted` 6.2 → 4.2 s, `read-tree` 7.6 → 6.8 s, `follow-prs` 5.5 → 6.1 s, `source-update` 3.3 →
  2.9 s: 80.7 s → 47.7 s summed (−33.0 s), CPU time 64.8 → 46.6 s, git processes 8,142 → 6,118.
  `gitTemplate` in `testing.ts` builds a suite's repositories on first use rather than in
  `beforeAll`. `follow-prs` and `source-update` gain nothing measurable: `gitRepo` and `gitClone`
  had made their setup cheap already, and the rest is git that Obeya itself calls. Beyond the plan:
  the review tests that merge nothing run without the look for a collision with the local main
  (two fetches a handover), and none lists the machine's processes as a clone is given back, which
  took seconds under load; `read-tree`'s two longest tests, which timed out under load, land one
  card each. No test deleted; the one of the `upstream` setting moved to `src/adapters/index.test.ts`.
- [x] **W7:** Add `FakeWorkspaces` for worker, coordinator and PR state tests. Touches
  `src/server/testing.ts`, `workers.test.ts`, `workers-demo.test.ts`, `workers-landing.test.ts`,
  `workers-worktrees.test.ts`, `coordinator.test.ts`, `pr-watcher.test.ts`, `work-retro.test.ts`
  and `commands.test.ts`; after W1 (coordinates minor `testing.ts` additions with W5). Implement an
  in-memory `FakeWorkspaces` (`CardWorkspaces`) in
  `testing.ts` and move pure state-machine tests onto it while keeping real-git tests for every git,
  worktree and landing path (~119/128 tests in `workers.test.ts`, 67 in `workers-demo.test.ts`,
  ~70/81 in `coordinator.test.ts`, state-only tests in `pr-watcher.test.ts`,
  `workers-landing.test.ts` and `workers-worktrees.test.ts`, and tests 1–10 of
  `work-retro.test.ts`). Remove 25 redundant mid-test `setup()` rebuilds (`workers-demo.test.ts` ×14,
  `workers-landing.test.ts` ×11), replace Windows-breaking `mkdir -p` spawns
  (`workers-demo.test.ts:232,807,869`) with `mkdirSync`, replace `sleep 0.3` hooks in
  `workers-worktrees.test.ts:50,60` with signal barriers, shorten `fakeGh` delays/timeouts in
  `pr-watcher.test.ts`, switch `coordinator.test.ts` `settle()` and `commands.test.ts` `say()` from
  `Bun.sleep(5)`/`delayMs: 20` to `heard()`/`delayMs: 0` (except undo tests), and move
  `describeTool` (`workers.test.ts:2130`) outside `eachTest()`. Expected win: −85 to −105 s summed
  (>1,500 git spawns eliminated).

  Done (measured 2026-12-15 on GitHub's runners, each file on its own, old and new in turn, mean of
  two rounds, the eight files and `testing.test.ts` summed): Ubuntu 39.4 s → 19.7 s, macOS 117.0 s →
  49.4 s, Windows 367.2 s → 142.6 s. On this Mac in the full parallel run: 137.2 s → 69.6 s. The
  eight files start 3,600 git processes instead of 10,000. No test deleted; in
  `workers-landing.test.ts` one that handed over two cards became two, and `testing.test.ts` got one
  (in clones, in worktrees) that takes cards through their lives on `FakeWorkspaces` and on git and
  compares every answer.
  More is left on git than the plan named in `workers-landing.test.ts` and
  `workers-worktrees.test.ts`: what lands, pushes, merges or takes a branch back is git's work.
  `work-retro.test.ts` and one retrospective test of `coordinator.test.ts` keep a pause of 5 and 2 ms:
  a retrospective reads the notes of a later millisecond than its last. The test of a `gh` that never
  answers no longer tells slow from hung by the clock, which took 10 s on macOS and Windows in CI.
- [x] **W8:** Speed up sharing, remote, harness and OS/process tests. Touches
  `src/server/share.test.ts`, `site.test.ts`, `personal-site.test.ts`, `site-stalls.test.ts`,
  `demo.test.ts`, `demo-space.test.ts`, `git-setup.test.ts`, `remote.test.ts`, `opencode.test.ts`,
  `gemini.test.ts`, `codex.test.ts`, `folder-processes.ts`/`.test.ts`, `listeners.test.ts`,
  `sandbox.test.ts`, `repo.test.ts`, `spawn.test.ts`, `machine.test.ts`, `stalls.test.ts`,
  `narration.test.ts`, `instance.test.ts` and `voice.test.ts`; after W1. Add an optional in-process `deploy` hook on `SiteOptions` (keeping
  2–3 real `bun deploy.ts` tests; −215 `bun` spawns and ~180 non-git `git` spawns in `share.test.ts`),
  fix `share.test.ts:1202`'s missing `hold` race, and downsize 25 MB / 20 MB / 2,000-file fixtures
  (`site.test.ts:492`, `demo.test.ts:132`, `site-stalls.test.ts`, `demo-space.test.ts`,
  `git-setup.test.ts:28`). Add an in-process `Tailscale` runner for `remote.test.ts` (keeping 2–3
  `fakeTailscale` CLI tests; −100 Bun spawns). Merge single-turn `opencode.test.ts`/`gemini.test.ts`/
  `codex.test.ts` tests into multi-turn sessions (−20+ Bun spawns), shorten `pluginWaitMs` /
  `FAKE_OPENCODE_LOCAL_LATE` / `FAKE_CODEX_PLUGINS_MS` sleeps, synchronise `codex.test.ts:97,156`,
  and keep `opencode.test.ts` temp dirs out of real `$HOME`. Poll `kill -0` in remote
  `endProcessesIn` (`folder-processes.ts:203`) instead of unconditional `sleep 3` (also speeds up
  production); merge overlapping tests in `folder-processes.test.ts` and stub `docker ps` / reduce
  redundant `lsof`+`perl` scans in `listeners.test.ts`; cache `osSandbox.attempt()` and drop
  `sleep 1`/`sleep 0.5` in `sandbox.test.ts`; share the live watcher in `repo.test.ts`; cut
  `spawn.test.ts:72-88`'s 4.0 s dead sleep to ~0.3 s; stub unrelated CLI probes in `machine.test.ts`;
  shorten dead sleeps in `stalls.test.ts`, `narration.test.ts`, `instance.test.ts` and
  `voice.test.ts` (and guard `voice.test.ts:197` with `skipIf(!uv || !ffmpeg)`). Expected win:
  −65 to −80 s summed.
  Done (measured 2026-12-15): the touched files, run together, old and new in turn (median of three
  rounds at a load of about 20), 80.1 s → 43.9 s summed, 452 → 440 tests; in the full suite at a load
  above 300, 273 s → 149 s and no failure among them. In the full suite on GitHub, one run each:
  Ubuntu 65.6 → 37.3 s, macOS 103.7 → 67.3 s, Windows 201.3 → 138.5 s. Less than the −65 to −80 s
  expected, since these files took only 80 s to begin with at that load. Real processes stay where
  they are what is tested: four tests of deploys, four of Tailscale's CLI.
  Not done: `osSandbox.attempt()` is not cached, as each start tries its own directory and write
  places and says why it fails; `machine.test.ts` had nothing to stub, as the suite's preload already
  keeps the real CLIs out, and its time is the machine's load. `sleep 3` in `endProcessesIn` is gone
  in production too: a host's processes are waited for only until they are gone. Beyond the
  plan: a Windows-only test of `spawn.test.ts` slept 30 s after it had its answer (37.7 → 7.4 s for
  the file on GitHub, not yet in the Windows sum above), and `endProcessesIn` could end strangers on
  Windows, where a dead parent's ID goes to another process: it now compares when the two started.
- [x] **W9:** Harden remaining stability bugs, tune macOS CI and verify 30 % speedup. Touches
  `scripts/test.ts`, `src/server/patience.ts`, `.github/workflows/build.yml` and remaining test
  files; after W2–W8. Fix every concrete test bug not yet landed: `await` on `sandbox.test.ts:70`,
  bounded `until()` in `claude.test.ts:250`, `\d+\.\d s` regex in `stalls.test.ts:212,214`, pinned
  clock for the 1 January bug in `src/ui/strings.test.ts:111-118`, `try/finally` cleanups in
  `awake.test.ts:86-93`, `listeners.test.ts:101-106`, `remote.test.ts:143,392`,
  `sandbox.test.ts:63`, `workers-demo.test.ts:215`, `src/ui/parts.test.ts:23-26`,
  `src/ui/wish.test.ts:11-14`, test-order isolation in `src/ui/draft.test.ts:10-38`, and move
  `app-command.test.ts:52` temp dirs out of the repo root. Inject a controllable clock in
  `runtime.test.ts` and `usage.test.ts`; replace fixed `Bun.sleep(0..50)` waits with `until()` in
  `harnesses.test.ts`, `workers.test.ts:1034-1199`, `coordinator.test.ts:1357-1378`,
  `canvas.test.ts:1639-1688`, `new-repo.test.ts:48,126`, `personal-site.test.ts` and
  `folder-canvas.test.ts`; replace `Bun.sleep(2..5)` mtime bumps in `folder.test.ts` and
  `walkthrough.test.ts` with explicit `utimesSync`; scale remaining wall-clock bounds by `PATIENCE`
  or replace them with spy assertions (`canvas.test.ts:692-712`, `server.test.ts:1512-1697`,
  `pr-watcher.test.ts:726`, `site-stalls.test.ts:21,117`); and audit remaining `afterEach` hooks
  for `await workers.freed()`, `await removeDir(...)` and temp-dir leaks. Tune `scripts/test.ts` /
  `patience.ts` for GitHub Actions `macos-latest` runners (e.g. `OBEYA_TEST_PATIENCE=2` on macOS CI
  and benchmarked `--parallel` cap so 3-vCPU runners do not thrash). Run 5 consecutive full
  `bun run test` passes locally and verify the combined reduction meets or exceeds 30 % against the
  71.0 s / 716.5 s baseline (and verify green runs on macOS, Ubuntu and Windows in CI).
  Done (measured 2026-12-15, the baseline `d527effe` and the result in turn on the same machine):
  on a 14-core Mac doing little else 77.5 s → 37.6 s wall-clock and 819 s → 501 s summed (two and
  three runs; −30.0 % against the 716.5 s in "Where it stands", −39 % against the baseline that day);
  on GitHub Ubuntu 125.6 → 69.2 s (two runs each), macOS 345.7 →
  197.2 s (one each) and Windows 838.0 → 481.7 s (two each). 2,948 tests in 205 files became 2,936 in
  198. Eighteen full runs in a row passed on that Mac, at loads from 40 to 260; the baseline failed 8,
  21 and 67 tests in three runs at loads of 270 to 370. The
  final code passed on GitHub's three systems (run 49586238752: Ubuntu 69 and 95 s, macOS 263 s,
  Windows 564 and 668 s; the runners differ that much among themselves, hence the runs in turn).
  No test was deleted. Fixed beyond the list, each found by a full run on a busy machine: three canvas
  tests took it that a card gets the first free clone, where the pool gives it whichever was first
  found clean; and a usage limit set 20 ms ahead had passed where the process was held up for longer,
  after which Obeya tries again only in a minute (`stillClock` in `testing.ts`). `sandbox.test.ts`'s
  `await`, the regex in `stalls.test.ts` and `listeners.test.ts` had been fixed before.
  Other than planned: no `--parallel` cap for macOS in CI, since two files at a time took 294 s there,
  three (its cores) 239 s, four 230 s and six 239 s, every run passing. `folder.test.ts` waits for the
  file system's clock instead of `utimesSync`, which cannot set the change time that `folder.ts` goes
  by; the pauses left in `walkthrough.test.ts` keep two times apart or wait for nothing to happen.
  Beyond the plan: the slowest files start first (`scripts/test-timings.json`), and a run that starts
  on a busy machine gives its tests up to five times as long (`patienceAt`).
  Not explained: three times in about 40 runs a test that starts a small program hung for 15 to 25 s
  (two in `opencode.test.ts`, one in `kokoro.test.ts`, on a Mac at loads of 120 to 330). 32,000 starts
  of such programs side by side took 2 s at most; both tests wait longer now, and the first says how
  far the session came.

## Order and expected combined result

W1 lands first so later workstreams do not optimise tests that are being removed. Once W1 has
landed, **W2, W3, W4, W6 and W8 touch disjoint files and can run in parallel**; **W5 and W7** can
run in parallel with them (sharing only small additive helpers in `src/server/testing.ts`). **W9**
runs last to close remaining stability bugs, tune CI runner settings and measure the final suite
against the baseline.

| Metric | Baseline (`d527effe`) | 30 % goal | Projected after W1–W9 | Measured after W9 |
| --- | ---: | ---: | ---: | ---: |
| Local wall-clock (`bun run test`, 14 cores) | 71.0 s | <= 49.7 s | ~25–35 s (**−51 to −65 %**) | 37.6 s |
| Local summed test time | 716.5 s | <= 501.5 s | ~260–340 s (**−53 to −64 %**) | 501.4 s |
| Slowest single file (critical path) | 55.8 s (`browser.test.ts`) | <= 39.1 s | ~18–22 s | 34.3 s (`workers-landing.test.ts`) |
| GitHub `macos-latest` test time | ~364 s | <= 255 s | ~120–180 s | 197 s wall-clock (346 s before) |
| GitHub `windows-latest` test time | ~748–1,016 s | <= 525–710 s | ~300–450 s | 482 s wall-clock (838 s before) |
