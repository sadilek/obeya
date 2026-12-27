## Voice

A chapter of the [design doc](../design.md), whose header says how it is written.

### Voice in

Push-to-talk: hold Space or the mic button in Obeya's window. The browser records and posts the
audio with its focus (the open card, the project in view).

#### Dictating or sending

The cursor decides. In a text field the owner writes into (under a conversation, a card's or Obeya's
sidebar's; a planned task's text; the text for a pull request; a rule in the preferences) the words
are dictated into it at the cursor and nothing is sent; the owner adds to them and sends with Enter
where Enter sends.
Elsewhere they go out at once, with what stands in the field of the card in view (or of the sidebar
with no card open): its words before the spoken ones, its screenshots, the message it quotes; the
field empties, and gets them back when nothing was heard. A click into the field or beside it
switches. In the conversation mode the same field's draft goes along only in part: the answerer
decides with each utterance what of it the words are about (see The owner's field).

A field's words, once any were dictated into it, go out as spoken when sent, also after the owner
edited or extended them by hand: the agent and the Coordinator read them as speech recognition that
may have misheard, and a card they make says "Created by voice." Only words typed throughout go out
as typed, and a card made from them (or from a step the Coordinator takes up without new words) says
"Created by Obeya." The mark goes with the text: it is part of the draft, and an empty field starts
typed again.

A dictation starts from the microphone in the field (under a conversation and in a task's text),
the microphone at the bottom (pressing it keeps the cursor where it is), or Space held in the field.
Every such field takes Space the same way: until 2026-11-05 only the fields under a conversation
did, and Space held in a task's text or a new rule typed spaces. Space in a field is held back: released within
250 ms or overlapped by another key (fast typing), it is typed; held longer it records, and released
before a recording would count (600 ms in all) it is typed after all. While Space is down the field
is read-only: Chrome on the Mac hides the pointer at every key pressed into an editable field, and
the repeating key made it flicker.

A field being spoken into is framed, and the line under it and the microphone says "→ into the
field · send with Enter" (without the second part where Enter does not send), then "Writing it down
…"; nothing heard leaves the field as it was and says so. The words go into the field even if the
cursor has left it meanwhile, as long as it is on the page: a task's text stays a text field until
they are in. Otherwise the line under the microphone names who hears the words and what goes with them
(see Who hears the words).

#### Drafts

A field's draft (text, screenshots, options picked for the questions above it, the quoted message)
lives outside the field, so the microphone reads and writes it and it outlives closing the card.
It also knows whether words were dictated into it (see Dictating or sending).
Picks count only while the same questions stand. Drafts are kept per tab and canvas in session
storage as they change, so they survive a canvas switch and a reload.
Words Obeya refuses (too many screenshots, say) are not lost: a field whose words wait for the
answer keeps them, and one that let them go at once (words for the Coordinator, which reads them a
while) gets them back with their screenshots, before anything written there meanwhile; the refusal
says why.

#### The microphone

The log has each recording's length and level beside its transcript. While the key is held, a level
flat for 1.5 s shows "The microphone gives no sound.". The first press after a page load opens
the microphone (0.2–0.3 s); released before it is open, nothing is recorded (rather than a recording running on unheld) and the owner is told
"The microphone was not ready yet". The microphone stays open for 10 s after a recording, so a press
soon after starts at once (the conversation mode, while it is on, holds a microphone of its own), and is then let go: another app (a call) gets it, and the system's
microphone indicator goes out; the next press opens it again, as the first after a load does. While
a video or a walkthrough's narration plays, it is kept until the sound stops (paused, ended, muted)
and let go then. A
phone may take it even within those seconds from a page that went to the background (the phone
slept, another app recorded): its track ends or stays muted, and a recording from it fails or stays
silent. Each press checks that the open microphone still delivers and opens it afresh if not.

A recording without audible speech gives "I heard nothing.", one Whisper cannot make sense of
"I did not understand that."; the Coordinator gets neither to guess from. Whisper fails on such
recordings in recognisable ways (the card titles talk it into loops or guesses; it writes its
phrases for silence), and where the titles may have misled it, it hears the recording again without
them (`voice/transcribe_sidecar.py`).

### Speech recognition

A sidecar keeps the model loaded. Every backend gets the recording decoded by ffmpeg and its Python
from `OBEYA_WHISPER_PYTHON` (a Python with the package) or else from uv.

The default everywhere, the Mac included, is Parakeet Ultra, Moondream's further training of NVIDIA's
Parakeet TDT 0.6B v3 (both CC-BY-4.0): int8 ONNX, converted by Olicorne, through `onnx-asr` on
the CPU, without PyTorch or MLX, about 670 MB, capped at 4 threads (more gained little or were slower). It
hears 25 European languages without a language pass, takes no prompt (the Coordinator reads its words
with the card titles in mind) and does not loop or invent phrases on silence. A recording over a
minute is heard in parts of at most 60 s, each cut at the quietest moment of its last 20 s: Parakeet's
memory grows with the length it attends to (1.8 GB for 57 s).

The model is fixed to one revision of its Hugging Face repository (`plugin/lib/pinned_models.json`), the
same on every machine. A conversion changes under the same name, and with it how well it hears: with
v3 unfixed, how many words a machine misheard depended on the day it had downloaded it (7.2 % wrong
in German with the file of August 2025, 5.4 % with that of 2026-12-17, which on processors without VNNI
got 99.7 % wrong). A new revision is measured first, on processors with and without VNNI, then named.

What is fixed to a revision hangs on one stranger's account, which may delete it or rewrite its
history (v3's revision of October 2026 was gone in December, the same bytes under another one). So
Obeya keeps a copy of these files on GitHub (see Distribution → The copy of the speech models): this
model, the v3 that hears the Qwen3 voice back, and the conversation mode's German voice with its
tokenizer. Each file is asked of Hugging Face first, and on any failure there comes from the copy,
without a question and to the same place in the Hugging Face cache, so whatever reads it notices no
difference. A file of the copy is checked by size and SHA-256 before it takes that place; a download
that breaks off goes on where it was. Hugging Face has 10 s to say that it has a file: its own
library tries for 393 s where nothing answers. Its file store, a server of its own, is given up on
within 39 s. Only when both fail does the owner see a message, which
names both reasons. The English Kokoro voice and Piper are fixed to no revision and have no copy.

A machine that heard with v3 before goes on with whatever file of it is there while Ultra downloads in
the background, and Ultra takes over between two recordings. A download that fails is tried again
every quarter of an hour, at once with "Install", and v3 hears on. v3's files stay in the Hugging Face
cache, which other programs share. The settings then say that a more accurate model is still to come,
and the speed measured with v3 is measured again by itself once Ultra hears.

#### Whisper

`OBEYA_WHISPER_BACKEND` picks Whisper instead: `mlx`, `faster`, or `whisper` for the platform's
(mlx-whisper on Apple Silicon; elsewhere faster-whisper, on CUDA with a GPU and its libraries, else int8 on the CPU, as float32
took twice as long),
large-v3-turbo unless `OBEYA_WHISPER_MODEL` says otherwise. It gets the card titles as vocabulary and
transcribes in the language it hears in the first 30 s, German or English, not the interface's. With
faster-whisper the first window's encoder output both tells the language and is handed to that
window's decode (its `generate_segments` accepts it, `transcribe` does not), so a short command costs
one encoder pass; its own `multilingual` picks from all languages and hears short German as Dutch.

#### A cloud service

Where the machine is too slow, the recordings go to a cloud service (see The Voice input settings)
as they came from the browser, with the card titles as a prompt where it takes one. A failure,
refusal or no answer within 30 s says so under the mic ("Groq did not transcribe the recording (401:
Invalid API Key)."), and the words stay in the field.

#### The Voice input settings

The configuration dialog's section "Voice input" checks the recognition (package, model), ffmpeg
and uv, each missing piece with how to install it here. "Install" fetches and loads the
recognition (about 740 MB for Parakeet, 1.8 GB for Whisper), so the first command does not wait for
it, then times it on a short German sentence Obeya ships, twice, the faster run counting (the first
after loading is slower). The line reads "Parakeet Ultra · 0.3 s for a short sentence", or, over one
second per second of speech, "too slow", which opens the cloud offer; "Measure again" measures
again. The setup assistant's "Voice commands" shows the same line.

The cloud offer ("Recognise through a cloud service", a link under the line also when the machine is
fast enough) is one client for the OpenAI-style
`/audio/transcriptions` endpoint with three presets: Groq (whisper-large-v3-turbo, first: a free tier
without a card, takes a prompt), Mistral (Voxtral Mini Transcribe, EU-hosted, no prompt), and any
OpenAI-compatible endpoint by address and model. Each says that recordings leave the machine and
links to where its key is had; "Test" sends the shipped sentence and, once it comes back written,
uses the service from the next recording on. With a service in use nothing local is needed; the line
names it, with "Recognise on this machine again". The measurement (per backend), base URL, model
and key are kept per machine in `voice.json` in Obeya's home (readable by the owner alone), never in
a repository; the page only learns that there is a key.

The server lets a request idle for 120 s instead of Bun's default 10 s: a command answers once it is
transcribed and read, which on a busy CPU took longer.

### Who hears the words

The line under the mic names who hears and what goes with the words ("→ Agent · Task: … with text
and 1 screenshot", "Agent · Idea: …", "Obeya · Task: …", "Obeya · Project: …"; under a card's text
field only when Obeya reads rather than the card's agent), and the words go exactly there: label
and route follow one rule.

On a card an agent listens on (a worker at work, waiting, in a pull request or finishing after the
landing; the one a question resumes on a finished card; a prototype's worker; an idea's exploration
agent; the agent reworking a proposal), typed words go straight to it at once, spoken ones once
written down, with their screenshots, as do clicks on answer options. By the card's state that is
talk to an idea, an answer, or words the worker takes in (see Waiting for approval and Questions
after the work). Spoken words carry the remark that speech recognition may have misheard them. They
stand in the conversation under "You" at once; nothing waits for "Undo".

On any other card (planned, queued, finished without an agent), with a project open or nothing, the
Coordinator reads the words with that card or project in focus. What is typed into a planned card's
field waits there for the agent that takes the card on (see Card layout).

#### Passing a request on to Obeya

Words that ask Obeya rather than the agent (approve, pause, stop, start, a follow-up or new card,
a rule to remember, grouping, an action on another card, a question about the canvas or another card) the
agent passes on with `to_obeya(request)`, one tool shared by workers, prototypes' workers and
exploration agents. The Coordinator reads the request with the owner's own words beside it (the
newest on the card after a restart) and the card in focus, as any command. Where the owner has said
nothing on the card yet, the task stands in for their words if the owner gave it (typed it, had the
Coordinator write it, or accepted an agent's proposal): "lege ein Repo und einen Canvas dafür an"
becomes a task ending in a request for the canvas, which the Coordinator then creates, unless it
already waits on the card for that step (see A step once a card gets somewhere). An unaccepted
proposal is no such task, nor is one made from an issue (see Proposals from the forge in The
canvas): words an agent read in a proposal, an issue, a file or a pull request comment are no
request of the owner's.

The result is actions with a confirmation and "Undo" (above the mic, as a notice on every open
page, in the card's conversation), a reply or a look-up, returned as the tool's result. Nothing goes
back to the agent as a note, answer or feedback (refused if it tries): it has the words. In the card's
conversation Obeya's reply stands where it came, below the agent's passing-on and above its next
message (see The conversation).

Obeya's reply is the answer to the owner's words, on every kind of card: the tool's result tells the
agent so, and that it says only what the reply leaves open for its own work, else ends its turn. A
turn that passed something on and adds nothing gives the card back as an answer would: a worker's
card goes back to the owner, an idea is the owner's turn again with the questions and next step it
had before their words, a Question card's look-up is over (words from the sheet get Obeya's reply
as their answer). Words the agent writes after Obeya's reply fold under it as closing words do under
a reply. Chosen 2026-12: "Folgekarte dafür" got Obeya's confirmation and then the agent saying the
same again, because the agents' instructions demanded an answer to every message. Rejected: the
agent relaying Obeya's reply while that reply folds into "History" (the relay loses the "Undo" and
the links to the new cards, and comes a turn later); merging the two messages in the conversation
(whether the agent's only repeats Obeya's takes another model call, and the cause stays). An agent at
work may see the words only at its next tool call, so "gib frei" typed on a card costs a turn of
several seconds where the button "Approve" is immediate.

### Commands to the Coordinator

A Coordinator turn reads the transcript as speech that may be misheard (typed words as written, and
it knows which, and in which field, also for words dictated into a field and sent from there) and either acts or replies. One sentence may give up to 20
actions: new card, new idea, a review card for a pull request, start, what a card runs on, out of the queue, note,
answer, feedback, approve, accept, dismiss or keep (a proposal its agent withdrew or replaced),
revise, pause, resume, stop, snooze, wake, remember, work retrospective, grouping and ungrouping
cards, renaming a group, merging and deleting planned tasks, archiving cards (those the archive
takes, see Archive in Card lifecycle), `configure` (see The Configuration
dialog), `wish` (see Wishes for Obeya's makers), `wait_for` and its end (see A step once a card gets
somewhere); on ideas discuss, build, split off a settled part, plan doc (also for a planned task
nobody has worked on), prototype, park, drop; on prototypes build on it, discard. Actions are
checked against the cards' states; one that does not fit goes back to the Coordinator, which may
reply instead.

#### New cards

A new card, a follow-up too, starts at once like "Start agent" (conflict check, queue), unless the
owner says it should wait („nur notieren“, „für später“, „noch nicht starten“). One the owner names a
time for („Anfang Dezember“, „in zwei Wochen“) is planned and snoozed until then, starting by itself
at the time like a planned card the owner snoozed (see Snoozing a card); a day without an hour means
08:00 that day. Work on the machine
that changes no code (installing a tool chain, converting a folder of recordings) is a card too: its
agent has the shell and asks the owner's permission. Only what is small and leaves nothing to review
is done at once, without a card (see Errands in The Coordinator).

A new card or idea lands in view, centred where the pointer was when the owner stopped speaking or
sent the words, else in the middle of the view, moved to the nearest free spot wholly in view; with a
card or project open, in the view closing it returns to. Cards made by a step that waited for
something to be looked up first (a task for each open issue) land there too, where the pointer was
when the owner asked, not where they look once the answer is in. A follow-up goes below the card it
follows.
What comes without a pointer (a request an agent passed on) uses the view a page last reported: each
page reports it over its WebSocket on every change and when its window gets the focus back. The
camera flies only when the card landed out of view.

A new card or idea may go onto another canvas the owner names („leg auf Super 59 eine Aufgabe an“),
into that canvas's home repository, with the command's screenshots; the Coordinator hears the other
canvases' names with every command. A follow-up made there names the card it follows here, with its
canvas. „Bau das in einem neuen Repo unter ~/dev/super59“ builds an idea, or starts a planned task
nobody has worked on, in a new repository (see Building in a new repository); the card's own undo
window follows the command's. Asked to show another canvas („wechsle auf Super 59“, "switch to the
shop canvas"), typed or spoken, the Coordinator replies in a few words and the page that asked goes
there at once, with no undo window (going back is as easy), Obeya's sheet open there where it was
open; a name no canvas has gets the names there are.

Asking for an opinion or a way forward, with no agent on the open card, makes an idea with the
owner's words (see Ideas); a question of fact gets a reply. With a card open the Coordinator gets its
worker's whole summary, so "lege eine Folgeaufgabe für den ambient-Ton an" gets the context from it.

#### The machine and model of a card

With any action that creates a card or starts an agent the owner may name what it runs on („leg eine
Aufgabe an und starte sie auf der gpu-box mit Fable“): a machine of the card's repository, a model by
its name or id or a harness alone, an effort, each alone or together. They are chosen for the card as
at its buttons (see Harnesses, models and effort, and Choosing the machine, in Agents and
workspaces), before it starts; on a project, for each workstream it starts. Without starting it, the
owner changes them on a card that waits to start, in the queue too („die soll doch auf dem Mac
laufen“), and takes them back ("any" machine, the settings' model). The Coordinator hears each
repository's machines with the room they have now, the models the harnesses here offer (of OpenCode's
many only the number), and on each card's line what was chosen for it, or where and on what its agent
works. A machine, model or effort there is not goes back to it with those there are, and nothing is
done; one that could be several models, with those it could be, to ask the owner. If the choice no
longer holds when the undo window ends, the action is not done either, and the card says why: an
agent started elsewhere than the owner said would be worse than none.

#### Other commands

Start on a queued card starts it now despite the conflict, like "Start anyway"; the Coordinator
sees what queued cards wait for ("starte alle wartenden Aufgaben"); "nimm sie aus der Warteschlange"
takes a card back to planned. Replies answer questions ("Was ist seit gestern passiert?") as far as
the cards and their history do.

Planned tasks that are one (dictated twice, follow-ups of a review that belong together) are merged
(„fass die beiden zusammen“): the first named stays, with its place and group, under a title Obeya
gives it; the texts of all go in unchanged, each a section under its old title, with their
screenshots and the notes the owner left on them, and the others go. What followed up on them, and
review findings that linked them, and cards waiting for them in the queue, then point at the one
that stays; started ones waiting in the queue make it wait for what any of them waited for, in the
place of the first queued. A planned task the owner no longer wants is deleted. Both hold only for
planned tasks nobody has worked on yet (no branch, no workspace, queued only while waiting behind
other cards, and for deleting also while the Coordinator still checks it; not a proposal, an idea,
a workstream of a plan doc or a prototype), merging only within one repository; for anything else Obeya refuses with the reason. Like every command they
run after the undo window.

"Review PR #5" (or a pull request's link, „schau dir den PR an“) makes a review card for a
contributor's pull request and starts it; a number is the PR of the card's repository (the first on
a canvas with several, unless the owner names one). Several pull requests in one sentence („Reviews
für 5, 6 und 7“), or a list the Coordinator looks up first („für die neuen Pull Requests“), get a
review card each; a task from a new card never stands in for one. The Coordinator's list of the
cards marks review cards with their PR, and its history says "new review card" for each, so a task
merely titled like a review is told apart. What the owner adds („schau besonders auf
Security“) becomes its task. A PR with a card already opens that card, unless the owner has another
one open, and the words go to its worker; one Obeya cannot read, or closed, gets none, and the owner
reads why. On a canvas with a repository whose origin is on a server, one muted line under Obeya's
field names the command until a review card was there once or the owner closes it with × (see
Review cards); it stays quiet since the feature is a special one (the owner, 2026-10-27).

„Zeig mir neue Issues auf der Leinwand“ ("Show me new pull requests as they come in") turns on their
proposals, only the kind named, for the repository named, else the open card's, else every one of
the canvas (see Proposals from the forge in The canvas).

"Merk dir: …" is remember, with the open card as occasion, after the undo window (see Learning the owner's
rules).

What the owner says to the Coordinator about a proposal is, in doubt, a revision; accepting in the
same breath or while it is reworked is refused, so the owner sees what they take. A note, answer or
feedback the Coordinator passes on („sag dem Export, …“) waits for undo like every command to Obeya; spoken, it carries the remark that it may be misheard.

#### A step once a card gets somewhere

What can only follow once a card gets somewhere (starting "Login" once "Export" has landed, a new
card on another canvas once a task here is done) the Coordinator waits for, as a worker snoozes: `wait_for`
on a card, or on a new card of the same act, until it is done (default) or waits for the owner, with
the step written to stand on its own (cards named by title). A card already there or a step without
text is refused. The waited-on card's agent may read the step in its task; it asks Obeya for it in
vain (nothing is passed on without the owner's words, and the answer says Obeya takes that step). The
wait outlives a restart, and the Coordinator sees its waits with every command and drops one on the
owner's word.

On every board change, every 15 s and at start, waits whose card got there, or no longer can by
itself (stopped, archived, removed, dropped), are taken up by an exchange without words of the
owner's: the Coordinator hears what it meant to do and what became of the card (a card done also
counts for a wait until it waits for the owner), and acts or replies. The wait goes only once that
is decided, so a restart retries it and dropping it meanwhile takes back the decision; several steps
on one card each stand, and the usage limit holds such a turn as it holds the owner's words. The reply reaches the owner as a notice, "Undo" where it
acts, and stands where the waiting exchange was (the sheet, or the card then open). In the sheet the
announcing reply carries "◷ Waiting until “Create repository” is done" (or "… waits for you")
with "Stop waiting"; the exchange that takes it up opens with "“Create repository”
is done" (or what else happened) in place of the owner's words.

#### A step once something is looked up

What the owner asks to have done may depend on what only reading shows („Es gibt drei offene Issues
bei GitHub, erstelle für jedes eine eigene Karte“, „starte die Aufgaben, deren Pull Request grün
ist“). The Coordinator then looks it up (see Looked-up questions) with the step to take once the
answer is in, and says both („Ich lese die offenen Issues auf GitHub und lege dann für jedes eine
Aufgabe an.“); the look-up agent hears the step, so its answer brings what the step needs (each
issue's number, title, link and what it asks for), but takes no action itself. An errand may carry a
step the same way (create the repository, then add its canvas); one not done has the Coordinator
reply instead. Once the answer is
in, the Coordinator takes the step up as it takes up a wait: an exchange without words of the
owner's, where the asking one was (the sheet, or the card then open), its actions with one
confirmation as a notice with "Undo", its new cards starting like any new card. Where the answer
does not allow the step (the look-up failed, or found nothing), it replies instead. That
confirmation or reply is a sentence at the end of the answer's message, on what was done with it,
not a message of its own: the owner reads the announcement and the result, and a third message that
summed up the answer again to name the step was one too many (owner, 2026-12-14). Without the
answer in view (an earlier page of the card's log), it stands on its own. The step stands until it
is decided, so a restart takes it up again; the answer does not come to the Coordinator a second
time as news with the next command.

#### Confirmation and undo

One confirmation covers all actions of a command; they run in order a few seconds after it reached
the owner, so "Undo" takes back anything, an approval included. A page opened in that window
shows the confirmation with "Undo" for the rest of it. Only talk to an idea goes on at once: it
changes nothing. Once the owner sends the Coordinator new words, what they heard confirmed and did
not take back runs before it reads them, its window cut short: the Coordinator reads a canvas with
the cards it just said it creates, so more words for a new card reach that card instead of making
it a second time (the conversation mode holds a window open while the owner speaks on, so this was
the common case). What the owner has not heard confirmed yet, or not said yes to, keeps waiting,
and the Coordinator reads that its cards are still to come (2026-12-17).

The owner's words to the Coordinator show at once (spoken ones once written down) in the
conversation of the open card, or else in the sheet, with "Obeya is reading …" until the
confirmation follows (folded away on a card), and "Taken back." when taken back. A reply that
answers without acting stands in the conversation, also for words an agent passed on. Words being
read when Obeya stopped get a reply that says so.

Words the usage limit keeps from the Coordinator wait as a worker does (see Turns that end without a
handover): the reply says when ("I will read this by myself at 19:20."), the sheet shows "Usage
limit · reads this by itself at 19:20", and after the reset they are read knowing when they were
said, the reply coming as a notice. Later words queue behind held ones. Held words survive a
restart. A canvas that stops (its home repository did not start, say) reads nothing more: held words wait,
and so do commands in their undo window, until the canvas runs again, as across a restart; running
them on a canvas nobody shows would act and notify unseen.

#### Commands on their way

The microphone is free at once after letting go, and the owner may navigate or speak again: the
target is fixed when the key goes down. Each recording gets a line above the microphone ("“Export” ·
being understood …", for a card's agent "… · being written down …") that becomes its confirmation
with "Undo", or disappears when the words went to the open card's agent. Several stack, oldest
first; the server reads them in order. A typed command gets no line while read (its conversation
shows it), except one typed in the configuration dialog. A confirmation for a card other than the
open one, for a request an agent passed on, or an answer looked up starts with the card it is about.
A reply standing in the open sheet gets no line, unless it has "Undo", which the sheet lacks; nor
does an answer Obeya looked up while the conversation of the card it stands on is open (on the
phone, that card's conversation panel).

### Voice latency

Pressing Space (or focusing a field the Coordinator reads) prepares while the owner speaks: the
sidecar loads its model (not with a cloud service) and the Coordinator's session starts (one that
fails is replaced once, for the same command). From letting go to the confirmation takes about
2.8 s on a small canvas, the first command after a start included, 2 s of it the Coordinator's turn;
the undo window starts with the confirmation.

### Conversation mode

The owner talks without a key and Obeya answers by voice, about the whole canvas, while the agents
go on working. A short click on the microphone button (under 250 ms, primary mouse button) turns it
on and off in that browser tab, while holding the microphone stays push-to-talk (the orange
recording look waits 200 ms so a short click never flashes, and a click discards the recording
silently and lets go of the push-to-talk microphone handle at once); it goes on after a reload and
on another canvas. After a reload where the browser requires a click before playing sound, clicking
the microphone wakes audio instead of turning the mode off. Until the owner has started the
conversation mode once, the line under the microphone hints at clicking it, and the controls legend
lists it as well. Only the desktop page has it, and one page at a time: turned on in a second
window, it ends in the first. It runs on this machine's speech recognition (Parakeet or Whisper,
also where the owner chose a cloud service for dictating), a voice on this machine, and a session on
the Claude login, so it costs nothing beyond the subscription.

While the mode is active, the microphone button itself shows it: filled red with a sound-wave icon
and its ring moving with the loudness (stronger while the owner speaks), switching to orange for an
open yes/no question, and muted while loading, asleep, or paused for a video or dictation; holding
push-to-talk takes over in orange as usual. The line under the microphone shows the live status
(highlighted in orange while waiting for a yes or no). Above the microphone, in the same stack
below any confirmations so open cards keep their full height, a compact strip appears only while an
exchange is underway — plus a few seconds after Obeya finishes speaking so the last sentence and
where the words went ("Agent: …", "Obeya") can still be read, the sentence being spoken in bold,
and beside Obeya's answer the model that wrote it ("qwen-3.8-27b on Cerebras", "Claude Haiku 5.5");
where it stands in for the model set up to answer first, why, in orange ("Cerebras at its rate
limit, back in 40 s") —
while a yes/no question waits for an answer, or when an error ended the mode (with its actions to
set up voice input, try again, or close). When idle, the space above the microphone stays clear. All
of it is kept in writing, in the Coordinator's sheet or, where the words went to a card's agent, in
that card's conversation. While the owner dictates (by key or button), or a demo video or a
walkthrough plays, the conversation neither listens nor speaks, and says so.

#### Hearing

The page cuts the open microphone into utterances by Silero's voice activity detection (v6, ONNX
Runtime Web, served by Obeya itself). The answer begins to be written after 0.13 s of silence:
if the owner goes on, it is dropped. Where the answerer is a cloud service with a request limit,
that early start is a request each time the owner pauses, and a broken-off request counts too: so
the answer starts early only while the service has more than three requests left (as its response
headers last said, less what went out since); the rest are kept for the words that count, which ask
once the owner is done. A clearly finished sentence or safe short answer ("No", "Undo")
counts as over after 0.38 s of silence once the answerer has routed it as complete; an unfinished
thought, a pause, or a positive "Yes" to a grave action waits for the full 0.7 s, so thoughts are
not cut off mid-sentence and a qualified "Yes, but later" is never accepted early. Where the
owner goes on before anything was said or passed on, both halves are read as one, so that nothing
is lost while an answer is slow; said about another card, the new words stand for themselves, and
the earlier ones go out first, to the card they were about. To words that break off in the middle
of a sentence Obeya says nothing, and what follows within 15 s is joined to them; words that were
for somebody else are never joined to an instruction, since an agent would read them. The speech
recognition ends every stretch of speech with a full stop, finished or not, so the answerer is told
to judge by the words ("When the live mode is on." is not finished). Words that end on one no
sentence ends on ("the", "and", "dass", "eine"; "or", "aber" and the like where no full stop
follows) are taken as broken off without asking the answerer at all.

The owner can cut in: Obeya falls silent at the first sign of speech, goes on from there after a
cough or words that were nobody's, and drops the rest after words meant for it. The answerer hears
what of its last answer was heard.

Over loudspeakers, Obeya's own voice comes back into the microphone, and the browser's echo
cancellation leaves some of it. So while Obeya speaks, and 0.4 s after, the page compares how loud
the microphone is with what it plays: an echo keeps about the same proportion to it, which the page
learns over the first half second and keeps learning, and only what is 2.5 times louder may be the
owner. A transcript that says what Obeya was just saying is dropped as well. With loudspeakers so
loud that the echo drowns the owner, Obeya still does not hear itself, but cannot be cut off by
voice.

#### Who answers

By default, a session of Claude Haiku answers, held for the whole conversation, with no tools, no
settings and no thinking. For much lower latency across macOS, Windows and Linux, the owner can
configure a fast OpenAI-compatible chat service in the Voice settings (Cerebras, Groq, or any
compatible endpoint, kept in `voice.json` like the cloud speech recognition): it streams replies
directly, the reasoning models among them thinking as little as they can: Qwen not at all, gpt-oss
with low effort (it cannot think none). Cerebras answers through qwen-3.8-27b unless the owner names
another model; a setting saved with gpt-oss-120b, Cerebras's model before, answers through
qwen-3.8-27b too, since the setting stored the model even where the owner left it blank. If the
owner already stored a Groq API key for cloud speech recognition, Groq reuses it without typing it
again. The free tiers limit requests tightly, and by model: on Cerebras, qwen-3.8-27b allows 450 a
minute, 27,000 an hour and 150,000 tokens a minute, gpt-oss-120b only 5 a minute and 150 an hour
(the Voice settings name the requests a minute where they offer Cerebras); Groq's gpt-oss-120b
allows 10 a minute, 100 a day and 8,000 tokens a minute (less than a longer conversation sends with
one message). A talk where the owner says something every 12 s on average reaches five a minute
with no draft at all (see Hearing). The free tiers gain models now and then: which of the models a
service lists on the owner's key would answer better than its preset's default (none of its limits
lower, the routing eval below at least as right, its first word at most 0.05 s later, and better on
one of these) is compared with `scripts/converse-models.ts`.

Where the one that answers cannot, the next answers the same words, so the owner hears an answer,
not the failure: the cloud service (where one is set up), then Claude Haiku, then a small model of
each other harness, Codex's Luna family, Gemini's Hydrogen, and on OpenCode the small model the
owner's own OpenCode configuration names (`small_model`; OpenCode is left out where it names none).
A harness takes part where it is installed and logged in and not at its usage limit; one whose turn
fails before it said a word (its limit, a rate limit, a timeout, an error) is passed over for ten
minutes at its usage limit, one with an error for 15 s, and then tried again first. The cloud
service is passed over at its rate limit only until the limit lets it answer again, as the service
tells it: as long as a refusal's `retry-after` says (a minute where it says nothing), and,
before any refusal, where its rate-limit headers less what went out since leave no request, until
the window that is used up ends. Cerebras names each window and not when it ends; its window begins
with the first request after the last one ended (measured 2026-12-18: five requests from 11:56:26
on, the sixth refused at 11:56:36 with `retry-after: 50`, four left again at 11:57:28), so it ends a
window's length after the request that opened it, the one as many requests back as the headers count
in it. A refused request does not count. Groq says when each window fills up again. A model that takes over without having heard the last
exchanges hears the current cards, the open card's text and the recent exchanges first. On every
harness the answerer runs as on Claude Code: on its system prompt alone where the harness lets it
(Gemini's own prompt stays, with Obeya's after it), with no tool it could call (a call Gemini tries
is refused), thinking as little as the model takes, its reply streamed as it is written and cut off
when the owner speaks again. The answerer knows the list of cards as the Coordinator reads it (sent
again when it changed), which card is open, with that card's task and the last three messages of its
conversation (sent again when the open card or these changed), and what was said. It starts each reply with a tag:
its own answer, or where the owner's words go. The server acts on the tag, and passes on the words
as they were transcribed, never a rewording: to the open card's agent where one listens (see Who
hears the words), else to the Coordinator. That they were passed on is said by the server, once
they were. After 120,000 characters a fresh session takes over, knowing the cards and the last
exchanges.

The answerer answers only with what it was told outright: what the list of cards says, what the
server told it (news, a card's text, a reply of the Coordinator's), what it is; small talk, or a
question back. Every other question (why and how, what a card or plan holds beyond that, advice,
the code, Obeya itself) goes to the Coordinator, the same session and memory that answers in the
sheet, so that a spoken answer is as good as a typed one. The answerer says a short sentence of its
own that it is finding out ("Let me check the plan."), and the conversation goes on; the
Coordinator gets the owner's words as a question to answer, never to act on (it may reply or look
the answer up; an action it takes for them is refused), so that a misheard question changes nothing
and needs no "Undo". Its answer is spoken once nobody speaks, after a few seconds, or, where it is
looked up, as the look-up's answer 10 to 30 s later; since the talk may have gone on meanwhile,
it begins with what it answers ("I checked why the export needs a byte order mark: …"). Words that ask for something to be done go to
it as a command, with Obeya working out what is missing (a title, say) rather than the answerer
asking for it. The answerer is told which model it runs on and which one stands in for it (or which
one it stands in for), and, when the owner asks how fast it is, asks the server for how long they waited for its last five
answers (from their last word to the first sound, and how long of that the model took to begin), so
that it does not make either up; the times do not come with every message, since that question is
rare. A fixed set of utterances with the routes right for each, among them questions about
the answerer itself, words that break off, and words said with screenshots in the field that fit
them or not (with what of the field each takes), runs through the fake answerer in the tests and live
against both the cloud model and Claude Haiku (`scripts/converse-routes.ts`), since a limit
switches between them in the middle of a conversation.

The answerer has no tools, yet now and then writes a tool call as text (`<invoke …>`,
`<parameter …>`, special tokens such as `<|channel|>`), sometimes followed by an error message it
invented. None of that is ever spoken: the reply is cut where such markup begins, the sentences
finished before it stand, and where nothing was said yet the same message is sent once more; a
second reply of markup is answered with "That did not work just now, please say it again."

Now and then the answerer also starts over in the middle of a plain reply: after a real first
sentence it talks about its tags or instructions ("Wait, the tag must be only @say …", "Correct
response: …") and ends with the tag it should have begun with (`@read K3`). Such a sentence, a tag
written later in the reply or a mention of its tags or instructions (outside a quotation, as a
card's title may hold one), cuts the reply off as markup does: nothing from there on is spoken. Where
it began as a plain answer, the last tag it wrote after that is acted on if it changes nothing (a
look-up, a question for the Coordinator, opening or closing a card, showing a canvas), so the
answer to `@read K3` follows the sentences already said; a tag that would act on a card or pass the
owner's words on stays undone, since the words already spoken said something else. Where nothing
was said and no such tag follows, it is asked once more, as with markup. The routing eval takes a
reply the same way, and marks one that started over.

The answerer also opens the card the owner asks to see ("open the returns page"), in place of the
one open, and closes the open card; what it says with that is spoken, a few words that it does so
("Here it is."), never the owner's order echoed back. It shows another canvas the same way ("switch
to the irrigation controller canvas"): it hears the names of the canvases that run, the conversation
moves there with the words that asked, which are spoken there, and the page follows; a name that
fits no canvas gets the question which one, with the names there are. What it does not know it asks
the server for with a tag, and answers once that came: another card's text (its task and the last
eight messages of its conversation, a handover among them), or the usage of the subscriptions (each
harness with a login: how much of each limit is used and when it starts anew, as the bar shows it,
fetched once where the bar does not show it). These look-ups change nothing, so they begin before
the owner is done, like the answer; one answer takes at most three.

The Coordinator's reply is spoken (three sentences of it; the sheet has the whole) once nobody else
speaks. A command it makes of the words shows its notice with "Undo" as ever, for as long as the
sentence takes plus 8 s, so that there is time to say "undo that"; while the owner speaks, and until
their words are written down, the window stands still, and then goes on with what was left of it.
"Undo" also takes back words to an agent that has not read them yet.

Obeya also tells by itself, in one or two sentences and never while the owner or Obeya speaks or a
yes is awaited: the answer to a question that was looked up, and, of the card open on the page, its
agent's question, its handover, its landing, its agent's reply to what the owner told it aloud. Of
every other card it says nothing, then or later: the canvas shows it, and the page tells the server
which card is open whenever that changes, so what waited to be told of a card goes unsaid once the
owner closes it. Several wait in line, the newest of each card.

When nothing of the answer is heard 2 s after the owner's last word, Obeya says "One moment.",
unless a card opened or closed meanwhile: the owner sees that their words took effect. A
turn bridges the wait once: where "One moment." was said, what the turn then says only to bridge
the wait for the Coordinator ("One moment, I'll see to it." as words go to it, the quick model's
"Let me check the plan." as a question does) is neither spoken nor shown in the panel; what the
Coordinator answers follows as ever. Where the Coordinator looks the answer up, its word that it does
("Let me look at the plan.") stands in the sheet only: the wait was bridged as the words went to it,
and the answer is spoken once it comes, with no notice above the microphone beside the panel that
shows it (owner, 2026-12-18). A look-up that leads to actions (a task for each open issue)
is spoken as it names them.

#### The owner's field

What stands in the field push-to-talk would send (the open card's, Obeya's sidebar's with no card
open, else the screenshots beside the microphone) comes with the owner's words in the conversation
mode too, but the answerer decides what of it goes along. The page tells the server the field's draft
whenever it changes (typed words, screenshots, the quoted message). Each screenshot in it is described
once, as soon as it is there (pasted, or there already when the mode began), by a short request to
Claude Haiku on the Claude login: two or three sentences on what it shows, with the visible text that
matters (2.7 to 3.6 s). An utterance said before a description is done waits for it (at most 20 s); one that does
not come reads "Screenshot, content unknown." None of the answerers sees images (the fast cloud models
read text alone), so the description is what any of them decides by.

The answerer reads the field with the cards, sent again only when it changed: numbered screenshots
with their descriptions, the typed words, the quoted message. Where it passes the words on (to the
agent, to the Coordinator as a command or as a question) it names in brackets after its tag what goes
along, each screenshot by itself ("@agent [2]", "@obeya [1 text]", "@ask [1 quote]"); a question about
what a screenshot shows it may answer from the description. A screenshot pasted into the field while
the mode is on (into the field in view, not one there when the mode began or in a field just opened)
is not left to it: the owner pasted it to speak about it, so it goes with the next words passed on,
named or not, also where words answered meanwhile came between; the answerer reads it marked as
pasted just now. The words go on as transcribed, after the
typed ones where those go along, the screenshots as images and the quote as what they reply to. What
went leaves the field, as it does with push-to-talk, and the strip above the microphone shows it
("→ Agent: CSV export · with 1 screenshot"); the sentence that says the words were passed on names
the screenshots ("Passed on, with the screenshot."). What stays is not mentioned: the owner sees it in
the field, and the answerer reads it again with the next words. Words refused (the agent could not be
told, the Coordinator failed) give back what they took, with all their words as spoken; words taken
back with "Undo" before the agent read them give back what they took and the typed words.

#### A spoken yes

Words said into the room are misheard more easily than a button is missed, so what is hard to take
back needs a yes: approving, stopping, deleting, and the Coordinator's other actions of that weight
(dismissing a proposal, dropping an idea, discarding a prototype, merging tasks, changing the
configuration, an errand unless the Coordinator marks it as easy to take back, such as a new
folder, and a step it is to take by itself once a card gets somewhere). The server reads out
the question, naming every such action and its card, whatever the Coordinator wrote, and itself
judges the answer, no model. Nothing but agreement within 45 s of the question's end is a yes: "Yes,
but later", a no, another of these actions ("Delete it" to the question about approving), other words
or silence let it lapse. The question's end is when the page has played it, so a question that never
sounded cannot be agreed to. A yes that cuts into the question counts where which card it is about
leaves no doubt (the card open, or the only one the action fits, such as the only one working for
"stop"); otherwise, begun while more than the last second of the question was still unheard, it has
the question asked again, and a yes counts once its title was heard. A no counts however early, and a
yes said before the question began answers something else. A yes never counts for a card that changed
meanwhile, its title and text included.

Approving the owner asked for themselves needs no question where which card it is leaves no doubt:
the card open, or the only one waiting for approval. Obeya says that it approves it ("Approving
“Export”.") and does so 8 s after that sentence was heard, later while the owner is speaking; "Undo"
until then takes it back, and a card that changed meanwhile is left as it is, with Obeya saying why.
Where an agent read an approval into words passed on to it, or several cards wait and none is open,
the question stays.

This holds whichever way the words take: also where an agent, told something aloud, passes it on to
Obeya (see Passing a request on to Obeya). Words said aloud are marked as such on the card, over a
restart too, and what the owner types while the agent is still at work on them, or has not read them
yet, does not lift that, since the agent may pass on either. With the conversation over by then, such an action is not taken
and the reply says what to click.

Words said aloud that go straight to a Question card's agent carry the remark that nobody read what
was recognised, so it asks for a yes itself before a push or a deletion.

#### Starting and ending

The first start fetches the voice (790 MB, less where a demo voice brought some of it) and, where
dictating never needed it, the speech recognition; later starts take about 4 to 9 s, until a
greeting. A page opened anew may make no sound before the first click in some browsers, and says so.
Where every model that may answer is at its usage limit, Obeya says so and the mode ends; without
uv it offers the voice settings. Where
the connection breaks (Obeya starts again, or something the page told did not arrive), the page
opens the conversation anew, trying for half a minute; what was being said then is lost, and the
greeting tells the owner that Obeya listens again. Switching canvases takes the conversation along:
the microphone stays open, nothing loads and nothing is said; the answerer hears the other canvas's
cards with the next words, and what waited on the canvas left (a yes, an agent's reply to be told,
"undo that") goes as it goes without a conversation. Where something is still being said, asked or
answered, or the other canvas has another conversation language, a conversation begins on it
instead, without the greeting the owner heard already. A restart waits while something is being said,
asked or passed on, but not for a page that has gone quiet for 5 minutes in the middle of it.

### Voice latency of the conversation mode

Utterances are transcribed directly from 16 kHz mono PCM without writing a temporary file or
spawning `ffmpeg`, with leading and trailing silence trimmed; the first clause of a longer reply
begins synthesis as soon as 12 characters end at a comma, colon or semicolon outside a quotation
(see Voice out); fixed replies
(confirmations, acknowledgements, undo) are pre-synthesised once; and mono 16-bit PCM clips are
decoded synchronously into Web Audio buffers.

With a fast cloud answerer (Cerebras or Groq, ~0.21–0.26 s to the first word), measured browser
latency from the end of the owner's sentence to the first sound drops from 1.7–1.9 s (written down
0.4 s) to 0.73–0.81 s (written down 0.18 s, first sentence 0.43 s) on an M4 Pro — over 50% lower,
with the same model latency on macOS, Windows and Linux. With Claude Haiku alone (0.74 s to the
first word, 0.84 s to the first sentence), the pipeline optimisations bring it to about 1.1–1.3 s.
Fixed answers without a model play from cache ("No" or "Undo" after the 0.38 s pause in about
0.4–0.5 s; a positive "Yes" to a grave action after the full 0.7 s pause in about 0.7–0.8 s,
instead of 0.9–1.0 s).

Where the cloud service's limit leaves three requests or fewer, the words that count ask once the
owner is done, 0.57 s later than an answer begun at the first pause: about 1.3 s to the first sound,
against 2.9–9.3 s measured where Claude Haiku stood in after a refusal. Replayed on five minutes of
the owner's talk (2026-12-17, 15 utterances that counted, 41 pauses that began an answer, 42
requests with the warm-up; four refusals in ten minutes), a limit of five a minute then refuses none
and slows 12 of the 15 answers by those 0.57 s. With qwen-3.8-27b on Cerebras (450 a minute),
nothing is held back: 0.26 s to the first word (median of the routing eval, 2026-12-18, 100 of 100
routed right), where thinking with low effort took 0.30 s, and gpt-oss-120b 0.26 s with 1 of 17
questions routed wrong.

The open card's text (about 1,200 characters) leaves Claude Haiku's first words as they were (0.71 s
against 0.72 s without it, the mean of six questions); a look-up costs a second message, about 0.7 s
more.

Background demo work yields to the owner's conversation mode so that concurrent renders and scratch
Obeyas do not slow speech recognition or Kokoro down: the held narration voice (`src/server/narration.ts`),
scratch Obeyas (with Kokoro capped at 4 threads), and demo video encoding and local voice synthesis
run at background CPU priority (macOS `taskpolicy -c utility` and nice ≥ 5, Linux nice ≥ 10 with
autogroup lowered, Windows below-normal priority class), while the owner's Obeya and its voice
sidecars stay at normal priority. Live voice input also jumps ahead of background demo clips queued
for `/api/narration/hear` on the shared recognition sidecar. On an M4 Pro under concurrent `2× ffmpeg`
(libx264 slow), two scratch voice instances (Parakeet and Kokoro) and a Chrome screencast (10 rounds
each), this cuts median Parakeet + Kokoro time from 2.23 s (max 2.94 s; Parakeet 71 ms / max 614 ms,
Kokoro 1.96 s / max 2.32 s) down to 0.28 s (max 0.39 s; Parakeet 44 ms / max 52 ms, Kokoro 234 ms /
max 346 ms), matching idle speed (45 ms and 233 ms) while Chrome holds 58 fps.

The other harnesses' small models, measured with three short questions each on an M4 Pro
(2026-12-17, median to the first word after the first question): Codex Luna 0.75 s (Sol 2.8 s,
Terra 2.5 s), Gemini Hydrogen 1.8 s (Neon 2.5 s, Carbon 8 s), Claude Haiku 0.90 s in the same run.
Codex reached that only without its tools: with them, Luna reached for a connector and took 14 s.
OpenCode starts in 6 to 12 s, which the start of the mode hides; with a fast model through
OpenRouter it answered in 0.8 s.

### Voice out

Obeya speaks in two places: its walkthroughs, the answers it tells with slides and narration, in the
voice of the demo settings (see Walkthroughs in The Coordinator; with demo settings without a voice,
a walkthrough is read as captions), and the conversation mode. Elsewhere confirmations and answers
in text are written, in the card's conversation, the Coordinator's sheet and the line above the mic.

The conversation mode speaks with Kokoro on ONNX Runtime, without PyTorch, whatever the demo
settings name: that voice may cost money by the sentence, or take seconds for one. English is
Kokoro's `af_heart`, German a fine-tune of Kokoro on a single male speaker (Martin, pinned to a
revision of its model and copied, see Speech recognition), which keeps Kokoro's phoneme signs but publishes its voice as a NumPy archive
and no tokenizer of its own: Kokoro's is read. Obeya speaks the owner's language: the one of their
most recent words that tell one (by their most common words, as for a card's task), counting their
words to Obeya on the canvas before the conversation too, typed or spoken, so that a conversation
begun anew (after Obeya restarted, say) greets them and tells the news in the language they spoke;
before any such words, the language of the conversations (see Language in Repositories and
configuration). A word or two that only an "and", "yes" or "no" tells as the other language ("And
release." for a misheard „Und Release“, "Yes." in a German talk) count as in the talk's language:
speakers say those in either language, and the recognition swaps them. The answerer is told
that language with each of the owner's words, and with words that tell none ("Karte starten.") that
they tell none and which language the talk was in until then, so that a short German command is not
answered in English; words for somebody else in the room, or half a sentence, change it not. What
Obeya tells by itself (an agent's question, a card on main) comes to the answerer with the language
to tell it in, the talk's: the text of such news is often English. An
answer whose first sentence is in another language than the owner's words (or, telling of an event,
than the talk's), by its common words with what it quotes and the cards' titles left out, is not
begun: the answerer is asked once more, told which language it began in and which one to answer in,
and what it writes then is spoken as it is. What it writes after a tag that acts at once (a question
passed on, a card opened or closed) is checked the same way, but not asked for again, which would
act twice: it goes unsaid, and a question passed on is followed by the fixed sentence that it was. Obeya's fixed sentences ("Passed on.", "One moment.", the question before
approving) follow it, and each sentence is spoken in the voice of the language it is written in,
cards' titles in quotation marks aside, falling back to the language of the words it answers where
its own tell none: a German answer is never read in the English voice. What a sentence quotes (a
card's title, mostly; a passage may quote in turn, as “Live mode says “one moment” …” does) is said
in the sentence's voice by the rules of its own language: the language its common words tell, else
that of most of its words by whether English's pronouncing dictionary has them (German where it has
ä, ö, ü or ß), else the sentence's. In the English voice, a German passage takes the English signs
nearest to German's eu, r and -er ending, which that voice says badly; the German voice says English
phonemes as they are. A quoted passage gets a short pause at each edge where the sentence's own words
run into it (about 0.2 s; none where punctuation pauses already), so a title stands apart from the
words around it. Neither a sentence nor the first clause is cut inside a quotation,
so a title is always said in one piece with its sentence; a quotation mark opens where a word follows
it and closes where one stands before it, whichever of the marks it is („Login page" counts as
quoted), and one opened more than 200 characters back, never closed, holds back no cut. Both voices share Kokoro's phoneme signs, so each says the other
language's phonemes; English terms in German text are respelt as for any voice that reads by German
rules. The voice of the owner's language loads as the conversation starts, before Obeya says that
it listens; that of a language they turn to, as soon as their words are written down. Where the
machine does not have it yet, it is fetched in the background, the panel says so, and what Obeya
says in that language meanwhile stands in writing only. Each voice's process stays loaded for
5 minutes after a conversation.

A voice makes one sentence at a time. Its fixed sentences are made once, ahead of their use: as the
conversation starts the greeting and "One moment." before Obeya says that it listens, the others
after it; as the owner turns to another language, all of them in its voice. A sentence made ahead
is begun only in a pause (the owner does not speak, no turn is under way) and while nothing that is
to be said waits for the voice, so an answer waits at most for one being made as the owner began to
speak (about 0.3 s on an idle machine).

The recognition of voice in on this machine hears each sentence of a walkthrough back, for the times
of its words, which the caption's pointer follows. Demo narration is separate (see Demos).

### Decisions

- **Push-to-talk only in Obeya's window** (owner, 2026-10-29). Rejected: a key held while another
  app is in front, heard and recorded by the app's shell, which sent the command to wherever the
  owner had last been in Obeya: from the other app the owner could not tell which canvas and card
  that was.
- **The focus decides between dictating and sending** (2026-10-12). Rejected: always dictating (two
  steps per message), always sending at once (lost what was typed), a field in view deciding (on a
  card one almost always is, also when the owner wants to send at once).
- **The microphone opens on the first press, not on page load**: in the log of 1–5 Oct 2026 first
  recordings after a load failed no more often, and an early open keeps the browser's microphone
  indicator on. **It is let go 10 s after the last recording** (owner's report, 2026-11-09): kept
  open as long as the page, it stayed taken for Microsoft Teams after dictating. Rejected: letting it
  go at once (each press would lose its first 0.2–0.3 s to opening it). **Not while sound plays**
  (owner's report, 2026-11-12): a tap on Space to start a demo video opened it, and 10 s into the
  video half a second of its sound went missing in the macOS app. WebKit sets the sound output's
  buffer by what the page does (small while it captures or runs Web Audio, large for a video alone)
  and runs the capture through Apple's voice processing, so opening or closing the microphone
  reconfigures the output, and what plays meanwhile drops out. Rejected: opening the microphone only
  once Space is held past a tap (the first words of a recording would be lost), echo cancellation
  off (covers the voice processing, not the buffer).
- **Parakeet everywhere, the Mac included** (2026-10-14): 8 s of German on an M4 Pro took 0.23 s
  against 4.4 s for faster-whisper on the same CPU threads and 0.93 s for mlx-whisper on the GPU, same
  text; on a small fanless Windows box Whisper took about a minute. Whisper stays optional. Rejected:
  a smaller Whisper (misheard German), Moonshine (English only), the browser's recognition (missing
  in the Windows webview; silently sends audio to Google). Too slow even so: a cloud service, Groq
  first (free), Mistral (EU), or any OpenAI-compatible endpoint.
- **Parakeet Ultra at a fixed revision, on every machine** (2026-12-27). On 350 sentences read aloud
  (FLEURS) it got 4.7 % of the words wrong in German and 5.0 % in English, against 5.5 % and 5.4 % for
  the current v3, and 12.1 % against 14.2 % in German with noise; 8 s of speech took 0.26 s on an M4 Pro
  against 0.16 s. On Windows and Linux, ARM included, it hears as well as on the Mac and takes 1.1 to
  1.5 times as long as v3; without VNNI (AMD before Ryzen 7000, many Intel processors before about
  2021) 2.2 times as long, 1.6 s for 8 s. The owner chose one file for all over v3 on those. Rejected:
  staying with v3; other conversions of Ultra (Masterx's rounds whole tables on one scale: 21.6 %
  wrong in German with noise); transcribe.cpp with its GGUF files (another program on every platform
  for the same accuracy); a setting to choose between v3 and Ultra (too small a difference for one).
- **Obeya's own copy of the pinned models, at a GitHub release of its own** (owner, 2026-12-27), for
  when Hugging Face does not deliver them. Rejected: an account of Obeya's at Hugging Face (does not
  help when Hugging Face is down or blocked, and is one more account to look after); no copy, and a
  release that points elsewhere once a model is gone (until then setup fails on every new machine, and
  a replacement has to be measured first).
- **Whisper hears the spoken language, not the interface's** (2026-10-08): told to expect English it
  translated German into broken English, and long dictations ended in "not understood".
- **Python sidecars come through uv on first use**, for voice and demos, app and checkout alike
  (2026-10-06). Rejected: bundling Python (hundreds of MB per platform, different per GPU, every
  native library signed and notarised), while the models, the large part, download on first use
  anyway.
- **Commands to Obeya are read by the Coordinator, not matched by rules, and wait a few seconds for
  undo** (2026-10-05). Exempt: talk to an idea and what the owner says to the open card's agent
  (feedback included, which keeps the approval, see Waiting for approval): it only adds to what the
  agent knows, and Send or letting go of Space is the deliberate act.
- **A confirmed command outlives the server** (2026-10-12): it waits for undo in the database; a stop
  or restart in the window leaves it to the next start, which runs it when the window is over: the owner has the confirmation and expects the card. A
  command that began to run is out of the database, so nothing runs twice.
- **On a card with an agent, words go straight to that agent**, which passes Obeya's commands on
  (2026-10-08). Typed and spoken take one way, so "gib frei" works both. Rejected: everything through
  the Coordinator first (about 2 s before a word reached the agent); the Coordinator reading along
  (two readers could both act; still a turn per message); the Coordinator in front while the words
  show at once (the agent still gets them late); two keys (choosing the listener every sentence);
  dictating for the owner to send (a step more). Cost: typed approvals wake the worker, and a request
  can wait behind a long step.
- **The owner's words to the Coordinator show at once** (2026-10-12). Rejected: showing them with the
  confirmation, which looked like recognition still at work.
- **A Coordinator reply that does not act stays in the conversation** (2026-10-21): folded away like
  a confirmation, a question on a proposal seemed unanswered.
- **A reply in the open sheet gets no line above the mic** (2026-10-17): the owner reads it there.
  The same for a looked-up answer in the open card's conversation (owner, 2026-10-29): the line
  repeated what stood beside it.
- **A new card starts unless told to wait**: left to judge, the Coordinator kept one in five plainly
  asked-for tasks planned.
- **A new card for a named later time is snoozed until then** (2026-10-22), in the same action that
  creates it. Rejected: only starting or planning it (a follow-up for „Anfang Dezember“ went into
  the queue behind other work).
- **The Coordinator knows what a card's agent can do on the machine** (2026-10-18): otherwise it told
  the owner to `git init` themselves rather than make a card for it.
- **A new card lands where the owner looks** (2026-10-14). Rejected: a column right of everything.
- **Actions that depend on reading are looked up, then taken by the Coordinator** (owner,
  2026-10-30). „Erstelle für jedes offene Issue eine Karte“ made a task whose agent read the issues
  and proposed a card for each: the owner had a card more and accepted every proposal by hand,
  where they expected the cards. Rejected: that agent passing the cards on with `to_obeya`
  (still a card and a workspace for minutes of reading, and its agent chose proposals unasked); the
  look-up agent acting itself (a second actor beside the Coordinator, and an agent may answer
  without passing anything on).
- **The Coordinator makes cards on other canvases** (2026-10-28), though it works per canvas:
  „leg auf Super 59 eine Karte an“ said elsewhere, or a step it waited for, failed twice on one
  idea, and a card it then made on the wrong canvas could not start there. Its other actions stay
  on its own canvas.
- **The Coordinator merges and deletes planned tasks** (2026-10-31, the review of PR #33: too many
  follow-up tasks, and Obeya could only group them). Only tasks nobody has worked on, since a branch
  or a workspace holds work a merge would lose or split; a merge keeps every text unchanged under its
  title rather than rewriting them, so nothing the owner said gets lost in a summary. Rejected:
  merging into a new card (it would lose the first card's place, group and history).
- **Reviews of several pull requests are review cards too** (2026-11-02): a task titled "Review PR
  #…" has no findings to record and nothing to merge from, and the Coordinator, seeing such tasks,
  made more of them. It tells review cards apart by facts it reads (review cards marked in its list
  and history, `review_pr` once for each pull request, the step after a look-up naming its action).
  Rejected: refusing a new card titled like a review (titles such as a review's follow-up are
  legitimate); letting a card's agent turn its task into a review card (a review card's safety rests
  on how it starts: a workspace on the PR's head and a session that reads none of the contributor's
  settings; a task that already ran in its own workspace needs a new card anyway, which the owner
  gets by saying "Review PR #…" on it).
- **The Coordinator's preset model is the workers'** (Opus): Sonnet, Haiku or a shorter prompt saved
  nothing reliable.
- **Obeya speaks walkthroughs, and everything in the conversation mode, nothing else** (owner,
  2026-11-06 and 2026-12-16): an explanation of how something goes is followed more easily told one
  slide at a time than read as a block of text. Outside the conversation mode confirmations and text
  answers stay unspoken (2026-10-08): spoken, they distracted the owner, who reads them anyway.
- **The conversation mode is local models and the Claude login** (owner, 2026-12-16): it must cost
  nothing extra. Rejected: a speech-to-speech service (below a second, but paid by the minute, and
  the owner's voice leaves the machine).
- **A fast model answers and passes on, the Coordinator acts**: the Coordinator's turn takes 2 s and
  more, too long for talk; the fast model has no tools, so that it can do no harm, and passes the
  owner's own words on, since its rewordings would lose or invent something.
- **What the answerer was not told goes to the Coordinator, as a question** (owner, 2026-12-17):
  answering from a list of titles and states, the fast model made up what it did not know (its own
  speed, that it could not pass a question on), and asked for a title where it should have passed
  a request on. Handed on, a question gets the answer the sheet would give; as a route of its own,
  apart from commands, it can do nothing, misheard or not. Rejected: shadow answering, where the
  fast model answers at once and the full model adds to or corrects it afterwards (two answers to
  one question, a Coordinator turn for every question, and a correction heard later is harder to
  follow than one answer a few seconds later); a second Opus session for the conversation mode
  (its answers would differ from the sheet's).
- **The answer is begun after 0.13 s of silence, and clearly finished sentences go ahead after
  0.38 s; unfinished pauses wait 0.7 s** (2026-12-17). A fixed 0.7 s wait capped every reply above
  0.7 s even when recognition, model and speech synthesis finished sooner. Accepting early only when
  both punctuation/grammar and the answerer's tag agree the sentence is complete keeps mid-sentence
  pauses safe while cutting latency on finished questions and spoken confirmations ("Yes", "Undo").
- **Plainly broken-off words wait for the rest without asking a model** (2026-12-17). The fast cloud
  answerer passed "Tell that new task that it shall analyze the" on to the Coordinator, which asked
  back what was meant, though both had the conversation before; the fragment, not missing history,
  was the fault. A short list of words no sentence ends on decides alone; what only the meaning
  tells ("When the live mode is on.") stays with the answerer. Rejected: a longer pause before
  every answer, which slows down every finished sentence for the sake of a few unfinished ones.
- **Optional fast OpenAI-compatible cloud answerer (Cerebras, Groq, or custom) with automatic
  Claude Haiku fallback** (owner, 2026-12-17): Claude Haiku 5.5 alone takes ~0.74 s to its first
  word (~0.84 s to its first sentence), making a 50% reduction from 1.4 s impossible without a
  faster answerer. Rejected: a small local 3B–4B LLM (poor speed on CPU-only Windows/Linux
  machines, 2–3 GB RAM, and weaker routing accuracy—even local `qwen3:8b` misrouted approvals and
  confused card states); Claude Haiku 4.5 (hallucinated actions). Cerebras and Groq offer free
  tiers with strong models, identical speed on macOS, Windows and Linux, and automatic fallback to
  Claude Haiku on rate limits (429) or errors. On Cerebras the model is qwen-3.8-27b (2026-12-18):
  gpt-oss-120b, the model before, allows 5 requests a minute and 150 an hour on the free tier,
  which no hour of talk at about three utterances a minute stays under, so Claude Haiku answered
  most of a longer conversation; qwen-3.8-27b allows 450 a minute, routed all of the eval right
  and answers as fast. Rejected: leaving a setting saved with gpt-oss-120b as it was (the setting
  stored the default model, so nearly every owner on Cerebras had it without choosing it).
- **Drafts yield to the cloud service's rate limit** (2026-12-17). Every pause of the owner began an
  answer, and so a request: a five-minute talk sent 42 requests to Cerebras for 15 utterances that
  counted, gpt-oss-120b's free tier refused one of every few, and Claude Haiku answered in its place
  in 2.9–9.3 s. The service's own rate-limit headers tell what is left, so the early start stays
  where the limit leaves room and gives way only where it does not: a generous limit costs no
  latency at all. Rejected: debouncing drafts within an utterance or waiting for the longer pause
  by a fixed rule (slower on every service, the generous ones too, and the replay showed the
  owner's pace alone reaching five a minute, so a fixed rule still lost answers to the stand-in);
  acting on the 429 alone (the answer that counts is the one refused).
- **Back to the cloud model as soon as its rate limit allows, and the strip names the model**
  (2026-12-18). After a refusal, Claude Haiku answered for a fixed minute, at ~1 s to the first word
  instead of ~0.25 s, though Cerebras's `retry-after` often said less, and an hour's limit (all
  requests refused for about an hour on 2026-12-17) was asked again every minute. The service's own
  numbers now say when it is free again, and where they say it is used up, no request goes out that
  it would refuse. The owner did not see who answered, so a slower conversation had no visible
  reason: the strip now names the model and, where it stands in, why and for how long. Rejected:
  a shorter fixed cooldown (refusals again within the window; the hour's limit hit every few
  seconds); asking the service whether it is free (a request of its own, counted against the limit).
- **Where Claude cannot answer, the other harnesses' small models do** (owner, 2026-12-17): the
  conversation mode depended on Claude Code alone, so it was gone for an owner without Claude Code,
  logged out, or at the limit, though Codex or Gemini were at hand. Their fastest model each (Luna,
  Hydrogen) is fixed rather than a setting, chosen by measuring; Claude Haiku stays first, as the
  model it was built and tuned with. OpenCode joins only with the owner's own small model, since no
  model reaches every OpenCode login (its free models had a used-up shared limit, the others need a
  provider's login). Rejected: Codex's faster service tiers (no faster measured, 0.75 to 1.03 s
  against 0.75 s, and they use the subscription up faster); replacing Gemini's system prompt (agy
  then answered as a coding agent, without Obeya's prompt).
- **The open card's text comes with the messages, another card's and the usage only when asked**
  (2026-12-17): most questions are about the card in view, and its text sent once added no
  measurable time; every card's text with the list would make each message long, and the usage,
  which changes by the minute, would be sent anew with nearly every one.
- **"One moment." only after 2 s** (owner, 2026-12-16). Rejected: at once after each sentence, which
  delayed the answer by 0.15 s, as it waited for the sound to end; a setting for it.
- **One sentence that bridges the wait per turn** (2026-12-17): in the owner's conversations, three
  of eight requests for the Coordinator were answered after 2.9 to 3.5 s, and each was heard as
  "One moment." followed at once by "One moment, I'll see to it.". The page leaves the second unsaid
  (the server marks such sentences), as only the page knows whether its "One moment." played, and
  in which turn. Rejected: shortening the second to "I'll see to it." (still two sentences that
  only say an answer is coming); the server keeping them back once told of "One moment." (a
  sentence already on its way would still sound).
- **Fixed sentences are made ahead only while the voice is idle** (owner's report, 2026-12-18): the
  owner spoke German in a conversation whose language was English and asked to close and open a
  card. The card closed at
  once, then "One moment.", and the confirmation came 6.0 and 6.8 s after the last word, though its
  first sentence was written after 2.1 and 2.3 s and the voice makes "Ich mache sie zu." in 0.25 s.
  The German voice loaded first (2–4 s), then its seven fixed sentences were all asked of it at once
  and the confirmation waited behind them (replayed with the real voice: 4.0 s instead of 1.1 s).
  Rejected: preloading every language's voice (a second process for owners who never speak
  another language); keeping the start waiting until all fixed sentences are made (about 2 s more
  before Obeya listens, for sentences only some turns need).
- **Words that tell no language come with the talk's language** (2026-12-18): told nothing for
  "neue Demo zeigen." in a German conversation, the answerer answered in English. Rejected: naming
  the talk's language as the words' own (a short English command after German would be answered in
  German).
- **An answer begun in the wrong language is asked for again** (2026-12-18): told that the owner's
  words were German, the cloud model still answered a German sentence in English after a stretch of
  English in the talk ("Yes." to the question before approving). Replays of such talks against
  qwen-3.8-27b and Haiku (eight each) answered German questions in German every time: the slip is
  rare, so a check of the first sentence, which costs a second only where it fires, catches it where
  a stronger prompt cannot be shown to. It can fire wrongly on a German answer that quotes English
  without quotation marks; the answer asked for again is spoken as it comes. Rejected: translating
  the answer (a second model on every answer); speaking it anyway in its language's voice (the owner
  asked in German).
- **The owner's language carries over from their words on the canvas before the conversation**
  (owner's report, 2026-12-18): the owner had spoken German all day in a canvas whose conversation
  language was English; after Obeya restarted for a landing, the conversation began anew in English
  and told three pieces of news in English before the owner said anything. Their latest words to
  Obeya on the canvas, typed or spoken, now set the language the conversation starts in, greeting and
  voice included (the voice that loads at the start is that language's, in the same time). Rejected:
  the conversation language until the owner speaks (what went wrong); loading the conversation
  language's voice first and the owner's after the greeting (two voices where one is needed).
- **An "and", "yes" or "no" alone does not turn the talk** (owner's report, 2026-12-18): the
  recognition wrote the owner's „Und Release“ as "And release.", which its one English common word
  made English: the Coordinator confirmed in English, titled the new card in English, and its worker
  then asked in English. Over all of the owner's 1,394 words to Obeya so far, the rule changes the
  language of nine, each a lone "yes", "ja", "Nein." or the misheard one, and none where the owner
  spoke a sentence. Rejected: any single common word (it would keep "Bitte fixen." in an English talk
  English); requiring two common words always (short German commands such as "Lösche das Projekt."
  would no longer turn an English talk).
- **What the answerer says before a look-up is held to the language too** (owner's report,
  2026-12-18): asked in German about the README, the answerer passed the question on and said "Let
  me check what the public README says …" first; the Coordinator's answer then came in German. The
  first check covered only answers of the answerer's own. Rejected: asking it again there too (the
  question would go to the Coordinator twice).
- **News is told with the talk's language** (2026-12-18): told an English event ("The agent of
  “HN-Scout” asks …") after German words, without a language, both qwen-3.8-27b and Haiku told it in
  English in 15 of 15 replays; named with it, in German in 16 of 16. Rejected: leaving it to the
  check above (a second answer, and a second's wait, for most news in a German talk).
- **Obeya tells by itself only of the open card** (owner, 2026-12-18): in two days, Obeya told
  of 21 events unasked, many of them on cards the owner did not have open (a landing while they
  dictated a new card, another card's question about an order), which broke into what they were
  doing.
  Rejected: also the cards the owner created or spoke to in the conversation, and everything on the
  screen (with no card open, the whole canvas, which filters nothing); telling what waited of a card
  once it is opened (the card shows it then).
- **A look-up's word that it looks up goes unsaid in the conversation mode** (2026-12-18): a
  question passed on was heard as "Let me check the plan." and, seconds later, the Coordinator's
  "Let me look at the plan.", two sentences that only say an answer is coming. Rejected: keeping the
  Coordinator's instead of the answerer's (it comes seconds later, after a silence).
- **Approving a card that leaves no doubt goes without a question** (owner, 2026-12-18): told to
  approve, the owner said "Yes" three times about 1.5 s into "Shall I really approve “…”?", each
  time too early to count, and was asked again until they let the question end. Where the card is
  the open one or the only one waiting for approval, the owner knows what they approve, and the
  question only holds them up; "Undo" stays for a misheard word. A yes that cuts into a question
  counts on the same terms. Rejected: a yes counting as soon as the question begins, whatever the
  card (a card the answerer picked wrongly from "approve the card" would land unheard); keeping the
  question in every case.
- **No model is trusted with a yes**: the server asks and understands it; where it does not ask,
  the server, not a model, decides that the card leaves no doubt.
- **A proportion learned from the echo tells Obeya's voice from the owner's** (2026-12-16).
  Simulated with Obeya's voice fed back at half its loudness, Obeya answered its own words without
  it, and with it was silent within 0.2 s of the owner cutting in. Rejected: only raising the
  detection's threshold (lets a clear echo through, and misses a quiet owner); not listening while
  Obeya speaks (no cutting in). Where an owner's loudspeakers still defeat it, headphones do away
  with the echo.
- **The German voice is a Kokoro fine-tune published as ONNX** (2026-12-16): one program and one
  Python environment speak both languages, without PyTorch. **Of those, Martin** (owner, 2026-12-17,
  from samples of the same answers): it sounded engaged and spoke at a natural pace, 0.2 to 0.6 s
  per sentence. Rejected: Kerstin (sounded bored and slow: the same four sentences took 13.6 s
  against Martin's 12.4 s), Anna; the Thorsten fine-tune of Kokoro, published as PyTorch weights
  (about 1 GB with PyTorch).
- **The voice follows the language of what is said** (owner, 2026-12-17): the owner spoke German in
  a conversation whose language was English; Obeya answered in German, read in the English voice,
  which was hard to understand. Rejected: the conversation language alone (the owner speaks the one
  they think in); speaking a sentence in the other voice while its own is fetched (as hard to
  understand), waiting for the fetch (a minute of silence).
- **A quoted passage is said by its own language's rules, in the sentence's voice** (owner,
  2026-12-18): German answers name cards by English titles and the other way round, and read by the
  sentence's rules such a title could not be understood. Heard back by Parakeet, „Die Karte „Live mode
  says one moment and then …““ came out as "Liebe Mode sei ohne Moment Anten", „Login page shows the
  wrong error“ as "Shows de Vrong Errohr", „Gesprächsmodus“ in English as "Jessprichmada's"; by the
  passage's own rules every title came back as written, but for a word or two. English phonemes
  come from misaki, the English voice's own frontend, also in the German voice: in eight titles espeak-ng's
  English was understood about as well (each lost words the other kept), and misaki's dictionary
  tells a title's language besides. Rejected: switching to the other voice mid-sentence (two speakers in one sentence, a seam
  at each title, and the other voice loaded or fetched as well); respelling titles for the
  sentence's language (only the lexicon's few terms are respelt, a title may be anything).
- **A title is never cut from its sentence** (owner, 2026-12-18): the first clause was cut at the
  first colon after 12 characters, also inside a title („Ja, die Karte „Live mode:“ | „a spoken yes …
  läuft gerade.“), and a model closes „ with a straight " now and then; neither half nor such a title
  was taken for a quotation, so the title was read by German rules and the rest of the sentence in
  the English voice, a second speaker mid-sentence. Heard back by Parakeet, six such sentences came
  back with the title and the sentence as written once cut only outside quotations. Rejected: no
  first clause (the voice would begin later); matching the cards' titles in the text (an answer may
  shorten a title, and every quotation mark it sets already says where one is).
- **A pause at each edge of a quoted passage, set within the sentence** (owner, 2026-12-18): read
  over, „Die Karte „Live mode says … right after“ wartet auf deine Freigabe.“ ran title and sentence
  together, hard to parse. A comma before the passage and two after it pause about 0.2 s on each
  side (0.45 s after it in the English voice), where none was before, and keep the sentence's melody.
  Rejected: each part said on its own with silence between (0.6 to 1 s at each edge, each part with
  the melody of a sentence of its own).
- **German in the English voice is mapped onto its own signs** (2026-12-18): twelve German titles in
  an English sentence, heard back by Parakeet, kept 54 of their 90 words with espeak-ng's German
  phonemes as they are, 63 with eu, r and -er mapped (ɔø → ɔɪ, ɾ → ɹ, ɜ → ɚ), as many as with a
  longer map that also replaced ts, ç, x and ø. English titles in the German voice kept 93 of 108
  words as they are and fewer mapped (90 with r, ɚ, the diphthongs and æ mapped, 87 with more), so
  that voice gets none.
- **Other people's voices are not told apart** (owner, 2026-12-16, for the first version): anybody
  in the room can speak to Obeya and say yes.
- **The conversation follows the owner to another canvas** (owner, 2026-12-17): switching canvases
  is no news to them, so the conversation goes on, with the same answerer, voice and microphone.
- **Switching canvases by voice goes through the answerer, and through the Coordinator's reply**
  (owner, 2026-12-18): "Switch to the irrigation controller canvas" got "pick it in the list", since
  only the navigation switched canvases. The answerer switches itself, in under a second, as it opens
  cards; the Coordinator does it with its reply for typed words and push-to-talk. Not an action with
  an undo window: switching back is one more sentence or click.
  Rejected: a new conversation per canvas, which greyed out the microphone, said "Loading the voice"
  and greeted again for seconds on every switch, while nothing the owner said was heard.
- **Conversation mode lives on the microphone button, with a transient strip above it** (owner,
  2026-12-17): a short click (< 250 ms) on the microphone turns conversation mode on and off while
  holding stays push-to-talk, the live state shows on the microphone and the line beneath it, and
  the transcript appears above the microphone only during an exchange, a yes/no question or an
  error. This avoids two competing microphone controls on the canvas, keeps the canvas clear when
  idle, and leaves open cards their full height. Rejected: a separate "Conversation mode" button
  beside the microphone and a corner panel; a split push-to-talk/conversation pill or a small badge
  on the microphone (narrower or wider targets); dragging up to lock (poorly discoverable for
  desktop Space users and clumsier with a mouse).
- **The answerer decides what of the field goes with spoken words** (2026-12-18): words said in the
  conversation mode are often not about the screenshot that lies in the field (it waits there for a
  typed message, say). Rejected: sending the field with every utterance, as push-to-talk does, which
  would hand agents images their words are not about. The screenshot is described as text rather
  than given to a model that sees images, so that every answerer can decide, the fast cloud models
  included; a description takes 2.7 to 3.6 s (four screenshots of the canvas, 2026-12-18), mostly
  done before the owner has finished speaking.
- **A screenshot pasted during the conversation goes with the next words passed on** (owner,
  2026-12-18): the owner pasted a screenshot of a reply in the wrong language and said "Here I spoke
  German all along … make the language always right"; Claude Haiku made the task without it. Replayed
  with the screenshot's real description, as drafts while the owner spoke, it named the screenshot in
  none of four runs (the field went with the first draft only), in one of four with the field beside
  every draft, and in three of four as one message. Pasting just before speaking says what the words are
  about more reliably than any answerer judges it; the answerer still decides for screenshots that
  lay in the field before (waiting for a typed message, say).
- **Heavy demo and scratch work runs under `taskpolicy -c utility` on macOS, nice 10 on Linux, and
  below-normal on Windows; workers and Chrome screencasts stay at nice 5** (2026-12-18): on an M4
  Pro, `nice 5` alone still scheduled background `ffmpeg` and scratch-Obeya ONNX threads onto
  performance cores, slowing Parakeet and Kokoro 5×–15× (up to 6.8 s to the first sound). Clamping
  those heavy background jobs with `taskpolicy -c utility` keeps the owner's Parakeet and Kokoro at
  idle speed (45 ms / 235 ms) with only ~1.5× overhead on `ffmpeg` and scratch voices, and works
  inside macOS sandboxes. Rejected: `taskpolicy -b` (`PRIO_DARWIN_BG` fails with `EPERM` inside
  sandboxes); `taskpolicy -c background` (slows `ffmpeg` and scratch voices ~17×, making
  conversation-mode demos crawl); clamping all workers with `taskpolicy -c utility` (a QoS clamp is
  irreversible for children and drops Chrome screencasts from 58 fps to 23–25 fps alone and 5.7 fps
  under utility load, whereas leaving Chrome at nice 5 keeps 58 fps with negligible voice impact).
