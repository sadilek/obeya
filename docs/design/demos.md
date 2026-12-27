## Demos

A chapter of the [design doc](../design.md), whose header says how it is written.

### The demo skill

The demo pipeline (a scripted walkthrough of the app, recorded as a narrated video with a report
page) is part of the repository: `plugin/` is a Claude Code plugin named `obeya` whose skill `demo`
holds the instructions, the director, the overlay and the narration. The director drives the app
through Playwright on the local Chrome, else Edge, else Playwright's own Chromium (Linux on ARM has
no Chrome), on a Mac on Chrome for Testing (see The browser on a Mac), cuts with ffmpeg and runs under plain Node on macOS, Linux and Windows (checked
2026-10-05).

No browser a worker starts plays sound through the machine's speakers: the owner heard a
walkthrough's narration that a worker's own WebKit script had started. The demo's browser and the
browser skill's are Chromium started with `--mute-audio` (a demo's sound is mixed from clips,
its narration's and, where asked for, the app's; the browser's output is never recorded), and every page of them gets a silent `speechSynthesis`:
Chrome's `--mute-audio` leaves the Web Speech API alone, so pages spoke through the system's voice.
The replacement keeps the API and speaks nothing: utterances queue, fire `start` and, after about as
long as saying them takes, `end`; `pause`, `resume` and `cancel` fire the spec's events, and a page
without a user activation gets `not-allowed`. So the page goes on as it would, which leaving the API
out (`--disable-speech-synthesis-api`) would not.

Both browsers show scrollbars as the machine's browser does (Playwright's headless launch hides
them by default), so a list scrolling in a fixed height, or two scrollbars side by side, shows in a
video and a screenshot. Permanent scrollbars on a Mac set to overlay ones would need Chrome started
without Playwright and were not wanted (owner, 2026-10-21).

Both browsers close within a few seconds: on a busy Mac Chrome's orderly shutdown hung until its
own teardown watchdog ended it ten seconds later (Chrome 156, 2026-11-03), and a demo waited for
that after its login and its take. Their profiles are temporary, so after a short grace the
browser's process tree is killed and the profile removed.

The report page (`index.html` beside the video, for use without Obeya) holds the title, the summary
(what the change does, then what the owner needs to know beyond the video: a behaviour left out and
why, what is open or unverified, a defect found in someone else's change; a few short paragraphs),
the video with its chapters, the open question if any, and the provenance (branch, commits, stack).
Under Obeya the card shows the video and the handover summary instead, a problem outside the
change is a proposal, and a defect in a contributor's pull request is a finding of its review card.

Obeya loads the plugin into every worker session (the Agent SDK's `plugins` option), so a worker has
`obeya:demo`, which its brief names, `obeya:browser` (see UI checks), `obeya:settings` (see
Writing the settings) and `obeya:theme` (see A repository's theme in Sharing demos). The skill also
runs without Obeya, as the plugin or as a user skill linking to `plugin/skills/demo`. Claude Code
lists a skill file once: when Obeya's plugin is the very directory such a user skill links to, the
session knows the skill as `demo`, not `obeya:demo` (Claude Code 2.1.299, 2026-10-14). So the brief
and the demand for a demo at `ready_for_review` name the skill as the session lists it, with the path
of its `SKILL.md` for a session that does not know it. At start, Obeya logs a warning when the
plugin's manifest or the demo skill is missing.

#### The browser on a Mac

On a Mac every browser Obeya's skills, scripts and tests start is Chrome for Testing, Google's Chrome
for automation, unless `DEMO_CHROME` or an agent's own script names another. While a headless
instance of an app runs, macOS takes it for the running app: opening the app (`open`, a click in the
Dock) brings that windowless instance to the front and starts no other, so while a demo recorded
with the installed Chrome, the owner's Chrome did not open (reproduced with `open` on macOS 27.0.1,
2026-12-23). Chrome for Testing has an app ID of its own (`com.google.chrome.for.testing`).

It is the build of the Playwright in use, installed by Playwright's own installer into its cache
(202 MB to download, 376 MB on disk), without asking (owner). The first launch that misses it starts
the installer in a process of its own, which outlives the launching one and its temporary directory,
and takes the installed Chrome or Edge meanwhile, so nothing waits and no test runs into its timeout; only
without either does a launch wait. Of several launches at once one fetches. The browser counts as
there once Playwright's completion marker is written: its program is unpacked before the rest. A failed
attempt is made again by a later launch. In an agent's sandbox the cache cannot be written to, so
nothing is fetched there and the installed Chrome stands in. A new Playwright brings a new browser and the same
fallback. Playwright's installer removes the browsers no checkout noted in its cache uses, and notes
only the one that installs; a launch notes its own checkout too, so that a worktree with a newer
Playwright does not take away the browser another one is recording with.

### The demo settings and voices

The demo settings (`demo.json` in Obeya's home) are the machine's, for every canvas: the narration
language (for narration, captions and report page; which one applies is under Language), the
voice, a provider that takes text and gives a WAV, or none (see Subtitles and silent demos), and the
subtitle languages. A repository's `demo.language` reaches the skill
as `DEMO_LANGUAGE` from Obeya, else from the `.obeya/settings.json` of the repository the skill runs
in. `node lib/settings.ts` prints what applies and where it came from, for the agent writing the
narration.

Local voices run as a command per clip with the text on stdin as UTF-8 (`PYTHONUTF8`: Piper on
Windows read the code page otherwise):

- Kokoro, the default: Kokoro-82M (the full-precision ONNX export, on ONNX Runtime on the CPU,
  without PyTorch; voice `af_heart` unless the settings name another of its English voices), with
  misaki for its phonemes. It speaks English only: with it, narration in German is Piper's, with
  Piper's voice for German, and needs what Piper needs;
- Piper (`de_DE-thorsten-high`, `en_US-ryan-high`; about twice real time on a laptop CPU), with
  0.4 s of silence after each sentence;
- Qwen3-TTS (1.7B, MLX on Apple Silicon, PyTorch elsewhere): a stock speaker, or a clone of a clip
  with its transcript beside it. A clone continues its clip, so a German clip carries German accent
  into English narration: the settings hold a clip per language (`references: { de, en }`; a single
  `reference` counts as the clip of its language). A language without a clip gets a stock speaker,
  nobody's own voice, so that narration is in the third person;
- macOS `say` (offered on a Mac only);
- the owner's own command (through the shell, writing the WAV to `$DEMO_WAV`).

Hosted voices are HTTP requests: Gemini, OpenAI (or another base URL with its API), ElevenLabs
(`eleven_v4` unless `DEMO_ELEVENLABS_MODEL` names another), Azure, or the owner's own endpoint (POST
JSON `{"text", "language"}`, audio back), each with its key from an environment variable or a key
file. Whatever comes back becomes a mono 16-bit WAV.

English terms in German narration ("Branch", "Feature", "Canvas") are respelt for the voices that
read every word by the narration language's rules: Piper (through espeak-ng, which made "Feature"
*fe-a-tu-re*) and `say`. The spoken form comes from a lexicon per language shipped with the skill
("Bräntsch", "Fietscher", "Kännwes", with inflected forms) and from a mark in the script,
`{Canvas|Kännwes}`, which wins. Whole words are replaced, longest first, before the clip cache is
keyed on the spoken text, so a lexicon change re-synthesises only the clips it touches; captions
show the written form. Other voices get the written form: Qwen3 sounded too German respelt, and the
hosted voices read English. A term enters the lexicon only where Piper got it wrong and the
respelling was heard back right through Whisper (2026-10-21); terms with no working respelling
("Branches", "mergen") are marked in the script where they matter. There is no English lexicon yet.

Qwen3 has a lexicon of its own per narration language, for the few words it cannot read as
written; marks still do not reach it. "Reauthenticate" comes to it as "Reauthentikayt" in English
and "Reauthentikate" in German: as written, the clone said "reauthentipate", stumbled ("reauthenti
uh reauthentic") or lost its place in the sentence in most takes, in both languages, whatever the
sampling (temperature, top-k, repetition penalty) or the way the text is laid before the reference.
Respelt, 19 English takes of 20 and 8 German of 8 were clean (Parakeet heard back, 2026-10-31); the
German reading of "ayt" was not. The word reaches the model as a prefix and one rare piece ("Re" +
"authenticate" with no space before it); a spelling the tokeniser breaks into common pieces it reads
by sound. A hyphen or a space ("Re-authenticate", "re authenticate") was not enough. A word enters
only once the voice was heard getting it wrong and the respelling right. The render names the
candidates, the words its hearing back found said differently (see A voice that stays loaded); most
of them are the recognition's own mishearings of names, which no respelling mends.

Voices are not labelled as generated, a clone included: the whole demo is generated, and that is
clear from where it is shown. "This is my own voice" in the settings decides the person: the
first person only in the owner's own voice, otherwise (and without a voice) the narration presents the work without "I".
`DEMO_VOICE` overrides the voice for one render (another provider, never the owner's own, or a
`.wav` that Qwen3-TTS clones, or `none`). A clone of the owner's voice never leaves the machine. Each clip is
synthesised once and kept as it comes, but for Qwen3's sentences, which are heard back and made
again where they ran on or stumbled (see A voice that stays loaded, and Decisions).

#### Subtitles and silent demos

Every demo has subtitles: a caption track in the narration's language, first, and one in each
further language of the settings' `subtitles`, in their order (BCP 47 codes such as `fr` or `pt-BR`,
any language `Intl` names, not only those Obeya speaks; the configuration dialog refuses a code it
does not know). An empty list means the narration's track alone. The voice is set apart from them:
a voiced demo has its subtitles too. Each track is a file of its own,
`captions.<language>.vtt`, a cue per sentence of the narration. A sentence ends at `.`, `!`, `?` or
`…` before a space and a capital, not after a single letter or a common abbreviation, nor in German
narration after a number an article or preposition comes before or a month follows (an ordinal:
„am 1. November“, „Freitag, 1. November“); anywhere else a number ends its sentence („There are 3. Then save.“).

`captions.vtt` holds the narration's cues as well: Obeya reads there what the narration says at a
place a comment refers to, and the chapters of a demo without `chapters.vtt`. Its first line names
the tracks the demo offers, in order (`WEBVTT - subtitles: en de fr`); every player offers those and
only those, so the order does not depend on the file system. A `captions.vtt` whose first
line names none is from before the tracks and is its demo's one track (old demos, the hero video's
scripts).

The agent that renders translates the narration into each further language: before recording, the render writes the sentences
per scene (`.work/subtitles/source.json`), and while a language lacks its translation
(`.work/subtitles/<language>.json`) it stops (exit 2) and says where each goes, as re-voicing does.
A translation keeps the sentences one to one, or it is refused, so every track shares the cue times.
After the narration changes, a translation made for the old one is set aside
(`<language>.stale.json`) and asked for again.

With a voice, each clip is heard back with speech recognition for the times of its words: Qwen3
hears its own sentences already (see A voice that stays loaded) and says what it heard of the whole
clip in pieces (parts of words), each with the second it starts at; a clip of any other voice, or
one cached from before, goes to Obeya (`POST /api/narration/hear`, the WAV inline as base64, with
the narration's language), which hears it with the recognition of voice in on its machine, as it
hears a walkthrough's sentences (see The Coordinator → Walkthroughs). The scene's sentences and what
was heard are lined up letter by letter, so a word starts where its first letter was heard and one
heard nowhere gets a start between its neighbours' by its length. Each sentence's cue starts with
its first word and lasts until the next sentence's first word (the scene's first from its narration's
start, the last to the end of its clip), and the narration's own track, `captions.vtt` and its
`captions.<language>.vtt`, gives each word after a cue's first its start as a WebVTT timestamp
(`It <00:00:12.000>shows <00:00:12.250>the`), each later than the one before and within its cue;
translations share the cues, without timestamps, since their words are not the ones heard. What was
heard stays with the cached clip, so a render after a visual fix hears nothing again. A clip that
cannot be heard back (no Obeya, voice in through a cloud service, which gives no times of words, a
recognition that fails or takes over 2 minutes) is shared out over its sentences by their length,
without timestamps, and the render says why once; where it lacks a program (ffmpeg, which converts
a clip that is not already 16 kHz mono for the recognition), the reason names it. With the voice
`none` there is no synthesis, no audio track and nothing to install: each sentence stays as long as
it takes to read in the slowest to read of its tracks' languages (15 characters a second, a wide character as in
Chinese counting twice, at least 2 s), and `untilSpoken` waits for that, so demo scripts are the same
for both.

Every player (the card, the report page, a shared page online and as one file, a ZIP) offers the
demo's tracks, none where it has none, each with its language and named in the language of the
interface or page (French is „Französisch“ on a German one). The card and a shared page show one
track at a time (see Watching the demo): the one picked last in that browser where the video has
it, else the narration's; for a silent video, else the track in the interface's language on the
card, the browser's preferred languages on a page (by the language alone where no track has the very
variant), else the narration's. A silent video's captions are always on. Obeya
tells a silent video by its MP4's track list (no audio handler), read at the handover, and keeps the
track languages with the demo.

#### The demo directory

Demos go into the demo directory, each into a directory of its own: `~/demos` unless the demo
settings name another (`directory` in `demo.json`, "Directory" at the top of the dialog's Demos
section, which shows the path that applies). It is an absolute path or one from `~` (`~` is the
user's home on every platform, so `~/demos` holds on Windows too); a relative one would land
wherever the agent works, so it counts as none and the dialog says so. The skill reads it from the
settings (`node lib/settings.ts` prints it), so a session without Obeya follows it as well; Obeya's
brief names it for an HTML artifact. The demo directory is where demos are made, not where Obeya
looks for them: a handover names its demo by its absolute path, and the card serves it from there
wherever that is. A worker on a host puts its demos into the host's `~/demos` (see Hosts).

A worker renders a later demo of the same card into the directory of the one before as often as
not (a retake after feedback, a supplement), which overwrites it. So at each handover (and each
question that brings drafts) Obeya keeps a copy of the demo's files under its home, by card and
handover: a video's served files and its report page, an artifact's files, with their times
(copy-on-write where the file system has it, a few megabytes a video otherwise). The latest demo is
served from where the worker made it, so a re-voicing in place shows (and renews the copy); once a
later one comes, the earlier one is served, shared and exported from its copy. A copy that could
not be made leaves the demo as it was, in its directory only.

#### Disk space of demos

A render keeps the frames its video is cut from in its work directory (`.work/frames`, with their
list `.work/frames.txt`), about half a gigabyte a demo, which only re-voicing needs once the video
is made. Obeya deletes them a set time after the demo's last render: "Keep frames" in the
dialog's Demos section (`keepFrames` in `demo.json`: whole days, or `always`), two weeks unless set.
A render's last time is the newest change in its work directory (a re-voicing or a retake counts),
and a demo a render still holds (its `render.pid` names a running process) is left alone, checked
again right before deleting. A work directory or frames that are a link are not followed, and a
`demo.json` that does not read deletes nothing (read as the defaults, it would delete against an
owner's `always`). The rest
of the work directory stays: the narration's clips, so a render with the same words does not
synthesise them again (a hosted voice would be paid again), and the take's cuts, which are small.
Obeya looks a minute after it starts, every six hours after that, and at once when the setting or
the demo directory changes, over the renders in the demo directory (`<demo>/.work`, and
`<demo>/<voice>/.work` of a render in another voice); demos elsewhere and on hosts are not touched.
Looking through the demo directory and counting it never hold up the server: both go to the file
system asynchronously and a little at a time (looked through synchronously, a thousand demos held
it up for half a second).

The default applies only to the Obeya in the default home (`~/.obeya`): another one (a test, a
render's own Obeya, a scratch Obeya whose stage names the owner's demo directory) may share the demo
directory without sharing the owner's demo settings, so it deletes frames only where its own
`demo.json` says so (one with the default would go against an owner's `always`).

Below the setting the section shows what the demo directory takes and how much of it is in work
directories, counted in the background (some 30 s for two million files): after each deletion,
and when the section is opened and the last count is older than ten minutes or of another
directory than the settings name now. The last deletion
since Obeya started shows beside it (when, how many demos, how much freed).

#### Installing voices

Obeya installs Kokoro, Piper and Qwen3-TTS on request from the configuration dialog, which first
shows what is missing in the narration language and about how large it is (each in its own uv-made
Python environment under `voices/` in Obeya's home, Kokoro's and Qwen3's models in the Hugging Face
cache, where one downloaded before counts as installed; without Obeya the skill installs them the same way from the command line). Qwen3's
environment holds the speech recognition it hears its sentences back with (onnx-asr); one installed
with fewer packages than today's counts as missing, and installing it again adds the rest. A render
refuses a voice that is not installed and says how to install it. "Listen"
plays a sentence in the chosen voice and narration language, also when making it takes longer than
the 10 s or so Safari lets a page sound after a click: the click starts the
player before the sample exists. For Qwen3-TTS the dialog has a field
per language for the clip to clone, each saying what keeps it from working (no such file, no
transcript beside it).

#### A voice that stays loaded

A voice that can stay loaded (so far Qwen3-TTS) is started on the first uncached clip of a render
(or an "Listen", or a walkthrough's first sentence; "Show as walkthrough" starts it at the click,
see Walkthroughs in The Coordinator) and asked clip by clip, one JSON line each way over stdin and stdout: a ready line
once the model is loaded, a line per sentence done, then `ok` or `error` per clip. So the model and
the reference load once (a warm load costs about 2 s, a cold one 17 s, a clip 2–4 s). The libraries
print on stdout too, so the voice moves its stdout to stderr and keeps a duplicate for the protocol;
a stray line is shown and skipped. A voice that dies stops the render with the tail of its stderr;
one silent for 10 minutes while it loads or 5 minutes on a sentence (seconds on a GPU, a minute or
two on a slow CPU) is ended and its clip fails the same way. The sentence lines keep a long clip from
looking stuck.

A Qwen3 sentence gets frames for a slow reading of it (8 characters a second, 3 s more; clean takes
run at about 17), not the model's 4096 frames: a sentence that lost its place in the text went on
to that limit, 5½ minutes of babble behind a sentence of 15 s. One that uses all its frames ran on,
and is made again.

A stumble that still ends in time ("reauthenti uh reauthentic") is caught by hearing each sentence
back with Parakeet v3 (int8, on the CPU, fixed to a revision and fetched as voice in's Parakeet Ultra
is, see Voice → Speech recognition; loaded with the voice: about 1 GB and a second once, then about 0.13 s for a sentence of 8 s that takes 3 s to make). Parakeet writes
what was said, a wrong sound included ("reauthentipate", "Rare Templet"); it does not correct it
into the word. Script and transcript are compared as letters: spaces and punctuation dropped, audio
tags left out, digits spelt out the way the other text says them ("elfhundert" for "1100",
"zwölften" for "12.", "twenty-first" for "21st"). The script is the text as written, not as respelt
for the voice. A sentence whose longest stretch said otherwise or said more is 5 letters or more
stumbled and is made again; letters that are only missing count from 12 on (or from half of a short
sentence), since Parakeet now and then drops a word or two of a clean take ("ich sage", "shows"; up
to 9 letters, which Whisper heard in the same takes), while a voice that lost its place leaves out
far more. On 198 takes of one sentence in two languages (2026-10-31), every take that repeated or
babbled reached 5 and no clean one did; a single wrong sound ("reauthentipate") differs by 1 or 2
letters, as much as Parakeet's own noise ("show" for "showed", "Kastenlast" for "Kasten Last", "Fällt" for an English
"failed" in German narration), so it is no reason to make the sentence again. Eleven existing demos
narrated afresh (126 sentences, German and English, 2026-11-01) made no sentence again, and of 377
clips of earlier demos heard back only names with digits in them and a sentence of file names
reached 5.

Run-ons and stumbles share five attempts, and the take that differs least is kept. When every
attempt stumbled, that take is kept and named, and the clip does not fail: names, file names and
English terms in German narration that Parakeet always mishears must not stop a render. When every
attempt ran on, the clip fails, naming the sentence, so the word it stumbles over can be respelt.
A word of the kept take heard as another is named too ("Reauthenticate" heard as "reauthentipate"),
except an ending of a letter or two lost or gained and a compound heard apart or together. The
render's review table lists those words once each with their scenes, and under its scene each
sentence that stumbled in every attempt; `tts.json` in `.work/` holds every sentence as heard, and
a cached clip keeps what was heard of it beside it. None of it goes onto the report page. A
recognition that fails to load leaves the sentences unheard, and the review table says so once.
Hearing back belongs to the Qwen3 voice: no setting turns it off, and the setup check has no line
for it. Under Obeya the voice Obeya holds hears too: the clip request carries the script beside the
text, the reply what was heard. The kept take's pieces as Parakeet heard them, each sentence's from
where it starts in the clip, are the times of the captions' words (see Subtitles and silent demos).

Under Obeya the server holds this voice across renders as a child process. The spec says which voice
Obeya may hold (reference clip or stock speaker); the server builds the command itself, never from a
request. Workers and the dialog's sample get `OBEYA_URL`, the address of a narration server that
answers narration clips, and hearing a clip back (see Subtitles and silent demos), and nothing else, so a worker holds no key to the rest of the API (see Who
may talk to it). A clip goes to `POST /api/narration/clip` (`{voice, text, inline: true,
language}`, JSON only, so another page cannot send one without a preflight) and comes back as `ok`
with its seconds and WAV, or `error`; Obeya's own server answers the route too, with the owner's key,
and there may write to an absolute `out`. Clips of all renders wait in one queue, one at a time, and
each render asks for its next clip only once the last is done, so parallel renders take turns clip
by clip; walkthroughs ask the same way, a sentence at a time. One voice serves every language: each
clip brings its language and, for a clone, its reference clip (the demo settings name one per
narration language), and the voice reads each clip's transcript once. The command Obeya runs names
only the model and a stock speaker. The voice runs on for 5 minutes after the queue empties; a clip
for another voice (a clone after a stock speaker, which takes another model, or another speaker)
ends it at once, as does Obeya's shutdown. The protocol and its
limits hold between server and voice; a voice that stops answering fails its clip and the next clip
starts a new one. Without `OBEYA_URL`, or when Obeya does not answer, the render loads the voice
itself.

#### One large model at a time

Parallel demos swapped the machine to a halt, so one render at a time loads a large model (Qwen3-TTS,
the owner's command): it takes the lock of `~/.cache/demo-skill/tts.lock` first and holds it to its
end (`flock`, a byte-range lock on Windows; compatible with `lockf` on the same file). A voice Obeya
holds takes no lock: renders go through Obeya turn by turn, with one model in memory.

### What a render needs

A setup check lists what a render needs: Node 22.18 or newer (TypeScript without flags), Playwright
and a browser, ffmpeg with libx264, uv (which brings Python) and the voice, each missing piece with
how to install it on this platform (Homebrew, winget, the Linux family's package manager, else a
page). Chrome for Testing not fetched yet on a Mac is not missing: the check says that it loads on
first use, and how much. The configuration dialog shows it below the demo settings ("What demos need on this
machine"), again after an installation and on "Check again", naming what a voice lacks in the
narration language. A render runs the check first and stops with the whole list; an agent installs a
voice itself but asks the owner for system software. The machine setup guide is
`docs/demo-setup.md`. Not tried yet (2026-10-05): Edge as the fallback, a voice command through
`cmd.exe`, Qwen3-TTS through PyTorch.

### Recording a demo

How to run a project's app, for a demo too, is its settings' `app.run` (see Repository settings);
without Obeya the skill prints it for the repository it runs in. The worker records once the change is committed and checked, and hands over the directory and
chapter titles with `ready_for_review`. For Obeya itself the app is a scratch instance from the
worktree, staged by `scripts/scratch-obeya.ts` from a stage file before every take, its workers idle
unless the change is about agents (then their first take is recorded and retakes play it back, see
Agents played back), on a port the script picks so that parallel workers never
collide; staging again from the same stage file and code replaces the instance before, on its port.
A scratch Obeya speaks the stage's `language`, else the demos' language, and the stage's cards and
conversations are written in it, so the screen matches the narration. What an agent would do meanwhile (a line arriving in an open conversation, an
artifact handed over again) the script does as a staged card's agent through the server, which runs
that agent's own tools for it, so the page sees it as from a real agent. A staged HTML artifact is a
copy, so a take never changes the stage's files. The scratch Obeya's agents put their demos and
HTML artifacts into a demo directory inside its scratch directory, which goes with it, unless the
stage names another: live checks and takes leave nothing among the owner's demos.

For a live check with real agents the script stands for the owner the same way: it does what a
card's buttons do, restarts the server as the owner's "Restart now" does (agents cut off in their
turn, then resumed), and waits for a card until its agent asks, hands over, fails or ends its turn.
The worker runs that wait in the background, where its end wakes the worker; polling in the
foreground, the harness blocks. A card whose agent waits for the owner is told at once; one that
merely has nobody at work counts as ended only once that has lasted (a second where an agent was
seen at work, ten where none was), since a start or a nudge leaves such a gap.

Before the first render the worker runs a dry run (`node demo.ts --dry`): the scenes against the app
without narration or recording, so a scene that waits for a state that never comes fails before
synthesis. A failing step names the page's URL, the screenshot and Playwright's message on lines of
their own. A call into the page with no answer within 20 s fails its step, as does a screencast that
sends no frame for 20 s. A computer that sleeps mid-take fails the take at once, named as such (the
director's timer ticking five seconds late; on a Mac the kernel's sleep time confirms it). On a Mac
the director holds `caffeinate -i` against idle sleep; a closed lid on battery sleeps regardless.

#### The owner's words in the app

Where a demo shows the owner speaking to the app (voice input, the conversation mode), it plays the
owner's sentences into the page's microphone. The skill makes them (`lib/owner-voice.ts`), so no
demo carries a script of its own for it: English only, in a fixed male Kokoro voice (`am_michael`,
or the next male voice where Obeya's English voice in the conversation mode or a Kokoro narration
is that one already), cached by voice and text. Each sentence is heard back by Obeya's speech
recognition, the one the app hears it with: recognition locates the first and last word, the sound
where exactly they begin and end (recognition put Kokoro's words up to a quarter of a second
early), and the clip is cut from 0.08 s before the first word to 0.12 s after the last, so it
starts without a wait. A sentence heard otherwise than written is named, to be reworded. A
`voice.json` beside the clips names the voice and what was heard of each.

#### The app's own sound

A demo in which the app speaks names the app in its script; then what the page plays goes on the
video's sound track too, both sides of a conversation, with a caption per clip and its speaker
before it ("Obeya: One moment."). The render does this itself, on every take from that take alone:
before recording it deletes what the last one left (frames, clips, captions' source), so nothing of
an earlier take can end up in a later video.

The page reports each clip it plays to the speakers (Web Audio buffers, `<audio>` and `<video>`
elements with their sound on, in the document or not) with its samples and when it starts, stops,
is held in the middle and goes on. The clips are placed by those times, less what a cut takes out,
and levelled one by one to about the narration's loudness. Recording the browser's output instead
would bring along the machine's load as gaps. What the page generates (oscillators, the browser's
speech synthesis) or plays into something other than the speakers is left out. The page's
microphone is a stand-in, a quiet room into which the owner's sentences are played. A clip that cannot be read
fails the render.

Narration and app never speak at once. The narration waits: a sentence due while the app sounds
starts a quarter of a second after it, as does the next scene, and a script can hold the narration
for a whole exchange, the silence between question and answer included. For this the scene's clip is
split in the longest pause around the sentence's place (recognition's times alone would cut into
words), and `untilSpoken`, the captions, the words' times and the chapters follow. What waiting
cannot mend, the app starting in the middle of a sentence, fails the take at the end of its scene
with the scene, the sentence and both times. The check counts a sentence from its first sound to its
last, not the silence around it.

A caption is the words of the owner's sentence, those the page gives with a clip, or, without them,
what Obeya's speech recognition hears. The script can name another wording or a translation by the
words said, one for all tracks or one per language, and the captions of the last render can be
written anew alone, since a take with a real model may say something else. In the caption files the
app's cues carry an identifier (`app-1`), which tells them from the narration's. A silent demo has
no sound track, and shows the app's words as captions only.

#### Cutting waits

A scene wraps a wait in `d.skip`: the page fades to white, the cut falls while it is white, and it
fades back in with how much later it is ("31 seconds later"), about two seconds in all. The cut
comes out of frames, narration, chapters and captions alike; a clip the cut falls into goes on
across it, so a skip belongs after the scene's narration, and the next scene says the jump ("Shortly
after"). The first five seconds of a wait are cut without a trace, only the rest falls into the
white. A wait that is only the app's latency is cut whole without flash or label (`quiet`). The
review table flags a scene with more than 5 s without narration. A skip inside another (a helper
that waits in a quiet skip, called within the scene's own skip) or beside it cuts each second once
and never cuts into what a jump shows (its fade to white, the label, the fade back), and one while
the demo opens takes nothing from the video. Each take keeps its cuts (wall clock, merged where they
overlap) in its work directory, for a playback of its agents.

#### Agents played back

A take whose agents are real can be recorded and played back, so that a retake (a scene, the
layout, the narration's timing) needs no new run: `scripts/scratch-obeya.ts --record <dir>` records
every agent session of the scratch Obeya (the Coordinator's, the workers', any other), and
`--replay <dir>` plays the recording back instead of running agents. A recording holds for each
session what the agent got (role, instructions, its tools with descriptions and schemas, the first
message) and then, in the order they happened and with their times, its events, its calls of
Obeya's tools with their arguments and results, the messages sent to it, the context updates taken
after its steps, and its end where it ended by itself. A worker's call also keeps the commits made
in its workspace since its call before (a git bundle), and a handover a copy of the demo it names,
without the demo's work files. The take's cuts go in too: the demo copies them in after the take,
or, for a recording in the demo's directory, the first playback takes them from there while they
are still the recorded take's.

Played back, a session Obeya starts gets the first recorded one not played yet of its role and
tools, the one with the same first message where several are left (so that two workers started in
another order each get their own). Its events go out again, its calls run Obeya's tools of the code
being run with the recorded arguments, a step recorded after a message waits until that message
comes, and one that read a context update (the owner's words in the middle of a turn) until there is
one. Before a worker's call its recorded commits go onto the card's workspace as recorded, merges
too: each stands for the commit of today with its tree, author, message and parents (the staged
main, a pull request's head, also where only the workspace's remote has them yet), and one without
such a commit is written anew onto the commits of today, with its change carried over where its
parent of today holds other files; the branch then moves forward to the recorded head. Rewritten
ones (an amend, a rebase) go as one commit of what they changed, or not at all where the workspace
holds that already (a rebase the landing of today did too). Before a handover the demo goes back
where it was, over what lies there (the recording's own demo, a take's before): each recorded file
and link replaces the one of its name, and a link (the demo serving the workspace, say) points where
its target is today. Everything else is Obeya's own code as it stands: card states, layout, held
comments, the handover, the landing; the page is always live, so a change to the UI never breaks a
playback. Card ids, branches, commits and paths differ in every staging: where a text the agent got
then and gets now (its instructions, a message, a tool's result) differ in such tokens alone, they
are paired; where they differ in more (the path to the code being run holds an id in one and none in
the other), each line that differs in such tokens alone is, as long as both have as many lines, so
that a card's short id still pairs and its demo goes to the folder named by today's, and what the
agent says and calls is told in today's. The steps keep the recorded pace, except that a gap within
the recorded take's cuts lasts a moment; without the cuts no gap lasts more than two seconds. Which
sessions were played stays in Obeya's home, so a scratch Obeya that starts again goes on with the
next.

The playback refuses once the recording no longer fits: the instructions of an agent, a tool's
description or its schema, or its set of tools differ from the recorded ones (after pairing), a
tool refuses now what it took then, or recorded commits do not apply. The session then fails with
the reason on its card, `replay-refused.txt` in Obeya's home names it, and the take has to be
recorded anew. A message that differs from the recorded one is only logged: what the agents hear (a
spoken command, a comment) must stay as recorded, since the recorded agents act on the old words.
A session the recording has none for ends each turn at once. Not played back: what an agent leaves
uncommitted until its next call, files it writes outside its commits and its demo (a looked-up
answer's files), a folder without git's changes, and the app an agent ran, so the card offers no
link to it. Its `app_running` still takes the address as recorded: in a playback a port nothing
listens on counts as the card's app, while one another program holds stays refused.

#### Pauses in every voice

Pause tags (`[short pause]`, `[pause]`, `[long pause]`) are silence in every voice: ElevenLabs v3
and v4 read them; for other voices the parts between them are spoken one by one and joined with
0.5 s, 0.8 s or 1.5 s of silence. Captions leave them out.

#### Sharp for a public page

A demo is recorded at one pixel per point and compressed to CRF 30 (about 2.5 MB a minute), small
enough to share, though flat colours go grainy on a large screen. A public video sets `sharp`: twice
the pixels, frames at JPEG quality 100 and CRF 18, so it looks as the app does live (2026-10-15).
The recording browser then runs at twice the device scale as a whole: Chrome's screencast sends
frames at one pixel per point whatever scale the page itself has (Chrome 156, 2026-10-31). The clock
strip is read from where it sits in the frame's own pixels, so frames at one pixel per point still
make a video, scaled up and with a warning.

#### The graphics card

The recording browser asks for the stronger graphics chip. On a Windows or macOS laptop with two (a
Windows laptop with an NVIDIA card, say, where it would otherwise take the integrated Intel chip) it
paints on that one while it records; Linux ignores the request, and a machine with one graphics chip
records as before.

#### Re-voicing

A demo that kept its frames (`.work/`) can be narrated anew in another language without recording it
again (`node demo.ts --revoice en`, or `node lib/revoice.ts <dir> en` when its script no longer
runs). It reads only what the render left in the directory (narration, chapters, caption timings,
report, whether it was sharp), so it works on a demo of any director version, a silent one included.
The narration and the frames it reads are those of one take: a render that stops before recording
(for missing translations, or with only the narration, `--narration`) leaves both as they were.

1. The first run writes the words to translate (`.work/revoice/source.json`: title, per scene its
   chapter title and narration, the report) and asks the agent running the skill for them in the
   language (`.work/revoice/en.json`, same shape). The agent reads the labels from the stills: the
   screen keeps its language, so the narration quotes a label as it appears with its meaning as an
   aside („Teilen“, share), which Qwen3 spoke more reliably than parentheses. A translation that
   drops a scene, an audio tag, a sentence or a paragraph of the summary is refused with what is missing.
2. The clips are synthesised in that language's voice.
3. Each scene's narrated stretch (or, where the narration waited for the app, each part of it between
   two waits, the new clip split before the same sentence) is stretched or squeezed to its new clip, so an action timed with
   `untilSpoken` lands on the same word; what the app says keeps its sound and pace, with its
   captions translated like the narration; leads, gaps and the cuts' flashes keep their length. A scene
   whose words change length by more than a third is flagged for a look at its stills.
4. Video, captions, chapters, stills, poster and report are rebuilt in place by the render's own
   code. The new narration's track comes first, and the demo keeps its other tracks (one from
   before the tracks had its narration's alone), all on the new clips' times sentence by sentence:
   the old narration's with its sentences, every other with its own cues. The demo as recorded stays in
   `.work/revoice/original/`, which every later run reads from.

The card then shows it (`POST …/cards/<id>/demo-rebuilt`): the chapters are read again and the share
page's text is written anew in the report's language. A demo on a shared page is withdrawn first,
not changed under the page. `scripts/revoice-demos.ts` lists a canvas's latest re-voiceable demos
and has Obeya re-read and share them.

#### Frames on time

Frames go on the video by the time they were painted (see Decisions): the overlay paints the time
into a strip of 24 black and white cells at the page's top left, the director reads it from every
frame and paints the strip over. The top, as no scrollbar takes it: at the bottom, a page a few pixels
too wide for the window got a horizontal scrollbar that pushed the strip up, away from where the
director reads and paints it over, and the video showed it flickering (2026-11-12). A frame painted within a second before one already on the video is
left out: the screencast now and then hands one over after later ones, and held in place it showed
the page as it was a moment before (a highlight ring seemed to blink). A clock read as hours earlier
(a strip under the white veil) or as later than the frame was handed over is misread: its frame
stays, timed as one whose strip cannot be read. A take starts only once the screencast has sent its
first frame: at twice the pixels that took seconds (Windows, 2026-11-02), the page as it was until
then was missing from the video, and the video came out shorter than the narration (the render then
failed at the last scene's still). A first frame whose clock still places it a moment after the start
is shown from the start, so the frames always fill the video. The overlay runs in the top frame
only: Playwright runs init scripts in every frame, and each iframe would paint a strip of its own.
The strip is read in gray before it is cut out: ffmpeg 6 cuts a 4:2:0 JPEG (as Chrome encodes its
frames) to even heights only, and the one-pixel row failed on every frame.

During the take the recording browser's processes (its own, the GPU's, every renderer, again every
few seconds for one that starts later) and the director run at normal priority when started below
normal (under a worker on Windows, above all below-normal agents, builds and encoders without
exceeding the owner's Obeya and conversation mode) or above normal when started at normal priority;
after the take the director returns to its earlier priority, and ffmpeg and local voice synthesis
run at background CPU priority (macOS `taskpolicy -c utility` and nice ≥ 5, Linux nice ≥ 10,
Windows below-normal). Where raising a priority needs rights (Linux, macOS) the take runs at the
priority it inherited (nice 5 under a worker, keeping 58 fps without clamping Chrome to utility QoS;
see Decisions).

#### Highlights

A highlight ring goes around what can be seen of its elements: each box is cut to every ancestor
that clips its overflow and to the window, while the ring follows scrolling; an element out of
sight does not count. One layer dims the rest of the page, with a hole per ring in its CSS clip
path (rejected: an SVG mask, whose removal stalled Chrome for about 0.27 s, a jerk in the video,
2026-10-15). A highlight on just the elements a ring of the scene has already stops the scene with
an error naming both labels, since its locator has mostly matched another element than meant; to
relabel an element, a scene clears its highlights first.

### The demo on the card

The card shows the demo on the left, beside the conversation (see Card layout). Obeya serves video,
poster and caption tracks (with range requests) and takes the chapter times from `chapters.vtt`
(from the captions of a demo without it, rendered when they had a cue per scene). A range is
read from disk at once and answered in one piece, up to 8 MiB per answer, the player asking for the
rest, and so is a whole file of up to 8 MiB (the poster, the captions). An answer carries only what
the file holds when it is read, with headers to match: a file a retake cuts meanwhile gives a
shorter answer, never one padded with other bytes. A video without a poster shows its first frame,
sized from its metadata (Chrome sizes an unplayed video by its poster).

When the result is something to look at rather than something that happens, the worker makes an HTML
artifact instead: a directory with an `index.html` and the files it loads, shown in a frame where
the video would be. Obeya serves any file of that directory and none outside it, by its real path (a
link to a file elsewhere is not served, published or exported), with a CSP sandbox and the frame's
`sandbox`, so the page's scripts run in an origin of their own, away from Obeya's API. That origin is
`null`, so what the page loads in CORS mode (a module script, `fetch()`, a font) needs
`Access-Control-Allow-Origin: null`, which would let any sandboxed page on any site read the files
too. So the page is redirected to `<directory>/~<key>/index.html`, the key an HMAC of the directory's
address with a secret new at every start; only an address with the key gets the header, and what
the page loads relative to itself carries it.

Nor does the page send anything to the internet: an agent steered by text it read could write a page
that sends it elsewhere the moment the owner opens the card, and writing an HTML file passes checks a
`curl` would not. Each file's CSP allows the files beside it, inline styles and scripts (`eval` too),
`data:` and `blob:`, and nothing else; a page brings what it needs along. The files are named by
`'self'` and by the address the request was sent to (the one behind `tailscale serve` too), since in
the sandbox Safari matches `'self'` against the origin `null`. Preconnects (whose host name alone
reaches a DNS server) and WebRTC, which a CSP does not reach, `Connection-Allowlist:
(response-origin)` stops (Chrome 152 on; Firefox and Safari know no such header, and stay open
there). DNS prefetching is off.

A page could also navigate its own frame elsewhere, which its CSP cannot stop; Obeya's page allows
its frames nothing but its own addresses (`frame-src`). A file that may run scripts (HTML, SVG),
opened in a window of its own (an answer's page from its link), comes in a sandboxed frame of a page
around it with the same rule (on `Sec-Fetch-Dest: document`; a browser that sends none gets the file
as it is). An idea's mock has no response of its own to carry these headers, so the card's frame
loads an empty page Obeya serves with them and writes the mock into it; the same CSP leads the mock
as a meta tag, ahead of its own HTML, so nothing in the mock can push it out of the head.

The artifact's `index.html` reports its height as a shared artifact's page does (see A shared
artifact), so the frame grows to the page (up to 30,000 px) without a scrollbar of its own and only the
card's column scrolls up and down. A page wider than the frame (a wide table on a phone) scrolls
sideways inside it. The page reports its own height, never its frame's: measured without a scrollbar
of its own, and not before the frame has a size. A page hears of its frame's new height a step late,
and a page of images as wide as itself, measured once beside its scrollbar and once without, or at
its frame's height, had its frame jump between two heights for a second as the card opened. On the
card it also reports what the owner marks in it, to be quoted
into the field (see Quoting marked text).

The addresses the card loads its demo from carry the handover (`?v=<handover>`), since a worker
often renders a new demo into the directory of the one before: a card left open loads the new demo
when it arrives.

A worker's question may bring a demo too (`ask`'s `demo`, a video or an HTML artifact): drafts or
variants the owner is to choose from before the worker goes on, shown where a handover's demo would
be, with a hint that it belongs to the question ("For the agent's question."), without autoplay and
without sharing, since it is not the result of the work: no page shows it, nor counts it as a demo
the page lacks. It replaces the demo on the card like a new handover's and stays in view after the
answer while the worker goes on, among the earlier demos once a handover brings its own (a folder
card's handover without a demo shows its changes instead). Words at a place in its video answer
the question with that place, as a comment would.

A question's demo may instead show the result of the work as it stands (`result`): a pull request's
change reworked after its review, say, shown with the question whether to post the reply. It comes
with its page for colleagues where the repository shares (and with `follows`), and is the work's
demo as a handover's is: "Share" beside it, counted as what the page lacks, and kept by the next
handover that brings no demo of its own. Its page keeps its address, and Obeya links it on the pull
request as for any share, so the worker leaves the link to Obeya.

Once the work is in its pull request (approved, see PR loop in Landing), the rounds there end without
a handover, but a round may change what the card's demo showed: a reviewer asks for another layout,
say. The worker then records a new demo of the change as it stands and puts it on the card with
`show_demo`, with a sentence or two in the conversation on what it shows and, where the repository
shares, its page and `follows`, without asking or handing over; the messages that bring the rounds ask
for it wherever the round changes what is visible. It becomes the card's demo, the one before kept
among the earlier demos, with the hint "New demo after a round on the pull request." while the PR is
open. It is new to the owner like a handover's: it plays by itself when they open the card. It is the
work's demo for its page: where approving publishes (see Publishing on approval in Sharing demos) and
the page is out or going out, it goes on it at once, in place of the demo there or beside it where it
supplements it, so the page the pull request links shows the reviewers what they now get; elsewhere
the card offers "Share" or "Replace on the page" as for any later demo, and where a page is out a
notice tells the owner that it still shows the earlier demo. Before the approval `show_demo` is refused:
a demo then comes with a handover, or with a question as its result.

A handover without a demo is refused, unless the card has one from an earlier handover, or a
question's demo that shows the result, which then stands: whether to record a demo again after
feedback is the worker's call. A question's drafts do not stand for one. Nor is one refused whose
branch changes nothing but prose (Markdown, reStructuredText, AsciiDoc; a file renamed or deleted
counts by both its names): Obeya reads that from the branch's change, not from the worker's word,
and the card then lays out its change beside the conversation, the list open and its first file's
changes formatted, as for a folder card without a demo. The worker is told such a change needs no
demo. Nor is one refused whose branch changes nothing at all (something installed, a server set up),
read from the branch as well: there the summary is the result, and the worker brings a demo where
there is something to see or an analysis to lay out. A prototype always needs one. While the worker works again or waits on a question, the card shows the last
demo without autoplay, with a hint that it is the last handover's and the agent is on the task
again; sharing stays beside it. Demos stay in
the demo directory, never in git; a pull request links a demo only once it is shared (see Sharing a demo).

#### Watching the demo

A demo plays by itself, with sound, only when the owner opens its card to it in a visible page and
this browser has not played it yet (each handover's demo counts as new, and so does a new render),
on a card waiting for approval or one in its pull request with a demo from a round there.
A demo counts as played once its video runs, by itself or on a click, not once it has been shown
or while it still loads after the click. One that arrives on a card already open (the first
handover or any later one) does not start: it waits behind the big play button. Closed without
being played, it starts the next time the card is opened. A page reloaded by a restart reopens the
card without the owner opening it, so a demo that waited there keeps waiting (the tab remembers it
until the card closes). Otherwise, and when the browser blocks autoplay, the demo waits behind the play
button.

The demo plays in the walkthroughs' player (see The Coordinator → Walkthroughs), on the card and on
a shared page alike, built by one piece of code that the page carries as its source: the picture,
under it the sentence being spoken as a caption to read along, two lines at a time, with a pointer
on the word being spoken as in a walkthrough: the last word whose timestamp in the cue has come
(see Subtitles and silent demos), the first from the cue's start. A cue without timestamps (a demo
rendered before them, a clip that was not heard back) marks the word its letters' share of the cue
has reached instead. A long cue turns its page with the word. Only the narration's track points, in a video
with sound; a translation or a silent video's captions show the page without a pointer. Under it come
the controls: back to the start of the chapter (to the one before within its first 3 s) and on
to the next, play and pause, a progress bar of one segment per chapter, each as long as its chapter,
where a click or a drag goes to that place, the time, sound on and off, the captions' language where
there are several, "CC", and on the card the magnifier (on the phone full screen instead), on a
shared page full screen. A click on the picture plays and pauses it. Moved while paused, by the bar,
the keys or a chapter's arrows, the picture shows the frame at the new place. WebKit (Safari, the Mac
app's window) seeks a paused video but keeps showing the frame it paused on until it plays again, so
the player draws the frame at the new place over the picture until the video shows frames of its own
again (2026-12-04). "CC" switches captions on and
off, and so does C where a demo video or walkthrough is what the owner is at; the choice is one for
walkthroughs and demos in that browser, on until switched off. Z or the magnifier zooms the playing
video out of the card, with its caption and controls, to as large as the window allows above the
microphone and right of the pinned navigation sidebar (which stays above the grey), growing or shrinking as captions are switched; Z, Esc or a click beside it ends the
zoom. Z takes the zoomed video or
walkthrough, else the one playing, else the one under the pointer, else the first in sight (a
walkthrough's player zooms the same way, see The Coordinator → Walkthroughs).

Space tapped plays and pauses; held, it records as everywhere (see Voice in), from the press, but
with a video open the microphone lights up only after 200 ms, so a tap does not flicker it. ← and →
jump 5 seconds. The player's controls take no focus from a click, so the keys always reach the
page. Hovering the magnifier, "CC" and the progress bar shows Z, C and the arrows until first used. A
shared page takes Space, ← and →, and C itself, for the video playing, else the one clicked last.

#### Comments at a place in the video

What the owner types or says while the video stands in the middle is about that place. Space or the
microphone held while it plays pauses it, so the speech recognition does not hear the narration, and
letting go plays on; typing pauses it too, with the place quoted above the field ("1:23 · chapter",
× to remove it), and Enter sends and plays on. "Comment here" beside the magnifier (both shown
on hover only, so they do not cover the picture) pauses and focuses the field; the legend (`?`) has
a section for the video. At the start or the end, words are about the work as a whole.

The browser uploads the frame as a screenshot; the server adds the chapter and the narration's
sentence at that time (its caption; in a demo with a cue per scene, estimated by its share of the cue). The conversation shows the
words with the frame and "▶ 1:23 · chapter", which plays the video from there.

On a card waiting for approval, Obeya holds such comments until the owner has finished watching, so
the worker reworks the demo once. They show at once, with a line under the last that they go to the
agent once the owner has watched, and "Send now"; they go when the owner sends them, the video
ends, the card closes, the video stands still for three minutes, the owner writes without a place
(in the same message, after them), or approves (the worker hears them with the approval, to propose
as a card what still matters); otherwise ten minutes after the last. Approving as the card folds
still takes them. Until they go, each stands dashed and unread at the end of the conversation, with
a bin to take it back (its words return to an empty field); once sent it moves to where it went. The
worker gets them in one message, each as `[Demo video at 1:23, chapter “…”, narration: “…”]` above
the words with its frame. Such a comment is no answer to the report's question. Comments still held
once the card no longer waits for approval (the worker, taking in earlier words, asked a question or
went back to work) are never dropped: with a question open they go with the answer or a note (the
line under them says so, without "Send now"); otherwise they go as a note when they would have.
On a card at work or finished, a comment with a place goes at once.

#### Earlier demos

A new demo replaces the one on the card, but the card keeps those before: a demo after feedback
often shows only what changed. A line above the video, left of "Share", says which is shown
("Latest demo 2 of 2 · 13:37"), with ‹ and › and "To the latest"; an earlier one is marked in
colour ("Earlier demo 1 of 2"). Sharing is about the demo shown (see Several versions on one page).
Stepping does not count as having finished watching, and a new handover leaves the owner on the demo
they look at. A demo whose files are gone is not offered, nor one from before Obeya kept copies
(see The demo directory) whose directory a later one reused. A
comment on a place keeps its demo: a click shows that demo, and the worker hears it as about the
earlier video.

### UI checks

Workers check web UIs with the plugin's skill `browser` (`obeya:browser`): a headless browser driven
over CDP from the shell (open, nav, tabs, eval, text, screenshot, pdf, and `input` with trusted
clicks, drags, wheel, held keys, typing, waits and `@selector` targets), with the names and syntax
of the owner's earlier private skill `chrome-headless`, so workers' habits carried over. Each Claude
Code session has its own browser, muted and with the silent `speechSynthesis` (see The demo skill),
keyed by the session's process (`CLAUDE_PID`); the silencing must be in place before a page's first
script, in every out-of-process frame, every window a page opens and every later document. Chrome
holds a window a page opens until the browser's own connection has added the script, but not a tab
`open` creates over CDP: there it went ahead with the navigation, and on Linux the first page's
scripts ran unsilenced every time (Playwright 1.66, 2026-12-14), so `open` navigates only once the
blank tab shows the script. The browser closes when the session
ends, at `stop` or on a signal; on Windows `stop` closes it through CDP, since a signal there kills its
holder outright, which leaves the browser behind. Chrome there at times closes the connection at
that close before it answers, without an error (one `stop` in twenty under the CI's load), so a
closed connection ends every command still waiting on it at once instead of after its timeout.
Without `CLAUDE_PID` (a terminal) there is one browser per user. `--fake-mic` plays a WAV as the
microphone.

`input` brings its tab to the front before the first step and before each one that sends input (a
step may have opened a tab in front): behind another tab the page is hidden, its
`requestAnimationFrame` stands still, and Chrome answers each click only after 5 s (macOS, Chrome
159, 2026-12-15). So that tab becomes the one commands without `--tab` go to, except that a tab
opened by the last click stays in front. The commands that only read (`eval`, `text`, `screenshot`)
leave the tabs as they are, so a hidden page can be looked at as it is.

The commands drive Chromium only. For WebKit (Safari's engine, and the macOS app's window), Firefox
or a script in Playwright's API, the skill's `playwright` prints the import line of the
`playwright-core` it launches its browser with, as a file URL that a script anywhere can import
(a bare `playwright-core` resolves only inside Obeya's tree), which browser a plain
`chromium.launch()` starts (or that there is none, and the ways out), and whether Playwright's own
WebKit and Firefox are installed; `playwright install` installs them. The module it names is
Playwright's API. Where a script names no Chromium (`executablePath`, `channel`), it launches the one
the skill's commands do: Playwright's default, its own Chromium, is usually not installed, and
workers' screenshot scripts failed on it. Every browser is silenced, launched or connected to:
Chromium with `--mute-audio` (also
when a script drops Playwright's default arguments), Firefox with its volume scale at zero. WebKit has no such switch, so every page of every engine also gets
init scripts: the silent `speechSynthesis`, media elements that play natively muted while `muted`
reads back what the page set (so a page's own mute button behaves as for a user), and Web Audio
that reaches the speakers through a gain of zero (its clock runs on). The `speechSynthesis`
replacement sits on the prototype: WebKit drops a page's `speechSynthesis` object once nothing
holds it and hands out a fresh one. Rejected: muting by suspending an AudioContext (its clock would
stop) or leaving WebKit unmuted with a warning in the skill (an agent's own script is exactly
where the narration played).

What headless Chromium can't reproduce (the on-screen keyboard and `visualViewport`, video
fullscreen, rotation) workers check in Obeya's repository with `scripts/android-phone.ts`: Chrome in
the Android emulator, driven from the shell (start, open, eval, tap, type, rotate, screenshot,
record, stop). Every wait in it is bounded and ends with an error naming what it waited for, so
workers build no wait loops of their own (they had, for each card, and unbounded ones were
blocked). `start` boots the AVD read-only, so several checkouts each run their own
emulator of it. A tap is a real touch, so the keyboard opens (`tap` on a text field returns once it
is open and the page has settled) and fullscreen counts as a user's gesture. `open` turns off what
Chrome and Android lay over a page on their own (first-run screens, prompts to allow notifications,
translate or install, the first-fullscreen hint), which would catch taps meant for the page;
`rotate` turns the emulator's acceleration sensor, as a hand turns the phone.

### Decisions

- **The render puts the app's own sound on the track, and an overlap with the narration fails it**
  (2026-12-21): a script copied from demo to demo did the mixing after the render, and kept its copy
  of the first render's video, so after a retake the app's words lay under another take's narration.
  Rejected: a shared script run after the render, a second step that can still meet the wrong take;
  a warning in the review table, which is easily passed over; lowering the app's sound under the
  narration, which leaves two voices at once.
- **The owner in the app speaks with a fixed Kokoro voice, not the owner's clone** (owner,
  2026-12-18): the narration speaks in the clone already, and the viewer has to tell the narrator
  from the owner in the app; and a voice apart from Obeya's answers in the conversation mode, so
  the three never sound alike. Rejected: Qwen3's stock speaker, which demos had got by a wrong key
  in a script copied from demo to demo, often laughed or made noises for two to three seconds
  before its first word, and sounded silly to the owner.
- **Subtitles are switchable tracks in a free list of languages** (owner, 2026-11-01): a colleague
  who reads another language picks their track. Rejected: subtitles burnt into the picture, and a
  video per language; switchable tracks do the same with one video.
- **No voice is a voice among the others, and the subtitle languages are the machine's, for every
  demo** (2026-11-01): a silent demo needs no other switch, and one more track costs a voiced demo
  only a translation. Captions come a sentence per cue for every demo, so all tracks share their
  times; a scene as one block was too long to read along.
- **A demo's cues and words are timed by hearing its narration back** (2026-11-09): in fast or
  slow stretches, cues shared out by length and a word marked by its letters' share ran ahead of
  the voice or behind it. Qwen3's clips are timed by the hearing they get already, which works
  without Obeya too; every other voice's by Obeya's voice in, the recognition walkthroughs hear
  with. The word times go into the cues as WebVTT timestamps, the format's own, so the files stay
  plain WebVTT that any player reads. Rejected: the voices' own timestamps (only ElevenLabs and
  Azure give them); hearing Qwen3's clips a second time through Obeya; word times in a file beside
  the captions, one more file to serve, share and publish.
- **The narration's language is always a track; the setting adds further ones** (owner, after
  the maintainer's review, 2026-11-04): one rule for voiced and silent demos alike, and nothing to
  explain about when the narration's track is there. Rejected: the list as the only tracks, an empty
  one meaning none except for silent demos (2026-11-01), which allowed a voiced video without
  subtitles but needed that exception. `captions.vtt` names the tracks in its first line, so the
  order is the settings' and old demos (no names there) keep their one track; a separate manifest
  would have been one more file to serve and publish.
- **A demo is a video or an HTML artifact, chosen by the worker** (2026-10-01): drafts to choose
  from (a logo) say more side by side on a page than in a recording.
- **A question can bring a demo** (owner, 2026-11-03): drafts to choose a direction from (three
  designs, say) were a path in the question's text, which the owner had to open by hand. Rejected:
  handing over with the drafts and the demo report's question, which puts work that has only begun
  up for approval.
- **A question's demo that shows the result is shared like a handover's** (owner, 2026-11-14): a
  worker on an upstream pull request reworked the change after its review and asked whether to
  post its reply, with the new video for the PR; it offered to put the link in once the owner
  shared the demo, which a question's demo could not be. The worker says which it is (`result`), as
  only it knows whether it shows drafts or the work. Rejected: sharing every question's demo (drafts
  would go out as the work's result), and handing over instead of asking (the rounds on an open pull
  request end without a handover, and posting in the owner's name is their decision first).
- **A round on the pull request brings its new demo without a question** (2026-11-14): once work is in
  its pull request, the worker ends its rounds without handing over, so a change a reviewer asked for
  could reach the card only with a question (`ask` with a result demo), and the page the pull request
  links kept showing the reviewers the old behaviour. `show_demo` puts it on the card as the work's
  demo, asking nothing. Where approving publishes, it goes on a page that is out by itself: the work
  was approved to go out, the round's commits reach the pull request without the owner's click, and
  the page is there for the reviewers. Where the owner unticked "Share on approval", the site publishes
  only on "Share", or no page is out yet, it waits for the owner's click, as a page that does not
  exist yet is the owner's to put out. Rejected: handing over again in the PR loop (it would put
  approved work up for approval again), and a question for every new demo (the owner has nothing to
  decide, and the worker would wait on the answer).
- **There is no handover without a demo** (owner, 2026-10-15): without one the owner has to read to
  decide. Rejected: a `no_demo` handover with a reason, and a repository setting leaving demos to the
  worker; a settings file that still has `demo.required` shows it as a problem.
- **A change to prose alone needs no demo** (owner, 2026-11-24): for a CLAUDE.md rule or a doc, the
  text is what the owner reads either way, and the HTML artifact workers made for it only wrapped the
  same diff in a sentence. Obeya decides from the branch's files, so code anywhere on it, a deleted
  file included, still needs a demo. Rejected: leaving out the demo for a small diff by the worker's
  judgement (one line of code can change behaviour, and the owner does not read code), and a
  repository setting for the form of demos.
- **Work that changed nothing in the repository needs no demo** (owner, 2026-12-27): workers made a
  page that said in other words what the summary said. It still waits for the approval, since it is
  larger than what Obeya does at once (see Errands in The Coordinator).
- **The demo report has no lists of what was shown, not shown and noticed** (2026-10-05): the owner
  never read the first two and rarely made a card of a finding. What matters goes into the summary;
  a problem worth a card is a proposal.
- **A demo's scratch Obeya is staged by a script from a stage file** (2026-10-01): staging by hand
  took longer than the change, with the same mistakes each time (the wrong API path, a server that
  restarted on the worker's commit, a staged working card a real agent resumed, agents the
  Coordinator started mid-take). The script writes cards straight into the database, so any state is
  a line in the stage file.
- **A scratch Obeya's agents demo into its own scratch directory** (2026-12-17): with the
  machine's demo directory, every live check and take with real agents left folders of made-up
  cards among the owner's demos. A stage that needs the machine's directory (a render that keeps
  what its agents made) names it.
- **Retakes of a demo with real agents play a recording back** (owner, 2026-10-22): a hero render
  with a new run took about 13 minutes, cost Claude usage, and came out different each time (the
  form, the status lines, whether the agent proposed a card); a playback takes minutes and comes out
  the same. The release's render and a demo's first take with real workers stay real runs and record
  them: the only check in which a real agent goes through a worker's whole flow (start, demo, held
  comments, second demo, landing) on the build that ships. Every agent of the scratch Obeya is
  played back, or no render comes out the same twice. Rejected: a stand-in written by hand (idle
  workers have no turns, so the comments delivered would go nowhere, and the video would show no
  real run); real runs with only the early scenes shortened (the agents' scenes still vary and cost
  a run).
- **The playback checks the agents' instructions in full** (2026-10-22), not a fixed part without
  what is the card's: in a playback the card, its task and branch come from the same stage and the
  same recorded calls, so after pairing ids they are as recorded, and what differs is a change to
  Obeya's prompts or tools that the recording no longer fits.
- **Ids are paired from what the agent got** (2026-10-22), not kept by the stage's keys: the card
  the hero video's agents create has no key, and its id, branch and workspace reach the agents only
  in what Obeya tells them.
- **A playback keeps the recorded pace except across the take's cuts** (2026-10-22): the scenes then
  find the agents where the recorded take found them (the worker still at work when the video looks
  in), and what was cut costs no time.
- **Recorded commits are rebuilt as a graph, not cherry-picked** (2026-11-07): a review card's
  worker that merged main into a pull request's head handed over a merge commit, and picking the
  range linearised it (main's commit first, then the pull request's, which conflicted with it), so
  the playback refused. The recorded commits are matched to today's by everything but their dates
  (the staging's commits get new dates and so new hashes each time), so the merge's parents are
  today's pull request head and main, and a push of the branch onto the pull request stays a
  fast-forward. Rejected: resetting the branch to the recorded head (its history would be the
  recorded staging's, unrelated to today's main and pull request).
- **The demo directory is a demo setting of the machine** (2026-10-26), in `demo.json` beside the
  voice: it is a local path of one computer (`/opt/work/demos` on one, nothing on another), and the
  skill already reads those settings without Obeya. Rejected: a repository setting (a path of the
  owner's machine in a file every colleague checks out); an environment variable (the skill run by
  hand would not see it, and the dialog could not show it); a symlink at `~/demos` (what users
  asked to be spared, and not without admin rights on Windows).
- **Old demos lose their frames, not their whole work directory** (2026-10-29, issue #18): the
  frames are nearly all of it (329 of 335 MB in one demo), and the clips beside them spare a
  re-render with unchanged narration from synthesising again, which with a hosted voice (the hero
  video's) costs credits each release. Deleted by time since the last render, which covers demos
  made without a card too. Rejected: deleting when the card lands or is archived (a demo is not
  always a card's, and a card's demos may live anywhere); deleting nothing by default (demos filled
  hundreds of gigabytes unnoticed).
- **Demo files are read at once, up to 8 MiB per answer** (2026-10-29, measured again 2026-10-31):
  a file streamed in pieces through the server's event loop stalls whenever the loop is busy, on
  Windows at about 1 MB/s; the card waited for the poster before it showed the video, and the video
  stopped with its buffer bar showing more loaded. Read synchronously, an 8 MiB range holds the loop
  for about 15 ms and arrives in one loop turn. Rejected: streaming the file (on Windows, with the
  loop blocked 100 of every 105 ms, 1–6 MB/s against 30–170 MB/s read at once; blocked 1000 of
  every 1005 ms, 10–50 s per range against 0.3–2 s); reading it asynchronously (as fast as at once on
  macOS, but on Windows two to four times slower under the same loads, 15–50 MB/s and 1.4–6 s per
  range); a range answered in full (a whole video read for one answer).
- **Every worker gets the plugin** (2026-10-08), not only those of a repository with demo settings,
  which otherwise had no way to the skill that writes them.
- **Kokoro is the default voice for English narration, Piper stays for German** (owner,
  2026-11-06). Piper ran sentences together: Parakeet heard sentence breaks in the wrong place
  ("…while Obeya runs. Here because the clones it needs cannot be made, the phone view…"), and one
  take of a German clip lost word endings where another of the same text did not. Kokoro-82M (as
  showntell narrates with it) paused at full stops and commas and was heard almost word for word;
  of its voices the owner chose `af_heart`. It speaks no German. A German fine-tune
  (Thorsten-Voice/Kokoro) ran on the official packages with espeak-ng phonemes once its weights
  were renamed, and was heard as well as Piper with pauses, but it exists only as PyTorch weights
  (about 1 GB with PyTorch, against 265 MB for Piper), so German stays with Piper, which now pauses
  0.4 s after each sentence. The full-precision ONNX export matched the PyTorch original; the int8
  one (92 MB instead of 326) came out further from it. A saved `piper` stays Piper: whether it was
  chosen or saved with other settings cannot be told, so nobody is switched; only settings without
  a voice get Kokoro. Rejected: the German fine-tune through its authors' forks of misaki and
  kokoro (not on any package index); Kokoro's own reading of German (it has no German).
- **Qwen3's sentences are heard back, the other voices' clips are not** (2026-11-01). Qwen3 stumbles
  over a word it cannot read and still ends in time, which no frame limit catches, and hearing a
  sentence costs a twentieth of making it again. Rejected: hearing every voice's clips and
  synthesising a clip again below a 95 % match: of 1,034 clips, all from before Qwen3
  stumbled, none had matched below 0.90, no retake came out better, and the owner found it overkill; a match
  ratio for Qwen3 too, in which one stumbled word in a long clip is lost; failing the clip when every
  attempt stumbles, which a name Parakeet always mishears would turn into a render that cannot
  succeed; a setting or a setup-check line for the hearing.
- **Parakeet v3 hears Qwen3 back, not the Ultra of voice in** (2026-12-27). Ultra leaves stumbles out of
  what it writes ("the reauthentipate authentic reauthenticate button" became "the reauthenticate
  button"): of 15 stumbles v3 found in 91 takes it missed 7. On 734 sentences of existing demos both
  rejected next to none (v3 three, Ultra two). The price is a second model (about 660 MB) on machines
  that use the Qwen3 voice.
- **Earlier demos stay on the card** (2026-10-16): a demo after feedback often shows only the
  corrected part.
- **Obeya keeps a copy of every demo handed over** (2026-11-04): two in three later demos were
  rendered into the directory of the one before, which lost the earlier demo from the card, and a
  supplement shared beside it showed only itself. Rejected: the demo skill sending a later demo
  into a new directory (an agent that re-renders where it rendered loses it all the same, and a
  re-voicing works in place); copying only once a handover reuses a directory (by then the files
  are overwritten); serving the latest demo from its copy too (a re-voicing in place would not
  show).
- **A demo starts by itself only when its card is opened** (2026-11-06): one that arrived on a card
  left open started talking over calls and other work (the window can be in sight on a second
  monitor). Rejected: a switch in the settings (this covers the case, and settings stay few),
  starting muted (a card opened on purpose keeps its sound), detecting a call (a browser cannot see
  one reliably on every platform), a line under the play button saying a new demo is ready (it told
  nothing the button does not, and covered the controls of a small video; owner, 2026-11-07).
- **The demo zooms within the window** (2026-10-12). Rejected: full screen, too much on a large
  monitor.
- **Demo videos play in the walkthroughs' player** (owner, 2026-11-06; built 2026-11-08): one look
  for what Obeya plays, chapters as segments of the progress bar and captions under the picture to
  read along, switched with one click and kept on for both. One function builds the player on the
  card and on the shared pages, which carry its source, so the two cannot drift apart. Rejected: the
  browser's own controls (captions over the picture behind a menu, a bar without chapters, controls
  that kept every key once clicked and needed the focus handed back).
  The player loads the caption files itself and adds their tracks by script; no video has a `<track>`
  as it loads. Safari hands those to the system's player with the video, and on iOS 27 that
  refuses the whole video (`MEDIA_ERR_SRC_NOT_SUPPORTED`) when one of them says it is English
  (`srclang`), on some iPhones only; the Simulator plays it (WebKit bug 329193, open; 2026-12-23). Rejected:
  adding the `<track>` once the metadata is in, since a page that then plays the video from memory
  (see Static sites) loads it a second time with the track there; leaving the track's language out,
  which the choice of the captions' language needs. The skill's report page, which plays its video
  once, adds its `<track>` after the metadata.
  The browser draws no captions of its own beside the player's: the iPad drew a track over the
  picture that Safari had switched to showing by itself, so the player sets a track back whenever
  its mode changes. Only in the browser's own full-screen player (an
  iPhone's), where the player's captions are not on screen, does the browser draw them, when they
  are on, and a pick from its menu stands there (2026-11-16).
- **Space and the arrows reach the video; the microphone's 200 ms wait holds only with a video
  open** (2026-10-14). Rejected: a microphone flickering at every tap, and controls that kept the
  keys once clicked.
- **Comments are tied to a place in the video and held until the owner has watched** (2026-10-12).
  Rejected: the owner naming the time while the video ran on; held comments standing where they were
  said, above worker steps that had not heard them (2026-10-15). Held comments outlast the card
  leaving its handover (2026-11-03): one held while the worker took in the one before and then asked
  a question was dropped unread once the card closed. Rejected: sending them at
  once as a note, which would withdraw the question the owner is about to answer.
- **A dry run before the first render, and failures that say where**: twice a scene waited for a
  state that never came and showed it only after synthesis; a worker once took the screenshot's
  path, the only path in the message, for the page's address.
- **The browser skill names the Playwright it brings** (2026-10-30): a worker that wanted WebKit
  searched the whole home directory six levels deep for a `playwright-core`, which made macOS ask
  the owner for access to Music and iCloud Drive on the app's behalf. The skill says where it is.
  Rejected: forbidding the search in the prompt; WebKit and Firefox in the skill's own commands, which
  speak CDP, a protocol neither engine has.
- **Chrome for Testing on a Mac, not Playwright's headless shell** (2026-12-23): it matched the
  installed Chrome in everything compared (graphics card, PDF viewer, HEVC, 0.6 s to the first page), so demos and
  checks show what users see. The shell starts in 0.13 s and is half the download, but draws WebGL in
  software, shows no PDF and reports background tabs as visible. Also rejected: only setting
  `DEMO_CHROME` (helps only where someone sets it up) and shipping the browser with the Mac app
  (376 MB more, for users without demos too). Linux and Windows keep the installed browser: the
  problem is macOS's way of activating apps.
- **Demos run under Node, not Bun** (2026-10-09): Bun 1.3.12 closed a child's pipe when it collected
  the process object, after the descriptor had gone to the next child, so the recording browser
  lost its DevTools pipe and every demo run with `bun` hung after its first scene. A demo started
  with `bun demo.ts` runs itself again under Node. So every module a Node-run script reaches (the
  hero video's render imports server modules) imports relative paths with their file extension and
  no `bun:` module; a test walks those imports, since a break shows only at the next render.
- **A render names a sleep of the computer and keeps no display awake** (2026-10-17): renders failed
  with "no frame for 20 s" to the second when the Mac went to sleep (lid closed, on battery); a
  sleeping display or locked screen costs a render nothing.
- **Waits are cut, but not short ones**: a demo of real agents had half a minute where nothing
  happened, and a flash for "2 seconds later" disturbed more than the wait. A wait that is only
  the app's latency gets no label (2026-10-14): "5 seconds later" over Obeya reading a command made
  its replies look slow.
- **Overlapping cuts count once** (2026-12-20): a film whose helpers skipped inside the scene's own
  skips took those seconds out twice; the frames there fell away instead of giving the time back, so
  the picture ran 9 s behind narration, captions and chapters by the end of 106 s, and the last
  scene was cut off. The more the machine was loaded, the longer the waits and the larger the drift.
- **A jump's fade outlasts any cut across it** (2026-12-21): a helper's quiet skip still running
  when the scene's skip began to fade cut across the fade, and the video jumped hard from the page
  to white. So what other skips cut stops at each jump's transition. Rejected: letting only the
  outermost skip cut, the inner ones only waiting: a quiet skip inside a scene's skip too short to
  cut (under 5 s) lost its cut, and two skips run side by side would pass for nested.
- **Frames are timed by a clock painted into the page** (2026-10-08): on a busy machine the
  screencast handed frames over 1 to 5 s after they were painted, stamped with the hand-over, so the
  picture trailed the narration.
- **The recording browser asks for the stronger graphics chip** (2026-10-28): on a busy Windows
  laptop with an NVIDIA card, the screencast of a test page handed over 28–44 frames a second
  instead of 22–27 on the Intel chip. The cost: the stronger chip draws power while a demo records.
- **Encoding stays with libx264 on the processor** (2026-10-28). Rejected: NVIDIA's encoder, no
  faster (reading the JPEG frames takes most of the time) and, at the same quality, files twice the
  size.
- **The video is limited range BT.709, tagged so** (2026-11-21), though its frames are full-range
  JPEGs: encoded as they came (full range, tagged as such), a phone's player that ignored the tag
  showed everything above 235 of 255 as white, and Obeya's light buttons (238) vanished on its white
  cards (251), while a laptop and any screenshot showed them.
- **The take outranks background work, while encoding and synthesis yield to the owner** (2026-10-30,
  updated 2026-12-18): on a busy Windows machine the page painted 60 frames a second while the
  screencast delivered as few as 8 when its copying and encoding competed with agents at the same
  priority; raising the take above them delivered 55–60 fps. Since agents run below normal priority
  (2026-12-08), a worker's take on Windows needs only normal priority to outrank them without
  exceeding the owner's Obeya and conversation mode, and encoding and local voice synthesis run at
  background priority (below normal on Windows, nice ≥ 10 on Linux, `taskpolicy -c utility` on
  macOS) so they yield to both live voice and another take while sharing CPU fairly with other
  background workers. On macOS, Chrome stays unclamped at nice 5 so screencasts hold 58 fps (see
  Voice → Decisions). Rejected: acknowledging a frame before writing it, a lower JPEG quality, or a
  virtual clock.
- **A highlight ring takes only what can be seen** (2026-10-14): a ring around whole boxes took in
  a task message scrolled out of view and covered half the card.
- **A held voice that stops answering fails its clip** (2026-10-21): one sat at 0 % CPU for 40
  minutes, and every render and the dialog's sample waited behind it until it was killed by hand.
  Holding the voice saves a model load per render or "Listen", at 3–4 GB held for 5 minutes.
- **One held voice for every language** (2026-11-09): the reference clip comes with each clip. A
  voice per language loaded the same 4 GB model again on each switch between a German and an
  English walkthrough, six times in 30 minutes on one day, and those loads swapped the idle Obeya
  server out (plain database reads went from milliseconds to over a second).
- **Respelling only for voices that need it** (2026-10-21). Rejected: English phonemes for Piper
  (Thorsten hardly has *w* and *ɹ*; Whisper heard "Pull Equest" and "Benz"), and recognising English
  words by themselves ("Demo", "Team", "Agent" belong to both languages).
- **An artifact's frame grows to its page** (2026-10-08). Rejected: a frame that scrolls inside the
  card's column, two scrollbars side by side; the size must count the border and a scrollbar across
  the page's foot, or the frame keeps a bar that scrolls by a few pixels.
- **An artifact's files are read under a key in their address** (2026-10-16): the CORS header alone
  would let any sandboxed page read the files of a card whose id it knows (an answer's files sit
  under a thread's plain number), and the frame's requests carry no `Referer` in Chrome, so only
  their address can tell them apart.
- **Each session has its own muted browser.** Rejected: one browser per machine in a shared state
  file, as `chrome-headless` had: sessions reused whatever instance ran, and an unmuted one that
  outlived its check played demo narration through the speakers.
- **The player follows the video ten times a second, not at every frame of the screen**
  (2026-12-05): with the bar and the caption changed at every frame, the browser had to restyle and
  re-layer the whole page (the canvas behind the card included) sixty times a second, and on a busy
  machine the video stalled whenever the owner was not scrolling or moving the mouse (input lends the
  browser priority). Ten times a second moves the bar a pixel or two at a time and still marks every
  word; the bar's fill scales rather than resizes, so it moves no layout. For the same reason the
  canvas holds still behind an open card (see The canvas).
