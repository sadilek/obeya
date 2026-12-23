---
name: demo
description: Present finished work to the owner as a narrated screen recording with a one-page report (what it does, what the owner needs to know beyond the video, an open question when there is one), so they can approve or give feedback without reading code or clicking through the app. Typically at the end of an implementation session, for the uncommitted and/or unpushed changes; also for any named commit or branch. Use when they ask for a demo, a walkthrough, or /demo.
---

# /demo — present a change like a team lead presents to a director

The owner works at the level of a director with a large team: they do not define acceptance
criteria, read diffs, or click through the app. They want to *see* the change, in the shortest
complete way, and then approve it or give feedback. The output is a local page with a narrated
video (30 s to 3 min, by the size of the change) and a short report.

## 1. Scope — what is "the change"

Two kinds of scope, and they differ in what you may do (sections 2 and 3):

- **Own work** — without an argument: everything this checkout has that its upstream does not,
  unpushed commits plus uncommitted changes (`git log @{upstream}..HEAD`, `git diff @{upstream}`;
  fall back to `origin/main`). A larger feature often spans several commits; demo them as one
  feature, not per commit. If that is empty (a fresh session with nothing unpushed), ask which
  change to demo instead of guessing.
- **Existing change** — with an argument (commit, range, branch, PR): that change, typically
  already pushed and possibly written by someone else.

Derive the behaviours from the diff, the commit messages and the touched docs — even when you
built the change yourself in this session, so nothing you did early on is forgotten. Build your
own list of **every user-visible behaviour** the change introduces or alters: the main flow, each
rule, each guard and edge case (limits, blocked states, what it deliberately does *not* do), and
where it surfaces (other pages, PDFs, dialogs, e-mails). This list is your working tool, not a
question for the owner. Each behaviour ends up in the video; where one cannot be shown, the
summary says why. Do not show refactors, tests or code.

Every change gets a video, backend changes included. Backend behaviour is shown where the app
makes it visible — its explorers and inspection views, the API responses behind a page, the
resulting documents. If no view exposes the behaviour, that is itself a finding: for own work,
add a minimal inspection view as part of the change; for an existing change, propose one.
"Covered by tests" is never a reason to leave a behaviour out of the video.

## 2. The stack must serve exactly this code

The recording is only evidence if the running app contains the code in scope:
- Own work: the stack must run from the checkout that holds the changes (a worktree session needs
  its own stack or has to hand over to the checkout that runs one).
- Existing change: demo it on the checkout's current code as long as that contains the change
  (`git merge-base --is-ancestor <commit> HEAD`). Do not check out an old commit or switch
  branches in a checkout that may hold someone's work. If later commits changed the behaviour,
  show the current behaviour and say so in the report; if uncommitted changes in the checkout
  touch the demoed area, say that too. If the change is not in this checkout (an unmerged branch
  or PR), ask before switching anything.
- A running stack can be older than the code on disk, in either scope. Compare the migrations the
  database has applied with those in the code, and apply missing ones *before* restarting the API
  (startup work may need the new tables). Then restart the API. Frontend usually hot-reloads.
- Confirm that the served app has the change (the new field, button or response property is
  there, and the data behind it works) before scripting against it — a served endpoint alone
  proves nothing if its table is missing.

The local dev stack is yours without restriction: issue, cancel, delete, reset the database,
create data through the API or SQL, restart services — whatever shows the behaviour best. If a
behaviour only becomes visible after an irreversible step (an issued document, a cancellation),
perform the step. The only boundary is outside the local stack: production, and anything that
reaches real external systems — and other agents' work on the same machine: they render their own
demos and run their own stacks in parallel, so end only processes you started (by PID), never by
pattern. Restrictions aside, prefer adding data over resetting: a database may hold a restored prod
dump or simulator history that takes minutes to rebuild (check the project's notes and its
recipe), and a restart of the whole stack costs more than a restart of one service.

## 3. Explore before scripting

First check that this machine can record: `node ${CLAUDE_SKILL_DIR}/lib/setup.ts` lists Node,
Playwright and a browser, ffmpeg, uv (it brings Python), the voice of the settings,
and under each missing piece how to install it on this platform (`docs/demo-setup.md` in the
Obeya repository says more). A render runs the same check and stops at once with that list. A
voice that is not installed you may install yourself (`node ${CLAUDE_SKILL_DIR}/lib/voices.ts
install`, a download into Obeya's home). System software (Node, a browser, ffmpeg, uv) is the
owner's to install: ask them with the lines the check printed, rather than installing it.

Look at the real UI first: find the pages, the stable locators (ids, roles, exact texts) and what
each state looks like. For a look through Playwright, put `explore.ts` in the demo directory and
run `node explore.ts`:

```ts
import { explore } from '${CLAUDE_SKILL_DIR}/lib/director.ts';
await explore('http://127.0.0.1:4480/', async (page) => {
  await page.screenshot({ path: 'explore.png' });
});
```

Importing the director is what resolves Playwright; a script that imports `playwright` or
`playwright-core` itself fails with `ERR_MODULE_NOT_FOUND`. Never put files into the skill
directory. Scope text lookups to the content area — navigation entries share names with content.
Locators are strict: a text or role that matches two elements fails the scene, so scope it or
take `.first()`. Pick seeded data that makes each behaviour visible; create what is missing.

Defects the demo uncovers:
- In own work, they are part of the session's work: fix the change (with its test), demo the
  fixed state, and say in your report what the demo caught.
- In an existing change, do not touch the code: say what the defect is and how to reproduce it,
  and let the owner decide: in the summary, or, on a review card under Obeya, as a finding, which
  carries its own choices.

A decision that is the owner's (a product or wording question, a trade-off) is the report's
`question`. A problem outside the change that is worth a task of its own goes, under Obeya, into a
proposal (`propose_card`); without Obeya, into the summary.

## 4. Write the demo script

Read the demo settings first: `node ${CLAUDE_SKILL_DIR}/lib/settings.ts` prints the narration's
language and person, the voice, the subtitle languages and the demo directory (`directory`;
`<demos>` below stands for it), each with what it means for the script.
Create `<demos>/<repo-dir>-<slug>/demo.ts` (model: the newest demo of the same repository in
`<demos>`, else `${CLAUDE_SKILL_DIR}/example/demo.ts`). It imports `runDemo` from
`${CLAUDE_SKILL_DIR}/lib/director.ts` and defines:

- `login` (unrecorded) and `open` (the opening shot, unrecorded),
- `scenes`: each has a chapter `title`, the narration `say`, and `run(d)` with the actions shown
  while it is spoken,
- `report`: `summary`, what the change does for someone who has not seen it, then what the owner
  needs to know beyond the video (a behaviour it leaves out and why, what is open or unverified, a
  decision taken for them, a defect in an existing change): a few short paragraphs, separated by
  a blank line; `question` only when something needs the owner's call beyond "release or
  feedback" (a trade-off, what to do about a defect); `meta` (branch and commits,
  "+ uncommitted changes" when there are any, stack, data; reviews only where some ran — the
  session's own, or the ones on the PR).

Narration — in the language and person the settings name, matter-of-fact.
- One scene per behaviour, 1–3 sentences each. Say what the viewer sees and why it matters,
  never the implementation. Length follows the size of the change, never padded: a small one
  30–60 s (for a fix: the broken behaviour, then the fixed one), a larger one 1½–3 min,
  a multi-commit project one demo per shipped workstream.
- Open with the situation and what was missing; end with a one-sentence recap.
- Every visual cue (a highlight, a marker, a card appearing) shows at the moment the narration
  talks about it, not earlier or later (`untilSpoken`); whatever appears on screen gets mentioned
  in the narration.
- Behaviour that varies between runs (timings, a model's output, a bug that shows only
  sometimes) is measured before the narration is written, and narrated so it holds in any take
  ("several seconds", "mostly"), not with the value of one run. Other agents load the same
  machine: compare CPU time or counts rather than wall-clock time.
- Each sentence of a `say` is a caption of its own, shown while it is spoken (or read): keep
  sentences short enough to read in a few seconds.
- Waiting is not shown: where the demo waits for something slow (an agent's answer, a build, a
  sync), put the wait into `d.skip` after the scene's `untilSpoken(1)`. The video cuts it out
  with a white flash that says how much later it is; the next scene's narration starts with the
  jump ("A little later, …"). A wait under five seconds stays in the video, without a flash. A wait
  that is only the app's latency (a reply that takes a few seconds), not time a viewer will
  spend waiting, goes into `d.skip(fn, { quiet: true })`: cut whole, without flash or label.
- Write large numbers as words ("about fifteen thousand two hundred euros"); small ones as digits
  are fine. Avoid abbreviations the voice would spell out.
- A foreign term that is not in the narration language's lexicon (`lib/lexicon.de.json`) gets
  its spoken form in a mark, `{Canvas|Kännwes}`: the captions show "Canvas", Piper (also Kokoro's
  German narration) and `say` (which read every word by the narration language's rules) speak "Kännwes". Qwen3 gets
  no marks; a word it cannot read goes into its own lexicon (`lib/lexicon.qwen3.<language>.json`,
  section 6).
- Audio tags in square brackets (`[short pause]`, `[long pause]`) go to ElevenLabs v4 (its default
  model) and v3, which read them. Every other voice speaks the text between two pause tags on its
  own and puts silence where they stand (half a second for a short one, a second and a half for a
  long one, under a second for `[pause]`) and leaves other tags out;
  captions leave them out.

Director helpers (`d`): `goto`, `click`, `type` (clears, then types at reading pace; `''`
clears), `drag(from, to, ms?)` (onto an element or a point, the pointer moving along),
`scrollTo`, `highlight(locator | locator[], label?)` (a ring around the visible part of its
elements that follows scrolling; cleared at each scene and by `clearHighlights()`; not inside
iframes; several in one scene all stay bright, each with its own label, and only the rest of the
page is dimmed; a ring on a hidden element or on one the scene rings already fails the scene,
saying why), `untilSpoken(fraction)` to time an action to the narration,
`pdfFrom(button, name)` (PDF from a new-tab button → PNG pages; needs `pdftoppm` from poppler),
`showImage(png, top, caption)`, `panImage(top)`, `hideImage`, `skip(fn, { quiet? })` (see above),
`ownerSays`, `interlude` and `untilQuiet` where the app speaks (below),
`wait`, `evaluate(fn, arg?)` (`page.evaluate` that fails once the page has not answered for 20 s),
and `d.page` for raw Playwright. Keep the recording on the app's own pages: other material (a
results page, a report) goes on screen with `showImage`, since a `goto` to another origin and back
breaks the timeline.

Where the owner speaks in the app (voice input, a conversation, through the page's microphone),
`ownerLines` from `${CLAUDE_SKILL_DIR}/lib/owner-voice.ts` makes the owner's sentences, in English:
`await ownerLines({ ask: 'Which cards are waiting for me?' }, `${here}/voice`)` in `login` writes
`voice/ask.wav`, cut to the words, and `voice/voice.json` with the voice and what speech recognition
heard of each line. The voice is a fixed male Kokoro voice, another than the narration's and than
the app's own answers, so a viewer tells narrator, owner and app apart. A line it reports heard
otherwise is reworded: the app hears it the same way. Clips are cached, so it runs on every take.

Where the app itself speaks (a conversation, a read-out), the spec says so with
`sound: { app: 'Obeya' }`, the app's name before its captions. The director then records what the
page plays through Web Audio, `<audio>` and `<video>`, gives it a stand-in for a microphone, and the
render puts both sides on the sound track, with a caption per clip:

- `await d.ownerSays(voice.ask)` speaks a line of `ownerLines` into the microphone, to its end.
- `await d.interlude(async () => { … })` holds the narration while the app speaks: the sentence being
  said ends first, and the next one starts once `fn` is done and the app has said everything. An
  exchange goes in there whole, the owner's line and the wait for the end of the answer, since
  nothing sounds while the app thinks.
- `await d.untilQuiet()` waits until nothing has sounded for a moment.
- Without an `interlude`, a sentence that comes due while the app sounds waits for it, and so do
  `untilSpoken` and the next scene. Where the app starts in the middle of a sentence, the render
  fails and names the scene, the sentence and both times: move what makes the app speak.
- What sounds before the first scene or inside a `d.skip` (a greeting) is not in the video; wait for
  its end there with `untilQuiet`.
- The render lists what is said with its times. A caption is the owner's line, the words the page
  gave (`window.__sound.says(<WAV as base64, or address>, <text>)`, before the clip plays), or what
  Obeya's speech recognition heard. Another wording, or a translation where the app speaks another
  language than the captions, goes into `sound.captions`, by the words said (one text, or one per
  language: `{ 'Was wartet?': 'Was wartet? (What is waiting?)' }`); `node demo.ts --captions` then
  writes the captions of the last render anew, without another take.

## 5. Render

```bash
cd <demos>/<repo-dir>-<slug> && node demo.ts --narration       # only the narration, cached
cd <demos>/<repo-dir>-<slug> && node demo.ts --dry              # only the scenes, no video
cd <demos>/<repo-dir>-<slug> && node demo.ts                    # the voice of the settings
cd <demos>/<repo-dir>-<slug> && DEMO_VOICE=say node demo.ts     # another voice, into say/
cd <demos>/<repo-dir>-<slug> && node demo.ts --captions         # only the captions of what the app says
```

Start the narration as soon as the `say` texts are written, while you still script the scenes
(`run` may be empty then): `--narration` synthesises and caches the clips and exits, so the
render later starts recording at once.

Where the settings name subtitle languages beside the narration's, a render first stops with
exit code 2, before recording, and says what to translate, where to and how; translate it
yourself, then render again. It asks again after a change to a `say`.

Before the first render, once the scenes are scripted, run `node demo.ts --dry`: it runs `login`,
`open` and every scene against the running app as a render would, without narration, video or
waiting for the voice, and ends with a line per scene or with the first one that failed. A scene
waiting for a state that never comes fails there in seconds, not after synthesis and the scenes
before it. This matters most for a state an outside trigger brings about (a limit at a proxy, a
card that waits only after a while): bring it about in `login`/`open` or in the scene itself, and
check with `--dry` that it comes.

Run all of them with the Bash tool's `run_in_background`; you are notified when they end (a
render takes one to three minutes). Not with `&`, and do not wait with `sleep` or `pgrep` loops
(sleep is blocked; `pgrep -f "node demo.ts"` matches its own command line).

Narration is synthesised first by `lib/tts.py` (except in a silent demo), in the voice of the
demo settings; Obeya's configuration dialog edits them. `DEMO_VOICE=<provider>` renders in another
voice; `DEMO_VOICE=<path>.wav` clones that clip with Qwen3-TTS (its exact transcript beside it as
`.txt`); `DEMO_VOICE=none` renders a silent version. Clips are cached by voice and text, so re-runs
after a visual fix skip synthesis. A voice that loads a large model (Qwen3-TTS, the owner's
command) takes several GB, so only one such demo loads it at a time (lock
`~/.cache/demo-skill/tts.lock`); the others log "waiting for it" and wait, which is expected, not a
hang. Under Obeya (`OBEYA_URL` set), Obeya holds Qwen3-TTS loaded for all demos and for about 5
minutes after the last clip: the narration then logs "synthesised by Obeya", and parallel demos
take turns clip by clip without the lock. Recording uses, on a Mac, Chrome for
Testing (fetched in the background with the first launch), then the local Chrome, else Edge, else
Playwright's own Chromium (`DEMO_CHROME` names another; headless screencast, 1440×900). A failing
scene (or `login`, `open`) stops the run with the page's URL, a screenshot and the cause.

## 6. Review your own video — before the owner sees it

- The render writes a `captions.<language>.vtt` per subtitle language, the narration's first, and
  `captions.vtt` with the narration, its first line naming the tracks in order
  (`WEBVTT - subtitles: en de fr`): a cue per sentence, all on the same times.
- The render ends with a review table: per scene its chapter time and title, and what to look at
  (a stretch without narration, a sentence the voice stumbled over).
- Qwen3 hears each sentence back with Parakeet, makes one it stumbled over again, and lists below
  the table each word it was heard saying differently (`.work/tts.json` holds each sentence as
  heard). Add a respelling to its lexicon only where the voice plausibly said the word wrong, not
  where the recognition mishears a name, a file name or an English term in German narration, and
  only once `--narration` heard the respelling come back right.
- `review/NN-mid.jpg` and `review/NN.jpg`: a still from the middle and from the end of each
  scene. Look at all of them: is the thing being talked about on screen, ringed, legible, and
  does nothing show that the narration leaves out? Pull
  further frames only for fast transitions (`ffmpeg -ss <t> -i demo.mp4 -frames:v 1 x.png`).

Iterate until it is clean.

Under Obeya, hand the demo over with `ready_for_review` (its directory and chapter titles): the card
shows the video and the handover summary, not the report page, so what the report's summary would
tell the owner goes into the handover summary. Once the work is in its pull request, a demo after a
round there goes on the card with `show_demo` instead, with a sentence on what it shows. A later demo of the same card either shows the
change afresh or only what was corrected or explained since the one before (often after feedback,
a short one); where `ready_for_review` (or `show_demo`) asks for the demo's `follows`, say which (`replaces` or
`supplements`): the owner can share a supplement beside the earlier demo on the same page, and a
demo recorded afresh in its place. Where it asks for the page's `tags`, choose for each dimension
it names the values that fit the change, from those it gives (an empty list where none does):
colleagues find the page on the demo site by them.

Without Obeya, `open` the page, send a push notification (the `PushNotification` tool; load it via
ToolSearch if it is deferred), and reply in the chat with the page path, the length, the open
question if any, and what the demo caught and fixed — one line each.

## Re-voicing a demo in another language

A rendered demo that kept its frames (`.work/frames/`, `.work/frames.txt`) can be narrated in
another language without recording it again: `node demo.ts --revoice en` in its directory, or
`node ${CLAUDE_SKILL_DIR}/lib/revoice.ts <demo dir> en` where its script no longer runs. The screen
keeps its language; the narration, chapter titles and report change.

The first run says what to translate, where to and how; translate it yourself. The next run
synthesises the clips, stretches each scene's narrated stretch to its new clip so actions stay on
their words, and rebuilds the video, captions, chapters, stills and report page in place; the demo
as recorded stays in `.work/revoice/original/`. Its other subtitle tracks stay, on the new times.
Check the result as section 6 says, the scenes it flags for a changed pace first.

## 7. Feedback

Apply the owner's feedback to the change or the demo and re-render; without Obeya, point to the
same page. Do not publish the page or video anywhere (Artifact, Slack) without asking when
it carries the owner's cloned voice.

## How to run the app

Under Obeya, the worker's brief says how to run the app of its repository (the recipe is
`app.run` of the repository's settings, `.obeya/settings.json`). Without Obeya, ask it: `bun ${CLAUDE_SKILL_DIR}/lib/recipe.ts`, run
in the repository, prints the recipe when its settings have one. Otherwise the
repository's own docs (CLAUDE.md, README) say how to start it.
