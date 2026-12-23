# Recording demos: what a machine needs

A change an Obeya worker hands over comes with a narrated video, recorded by the demo skill
(`plugin/skills/demo/`, `obeya:demo` in a worker) on macOS, Linux or Windows. This guide lists what
it needs on the machine and how to install each piece.

## Check first

- In Obeya: "Configuration", section "Demos", then "What demos need on this machine" beside the
  demo settings. Each missing piece shows with the commands that install it on this platform.
- In a terminal, in the Obeya checkout: `node plugin/skills/demo/lib/setup.ts`. It prints the same
  list and exits with 1 while something is missing.
- A render runs the same check before it starts and stops with the list, so a missing tool shows
  up at once, not minutes into a render.

Obeya and its workers see a newly installed program only once Obeya was started from a terminal
opened after the installation (on Windows, `winget` changes the PATH only for new terminals).

## What is needed

| Piece | What for | macOS | Linux | Windows |
|---|---|---|---|---|
| Node.js 22.18 or newer | runs the demo script and the director (TypeScript without a build) | `brew install node` | [nodejs.org](https://nodejs.org/en/download); distribution packages are often older | `winget install OpenJS.NodeJS` |
| Playwright | drives the browser | `bun install` in the Obeya checkout | same | same |
| A Chromium browser | the recording | Obeya fetches it: Chrome for Testing, about 202 MB, on first use | Chrome on x64 ([google.com/chrome](https://www.google.com/chrome/)); on ARM, where there is no Chrome: `npx playwright-core install --with-deps chromium` in the Obeya checkout | Edge comes with Windows; Chrome (`winget install Google.Chrome`) is used when present |
| ffmpeg with libx264 | cutting the video, converting the narration | `brew install ffmpeg` | Debian, Ubuntu: `sudo apt install ffmpeg`; Fedora: the `ffmpeg` of [RPM Fusion](https://rpmfusion.org/Configuration) (Fedora's own `ffmpeg-free` has no libx264); Arch: `sudo pacman -S ffmpeg` | `winget install Gyan.FFmpeg` |
| uv | runs the Python parts (narration) in environments of their own; it fetches Python itself; not needed for silent demos | `brew install uv` | `curl -LsSf https://astral.sh/uv/install.sh \| sh` | `winget install --id=astral-sh.uv -e` |
| A voice | speaking the narration; not needed for silent demos | see below | see below | see below |
| poppler (`pdftoppm`) | only for demos that show a PDF (`d.pdfFrom`) | `brew install poppler` | `sudo apt install poppler-utils` | `winget install oschwartz10612.Poppler` |

The browser is looked for in this order: `DEMO_CHROME` (the path of any Chromium-based browser), on
a Mac Chrome for Testing, then Chrome, Edge, and off the Mac Playwright's own Chromium.

Chrome for Testing is Google's Chrome for automation, an app of its own beside your Chrome, so your
Chrome opens from the Dock as usual while a demo records. It is downloaded in the background into
Playwright's cache (`~/Library/Caches/ms-playwright`, about 376 MB there) with the first launch and
again when Obeya brings a new Playwright; until it is there, the installed Chrome or Edge records.
On a Mac with neither, the first recording waits for the download.

## Voices

The voice is chosen in Obeya's settings ("Demos"); "Listen" plays a sentence in it first.

- **None (subtitles only)**: silent videos whose subtitles tell the narration, on from the start;
  each scene lasts as long as its text takes to read. Nothing to install. `DEMO_VOICE=none` renders
  one demo that way.
- **Kokoro**, the default: Kokoro-82M, more natural than Piper, on any CPU, without a graphics
  card. It speaks English only; German narration with it is spoken by Piper. Obeya installs what
  the narration language needs on request (for English about 800 MB: its environment into
  `voices/` in Obeya's home, the model into the Hugging Face cache); without Obeya, `node
  plugin/skills/demo/lib/voices.ts install`.
- **Piper**: runs on any CPU at about twice real time, in German and English, with a short pause
  after each sentence. Obeya installs it on request (about 265 MB, into `voices/` in Obeya's home).
- **Qwen3-TTS**: more natural, and it can clone a voice from a clip. It is a large download: on a
  Mac with Apple Silicon through MLX (about 5 GB), elsewhere through PyTorch, in practice only
  with a GPU (about 8 GB); while it speaks it holds several GB of memory. It hears each sentence
  back with Parakeet, the speech recognition of voice input (about 700 MB more, fetched on its first
  start if voice input has not fetched it already), and makes one it stumbled over again. Obeya
  installs it on request too.
- **macOS `say`**: on a Mac only, nothing to install, clearly more synthetic.
- **A hosted service**: Gemini, OpenAI, ElevenLabs or Azure, with the API key in its environment
  variable (`GEMINI_API_KEY`, `OPENAI_API_KEY`, `ELEVENLABS_API_KEY`, `AZURE_SPEECH_KEY`) or in a
  key file named in the settings. ElevenLabs uses `eleven_v4`, which reads audio tags such as `[short pause]`;
  `DEMO_ELEVENLABS_MODEL` names another (`eleven_v3` reads them too, `eleven_multilingual_v2` does not).
- **Your own**: a command (the text on stdin, the WAV written to `$DEMO_WAV`) or an HTTP endpoint
  (POST `{"text", "language"}` as JSON, audio back). Tick "This is my own voice" when it
  speaks in your voice; the narration is then in the first person.

Piper and `say` read every word by the rules of the narration language, so in German narration
English terms are respelt for them: from `plugin/skills/demo/lib/lexicon.de.json` (term → spoken
form, e.g. `"Branch": "Bräntsch"`), and from a mark in a demo's script, `{Canvas|Kännwes}`. The
captions show the written form; the other voices get it too. To add a term, write its spoken form
into the lexicon and listen to a clip of it in Piper first.

## Subtitles in other languages

Every demo has subtitles in its narration's language. "Additional subtitle languages" in the same
settings lists further ones (`fr, pt-BR`, any BCP 47 code). Each becomes a track the viewer
switches in the player. The agent that renders a demo translates its narration into them, so they
need nothing installed.

## Without Obeya

The skill also runs in a plain Claude Code session: link it as a user skill
(`~/.claude/skills/demo` pointing to `plugin/skills/demo` in an Obeya checkout, after `bun install`
there). Its settings are `demo.json` in `~/.obeya` (or `OBEYA_HOME`), the directory demos go into
among them (`directory`, else `~/demos`); `node plugin/skills/demo/lib/settings.ts` prints what
applies.

## Not tried yet

Recording was checked on macOS (Apple Silicon), Ubuntu x64, Linux on ARM (in Docker) and Windows
Server 2025 (2026-10-05). Not tried: Edge as the fallback browser, a voice command through
`cmd.exe`, and Qwen3-TTS through PyTorch (no machine with a GPU).
