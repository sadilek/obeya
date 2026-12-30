## Conversation on the card

A chapter of the [design doc](../design.md), whose header says how it is written.

### The conversation

Every kind of card shows its exchanges as one conversation ("Conversation"), built once
(`src/ui/talk.ts`). Messages are the owner's words (spoken or typed, with screenshots, once, as the
agent got them); the agent's questions with their options and the owner's pick marked on them; its
replies; its handovers (the one a demo came with carries the report's question, with its options
and the owner's pick marked, muted once answered; a handover in the same turn as a reply stands
under it after a dashed line as "Handover"); and what the Coordinator looked up. Small lines between
them mark state changes (waiting for other cards before the start, and why; started, pull request, approved, landed, a fork's pull request merged into its main branch, the demo's link put on the pull
request, stopped, errors, usage limit); an address in them is a link (the comment on the pull
request, say). Everything else (tool calls, each with what it acts on: the file, the command, a
web search's query, a fetched page's address; thoughts, status lines, Obeya's notes) folds away as "History" under the agent's next message. Obeya's reply to what
the agent passed on (`to_obeya`) stands where it came: the agent's steps up to there, the passing-on
the last of them, close above it as they do before the owner's words, and the agent's next message,
which may build on the reply, stands below it; the agent's closing words after it fold under it, as
under a reply of the agent's; Obeya's confirmation of a command spoken or typed on
a card without an agent also stays visible instead of folding into "History" once it created cards,
so their links remain reachable there. What Obeya reads to look a question up on a card (asked
there by voice, or passed on by its agent) is not the agent's work: it stays out of the agent's
"History" and its bubble at work, and folds under the answer Obeya looked up; while Obeya still
looks, under its reply that it does, where that reply stands. On a Question card Obeya's agent is
the card's own, so its reading is the card's agent at work, and it is named "Agent" there as on any
card, in its bubble at work, over its answers (those it gave in the sheet before "Make it a card"
too), in its "History" and in a quote of its words; Obeya's reply to words the owner said to Obeya
on that card stays Obeya's. An answer told as a walkthrough stands
in the conversation from its first slide on, as a message with the player and no words, which
cannot be replied to yet; the answer's words take its place once they come, the player playing on
under them (see Walkthroughs in The Coordinator). A note the worker
answered without `reply` counts as answered by its next words, unless a reply follows before the
owner says more. Once no agent works on the card and no question is open, steps after the last
message stand where they happened, the agent's last words among them as its message. A card that was
an idea continues the idea's conversation.

A long conversation opens at its latest 40 messages; scrolling up to the earliest shown (or a click
on "Earlier messages ↑" above them) brings the 40 before, which come in above without moving what is
in view. The page loads the card's log 500 lines at a time, the latest first, and the page before
once every loaded message shows, back to the task at its start. Opening a card, and each line that
comes in while it is open, so costs about the same however long its conversation has grown. A
message further back that is asked for (a quote's link to the message it replies to, the first one
unseen on the phone, where a paused agent stopped) shows with everything after it.

Each message and each line between them says when it came: the time for today's, the day and time
for an earlier day's (with the year when it was another), so a conversation spread over days reads
as one (issue #94, 2026-11-14). The Coordinator's conversation does the same.

Beside the heading, once the card's agent has a session, the conversation names what that session
runs on, once: the harness, the model as the harness reported it when the session started or
resumed (Claude's model ids by family and version, "Claude Code · Opus 5.5"; Codex's by the name
Codex lists them with, "Codex · GPT-6-Sol", as the menu beside the start button does; the id itself
in the tooltip), and the effort Obeya started it with ("effort high"). It stays after the work is
done, and a new session (the card started afresh) names its own. From the start until that session
is there (the Coordinator checks the card, it waits in the queue, its workspace is made ready), the
same place names what the agent will run on: the card's own choice over the workers' setting (see
Harnesses, models and effort in Agents and workspaces), with the aliases as "Agents and models"
names them ("Claude Code · Opus"). On the phone, whose conversation is a panel over the card's page,
the page says it in a line under the card's state, so it shows without opening the conversation;
the panel says it under its title while it covers the page (a card with a question opens so), not
while the page shows above it. The line keeps its height while the models' names load. The browser
keeps the names once heard: the harnesses are asked anew every ten minutes and after a restart of
Obeya, which takes seconds, and the line would stand empty meanwhile.

Claude login errors offer "Reauthenticate" in the conversation, or, when a failed start's
explanation above it shows the error, there alone: one error gets one button.
It opens the same terminal login as Setup, even when the login check still reports an account
after a session failed to refresh. The error stays visible. The action reports whether a terminal
opened, offers the manual command, and tells the owner to send the message again after signing in.
A session that signed in with a token instead of this machine's account (on another machine, or
here on `CLAUDE_CODE_OAUTH_TOKEN`), which its error records, gets "Create a new token" there
instead, since a new login here would leave the token expired: the terminal runs
`claude setup-token`, and the token it prints goes into a field beside the error, which Obeya keeps
as `claude-token` for the sessions that start from then on. The field is not kept as an unsent
draft, since it holds a secret. Errors recorded before sessions said how they signed in offer the
login.
The terminal opens on the machine Obeya runs on, so on the phone and on any other device the error
offers no button, only the hint that the login happens at that computer, where the same message
offers it.

A Claude login error is one in Claude Code's own words: its `/login` or `claude auth login` hints,
"Failed to authenticate" with an OAuth or 401 API error, or "not logged in" on the stderr of its
process's exit. The server words a session's failure by the same rule ("Claude is not logged in on
this machine …"). Another tool's login error (gh's, an expired OAuth token of some API) offers no
Claude login.

A Codex session that lost its login (an `unauthorized` turn, Codex's "401 Unauthorized") fails as
"Codex is not logged in on this machine." or "… on <host>.", and that error offers "Log in to
Codex" in the same places. It needs no terminal: Obeya asks a Codex app server for ChatGPT's
sign-in (on the machine the session ran on), opens its page in a new tab, and the line says once
Codex is logged in again, and that the message is to be sent again (or the agent started again). The
sign-in returns to a port on the machine Obeya runs on, so the phone and other devices get the hint
that it happens at that computer. A host's login is renewed there: its app server runs over SSH with
that port forwarded to it.

Agent words are kept whole up to 12 000 characters. What an agent hands a tool for the owner (a
reply, a handover's summary, up to 6000) is never cut: a call longer than that is refused, saying
so, and the agent shortens or splits it. A cut once ended replies mid-sentence ("… and (c) only, …")
without the agent knowing, so it never sent the rest unless asked (2026-11-05). While the
worker works, the conversation ends with it at work and its latest step on one line, with its
background work that runs ("In the background", each with how long it has run). Each piece of that
work stays on one line too, cut where the line ends, and shows all of it under the mouse (or
tapped): a long command (a review prompt handed to another agent) once filled a dozen lines of the
bubble (2026-11-30). The bubble of an
agent at work, on every kind of card, says how long its turn has gone on, after what it does
("reading … 20 s", "working … 3 min", "1 h 12 min" as "In the background" counts): from the turn's
start, the time standing still while the agent is paused or waits for the usage limit, going on
from there when it resumes, and from nothing with its next turn. Obeya counts it in memory, so after
a restart of Obeya a turn counts from when Obeya saw it go on. Without it a long silent turn looked
the same as a stuck one, since a turn without tool calls shows no "History" (2026-11-30). Once the card waits for
the owner (handed over, asked) and the worker's turn has ended, nobody is at work on it, even while
its background work runs on (the app served for the owner to try): the conversation then shows only
that work, under "In the background", without the agent at work or its step, and there is nothing to
pause. A card that waits on a question ends with it, its options and the card's one field.

How a question ended is one rule for every kind of card, read from what came after it: picked
options stand ticked (an answer in the owner's own words ticks the options it names); asked again in
the same words, it reads "Asked again below. ↓", linking there, options greyed; passed
over by the owner's words and then a reply that does not ask it again, "Settled by your
message." without options (nothing while that reply is still being written); left without a word
when the card went on (built, taken on, parked, archived), "Left open.", options greyed; what the
owner picked for another question, taken along by that click, is no word to it. A
rephrased question counts as settled. An answered question keeps only its orange label, not the
orange edge.

Which questions are open is one rule too (`openQuestions` in `src/core/card.ts`): an idea's while
its agent is not replying, a proposal's while not being reworked, a worker's while the card waits
for it, a demo report's until answered; a parked or dropped idea has none. Open questions move to
the conversation's end under "Question for you" ("Questions for you"), and only then does the field read
"Your own answer or a remark – optional" and "Answer". The owner's words the agent read only
after it asked (said while it worked, they reached it after the question) go along and stay below
the question, as everywhere in reading order: above it they would read as words the question took
into account, and once it is answered and back in place they would jump below it. Anything of an
agent's after the question leaves them where they were. The canvas card, the phone's count and
the Coordinator name the same questions. How agents ask: see Questions go to the owner.

Messages new to the owner (after the last event they had in view and their own last words) have an
orange edge until the conversation closes; the phone's button counts them. One that arrives while
the conversation is in view gets none; one that came while the page was hidden keeps it. Seen state is kept per browser, on desktop and phone alike.

A code block in a message (and in any Markdown text a card shows) wraps its lines and has a copy
button in its corner: agents put there what the owner is to take elsewhere as it is (a command, a
message to send). At the desk the button shows while the pointer is on the block, for newcomers too; on a
touch screen, which has no hover, always. The button puts the block's exact text on the
clipboard and reads "Copied" for a moment. Where the page may not write the clipboard (served over
plain HTTP to another machine, as through a VPN, where browsers offer no clipboard API) it selects
the block's text and copies the selection; where even that fails, the text stays selected and the
button reads "Selected: press and hold to copy".

A conversation scrolled to its end follows it as it grows; scrolled up, it stays put, and only the
owner's own words or actions take it to the end. Obeya's sheet does the same. Only the owner's own
scrolling takes it off the end: Safari's engine (the Mac app's) shifts the box by itself as a message
is replaced, before the box is put back at the end, and a move like that, with the content's height
changed and no wheel, touch or key of the owner's in the box, is followed instead of read as
scrolling up.

### Reading order

A conversation shows things in the order the agent saw them: the owner's words stand where the agent
read them, not where they were sent. Obeya holds them while the agent is in a turn and records after
which log line it took them in; the steps before close above them, the rest below. Until read, they
stand below the agent's work, muted and dashed, "Not read yet · at its next step" (on an idea or
proposal "… · after its current reply"). Each has a bin: taking it back
removes it, no agent hears it, and its text and screenshots return to the field if that is empty. No
undo. A page that lost its connection reloads each open card's log on reconnect, else words would
stay "Not read yet".

A worker reads them right after its next tool step, in the same turn, as a message of the owner's
(see How the owner's words reach an agent at work in Communication); a turn that
ends before another step starts the next with them; a step that ends the turn (`ask`, say) says
in its result that they follow, which leaves the turn to the worker (see A worker's tools); a session
that ends first gets them with the message it resumes with, after a stop at the next start. A
Question card's agent reads them with its next step too, and answers them in the answer it reads for
(see Question cards in The Coordinator). An idea's agent and a proposal's reviser read them when
their next turn starts. Words said between turns start the next turn.

### Replying to a message

On a card and in Obeya's sheet the owner can reply to one message, as in chat apps: "Reply" at the
right of its head, beside "Make it a card" of a looked-up answer and "Show as walkthrough" of a text answer and in
their look (at the desk while the pointer is on the message, for newcomers too; on a touch screen
always), puts it as a quote above the field, removable with × or Escape (before Escape closes the card or the sidebar); typed or spoken words go out with
it. The quote is part of the field's draft, so it survives closing the card and reloads. The sent
message shows the quote's first lines; a click scrolls to the original. Only messages can be quoted,
not steps or state lines.

The agent reads `[In reply to your message: “…”]` above the words: about 160 characters of what it
already has in its session, else the whole message (Obeya's words, which the worker never got). The
Coordinator always gets the quote whole; in the sheet a looked-up answer by its tag (`A12`).

### Quoting marked text

To answer a part of a message, the owner marks it in the conversation, in anyone's message, their
own included, and in an open question the card waits on; on a card with a field and in Obeya's sheet a small button with a quotation-mark icon
appears beside the marking (named "Quote" beside the icon until used once). The same holds for
what such a card shows beside its conversation (an idea's brief and mocks, a task's text, an HTML
artifact, a file the card shows, formatted or as a page) and for a page an answer in the sheet comes
with: the quote goes into that card's field, on the phone opening the panel the field is in. A
framed page is the worker's and cannot be read from Obeya's page, so every page Obeya frames on its
own page (not a shared copy) tells it what is marked in it, with where its first and last line
stand. Only the frame the owner is in is heard, the button stays beside that frame whatever the
page says, and the text reaches the field only on the owner's press. There is one marking at a time: a new one in a frame takes away the
page's, a press on Obeya's page the frame's, as one page's marking would. At the desk it
stands at the end where the pointer let go, outside the marking; on a touch screen below the middle
of the marking's last line, clear of the selection handles and of the system's menu above. A press
puts the marked text, on one line, in quotation marks of the UI language into the field, followed by
" - ", with the cursor behind it and the focus in the field (on the phone the keyboard opens at the
first tap). A field that only comes up with the quote, as the phone's panel does, shows with its
cursor behind its text, where browsers would put it before the text on focus. Where it goes depends on where the cursor stood when it left the field: at the end of
the text (or never in this field since it was shown), at the end, after a line break unless that is
the start of a line; anywhere else, as the line after the cursor's line. It is typed in as by hand,
so ⌘Z takes it back. Unlike replying to a message, the quote is plain text of the draft: the agent
reads it as the owner's words.

### The task as first message

Once the agent starts, a task's text and screenshots stand as the conversation's first message,
labelled by origin: "You", "Idea" (a prototype), "Proposal" (an accepted proposal), "Obeya" (from
the work retrospective). A long text folds under "more". A card that was an idea shows its brief on
the left instead; a workstream its plan-doc text under "Plan doc" (see Plan docs).

### Card layout

Every card with a conversation (idea, proposal, a task an agent worked on) is laid out the same way:
what it is about on the left (brief, proposal text, demo with chapters and sharing, result files,
pull request, what landed), the conversation on the right with the open questions and one field with
one Send, and the decisions (build, accept, approve, stop, archive) in a row below both. The last
demo stays while the worker works again (see The demo on the card). A task with nothing for the left
yet is its conversation alone, as narrow as that, and widens once there is a result. A task waiting
for its first start (planned, snoozed to start later, or in the queue) is a split: its full text
(editable where the owner wrote it) and what it waits for on the left, its conversation on the
right. Only a card the owner has just created stays its text alone until it closes or starts, so the
task goes into the text, not into a note.

A text the owner may edit (a planned task's, a proposal's, the text for a contributor's pull request) shows formatted in the frame of a text
field, as Markdown everywhere on a card does; a click into it, or Enter on it, turns it into its
Markdown with the cursor where the click went, and leaving the field shows it formatted again. Text
without formatting stands in both exactly where the field puts it, line by line with its
indentation, so nothing moves as it switches. A click on a link, a code block's copy button, or one that ends a marking of text does what it does
elsewhere. An empty text is the field itself, ready for typing. Every such text on a card is edited
this one way, rather than one of them with an "Edit" button and "Save" and "Cancel" of its own:
one way to learn, one piece of code (owner, 2026-11-05).

On every planned card, a stopped one too, the field takes notes for the agent that takes the card on
("A note to the agent – it gets it once it starts"). Typed notes stand unread ("Not read yet ·
once the agent starts", with a bin to take them back) and go to the worker with the task
when it starts, by the owner's click, at the time it was snoozed to, or out of the queue; a stopped
card's worker gets them with the message it resumes with. Planned as a project, the card's worker
gets them with its task; discussed as an idea, its exploration agent opens the discussion with them.
Spoken words go to the Coordinator, which passes a note on the same way.

The field is the same on every card and in Obeya's sheet: one frame, the text growing up to 30 % of
the window (no scrollbar below that), the screenshot button, the microphone (see Voice in) and Send
in its bottom corner. Beside a short text the three stand side by side; once the text is about as
high as the three stacked (three lines on the phone), they stack in a narrow column and the text
gets the width; the switch is judged at the stacked width, so it does not flip back and forth. The
placeholder shows in full, on two lines where needed, since it often says what the agent does with a
message (the owner, 2026-10-17). Send is an arrow in a dark circle, as in chat apps; a button that
starts something rather than sends keeps its words ("Start prototype").

A review card's findings (see Review cards) stand above its demo, each with its choice; what the
owner chose stands above the field like a quote and goes out with its one Send, the words beside it.

Under a task's title stand its branch (and plan doc) and the size of its change ("+120 −30 in 5
files"; where the card shows its change list, the size stands below the list instead): before landing the workspace against where its base branch was, uncommitted and new files
included; after, what the landing put on the default branch (an archived card keeps it). A click
shows the whole diff over the page; "Copy path" copies the workspace's directory (`host:/dir` on
another machine), on a page that may not write the clipboard too, as a code block's button does
(so do the share link's "Copy" and the setup's copy buttons). Beside it, "Open folder" opens that
directory in the file manager of the machine Obeya runs on; it shows only in a browser on that
machine and outside the phone view, and not for a workspace on another machine, since from
anywhere else it would open a window no one sees. The owner rarely reads code, so it stays a quiet line.

#### The files beside the demo

What a card's work made or changed is its result, shown on the left for folder and git cards alike.
The change list at the top of the column is also its row of tabs, so each file shows once: a line
per file with its sign (＋ added, ✎ changed, ↪ moved or renamed, ✕ deleted), its path cut at the
front so the name stays, its lines added and removed, and on a folder card what discarding would
leave. The demo comes first, named by its kind ("Demo video", "Demo artifact"; "Demo" where the
card's demos are of both), without a play mark. Then the files the worker named at its handover
(`ready_for_review`'s `files`, the caption under the path), then other changed files that can be
shown, documents first; last, greyed and not to be picked, deleted files, directories and files that
are neither documents nor text (their line counts still open their diff). The line picked is marked
like a tab; a click on a line shows its file below, a click on its line counts its changes there.
Where what a click picked (the line marked already too) lies out of sight, below the column's
visible part or under the card's buttons in a low window, the click scrolls it into view: otherwise
it seemed to do nothing. Beside a demo, and while the agent is at work (working, stopped, or
asking), the list shows the demo and the named files only, the other changed files folded under "N
changed files ▾" (or "and N more ▾" below named files), and no file is picked until the owner picks
one; handed over without a demo, the list is open and its first file shows, so there is always a
result to see. Unfolded, past eight lines "and N more ▾" unfolds the rest. The file picked stays in
view when folded. Beside the toggle stands the size of the whole change ("+120 −30"), which shows
the whole diff over the page. On a git card the lines are the branch's files, on a folder card its
change list. The phone shows the same list with lines tall enough to tap. Markdown shows formatted
(with its images), a PDF in the browser's viewer (on a phone, and where the browser has none, its
pages drawn by pdf.js one under the other as wide as the column), an image as is, an HTML page as an
HTML artifact, text and code as text; anything else as a tile with "Open on the computer". A changed
file first shows "Changes", with "Formatted" or "Whole file" beside. "Open on the computer" and
"Show in folder" act on the machine Obeya runs on (a non-document only in its folder, since opening
would run it), and only for a request from that machine; from another device the file downloads and
"Show in folder" says it works only there. Windows Explorer needs the path alone in quotes
(`/select,"<path>"`): with the whole argument quoted, or a comma outside quotes, it opens the
user's Documents without an error. The column keeps its tallest height so the card does not jump;
a PDF's viewer is as high as the column shows, so its scrollbar is the only one; a video left for
another file stops.

A card opens in its final layout, with nothing above the demo moving once its parts have loaded.
The server keeps the size of each card's change as it last read it (the lines of its change list,
the lines added and removed), reading it at every handover and whenever the page reads the change,
and sends it with the card; until the page has read the change itself, the change list stands with
that many lines (empty where it shows them, under the fold toggle with its count otherwise) and the
branch line with that size. A demo video's width and height are read from its file at the handover,
so the player has its shape before the video's first bytes arrive. The link to the card's app
(Trying the app by hand) holds its place, unseen, until the first look says whether the app answers.

A card with named files, a folder card handed over without a demo but with files to show, or a
branch of documents alone handed over without one (see Demos), is a split even without a demo; the server decides at the handover so the layout does not jump. A worker
names files of its change, at most twelve; a file it names outside its change (one it only read) is
left out, and the handover's result says so; the handover is not refused. Without `files` later the
earlier ones stand, as they do where none named is of the change; an empty list removes them. An
open view reads its file afresh when a handover arrives or the work changes it.

Obeya serves only the files the card made or changed and images their Markdown shows, nothing else
and no link the card made; on a branch it reads git's NUL-separated name list, as diff headers
misread names with spaces (`x b/notes.md`). It reads from the workspace while there is one, else the
landed commit or branch (to open a landed card's file, the checkout's copy). Files are served like
an HTML artifact (see The demo on the card), except a PDF: no browser shows one in a sandboxed frame
or under a CSP sandbox, so it comes unsandboxed with `nosniff` and a policy allowing nothing
(`default-src 'none'`, `form-action 'none'`, `Connection-Allowlist`). Chrome's viewer runs PDF
scripts; tested on 2026-10-21, a PDF submitting a form, opening a link or calling
`getURL`/`launchURL` sent nothing. pdf.js runs none of a PDF's scripts, links or forms; it comes
from Obeya itself (its legacy build, which phones' older browsers run), outside the page's bundle,
under the address of its version, so a browser caches it for good.

#### Trying the app by hand

"Open app ↗" at the end of the branch line opens the app running in the card's workspace in a new
tab; a plain link, as it is rarely wanted. The worker reports the address with `app_running(url)`
(an empty url when it stops it); the card keeps it until cleared, parked or the workspace goes. The
link shows only while the app answers (any HTTP answer, probed by the open card). It goes through
Obeya, which keeps the app running at least 30 minutes after, so parking does not stop it under the
owner.

*Only the card's own app.* A worker names any address; Obeya takes only one on the workspace's
machine (`localhost`, a name under it, a loopback address or the one for all of them, no user name
in it) whose port a program of the card's listens on: one its agent or app command started (told by
the card's mark in its environment), one that runs from the workspace, one such a program started,
or a container that has the workspace mounted, that Compose or a dev container started from it, or
that carries the label `obeya.card=<card id>`. Obeya itself never counts, though it may run from a
workspace, nor does what started it. On Windows only a process no younger than another counts as
what started it: each keeps the ID of a parent long gone, which Windows gives to another program.
Every line of processes there ends at such a parent, gone since the machine started, so a card's
app that got its ID would otherwise count as Obeya (2026-12-16). And where Windows does not let
Obeya read a program's mark (it is changing just then, say), Obeya looks twice more at most before
it takes the program for another's. Anything else (another card's app, a database of the owner's, Obeya) is refused when
the worker names it, which hears whose the listener is; it waits up to 3 s for an app just
starting. Obeya checks again at each probe and opening, and while the app is open: a proxy
knows for 5 s where the app is, then asks beside passing a request on, after 30 s before it.

*At an address of its own.* "Open app" never leads to the app's own address but to a proxy of
Obeya's, so that what the browser keeps for Obeya and for the app stays apart. On this machine that
is `http://card-<code>.localhost:<port>`, listening on `127.0.0.1` only: a host no other page has,
since browsers keep cookies per host, whatever the port. Chrome, Edge and Firefox find names under
`localhost` by themselves, Safari asks the system; where that finds none, the app opens at the
loopback name Obeya is not open under (`localhost` or `127.0.0.1`). The port (20000 to 29999) comes from
the card's id, so the address, and with it what the browser keeps for the app, stays the same. The
proxy stays while the card offers the app, and stands again at the same address after Obeya
restarts (noted in `app-proxies.json` in the home), so an open tab goes on; while
the app does not run, it answers 502. It answers only under the names it was opened at (else 421).

Requests and WebSockets reach the app as if they came from this machine: under the app's own
`Host`, with `Origin` and `Referer` of the proxy's address turned into the app's, without
forwarding headers and what names the owner to Obeya (its cookies, its key or a session of its in
a header or a WebSocket protocol; an app that is an Obeya itself, a scratch one, keeps its own). The request's path is
joined to the app's origin as text, so a path such as `//host/…` stays a path of the app. Of the
app's answers, redirects to its own address (by any name of this machine) are turned into the
proxy's, and what would hold for the whole host is dropped: cookies named as Obeya's, the `Domain` of
others, `Clear-Site-Data`, `Strict-Transport-Security`, `Public-Key-Pins`, `Alt-Svc`. Here the
proxy lets in whatever runs on the machine, which reaches the app itself as well. What a page
of the app calls on another port sees the proxy's address as its `Origin`, and gets no
`SameSite` cookies of its own: to the browser it is another site.

For a workspace on another machine (see Hosts) the probe and link go through an `ssh -L` forward of
that one port to a system-picked free port here (never the same number, which a local clone's stack
may need), made at the first probe, ended when the app is no longer offered or Obeya stops; its
remote command waits on stdin so it dies with Obeya. A dropped forward is remade on the same port,
so an open tab keeps working. Whether it dropped, its port tells (no longer taking connections),
not only the exit of its `ssh`, which Obeya hears of a while later: in between, the link would lead
to a dead port. A page calling an API on another port finds nothing (the worker's
brief says so).

Opened from another device (see Other devices in Running Obeya), the link cannot lead to
`localhost`, which there is the phone itself. Obeya then puts a proxy of its own in front of the
app, at the address that device reaches Obeya under, with a port of its own: through Tailscale
`https://<machine>.<tailnet>.ts.net:<port>` (a `tailscale serve` entry to the proxy on `127.0.0.1`),
on another address `http://<address>:<port>`. The port is the app's own number where nothing serves
on it there yet (never one of the three Obeya's own address may take), else the proxy's
system-picked one; the address keeps the app's path and query. The proxy admits only paired
devices, as Obeya does (others get the page that says how to connect); since the device cookie goes
with what other sites' pages send too, from them (`Sec-Fetch-Site: cross-site`, or an `Origin` not
the proxy's own) only opening a page of the app with GET passes, never a form post, a fetch or a
WebSocket. A device removed loses its WebSockets to the apps at once, as its pages' to Obeya. It shields
the app and the device's sign-in from each other as the one on this machine does, though a machine
has only one name there: the device cookie, which the browser sends it too, goes no further, and the
app cannot change it. It goes once the app missed three looks in a row, a minute apart (a dev
server restarting answers again soon), when the network for other devices changes or is turned off,
and when Obeya stops. Its entries are noted in `tailscale-serve-apps.json` in the home until
Tailscale has let them go, so one a run left behind (killed first, or Tailscale refusing) is removed
at the next start, before Obeya serves its own entry (removing rewrites the whole configuration). Where the proxy cannot be made
(Tailscale refusing the entry, say), the device gets a page that says so with Tailscale's words.

### Screenshots

What the owner writes on a card may carry screenshots: pasted, dropped or picked with the field's
image button, scaled to at most 2000 px in the browser and uploaded at once. They show as thumbnails
in field and conversation and reach the agent as images in the message, with their paths. A message
takes at most six, enough to show a flow, few enough to keep the agent's context small. Those pasted,
dropped or picked beyond that are not attached, and the field says so at once ("A message takes at
most 6 screenshots: 2 were not attached. Send them with the next message."), so the owner does not
first try to send; a field that holds more by other ways (moved over from the microphone) does not
send and says how many to take out. A click
enlarges one over the greyed page; Esc or a click shrinks it back. After the first screenshot picked
by file dialog, a hint under the thumbnails names the paste and capture keys (⌘V / Ctrl+V, ⌃⇧⌘4 /
Win+Shift+S), across sends and reloads, until "Got it" or the first paste; never on a device
without mouse or trackpad.

A planned card's description takes screenshots too; its worker (or idea agent) gets them with the
task, and building an idea adds those from its discussion. A command in the Coordinator's sheet may
carry screenshots; they go with each action that creates or concerns a card, and join the task of a
card it starts. A spoken command takes the screenshots of the field it speaks to (see Drafts);
dropped on the microphone or pasted outside a text field, they land there. Only with no card open
and the sidebar closed does the microphone keep its own screenshots beside it; they move into the
sidebar's field when it opens and back when it closes (its words stay in the sidebar's field, the
paths of dropped files go back with them, see Other files). An
open card leaves them beside the microphone, out of sight until it closes; they are for Obeya, not
the card's agent.

### Other files

A file of another kind (a PDF, a log, a spreadsheet, a folder in the app) dropped on a field or on
the microphone, or together with screenshots, or copied in the file manager and pasted (in a field,
or outside one where a pasted screenshot would go, see Pasted text), goes in by its path, as a terminal agent's prompt
takes a file dragged from the file manager, so the owner can have the agent read it, move it or
change it where it lies. The app knows the path from the system (see App). A browser does not tell
a page where a dropped file lies, so Obeya looks for it on its own machine: Spotlight on a Mac, else
(or when that finds none) Downloads, Desktop, Documents (also under OneDrive) a few levels deep and
the home itself, hidden folders left out; a file counts only with the same name, size and time
(within two seconds), and only if exactly one fits. Otherwise (a browser on another device, two
copies, a file elsewhere) Obeya keeps a copy under its home (`files/<canvas>/`, at most 100 MB, in a
folder of its own under its name made one word) and the copy's path goes in. In the conversation
the path of such a copy shows as a link named by the file, which opens it in a new tab: shown, never
run as a page (no script of an HTML file runs); a PDF goes to the browser's viewer, as a card's PDF
does (see The files beside the demo). The agent gets the path as it stands.

The path goes into the field's text at the cursor while the field has it (⌘Z takes it back), else
where the cursor last stood or at the end, parted by spaces, in quotes where it has a space; the
focus stays where it was, so the microphone still sends rather than dictates. Dropped on the
microphone with no field to take it, the path waits beside the microphone under the file's name (×
removes it) and goes with the next recording; it moves into Obeya's field when the sidebar opens,
and back beside the microphone when it closes, as the screenshots do, while it still stands in the
field's text (the words around it stay there).
While a file is looked for or uploads the field shows "uploading …" and does not send, and a recording
waits for it (and for screenshots still uploading) before it goes. The image button's picker stays
for screenshots; its tooltip names dropping other files.

A recording nothing came of, or that Obeya refused, leaves the screenshots where they were. When the
connection breaks before the answer, the page asks Obeya by the recording's id whether it arrived,
and returns words and screenshots to the field only if not; the command's line then says "Obeya has
it; only its answer did not come through." instead of "That did not work".

### Pasted text

Text pasted (⌘V / Ctrl+V) outside a text field, with no file in the clipboard, goes where a
pasted screenshot goes: into the field in view (the open card's, or Obeya's sidebar's), at the end of
its text in a paragraph of its own, without taking the focus, so holding the microphone next sends
it with what is said. With no such field it waits beside the microphone, shown by its first two
lines (× removes it, the tooltip shows more), and goes with the next recording; several pastes wait
side by side, each its own paragraph. It moves into Obeya's field when the sidebar opens and back
when it closes, as dropped files' paths do, while it still stands in the field's text, and a reload
keeps it. What stood in the field goes first in the message, the spoken words after it. A file
copied in the file manager comes into the page as the file (Chrome hands it over, not its name):
it goes in by its path as a dropped one does (see Other files). Until the owner has pasted text
this way once, the line under the microphone names the key ("⌘V adds text, a screenshot or a
file"), on devices with a mouse or trackpad; the legend of keys lists it too.

### Text too long for a message

A message to an agent holds at most 20,000 characters (Obeya refuses a longer one as too long, not
as empty). Text pasted into a field (or on the canvas) that would make its text longer than that
goes in as a file instead: Obeya keeps it as a copy, `pasted-text.txt`, and its path goes in at the
cursor as a dropped file's does (pasted on the canvas, where pasted text goes: at the end, in a
paragraph of its own, see Pasted text), with a line under the field saying why while the path stands
there. Where the copy cannot be made (no
connection, say), the text goes in as text after all, and the field offers to move it as below. A text that grows too long
otherwise (typed, dictated, pasted in pieces) does not send: under the field a line names its length
and the limit, beside "Move into a file", which puts the whole text into a copy, `message.txt`, and
leaves its path in the field in place of the text. Words for a card's agent that Obeya refuses stay
in the field beside the refusal (whatever it refuses them for, with options picked or decisions on
findings too), so nothing written is lost by sending.

### Skills by `/`

In the field where a card's agent hears the owner's words (a task's, an idea's, a review card's; not
where the Coordinator reads them, nor on a Question card), `/` at the start of the text or of a word
opens a menu of the skills the agent can be asked for, as in Claude Code: the repository's, the
user's, those of the plugins the agent loads (Obeya's own for a worker) and Claude Code's own skills
(`/code-review`), in that order, each with its argument hint and the first line of its description;
not Claude Code's controls of a session (`/compact`, `/model`), which Obeya runs itself. A path
(`/src/ui`) opens none. What follows the slash filters: names that start with it first (also after a
plugin's prefix, `obeya:demo`), then those that contain it; the menu shows only while something
fits. The arrow keys mark, Enter, Tab or a click picks, Esc closes the menu and leaves the card
open. Picking types `/name ` over the word, as if by hand (⌘Z takes it back). The words reach the
agent as they are: Claude Code's skill tool takes `/name` in a message as the owner asking for that
skill, at the start or in the middle of a sentence. Until the owner has used the menu once (moved
through it with the arrow keys or picked a skill), a hint under the field says so while it has the cursor ("“/” asks the agent for one of its skills.").
The hint takes no room of its own: it shows in the gap between the field and what follows, which is
a little wider for that from the moment the card opens until the menu has been used. So gaining or
losing the cursor, or the agent's skills arriving, moves nothing on the card: a click on a button
below that takes the cursor out of the field would otherwise lose itself, its mouseup landing
beside the button that moved away under it (owner, 2026-11-21: hint in the gap over a line of its
own, which left an empty line under the field and still moved the buttons once the skills came).

Claude Code says which skills there are: Obeya starts it in the repository's read tree with the
agent's plugins and settings, asks for its commands and skills, and ends it without a message (no
tokens; a few seconds). A repository whose Claude Code configuration waits for the owner's trust
(see Trusting a repository's commands) offers the user's skills alone, as its agents get them; so does a review
card, whose agent reads none of the repository's settings. A list is kept for two minutes per
place; after that it serves while it is asked again. A worker on another machine gets this
machine's list.

### Marking screenshots

A screenshot still in a field opens ready to be marked: a drag frames a region, a click sets a pin,
in signal red with a white edge, numbered together in order (a pin in a red circle, a frame in a red
tab at its corner, so a small frame does not read as a pin). Undo (⌘Z / Ctrl+Z) takes back the last
mark, down to the unmarked image; Done, Esc or a click beside closes. A hint shows until the owner
has marked once. On closing, the browser draws the marks in and uploads the result, which replaces
the original in the field (which waits to send until it is uploaded); the agent only gets the marked
image. The marks are kept as shapes, so reopening (even after a reload) shows the original with its
marks and Undo still works. A sent screenshot cannot be marked. The server sees one more uploaded
image.

### Decisions

- **A long conversation shows its latest part, and the rest as the owner scrolls back** (issue
  #102, 2026-11-30): every message was laid out when the card opened and again for each line that
  came in, so a conversation of 400 messages took 1.2 s to open and froze the page 0.6 s per line
  on a processor six times slower than the owner's Mac; and only the latest 500 lines of the log
  ever reached the page, so a longer conversation lost its beginning, the task's text included.
  Rejected: laying out only the messages in view as the archive's list does (a message's height is
  known only once laid out, and the conversation keeps its end in view as it grows, which a list of
  guessed heights would make jump); loading the whole log at once (a phone on a slow line waits for
  a few megabytes it rarely scrolls back to). A find on the page (the browser's, or the app's own) finds only what shows.
- **A text too long for a message goes as a file** (owner, 2026-11-14): pasting a long log emptied
  the field and said "Please enter some text first.", since the length check answered as the empty
  one and the field cleared on any refusal. A pasted text becomes a file at once, as the owner asked;
  a long text written in the field stays there and offers to become one. Rejected: raising the limit
  (a log can be any length, and the agent reads a file as well as a message); cutting the text off.
- **Text pasted on the canvas waits beside the microphone** (2026-11-06), so a question or a task
  about it can be spoken at once, as with a pasted screenshot. Rejected: opening Obeya's sidebar with
  the text in its field, which takes the canvas from view and leaves speaking to it a second step.
- **A conversation, not the log** (2026-10-05). Rejected: both side by side. Workers answer notes
  with `reply`. Rejected: their last words before the owner's next message (often "Ich committe
  jetzt") and a small model summarizing each turn (cost on every turn). A note withdraws an open
  question rather than answering it, which would log a remark as a decision.
- **A planned card takes notes for its agent** (2026-10-30, GitHub issue #24): a scheduled task
  offered only to start it or to snooze it, so what the owner thought of meanwhile (what to watch
  out for) had to go into the task's text or wait for the agent. Rejected: notes only on queued
  cards; a field on a card just created, which offered two places for the
  task. Spoken words still go to the Coordinator, since „starte das“ and „stell das zurück“ are
  what is said to a planned card, and no agent is there yet to pass them on.
- **One layout for every card with a conversation** (2026-10-07). Rejected: a task stacking demo,
  buttons, feedback and conversation in one column, with the demo's question its own field and Send.
- **The task is the conversation's first message** (2026-10-08), so the conversation reads from the
  start (asked, done, added) and every card kind's starting point is in it. Rejected: a "Task"
  section on the left.
- **The last demo stays while the worker works again** (2026-10-08); **a demo report's question
  stays on its handover** (2026-10-09). Rejected: hiding the demo on feedback; moving the question
  to the newest handover, orange as if open.
- **Agent words kept long** (2026-10-09). Rejected: a 600-character cut.
- **The model named once, beside the conversation's heading** (owner, 2026-11-04): what the
  session reports, not what the settings asked for, since an alias (`opus`) or Codex's default
  only becomes a model there. Rejected: naming it on each of the agent's messages. **On the phone
  under the card's state** (owner, 2026-12-21, who found it nowhere there). Rejected: in the
  conversation's panel alone, which most cards open without; on the cards in the lists, which the
  canvas's cards do not name it on either.
- **Replies to one message** (2026-10-09; sheet 2026-10-15), the quote part of the draft.
- **Quoting marked text into the field** (owner, 2026-10-22): the owner often answers single
  sentences or parts of them and did so by copy, paste, quotation marks and " - " by hand. The quote
  is text in the field rather than a reply chip, so several can stand in one message, each followed
  by its comment. From what the card shows too, artifacts and an idea's brief among it (owner, same
  day): those are what the owner answers most often. Rejected for framed pages: reading the
  selection from Obeya's page, which a sandboxed frame of origin `null` does not allow.
- **An editable text shows formatted until clicked** (GitHub issue #53, 2026-11-04): an agent's
  proposal is Markdown with headings, lists and code, which showed as raw source in the field.
  Rejected: an edit button beside the text (one more control on every planned card, while the
  field's frame already says it can be typed in); formatting and source side by side (twice the
  room for the same text).
- **Code blocks copy at a click and wrap** (owner, 2026-10-22): marking a drafted text by hand was
  fiddly, on the phone above all. At the desk the button shows on hover (owner, same day), so it
  does not sit on every block; on a touch screen always, since there is no hover. The block wraps,
  since what it holds is mostly prose the owner reads before sending it on. Rejected: scrolling a
  long line sideways.
- **Order as the agent saw it** (2026-10-14): Obeya holds the words and passes them at the next
  step, so it knows where they were read and can take them back. Rejected: passing a note straight
  into the session; Obeya learned only at turn end what it took, and the SDK takes one back only by
  a control request.
- **Obeya's reply to a passed-on request where it came** (owner, 2026-11-12): an agent that asks
  Obeya (for a side chat's context, say) replies with what Obeya answered it, so its message belongs
  below that answer; the agent's steps up to the passing-on close above the answer, so it still
  follows the step that set it going. Rejected: the reply under the agent's next message, where its
  passing-on folds away (2026-10-29 until 2026-11-12): the agent's message then stood above the
  answer it built on.
- **Obeya's look-up apart from the agent's work** (2026-10-29): Obeya logs what it reads for a
  look-up on the card it was asked on, under its answer. Rejected: showing it in the worker's bubble
  at work, as if the worker read it; not logging it on the card (the owner would not see what the
  answer rests on).
- **Words read after an open question stand below it** (2026-10-22), also while it waits at the
  end. Rejected: holding them back until the owner answers, which keeps from the worker what it
  could take in at once.
- **Orange edge only for what is new, never for what arrived in view** (2026-10-17). Rejected: edges
  on answered questions (looked open) and on messages the owner watched arrive.
- **The conversation stays where the owner scrolled** (2026-10-20). Rejected: every agent step
  jumping to the end.
- **One rule for ended and for open questions on every card kind** (2026-10-21). Rejected: per-kind
  logic, which disagreed between field, phone, canvas and Coordinator.
- **Screenshots as images in the message**, so the agent sees them without a step. Rejected: files
  to read (only on a harness that hands words over with a tool result, which carries no images).
- **Other files go in by their own path** (owner, 2026-10-26), so the agent can also move or change
  them; a PDF dropped on the microphone opened in a new tab instead. A browser never tells a page a
  dropped file's path, so for a browser Obeya looks for the file by name, size and time, and the app
  takes the path from the system (owner's choice of both). Rejected: always a copy (the agent could
  not touch the original); the File System Access API, whose handles carry no path. The path is
  text in the field, so it reaches every agent through what already carries the owner's words and
  stays editable. Rejected: a chip per file beside the screenshots, which every way a message
  travels would have had to carry. The picker stays for images: on a phone it opens the photos.
  The paths go back beside the microphone when the sidebar closes (owner, 2026-10-26): they stayed
  in its field and a recording went without them. Rejected: the microphone sending the closed
  sidebar's words, which stay apart from it on purpose.
- **A spoken command takes the screenshots of its field** (2026-10-12). Rejected: a separate
  microphone store, which left pasted screenshots behind. **Obeya says whether a cut-off command
  arrived** (2026-10-16). Rejected: treating it as failed, or detecting a leaving page by
  `pagehide`; both sent screenshots twice. The microphone's screenshots move into the sidebar rather
  than hide (2026-10-17).
- **Marking: the gesture decides** (owner, 2026-10-14); frames numbered like pins (owner,
  2026-10-15). Rejected: a free pen (rough on a trackpad) and a tool switch.
- **The worker reports the app's address; the link shows only while it answers** (2026-10-16).
  Rejected: Obeya guessing ports (Docker listens elsewhere, only the worker knows the page), a mark
  on the canvas card, starting a parked app from the link. Only the reported port is forwarded
  (owner): more would need the worker to name them and keep their numbers here.
- **From the phone, the app opens through a proxy of Obeya's at its address for other devices,
  behind the pairing** (2026-11-20, the owner's report that "Open app" led the phone to `localhost`).
  Rejected: a `tailscale serve` entry straight to the app's port, which would serve the app
  (and a dev server's files) to everyone in the tailnet, shared devices included, without pairing;
  the app under a path of Obeya's own address, which breaks the app's absolute paths; plain HTTP on
  the machine's tailnet address, where the device cookie (`Secure`) does not go and the phone's
  browser allows no microphone. The app's own port number where free, so the address reads like
  the one the worker reported.
- **Apps open through a proxy at a host of their own on this machine too** (2026-12-11, after a
  security review): at `localhost` an app shared the browser's cookies with Obeya and every other
  app. Rejected: the host name without a proxy (an app checks `Host`, and dev servers refuse names
  they do not know); a path of Obeya's own address (one origin for both); trusting the workers'
  code with a cookie marked `SameSite` or `HttpOnly`. From another device the app stays at Obeya's
  name there, on another port, since `tailscale serve` gives a machine one name: the proxy keeps
  the device cookie from the app instead.
- **An app counts only with a listener of the card's own** (2026-12-11, the same review): Obeya probed and
  passed on to the phone whatever address a worker named. Rejected: any port on loopback (Obeya,
  databases and other cards' apps listen there as well), a port Obeya hands the worker (most dev
  servers and Compose files pick theirs), asking the owner about each address (they cannot tell).
- **A card's files are its result, in tabs beside the demo** (owner, 2026-10-21), named files first.
  Rejected: an open button per change-list entry (no place for the result, Markdown unread in the
  browser), Markdown formatted only in the diff overlay (the result hidden behind "Show"), a
  bundled pdf.js everywhere. A file opened from another device downloads; an answer's files do the
  same.
- **The demo's tab has no play mark** (a colleague's report, 2026-11-02): it is a tab, not a
  player. Rejected: a ▶, which read as a button that ought to start a video.
- **A named file outside the change is left out, not refused** (2026-11-04). Rejected: refusing the
  handover, which held the whole result back, also from a worker that never read the refusal
  (Codex's code mode drops a tool's result its script does not print).
- **Nobody is at work on a card that waits for the owner, though its background work runs**
  (2026-10-22). Rejected: showing the agent at work as long as such work ran, which read as if it
  were still working on the change.
- **On a phone, pdf.js draws a PDF** (2026-10-22): Chrome on Android shows an empty frame for a PDF,
  so the owner saw nothing of a PDF on the phone; Safari on the iPhone is no more reliable in a frame.
  Rejected: a tile that opens the file in the phone's PDF app (the result to judge would be one tap
  and an app away, unlike every other kind of file) and drawing pages on the server (no tool that
  runs on every platform). The desktop keeps the browser's viewer, which searches and selects text.
- **The change list is the row of tabs** (owner, 2026-10-21): files showed twice before, as a list
  across the card and as tabs below it. Rejected: tabs alone with the list folded away (what stays
  before "Discard changes" would no longer show at a glance, files without a view would be
  hidden) and tabs down the side of the file (they take the document's width).
- **Beside a demo and during the work, the changed files start folded** (owner, 2026-10-21): the
  owner works on requirements and judges the result by its demo and the files named as the result,
  not by reading the code; a dozen changed files above the video put the code in front, on the
  phone above all. The named files stay in view, being results themselves; a handover without demo
  or named files shows its files open, since some result must show. The size of the change stands
  with the folded list, so count, size and files stand together.
- **A card's layout does not change while it loads** (owner, 2026-11-04): on the phone the change
  list arrived after the video's poster and pushed the video down under the owner's finger. The
  server keeps the change's last read size with the card rather than the page waiting for the change
  before showing the demo (the video would appear late instead, moving what stands below it) or
  placing the change list below the demo (the buttons under it would move instead, and the phone
  would depart from the desktop). A change that differs from its last read size still changes the
  list once read (beside a demo only the count in its toggle); a card whose size was never read, once.
- **Claude Code lists the skills, and the owner's `/name` reaches the agent unchanged** (2026-10-30,
  GitHub issue #27). Rejected: Obeya reading the skill directories itself (plugins, marketplaces,
  the account's and Claude Code's own skills: Claude Code's discovery to rebuild and keep up with);
  the list of a running session alone (none for a card waiting to start or done); passing a message
  that starts with `/name` to Claude Code as a slash command (Obeya says what the owner's words are,
  a note on a handover, say, so they never start the message).
