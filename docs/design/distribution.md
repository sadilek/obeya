## Distribution

A chapter of the [design doc](../design.md), whose header says how it is written.

### One file

`bun run build` compiles the server with `bun build --compile` into one binary (66–120 MB, UI and
SQLite included) that needs neither Bun nor a checkout: for this machine, or with `--all` for macOS
arm64 and x64, Linux x64 and arm64 and Windows x64 (Bun cross-compiles).

Bun's embedded file system is readable only by the binary itself, so whatever other processes run or
import goes beside it as real files in `resources/`: the plugin with its skills and the
`playwright-core` the demo skill records with, the voice sidecars, the skills' settings scripts
bundled with their imports, and `docs/settings.md` for the settings skill. The server looks for them
in `OBEYA_RESOURCES`, else `resources` beside the binary (`Resources` in a macOS app bundle), else
the checkout (`src/server/resources.ts`). The resources may be read-only; everything Obeya writes is
in its home.

The binary is its own Bun for scripts (a site's deploy script runs as `obeya <script>` with
`BUN_BE_BUN=1`). It supervises itself as `bun start` does, but has no checkout to follow, so it
never restarts for new code. Constraints of the build: a macOS binary must be signed (ad hoc at
least), or macOS kills it at start; Bun leaves a copy of its runtime (`.<hex>.bun-build`) in the
working directory of every compile, so the build compiles in the output directory and removes it;
the UI bundle needs `NODE_ENV` defined as production, or it ships React's development build. In a
bundle (the binary, a skill's script bundled with its imports) every module has the file name of
the bundle, so a module that also runs as a script of its own cannot tell by its file name alone
whether it is the one started.

`package.json` holds Obeya's version, which the settings show, with the commit beside it when Obeya
runs from a checkout. `bun scripts/check-binary.ts` checks a binary end to end on the machine it
runs on (voice, a demo render, a real worker on the machine's Claude Code); it passes on macOS
arm64, Windows x64 and Linux x64 and arm64 (2026-10-07).

### App

A Tauri 2 shell (`app/`, Rust) whose sidecar is the compiled server. `bun run build:app` builds it
for this machine: a DMG on macOS (with the hardened runtime and the entitlements Bun's JIT needs;
without them the server fails at start for lack of `SharedArrayBuffer`), a per-user NSIS installer
on Windows (no admin rights), an AppImage and a .deb on Linux (`app/linux.Dockerfile` builds and
checks them in a container on a Mac).

The shell opens a window on the Obeya already running on the home, or starts the server (on 4417,
else a free port) and shows "Obeya is starting …" until it answers. Quitting the app (Cmd+Q, the menu,
the Dock) stops that server as Ctrl-C would (`POST /api/stop`), whoever started it (the app, in this
run or an earlier one, or `bun start` in a terminal, which then ends too), and the window shows what
the stop waits for; quitting again goes ahead at once. The app ends when its server does; a server
it started in this run that ends unasked shows the last lines of its log in a dialog. The server's output goes to `app.log` in the home. A second start
brings the window to the front. On a Mac, closing the window keeps the app in the Dock, and the
window has no title bar: the canvas's bar holds the traffic lights, centred on its height, and drags the
window (the pinned navigation's head, as tall, while it is pinned). Links
leaving the canvas and new windows open in the default browser, as does "Open in browser" in the
settings (and the Mac's File menu). The shell itself opens them, a plain click on a link with
`target=_blank` included; Tauri's opener plugin stays unregistered, since its link script takes such
a click and hands it to the plugin over IPC, which the page may not call, so the click did nothing
(2026-10-29). Downloads go to the Downloads folder.

The app's icon carries the number on the bar's navigation button (see The navigation): the cards that
need the owner on every canvas, and one per canvas whose Obeya answers wait unread; none at 0. A Mac
shows it as the Dock's badge, a Linux desktop as its launcher's where it has one (the Unity launcher
API: KDE, Ubuntu's dock; untried, 2026-11-05), Windows as an overlay on the taskbar button, a disc in
the colour of waiting with the number, "9+" past nine (untried on Windows, 2026-11-05). The shell
asks the server for the count (`GET /api/waiting-count?seen=<shown>`), which answers once the count
is another than the one shown, or after 50 s with the same, so the badge follows at once also while
the window is closed.

The page gets the microphone without a webview prompt (the system asks once for the app).

The webview has no find on the page of its own (WebKit on macOS and Linux has none to show; WebView2
would show Edge's), so in the app the page brings one, the same on every platform: Cmd+F on a Mac,
Ctrl+F elsewhere, and Find…, Find Next and Find Previous in the Mac's Edit menu, open a field at the
bottom right, where it covers neither the bar nor an open card's head. It looks through the text the
owner sees, as a browser's find does: hidden text, text clipped away and text covered (the canvas
under an open card) do not count, text a pane can scroll to does. Clipped away includes what the
element holding the text cuts off itself: the rest of a card's title or description after its last
line, which lies below the card, out of sight.
Text the pointer passes through (a group's name) counts where nothing else lies over it. Typing marks every match and shows
the count ("3 of 12"); Enter and Shift+Enter (Cmd/Ctrl+G, F3) step through them, scrolling the panes
around the current one so it shows, never the canvas; the matches follow the page as it changes. Esc
closes it and gives the focus back. On a Mac, Cmd+E (Use Selection for Find in the Edit menu, as in
Safari) makes the text marked on the page or in a text field the search text and searches at once,
opening the field if it is closed; the match of the marked text becomes the current one and the focus
stays where it was, so Cmd+G goes on from there. With nothing marked it does nothing; Windows and
Linux have no such key. A word split by markup (a bold part) is found; a match never runs
from one block into the next. The marks are painted on a layer of their own over the page, not with
the CSS Custom Highlight API: WebKit paints no highlight on text that cannot be selected (the canvas's
cards) nor anew on an element with a layer of its own, and puts a range's boxes in an SVG text (a
group's name) far off its letters, so most matches on the canvas stayed unmarked in the app though
not in Chrome (2026-12-04). A browser keeps its own find.

macOS grants the local network and the microphone to the app a process counts as part of (its
"responsible" process): the app that started it, or started what started it, so the server and every
worker, shell and tool under it count as the app's. A server that outlives the app that started it
(the app crashed or was killed) counts as its own then, or as the ended app's, and the system blocks
every connection of its workers into the local network ("No route to host"; curl and ssh are
exempt). The Mac app therefore looks at the server it attaches to: one an app started (its entry in
the home says so, `app`) without a live app behind it is asked to end once its workers paused
(`POST /api/app-takeover`, a restart that waits for workers and the owner as one for landed code
does, and wins over one; only an update or a stop wins over it). It ends with its entry marked
(`takenOver`), and the app starts it again under itself, the window on the page it showed; a stop
meanwhile gives the entry up, and the app ends with it. A server started from a terminal, over SSH
or by launchd is left alone: someone started it so on purpose, and the system judges it by what
started it (a terminal's server counts as the terminal's; SSH and launchd are exempt). The app
itself starts again through the system (see the app from a checkout), never as a child of the one
before.

Tauri's webview hands files dropped from the desktop to the shell instead of the page (on Windows
the page's own drop would need Tauri's handler off, and with it the paths), so the page never hears
a file drop. The shell passes on where a drag is and, at the drop, the files' paths; the page plays
them to the element under the pointer as the browser's drag events: an image with its bytes (read
through the server, which hands out only images by path) to attach as a screenshot, any other file
or folder by its path (see Other files). Tried by playing the shell's calls in a browser; a real drag
from the Finder into a built app is untried (2026-10-26).
WebKitGTK's MediaRecorder records nothing (2.50 and 2.52, 2026-10-08), so the Linux window records
Web Audio samples and sends a WAV (tried only headless; a Linux desktop with a real microphone is
untried).

WebKit, the webview on macOS and Linux, knows `user-select` only by its `-webkit-` prefix: with the
unprefixed property alone, dragging a card selects some of its text in the app, though not in Chrome
(2026-10-30). The stylesheet sets both wherever it sets one, and a test holds it to that.

While an element's opacity changes over time, WebKit gives it a layer of its own, and with it the
positioned elements painted after it in the conversation (the items of a list in a message, whose
bullets are positioned): their text shifted by a pixel or so for as long as the fade lasted, each
time the pointer entered or left a message and its Reply button faded in or out, in the app though
not in Chrome (2026-11-09). Buttons that appear on hover over a message (Reply, the pause of an
agent at work) therefore fade by their colours, which WebKit paints without a layer.

A text field as tall as its text is measured by shrinking it for a moment. WebKit scrolls a pane
standing at its end up when that shortens it, and only the browser's own typing brings the caret
back into view: each Space typed by the page (Space held to talk types a tap itself) and each click
into a formatted text that opens its field left the field at the pane's end half out of view, in the
app though not in Chrome (2026-11-07). Measuring and opening such a field keep the scroll positions
of the panes around it.

#### The app from a checkout

`bun run app` builds the shell alone and runs it from the terminal on the checkout's server (`bun
src/server/main.ts`, run in the checkout), which follows the checkout as `bun start` does. `bun run
app install` installs that shell as an app of its own, "Obeya (checkout)": in `~/Applications` on a
Mac (a bundle, so Spotlight, Launchpad and the Dock know it and the system asks its permissions for
it), in the Start menu on Windows, in the applications menu on Linux, and opens it. Its identifier is
not the release's, so its permissions and its single instance stay apart from an installed release.
Started from the desktop it gets no environment, so the checkout, the bun that ran the install and
the version of `app/` on HEAD are compiled in, and the commit, which its settings show under "App";
the server it starts adds the directory of its bun to the PATH, for the workers' `bun`. A checkout's
Obeya in a browser shows `bun run app install` in its settings.

Landed code reaches it as it reaches `bun start` (see Self-update); the shell itself offers no
release updates. Once `app/` on the checkout's HEAD is another than it was built from (looked at
every minute), the shell runs `bun run app install` itself in the background, which puts the new
build in its place. A server the shell started itself is told, and installs the new build without
asking, as it restarts for landed code: once the workers paused, the server ends for the update, and
the shell starts again, now the new build, whose server resumes the workers. A server the shell did
not start (`bun start` in a terminal) runs on, workers and all, and only the shell starts again. It
asks the server every few seconds (`POST /api/app-rebuilt`) and goes once the owner neither
dictates nor watches a demo video (what a restart waits for) and its window is either out of sight
(closed on a Mac, where the app stays in the Dock) or in front with the owner in it; minimized or
behind another app's window it waits, as the new window would come up over what the owner works
in. The new window opens where the old one stood, as large, on the page it showed, without coming
to the front if the old one was out of sight. What a reload keeps (the open card, drafts, scroll
positions, see Keeping the page) lives in the tab's session storage, which a new shell's webview starts
without: the shell first has the page hand it to the server, waits a few seconds at most for it to
arrive, and the page in the new window takes it back, once. On a Mac the new shell is started
through the system (`open`) once the old one has ended, as the Dock starts it: started by the old
process, it would count as that process's for the system's permissions, the microphone among them.
The bundle of the shell that still runs is moved aside on a Mac (`Obeya (checkout).app.old-…`
beside it), not removed: macOS decides on the microphone by the file the running program was
started from and denies it once that file is gone. A later install removes the asides nothing has
open any more. On a Mac the install signs the bundle with a code-signing certificate from the
keychain where there is one, an "Apple Development" one before a "Developer ID Application" one,
and ad hoc without either: the system keeps a permission given to the app (microphone, local
network) only for builds that satisfy the code requirement it was given to, which with a
certificate names the certificate and with an ad hoc signature names that one build. A build that fails is logged to `app-build.log` in the home and tried again with the next change
of `app/`.

linuxdeploy rewrites the library path of every program in an AppDir, which breaks Bun's binary (its
code sits after the ELF's end), so the server goes into the AppImage after linuxdeploy and the image
is packed again. `bun scripts/check-app.ts <program>` checks an installed app in its webview
(canvas, microphone, video playback, browser button, second start, stop).

### The copy of the speech models

The models Obeya fixes to a revision (which, and when the copy is used: Voice → Speech recognition)
also lie as assets at the GitHub release `models`, about 1.7 GB, a pre-release so that it never
becomes the latest release. An asset's name holds the source repository, the full revision and the
file's path (`<owner>--<repository>--<revision>--<path, its slashes as -->`), and nothing is ever
deleted there: an Obeya already installed asks for the names it was built with. `bun
scripts/model-copy.ts` uploads what is missing, each file checked first, and adds to the release's
text who made it, its source and its licence (CC-BY-4.0 and Apache 2.0 ask for that). A release of
Obeya does not go out while a pinned file is missing there (`scripts/release-status.ts`). `bun
scripts/check-voice.ts --copy` installs the speech recognition and the German voice with Hugging Face
cut off, and has them hear and speak.

### Builds

`.github/workflows/build.yml` builds the app on GitHub's runners, each platform on its own (the
AppImage on Ubuntu 22.04 for its glibc), checks the compiled server there with
`scripts/check-binary.ts`, and runs typecheck and tests (with uv and ffmpeg for the demo voice's
tests), the check that a scratch Obeya stages and the voice check, all on Linux and Windows, and for
a tag on macOS too. `scripts/check-voice.ts` installs the local demo voices (Kokoro, Piper) and the
conversation mode's afresh and has each speak a sentence through the renders' own path, which makes
each clip a WAV with ffmpeg, so that job installs ffmpeg too. Kokoro's espeak-ng refused a data path of
over 150 characters, which only a deep home (a temporary directory) showed (2026-11-06). Under such a path a clip reads a copy of that data in the system's temporary directory, and each clip makes it complete again: macOS deletes files there that were not read for three days but keeps their directories, and a copy reused once its `phontab` was there broke every clip on that Mac (2026-11-12). A run takes about ten minutes. Tauri's DMG script now and then fails on the Intel
Mac runner where the same commit builds on the next try (2026-11-05 and -06), so a DMG is bundled up
to three times, the tries after the first with `--verbose`, the only way Tauri shows the script's
output.

Builds and tests use the Bun that `.bun-version` names. Obeya needs Bun 1.3.14 or later: in 1.3.12 on Linux, a closed
`fs.watch` can deadlock Bun's work pool, after which every page bundle hangs for good (2026-10-13).
`bun start` from a checkout runs on the machine's Bun; on Linux with a Bun before 1.3.14 Obeya still
starts, but warns in the log and with a pill in the bar ("Bun 1.3.12 is too old", the hover saying
what may happen and to run `bun upgrade`).

GitHub has too few Mac runners with Apple silicon: it gives up on a job it found none for after 15
to 40 minutes ("The job was not acquired by Runner of type hosted even after multiple attempts") and
shows it as cancelled, without a step or a log, which fails the run as a red test does. A run that a
newer push or a person cancelled, whose queued jobs look the same, ends as cancelled instead. From 30
November to 14 December 2026 that was 37 of the 88 such jobs queued after 14:00 UTC, in the American
working day, none of the 56 queued before, and none on the Intel Macs. Naming an image instead of
`macos-latest` does not help: on 15 December, from 14:33 to 21:40 UTC, one very short job on each was
queued at the same moment, every ten minutes, 44 times. No runner came for 20 on `macos-latest`
(then the same image as `macos-26`), 24 on `macos-26` and 16 on `macos-15`, a difference chance alone
makes often enough; with four Mac jobs, even `macos-15` would have failed most runs.

So a push to `main` needs one of these Macs, to build the app: the tests ran on a Mac before the
change landed. An update of the libraries (below), which ran nowhere before, runs the tests and the
scratch check on an Intel Mac, where ffmpeg comes as a static build: Homebrew has no packages for
those any more, and building it from source took longer than the tests may. A tag checks everything
on Apple silicon.

Whenever a build ends as failed, the workflow `build-again.yml` looks at it, and when all it lacks
are jobs without a runner, it runs those again, up to ten attempts in all. A build in which anything
else failed stays red, a cancelled one is left alone, and so is one whose branch has a newer build,
which it would cancel. The branch of the library update is left out, as that update starts its
builds again by itself. GitHub starts this workflow after every attempt, also after one that the
workflow's own token started, which its documentation leaves open: on 16 December 2026 a build that
twice found no runner for one Mac job got its third attempt that way, and that one passed. It takes
the workflow from the default branch, for tags too.

Every change to the code runs on Linux and Windows before it is handed over, without a build:
`scripts/ci-tests.ts --changed` starts the workflow `tests.yml`, which runs there the type check, the
scratch check and the tests the change affects, and the test files it adds or edits five times, each
time beside other affected files. Affected is a test that imports a changed file, through others too,
or names one in its code, or a program that imports one: what a test reads or starts instead of
importing it (a workflow, a Python script) `bun test --changed` does not see. A change to what every
test runs with (the libraries, Bun's version, the preload) runs the whole suite. A change to docs or
the site needs no run. By hand the same workflow runs the suite or single test files on all three
systems, or compares how long these take at an earlier commit and now. The script starts it on a
temporary branch `ci-tests/…`, which starts no build, and deletes that branch again. The workflow
reads the repository only and sees no key, since it runs code nobody has approved yet.

The build runs on a push to `main` that changes code (the same paths the self-update ignores are
left out, except the build workflow itself), keeping the installers a week as artifacts, and on a
tag `v<version>` matching `package.json`. A tag makes a draft GitHub Release with every installer,
the updater's archives, the signatures, `SHA256SUMS` and `latest.json`. Its notes are the subjects of
the commits since the previous version tag that change what runs (the first twelve lines also go
into `latest.json`, for the bar; the first release says it is the first instead of listing the
history). The owner publishes the draft. The installers have fixed names without the version
(`Obeya-macOS-arm64.dmg`, `Obeya-Windows-x64-setup.exe`, `obeya_amd64.deb` …), which the README and
the site link through `releases/latest/download/`, so every version release is made the latest.

#### Signing

Building runs a lot of other people's code (npm packages, crates and their build scripts, GitHub
Actions), any of which could read a key or change a file within its reach. So what signs is kept
apart from what builds: the build jobs see no key and leave unsigned files; on a tag (or a manual run
with "sign"), once the tests have passed, jobs of their own sign those files and build or install
nothing from outside but GitHub's own actions and Ubuntu's minisign. They take each build's upload by
the ID GitHub gave it, and from it only the files that build is to leave; a release that lacks one
fails. The keys are secrets of a GitHub
environment that only version tags may use, which only the owner may set, and each is given only to the step that signs
with it. Every action is named by its full commit, since a tag can be moved to other code, and neither a tag's
build nor any job that may write or publish or sees a key restores from the Actions cache, which runs
of other commits could have filled, the Libraries update's fresh packages among them. This keeps the keys safe; it
cannot tell whether what a build left is what its source says.

**Mac.** Shell, server and DMG are signed with the Developer ID, in a writable copy of the build's DMG.
The DMG goes to Apple's notary service with an App Store Connect API key, and the ticket is stapled to
the DMG and to the app the updater's archive packs. Signing fails unless Gatekeeper calls both
"Notarized Developer ID". stapler fetches the ticket from Apple's CloudKit, which drops the
connection for minutes now and then, so each staple and validation is retried for about thirteen
minutes. One submission covers app and server inside the DMG; Tauri's own signing and notarisation are not
used, since they belong to its build, skip the DMG's notarisation and take no individual key. A tag without the Apple secrets fails rather
than release an app macOS would not open. Apple accepts Bun's binary with the JIT entitlements
(2026-10-09).

**Updates.** The app's archive on macOS, the NSIS installer and the AppImage are signed with Obeya's
own key pair, in the base64 of a minisign signature that Tauri's updater reads. Each signature is
checked against the public key the app carries before it goes out: one made with another key would
cut the installed apps off. Its signed comment names the version, which the updater holds against
the one `latest.json` announces, so an old version cannot be passed off as a new one. The updater
turns down a signature that names no version (`requireSignedVersion`), as those up to 0.17.0 did:
otherwise one of them would pass the comparison by naming nothing.

**Windows and Linux packages.** Neither system vouches for them, so the same key signs them for
people who install by hand: a `.minisig` file beside each package, checked with minisign against the
public key on obeya.si's code signing policy page. `SHA256SUMS` alone would not do, as whoever
replaces a package can replace it too. The site and README say what SmartScreen shows. The Windows certificate is applied
for with the SignPath Foundation, whose conditions bring the code signing policy page (see Site) and
links to it from the site, the README and every release's notes. The maintainer's steps (secrets,
certificates, keys, agreement) are in `docs/release.md`.

#### Keeping the libraries up to date

Every night a workflow updates the libraries on GitHub's `main` by itself: each night the npm
packages with a known vulnerability, up to the first version without it; on Mondays everything (the
packages they bring along, the Rust crates and Bun too) to the newest version the declared ranges
allow. The update
goes to `main` only as the very commit the build has passed on, on every platform; where `main`
moved meanwhile, it starts over; a push to `main` refused for any other reason fails the run. A build that fails twice leaves `main` as it is and opens an issue,
as does a vulnerability that no update removes; the next run that goes well closes it. A job GitHub
found no Mac runner for (see Builds) is no failure: it runs again as often as the three hours the build may
take allow, and only then is there an issue, which names it. That is common here: the workflow is
scheduled for 01:17 UTC, but GitHub has started it 13 to 15 hours late, when Mac runners are short. Monday's
update takes an npm release or a Bun only once it has been out for three days, since a hijacked
release is usually found within hours; a security fix is taken at once. The updated libraries are
installed, and their code may run, only in a job whose token may write nothing; it hands over the
files it changed. A second job holds the token that may push to `main`, start builds and open issues;
it installs and runs nothing of the libraries (Node alone, with GitHub's own actions), takes only the
manifests, lockfiles, `.bun-version` and the list of what is left from the first job, and lands
nothing of an update that brings any other file, so the run fails instead.

What Monday's update cannot bring it reports as one issue, "Libraries the weekly update can't
bring", once the update is on `main`: new major versions, pinned libraries, libraries another one holds back,
and newer releases of the workflows' actions and of the ffmpeg the Windows jobs download (a fixed version,
checked by its SHA-256), which the workflow's token may not change. Each line
names the library, the version in use, the newest one that has been out for three days, and why the
update could not take it, for a held-back library also which one holds it. The worker that takes the
issue on makes the update with the changes to the code it needs; with "Propose new issues" turned on,
the issue stands on the canvas for that (see Proposals from the forge in The canvas). Nothing left to
report, no issue.

The issues are the only record of what was reported. A library named in an open one is not reported
again, not at a later version either. Closing one means "not now": a library in it comes back only
with its next major version (before 1.0, the next 0.x), or with its next version if it is pinned or
held back. The run closes an issue once every library in it is up to date. Only issues the workflow
opened itself count, since anyone can open one with that title.

An agent works from that issue, and the list of libraries in it comes from the job where the updated
libraries' code may run. So the landing job takes from the list only names the manifests on `main`
declare, versions and the three reasons; with anything else in it, the update does not land either.
The actions and ffmpeg it compares itself, with their releases on GitHub.

Dependabot has no settings file here and proposes no updates. The repository's setting "Dependabot
security updates" stays on: a Rust crate with a known vulnerability gets its pull request at once,
ahead of Monday's update. Installed apps get updated libraries with the next release; a checkout gets
them with its "git pull".

#### Making a release

„Mach ein Release“ is the project skill `.claude/skills/release/`, available to every Claude session
in this repository, on a card or in a terminal. It follows `docs/release.md` § "A release" and holds
only what to judge and where the owner comes in; `scripts/release-status.ts` prints what that is
decided from (the last version tag and the commits since, the version to propose, how far GitHub's
`main` is behind, the latest release, the site's video against the last UI commit, the keys and
who can read them) and, with `draft <tag>`, whether the draft holds everything. `scripts/gh.ts` runs gh on the
checkout's origin as the account that owns it, since the machine's active gh account may lack the
admin rights a workflow run needs; nothing names sadilek/obeya, so in a fork they act on the fork.

Every release renders the hero video again and retakes the site's screenshots from that render; the
card's demo is the new video, so the owner watches it and approves the release in one step. After
the landing the worker pushes `main`, tags, watches the build, checks the draft and uploads the
video; the owner publishes.

### App updates

The app updates itself from GitHub Releases through Tauri's updater, with Obeya's own key pair: the
public key and the endpoint (`releases/latest/download/latest.json`, so only a published release
counts) are in `app/tauri.conf.json`; the private key signs in CI (see Builds). At start and every
six hours the shell checks; a newer version is downloaded and its signature checked at once, so
installing takes seconds. The shell keeps reporting it to the server it started (`POST
/api/app-update`), and the bar shows "Update 0.4.0" with the release notes on hover and
"Install".

The app never installs by itself. The owner's click (`POST /api/app-update/install`) asks for an
update restart, which waits as a restart for new code does (see Self-update; here "Update
now" goes ahead at once), takes the place of a restart already waiting, and gives way to a
stop. The server then exits with code 77, which its supervisor passes on; the shell, seeing its
server end so, shows "Obeya is updating …", installs (the bundle swapped on macOS, asking for
an administrator only where the app's folder is not writable; the NSIS installer in passive mode on
Windows, which restarts the app itself as the desktop's user, so without an environment set for the
app's process alone; the AppImage file replaced) and starts the app again, whose server resumes the
workers. An install that fails says why in a dialog, and the old version starts again.

A .deb cannot be replaced by the app (dpkg needs root): its bar offers the release to download
instead. No update is offered for an Obeya the app did not start in this run (it would not see it
end), nor from a checkout, which follows its git (see Pulling from the upstream). `bun
scripts/check-update.ts` has a locally built 0.0.1 update itself to a 0.0.2 from a local release,
after turning it down while its signature names no version or 0.0.1; it passes on macOS arm64,
Windows x64 and Linux x64 (2026-10-09), the refusals on macOS arm64 (2026-12-14).

### Site

The page on obeya.si (`site/`), in English whatever the interface speaks: plain HTML and CSS without
framework or build, JavaScript only for the video's play button and chapter list and the visit
counter, so it opens from the file too. Paths are relative, so it also works under
sadilek.github.io/obeya. It opens with one sentence, "Direct coding agents like an engineering director" (the one who decides and directs spoke
to a test reader more than "like a team"), and the hero video; then six pillars with screenshots;
"Fits your setup", six index cards on what a newcomer asks before trying it (Claude Code, Codex or
Gemini on the newcomer's own subscription, what happens at its usage limit, workers on other
machines over SSH, folders without git, GitHub, Forgejo and Gitea, English and German); "From idea
to main"; "The big room", what the name means and the one wall as the way out of many
parallel chats (no Toyota, as in the README); "Obeya is built with Obeya."; and getting started
(downloads, `bun start`, GitHub; not the design doc, which is written for the agents working on
Obeya).

The pillars: the canvas, a canvas per product side by side in one Obeya; voice; the demo, set
against testing the change by hand, not against code review, since the audience reads no code
anyway, commented at one moment of the video, with a pointer to `demos.obeya.si`, the demos of
Obeya's own development; the order cards run in, parallel where they can, one after the other
where they must; the review of a contributor's pull request, read before anything of it runs, its
findings decided one by one, the text for the PR edited before "Push and merge"; the phone, what
waits across all canvases grouped by canvas and a demo opened from there, reaching Obeya over the owner's own private network,
through no service of Obeya's. The page stays quick to read and understand: each pillar and index
card says what a newcomer grasps at a glance, and details (answers told as walkthroughs, a card set
aside on the phone, which forges a pull request goes to) stay in the README (owner, 2026-11-08). "From idea to main" switches (radios and CSS) between the three steps
most cards take, shown first so the page reads simple at first sight (say the task, watch the demo,
approve), and a card's longer way along a wall (an idea and its prototypes, the work, the demo with
a round back for changes, the merge, an agent's proposal hanging off it), each step a card in its
state as the canvas draws it. Only the demo carries the pin of a card waiting for the owner, so the
way reads as task, demo, done.

`site/code-signing/` ("Code signing policy", linked under the downloads and in the footer) is what
the SignPath Foundation asks of a project it signs for: who signs what, the team's roles, what Obeya
sends where. `site/watch-the-demo/` ("Why demos" in the navigation and footer) is an essay in the
owner's first person, "Stop testing your agents' work. Watch the demo.": agents outpace whoever
tests their work by hand, so a director has the work shown, as in a launch review; a demo is the
video and the worker's handover note, no report; its rules make it evidence (the code under review,
every behaviour in the video, a backend through a view); recording it is an end-to-end test the
agent runs on its own work; then what is left for the owner, and the demos as a record. It is what a
launch post links when it argues rather than shows, with its own Open Graph tags (2026-10-19). Both
share the stylesheet.

The site has Obeya's palette and type (see Visual identity); its fonts, including the three
characters of 大部屋, are served from `site/fonts/` with their OFL licences, not from Google Fonts. The
screenshots show the English interface on the hero video's Tipjar app (the demo pillar a demo of a
Tipjar change, so the picture is of a demo, not of Obeya; the review pillar a contributor's PR on
Tipjar with the hero video's other Tipjar demo, on a canvas of its own so that it stays out of the
other pictures); `bun scripts/site-shots.ts` retakes them from a scratch Obeya.

`.github/workflows/pages.yml` publishes `site/` to GitHub Pages on every push to `main` touching
`site/` or the workflow, and on demand; Pages serves a branch only from `/` or `/docs`, hence the
workflow. obeya.si is verified for the GitHub account and set in the repository's Pages settings
with HTTPS enforced (a workflow deployment ignores a `CNAME` file); at the registrar the apex points
at GitHub Pages' four A and four AAAA addresses and `www` is a CNAME to `sadilek.github.io`.

For search engines, `site/robots.txt` lets every crawler in and names `https://obeya.si/sitemap.xml`.
The sitemap is not in git: the workflow writes it before the upload (`scripts/site-sitemap.ts`),
listing every directory of `site/` with an `index.html`, each dated by the last commit that changed
that file, so a page added by hand is in it with nothing to keep in step. It names obeya.si only;
`demos.obeya.si` has its own (see Sharing demos).

To see where visitors come from, every page counts its visit with GoatCounter (account
`obeya`, obeya.goatcounter.com): path, title, referrer with its full address (which thread linked
the site, not just the forum) and screen width, no cookies and nothing else stored in the browser,
so the site needs no cookie banner. The counting script is GoatCounter's own `count.js`, copied into
`site/goatcounter.js` and served by obeya.si, so the site loads no script from a third party; only
the count itself goes to GoatCounter. Opened from the file or from a local address, a page counts
nothing. A check fails when a page lacks the counter, so a page added by hand is not missed.
`demos.obeya.si` is counted by Cloudflare Web Analytics, switched on in its Pages project: Cloudflare
puts its script into every page of each deployment, so Obeya's demo pages carry nothing for it.
Ad blockers stop both counters, so the numbers are lower than the real visits.

### Hero video

The site's film is a real run recorded with Obeya's own demo pipeline (`scripts/hero-video/`, whose
README says how to change, re-render and publish it) on a scratch canvas over Tipjar, a small tip
calculator with its own settings and plan doc. It goes through the main features once, from
arranging the wall and an idea by voice through a real worker's demo, comments spoken into it and
the approval to proposals and an idea discussed with its agent. About four and a half minutes, as sharp as the
app on a Retina screen, narrated in English in the owner's voice cloned by Qwen3-TTS (see CLAUDE.md).
Before a release's render, a model that takes audio (GPT-6.3-Astra through `codex app-server`; `codex
exec` takes images only) hears the clips and names slips that recognising the words misses, and a
faulty sentence is said again on its own. Decided 2026-12-27 after four faults the owner heard in a
render: the model, not told of them, named three in every one of three hearings, not the fourth (a
last consonant swallowed), and it hears more in the whole clip than in the sentence alone, so takes
are judged in their place. A release's render runs real agents and records them;
corrections after it play that recording back (Demos: Agents played back), so they take minutes and
change only what was corrected.

The video is not in git: it, its captions, its chapters and the README's loop are assets of the
GitHub release `site-media`, a pre-release so that it never becomes the latest release. The Pages
workflow fetches them into `site/media/`, so obeya.si serves them itself, with no third party.
Publishing replaces them and reruns the workflow; the chapters come from the render's scenes, so they always match the video that is out. The loop is cut from the video at each publish
by scene titles ("Your wall" to "The agent starts"), 1.5 times as fast, about 18 s and 3 MB.

On the page it is a `<video>` with English captions and a poster (the first frame, in git), loading
nothing before a click; opened from the file, the site shows the poster alone. A script puts a big
play button (a real `<button>`) over the poster, and the video plays in the player of a card's demo
(Demos), built into the site when it is published, so the site shows a demo the way Obeya does:
the captions under the picture rather than over it, on until the viewer switches them off, and the
progress bar in a segment per scene. The page's script takes the caption track off the video before
it loads and hands it to the player (why: Demos). Its keys (Space, the arrows, C) belong to the player only after
a click into it; elsewhere Space scrolls the page, as on any page. Without JavaScript the browser's
controls start the video, its captions on. Below, the scenes are listed as on a card's demo (time
and title), from the chapters file, which also gives the bar its segments: a click plays from that
scene, and the playing scene is lifted as a card. Without JavaScript or the chapters file there is
no list.

### Decisions

- **Installed, Obeya is an app: a Tauri shell around the server compiled into one file; the UI is
  served locally to the browser too.** Someone without Bun or a checkout can download and start
  it. Tauri brings installers and updater, and its window is the system's webview, so the shell
  adds a few MB and the UI stays what the browser shows. The browser stays a way in; the checkout
  (`bun start`, updating itself) stays how Obeya is developed.
- **From a checkout, Obeya can be an installed app that follows the checkout** (2026-10-26): whoever
  develops Obeya on its checkout gets the app (a window of its own, in the Dock or the Start menu)
  without installing again after each landing. The server already follows the checkout; the shell
  changes rarely and rebuilds itself when `app/` does. It installs a rebuilt shell without asking, unlike a
  release (see App updates), since what lands on the checkout's `main` is already installed that way
  for the server. Rejected: an app of a release build from the checkout, whose compiled server never
  follows the checkout; a launcher that rebuilds the shell at every start, which would make every
  start wait for cargo.
- **A rebuilt shell leaves the running one's bundle on disk until it ends** (2026-10-29): the
  install removed it at once, and from then until the app started again (with an Obeya started
  from a terminal: until the owner quit it) the window got no sound from the microphone. The
  system's check failed on the missing file; tried with a bundle of its own, moved aside it
  passes, removed it denies. Rejected: installing the new build only once the shell ends, which
  leaves a hand-run `bun run app install` with the same fault and the Dock's copy old after a
  crash.
- **On a Mac the checkout app is signed with the keychain's certificate where there is one**
  (2026-12-08): signed ad hoc, every rebuild lost the permissions given before, so after each
  self-update the window had no microphone and the workers under it neither microphone nor local
  network until the owner granted them again; a headless browser's request for the microphone got
  no answer at all, held by the system. With a certificate the permission's code requirement names
  the certificate, which every rebuild satisfies. An Apple Development certificate goes first: it is
  what a developer's Mac has, and a Developer ID one is kept for releases. Without either it stays ad
  hoc, so building the app needs no Apple account. Windows and Linux have no such permissions tied
  to the signature and stay unsigned. Rejected: a self-signed certificate made by the install, which
  needs the owner to trust it in the keychain; signing only with an identity named in the
  environment, which a self-rebuild started from the desktop would not have.
- **The Mac app takes over a server that runs without the app that started it** (owner,
  2026-10-30): such a server left every worker without the local network until the owner quit
  Obeya, and nothing said why. It waits for the workers' turns, so none is cut off. A self-restart of
  the app leaves no such server: one the app started ends for the new build and the new app starts
  it, and the new app is started through the system. Rejected:
  having the server disclaim the app (macOS's `responsibility_spawnattrs_setdisclaim`), as a bun
  without a bundle of its own gets no permissions of its own; the shell replacing itself with
  `exec`, which the system start already covers.
- **A rebuilt checkout shell starts again by itself also beside a server started from a terminal,
  keeping the server** (2026-10-29): otherwise the old shell ran on until the owner quit it, with a
  bundle the new build had replaced under it. It goes at the moments a restart for landed code
  would, or quieter, and the window comes back as it was, so it costs the owner no more than that
  restart's reload. Rejected: restarting the server along with it, which would pause every worker
  for a change to the window alone; asking the owner, for a change they cannot judge.
- **Quitting the app stops the Obeya it shows, also one started from a terminal** (owner,
  2026-10-29): to the owner, quitting the app means quitting Obeya, as Ctrl-C does in the terminal.
  Rejected: leaving a server started from a terminal running, which made Cmd+Q close only the window
  while the workers went on, with nothing to say so.
- **The shell, not the page, keeps the icon's count** (2026-11-05): on a Mac a closed window is
  hidden, and its page may sleep then, exactly when the badge matters. The server holds the answer
  until the count changes, so the badge moves at once without being asked every second. Rejected:
  the page setting the badge through the webview, which would also have needed the page to be
  allowed a call into the shell. The count is the bar's, so the icon and the canvas never disagree;
  rejected: counting cards alone, which the bar's button does not.
- **DMG, NSIS installer, AppImage and .deb** (2026-10-06). Rejected: Flatpak and Snap, whose
  sandboxes get in the way of git, agents and the repositories. Windows on ARM once there is a
  machine to try it on.
- **Keys only in jobs that build nothing** (2026-12-11). Until then the build jobs held them, where every
  package and action of the build could have read them. Rejected: secrets on the build's signing step
  alone, as an earlier step of the same job can change what that step runs. Only version tags open the
  keys, not `main` (owner, 2026-12-14): the Libraries workflow installs fresh packages and may push to
  `main` and start builds, so a bad package could otherwise put its own signing code on `main` and run
  it. A try without a release runs on a throwaway tag `v<version>-try`.
- **Updates whose signature names no version are turned down** (2026-12-14). Letting them pass, as
  the updater does by default, would let a forged `latest.json` offer an old release signed before
  versions were named as the newest. Since a release whose signatures named none would now cut
  the installed apps off, signing reads each one back and fails without its version.
- **minisign with the updater's key for the packages installed by hand** (2026-12-11): one key to
  guard, its public half already in every app, and one command that works offline on every system.
  Rejected: GitHub's artifact attestations, which take `gh` and a GitHub login to check; a GPG key,
  another secret to keep; signing only `SHA256SUMS`, which takes two steps to check.
- **The Mac app is signed with a Developer ID and notarised from the first release; Windows and
  Linux ship without a signature of their system's** (2026-10-06). macOS will not open an unnotarised download
  without a detour through the system settings; SmartScreen warns about any new installer, signed
  or not, until it has a reputation, so a Windows certificate could wait. Applied for with the
  SignPath Foundation (free for open source) after v0.5.0 (2026-10-19), disclosing that the server
  has Anthropic's proprietary Agent SDK compiled in, which SignPath's terms exclude. Rejected:
  dropping the SDK to qualify, which would leave Obeya tracking Claude Code's undocumented control
  protocol itself for no gain to users. Fallback: a certificate in the owner's name.
- **The updated libraries run in a job that may write nothing; the job that lands them installs
  nothing** (2026-12-14). With lifecycle scripts turned off, the job that installed them still held the
  token that may push to `main`, one tool bug or forgotten flag away from a bad package's code, and
  `main` is what the running Obeya pulls and a release builds. The landing job takes files, not
  code, and refuses an update that brings files beyond the manifests and lockfiles; it uses Node and
  GitHub's own actions only, since anything restored from the shared cache (Bun's, say) the first
  job could have filled. What an update chooses still reaches the build, whose token only reads,
  and `main` once that passes, as before. Rejected: one job with the scripts turned off, as before.
- **A red run means something is broken, and faults show before landing** (owner, 2026-12-23). From 9
  December 2026 on, 13 of 20 builds of `main` ended red: 10 with faults that failed without load too
  and stayed for one to three builds, since Linux and Windows came after landing, 3 with nothing but
  unsteady tests. So each change to the code runs there first, with its own tests repeated. Five
  repeats find a test that fails often, not every rare one. Rejected: a run that stays green where a
  test fails only under load (a real fault may be behind it: so it showed that Obeya on Windows at
  times did not match an app to its card); collecting unsteady tests for a weekly report; no longer
  testing on Windows, which colleagues use; the whole suite on all three systems for each card, which
  finds little more than the affected files and needs the scarce Macs; asking for the run only where
  a change depends on the system, as before, which agents judged wrong at least twice.
- **Tests compare no computing time in CI** (owner, 2026-12-23): they count steps there (rows read,
  statements, synchronous calls, turns of the event loop), and the clock is checked on a developer's
  machine only. The budgets of such tests had to be set anew at least seven times since November.
- **A build that only lacked Mac runners starts again, up to ten attempts** (2026-12-15). Nearly
  every other job found none on an afternoon (UTC), so one more try is not enough: at that rate,
  four Mac jobs, as a tag's build has, have all run after two attempts in 4 of 10 builds, after five
  in 9 of 10, after ten in 998 of 1000. Rejected: a fixed image, which fared no better when measured
  (see Builds); Intel Macs for the app's build and a tag's checks, which never lacked a runner but
  are not what most Macs are; a job that waits for the build and starts it again, which would hold a
  runner for hours.
- **The library update starts jobs without a runner again until its time is up** (2026-12-15),
  apart from the one second try a real failure gets: of 16 such jobs started again, 6 found no runner
  again, so a single try for both stopped updates that nothing was wrong with. Rejected: fewer Mac
  jobs at a time, since a run with five of them lost one as well.
- **Libraries update themselves once the build passes, and the run reports the rest itself as an
  issue** (owner, 2026-12-16; the updates by themselves 2026-12-11). Dependabot leaves the gap that
  matters: for Bun's lockfile it offers no security updates, and it never updates the libraries our
  libraries bring along, where 21 of the 22 vulnerabilities known that day were. It is no good for
  the rest either: it cannot be limited to what the declared ranges exclude, so it proposed what
  Monday's update brings anyway; GitHub starts scheduled runs hours late, so going after that update
  did not help; its npm pull requests drop from `bun.lock` which Linux packages are for which C
  library; and an update another library blocks (Tauri 2.13, waiting for webkit2gtk 3) it mentions
  only in its log. Rejected: Dependabot for major versions with a hand-kept list of the pinned
  libraries, or for the actions alone (a second place to look, as the canvas leaves out bots' pull
  requests); Renovate, another outside service with write access and a second updater beside the
  workflow; a worker that starts by itself, since Obeya starts work on an issue only on the owner's
  word; pull requests for everything, which wait for someone to look; updating everything every
  night, which would move `main` under the owner daily and take releases too fresh to trust.
- **A release is a project skill with a status script** (2026-10-13). Checking the narration
  against the UI, looking at the stills and judging the draft need an agent; what it decides from
  comes from the script. Rejected: a script alone, or leaving it to each session (v0.1.0 ran into
  problems nobody had written down: GitHub's `main` far behind, `site-media` the latest release).
  Every release re-renders the video, stale or not, since almost every release changes the UI.
  Publishing stays the owner's click, since it reaches every installed app.
- **Obeya is made known through a static English site on obeya.si that starts with the film**
  (2026-10-06): the calm, editorial film-first prototype, with the pillars as cards on a wall, a
  card's way along the wall and "The big room" from a second. Rejected: a canvas the camera flies
  through while scrolling (built, then dropped: the scrolling felt odd).
- **obeya.si's sitemap is written at deploy, from git** (2026-11-05): Google knew only the
  homepage, though it links the other pages. Rejected: a sitemap in git kept in step by hand or by
  a check, whose dates go stale the moment a page changes without them.
- **Visits are counted without cookies: GoatCounter on obeya.si, Cloudflare Web Analytics on
  demos.obeya.si** (owner, 2026-11-09): the question is where visitors come from, and GitHub's
  traffic statistics name referrers for 14 days only, while Pages keeps no access logs. Cookieless
  counting needs no cookie banner. GoatCounter shows a referrer's full address; Cloudflare's dashboard
  only its domain, which was enough for the demo pages, whose Pages project switches it on without
  code. Rejected: Cloudflare for obeya.si too (one dashboard, but referrers by domain only), Plausible
  (full referrers as well, but paid), any counter with cookies (a banner on a site that wants to be
  read at a glance).
- **The hero video is a release asset** (2026-10-07). Rejected: git, which holds no video, and a
  video host, since the site loads nothing from a third party (only its visit count goes to one).
