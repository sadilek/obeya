## Card lifecycle

A chapter of the [design doc](../design.md), whose header says how it is written.

A card is created by the owner (voice or canvas) or proposed by an agent, worked on by a worker,
handed over with a demo, approved, and lands; finished cards go to the archive.

### Proposals

A worker proposes a card with `propose_card` (see A worker's tools). Its text is written for the
agent that will take the card on, as the owner would write a card (no "I", other cards named by
their title). Apart from it come a reason, for the owner only, beside the card that proposed it, and
what the owner has to decide, as questions with options. The owner can edit the proposal and pick
options on it; "Dismiss" takes it off the canvas, with "Undo". "Accept and start" starts it like a started planned card, through the
Coordinator; "Accept" only plans it. Accepting writes the questions into the text, picked ones
under "Decided:", the rest under "Open questions:", so the new worker reads what is settled and
asks the rest. The picks also stand ticked in the conversation as the owner's answer: shown as
"Left open.", a question they had picked an option for looked as if the click had dropped it
(2026-12-11).

Obeya proposes cards of its own too ("Proposed by Obeya"): the work retrospective's, and the card
that fills in the settings of a repository that has none (see Canvases). Where the owner turned it
on, new issues and pull requests come as proposals too (see Proposals from the forge in The canvas).

A proposed idea ("✦ Proposal · Idea") is for something to think through first: "Accept and
discuss" makes it an open idea whose exploration agent opens the discussion with the text and its
questions; "Accept as a task" plans it as a task. "Discuss as an idea" on a proposed task
makes it an open idea the same way, whose agent hears that it was proposed to be built and the owner
wants to think it through first; by voice, „erst als Idee besprechen“.

#### Proposals from outside

An agent outside Obeya proposes a card through the inbox in Obeya's home (see Cards from outside in
Running Obeya): a task or an idea, with a reason and a start time where it gives them, no questions.
It is placed at a free spot of its canvas and reads "✦ Proposal from outside · Claude Code in
~/Documents" on its face (the agent as it named itself, else "An agent"; the folder it worked in,
the home as `~`), and its panel "Proposed by Claude Code in ~/Documents, outside Obeya." with the
reason. It is checked against the cards there like a worker's (see A proposal another card is about
already), but whatever the check finds, it appears: where a card is about the same, the proposal
says "Obeya holds this for the same as “…”:" with that card's link and why, and the card there gets
nothing of it, since an addendum would reach its worker without the owner; the owner dismisses the
proposal or takes it on, and then its task is its agent's in full. Where the owner had dismissed
that card, the proposal says so. One that shares a part names that card as a worker's does. The file
says what became of it, in place of a proposing card's conversation. Accepting it is the same as a
worker's proposal; the card keeps where it came from. That a file only ever becomes a proposal is
what keeps an agent outside, talked into it by content it read, from starting agents: only the
owner's "Accept" plans the card. For the same reason a worker whose own proposal is about the same
as one from outside that is not accepted, or shares a part with it, hears that card's number only,
not its title or what the two have in common, and so does the agent of a card that names one; none
can snooze until it.

#### A proposal another card is about already

Agents at work at the same time come upon the same fault, so before a worker's proposal becomes a
card, a read-only session of the small jobs' group compares it with the repository's open cards
(proposals, ideas, planned, at work, waiting; workstreams too) and those finished or dismissed in the
last three days, on whichever canvas the repository is. It gets the proposal's start time, the card it
comes from and the proposal it replaces, reads a card whole before it calls the proposal its
duplicate, and is told that in doubt a proposal is new: a wrong duplicate loses a finding. What comes
of it:

- **New:** the card appears.
- **It shares a part with a card:** the card appears with that card's link and what the two have in
  common, which its agent reads too. A follow-up (checking again later, going on from finished work)
  is new, no duplicate.
- **A card is about the same:** no new card. A proposal, an idea or a planned card gets what the
  proposal adds under its text, apart from it, under "Also reported by …" with a link to each card
  whose agent reported it, and its agent reads that with the task; an idea's agent that has begun
  hears it with its next message, a worker at work with its next step, where it stands in the
  conversation. With nothing to add, the card only says who reported it too. Work handed over or
  finished gets nothing added, and makes a proposal a duplicate only where it covers all of it; a card
  handed over or rewritten while the check ran only counts as sharing a part. What the owner dismissed
  (a dropped idea too) does not come back as another agent's proposal within the three days. Either
  way the proposing card's conversation says with a link where the finding went.

The worker waits for the result, which is the tool call's: the number of the card that is there, its
state, and why the two are the same. Where it disagrees, it proposes again with `distinct` (that
card's number and why its own is something else): the card appears unchecked with the reason, what was
added to the other card is taken back, and an agent that has heard it hears that it is not its task.
Withdrawing a proposal that became an addendum takes the addendum back.

Proposals for one repository are checked one after the other, so that of several made at once the
later ones meet the first. A check that takes more than 90 seconds, the wait for those before it
included, fails, or meets the usage limit lets the card appear unchecked. The owner's own cards, and
proposals from the forge and of Obeya's, are not checked; those from outside are.

#### A proposal that starts later

A follow-up that can only be done later (whether a bank has registered a form, two weeks on) is a
proposal with a start time (`start_at`), not a sentence in a handover where it goes under. The owner
decides on it now, and the card starts by itself at the time. The time stands under the proposal's
text with "Change" (the "Later …" menu, with "No set time"), and on the canvas card after its
state ("starts …"). Its one button, "Accept", plans the card and snoozes it until then, the
proposal's reason as what it does then; at the time it starts like a started planned card (see
Snoozing a card), at once if the time has passed. Its worker hears when the card was set to start
and that it is that time now, so "in two weeks" reads as due; it checks what it can and asks the
owner for what only they can see. A rework keeps the time; accepting only as planned, or as an idea,
drops it. Starting after another card is done is the plan's order, not this.

#### A proposal its agent takes back

A worker takes back its own proposal with `withdraw_proposal`, or replaces it with `propose_card`'s
`replaces`, naming it by title (Obeya matches the card's latest proposal of that title, case, quotes
and markdown aside, and otherwise answers with the list of its proposals). A proposal still open goes
from the canvas at once, also mid-rework, and the proposing card's conversation says so. It is kept
as deleted with the mark, so the retrospective does not read it as dismissed by the owner. One the
owner accepted already is only marked until it is finished: its card reads "Replaced by “…”" or
"Withdrawn by its agent" and needs the owner, and its panel says by what and why, with "Remove" (as
"Delete", with an undo) and "Keep". A finished card stays as it is.

#### Reworking a proposal by words

Instead of editing a proposal by hand, the owner may say or type what should change (its field "What
should change?"). With the proposal open, the words go straight to a read-only agent of its own
in the card's repository, the reviser, without the Coordinator or an undo window. It rewrites title,
text, reason and questions by those words and keeps the rest; a question the words settle goes, its
decision into the text. What the words ask of Obeya (accept or dismiss it, a rule, another card) it
passes on with `to_obeya` (an accept passed on that way waits for the rework, as the button does);
what they only ask („Was würdest du nehmen?“) it answers, leaving the
proposal as it was. Words about a proposal that is not open go to the Coordinator.

Screenshots with the words (see Screenshots) reach the reviser along with those already on the
proposal and those shown earlier in its conversation (at most twelve, newest first); it names those
that go with the task (dropping one it kept before, if the words make it obsolete), which then show
with the proposal's text and are the task's once accepted.

The conversation stands beside the proposal as on an idea, its open questions at the end, a settled
question where it was asked (see The conversation). Options picked and sent ("Answer") go to the
reviser at once; accepting instead takes the picks into the text. While the rework runs the proposal
shows "Being reworked" (on the canvas card in place of its state, which the kind line already
names), cannot be edited or accepted with "Accept" alone, and does not count
as needing the owner; words said meanwhile wait for the next rework. Then the conversation shows the
reviser's reply, "Proposal revised." when the text changed, and any new questions. A reviser
that ends without a text leaves the proposal as it was, with the error; a rework running at a
restart starts again.

"Accept and start" (and "Accept and discuss", "Discuss as an idea") does not wait for the rework,
like "Build it like this" on an idea: clicked during one, the proposal is accepted once the new text
is there, unless it still has questions, in which case it stays a proposal and the conversation says
why. Meanwhile the button reads "Starts after the rework …" with "Don't accept after all", and the
canvas card's state line adds "then accepted". Accepting by voice during a rework is refused (see
Commands to the Coordinator).

### At work

`working`: the worker leases a workspace, implements, runs the checks the repository's settings name,
and records the demo.

### Waiting for approval

`waiting: demo`: the card carries the demo (see The demo on the card); the owner approves or gives
feedback. Whatever the owner writes or says on the card goes to the worker at once, and the work
still waits for approval: while the worker takes the words in, the card is at work ("Agent works
on your message", not counted as needing the owner), "Approve" stays (clicked now, it waits for
the reply: see Approved while the agent is at work), and a change the words call for comes as a new
handover. Words asking Obeya for something (gib frei, a follow-up) the worker
passes on with `to_obeya`.

When the turn ends, the card is the owner's again. Without a new demo it reads "Agent
answered, waiting for you" instead of "Demo ready"; a new demo reads "Demo ready" again. Only
words for the owner count as an answer (a reply, what the worker says, Obeya's result of
`to_obeya`), from this turn; an answer to earlier words does not count. A turn that ends without any
(an error, the session ended) leaves the card at "Demo ready", and the conversation says the agent
stopped without answering. A turn that ends with words for the owner while only the app it serves
for them to try runs on also gives the card back: only that app shows as running. Background work
the worker waits for (a test run, a render it said a new handover waits for) keeps the card at work
until it wakes the worker and its turn ends, words or not, and so does any background work after a
turn without such words. The app is what the worker started in the turn in which it said the app
runs (`app_running`) and still runs then: nothing else tells the two apart, so a worker names the app
again each time it starts it anew.

A question in the demo report is an open question like a worker's (see Questions go to the owner),
with its options and the worker's pick.
The card's one field (see The conversation) takes the answer and feedback together; the worker hears
them as the answer, and the card is at work while it takes them in, as after feedback. A restart
resumes that turn like a working card's.

#### The handover report

The worker's summary is its handover in the card's conversation, not repeated under the demo: the
first says what changed for the user and what the owner needs to know, in a few short paragraphs at
most; a later one only what the conversation has not said yet, often a sentence. A reply to a note
that changes nothing ends the turn by itself, without a new handover. Whoever reads the card's report
outside its conversation (a follow-up's worker, the Coordinator, a prototype's idea, a shared page)
gets the whole of it: the first handover, then "Later in the conversation:" with the replies and later
handovers in order. A problem beyond the task is a proposal, not a line in the report.

### Approval and landing

Where work lands through pull requests, the approve button reads "Approve (PR)": the card goes
`in PR`, its worker opens the PR (until then "Approved · agent opening the PR"), and Obeya carries
it through to the merge, which it does itself unless the settings leave the merge to people on the
forge (see PR loop).

Where the settings allow it (`direct`), "Straight to main" beside it pushes the work onto the
default branch without a pull request, review or the PR's CI (see How work lands); only the button
does, never words to the Coordinator. Where work lands on `main`, approval lands it at once.

A review card, a contributor's pull request (see Review cards), reads "Merge (PR #5)": Obeya merges
the head its worker reviewed, and the card is `live`; while a change request waits for the
contributor it is `in PR`, "Waiting for the contributor".

An approve click folds the card at once without waiting for the server: the canvas card says what is
under way ("being approved …", "being pushed straight to main …"; a review card "merging …"), no longer counts as needing the
owner and is skipped by Tab, which goes on from the place of the card it opened last. A message with
a spinner stands above the microphone, which the answer turns into the confirmation or, when the
landing is refused, into the reason, with the card waiting for review again; a restart that cut the
landing off gives the card back the same way.

#### Approved while the agent is at work

An approval given while the worker is still at work on the owner's words (taking them in on its
handover, or in a turn of its own that has not handed over) waits for its reply, as "Build it like
this" waits for an idea's: whatever the button ("Approve", "Approve (PR)", "Straight to main", a
review card's merge or "Push only", by click or by word through the Coordinator or the worker's
`to_obeya`). The reply often changes the work (the owner asked for one more fix), and work that
landed without it would be what the owner did not approve. Meanwhile the panel stays open, the
button reads "Approves after the reply …" ("Pushes after the reply …") with "Don't approve after
all" beside it and a line below that says what happens then, the canvas card reads "Approves after
the reply", and the conversation says what waits. The worker hears of it with its next step. Once its turn is over (with a new handover or
words for the owner) Obeya carries the approval out as clicked, with the work as the branch holds
it then, and the landing goes as any (refused, the card waits for the owner again). If the worker
asks the owner something instead (a question, a permission, a question in its new demo report), or
its turn ends without a reply (an error, its session ended), nothing is carried out, the
conversation says why, and the owner decides again. On a review card, whose merge goes out with the
head its worker handed over, the same holds where the worker changed its workspace without handing
over again. The approval waiting
holds across a restart, which resumes the worker's turn (or carries it out, where the turn had handed over already) (2026-11-18: an approval straight to main
went out without the fix its worker was still making, and main's CI stayed red).

Options the owner picked for the question in the demo report and did not send go with the approve
click, whichever button it is (the ones above, in a fork either choice, in a folder without git),
as they go with "Accept and start" on a proposal: the worker hears them first, as the owner's answer
that comes with the approval, they stand ticked at the question in the conversation, and the
approval waits for the worker's reply as above, the panel open meanwhile. Options not among the
question's are no answer, and the approval goes through at once (2026-12-14: an approval clicked
with an option picked landed the card, and the worker never heard the answer).

### Taking back an approval

An approval clicked by mistake can be taken back while it still stands for something: on a card in
its pull request, live on the canvas, or at work on what kept its approved work from landing. The
button says what it will do, since that differs by where the work is: "Take back approval (close PR
#42)", "(revert on main)" or "(rollback PR for #42)"; on a card at work only "Take back approval".
It shows only where it applies, and waits eight seconds for "Undo" before Obeya acts, since it sets
a lot in motion.

- Work held for the worker's next handover (see How work lands): the approval goes, and that
  handover waits for the owner like any other.
- A pull request not merged yet: Obeya closes it (and the card's further ones) without a merge, its
  branch left as it is; the card waits for the owner again with its demo. A pull request reported
  after that is refused.
- Work that landed without a pull request: Obeya puts a revert commit on the default branch the way
  the work got there, landed on the local main or pushed straight to the remote's. The commit takes
  back exactly what the work changed (`base..commit` as the landing recorded it), whatever landed
  since; where later changes touch the same lines, nothing is reverted and the card, still live,
  names the files.
- A merged pull request: Obeya pushes the revert to a branch of its own and opens a pull request
  ("Revert …", "Reverts #42."), which it watches and merges like the card's own, its worker tending
  review comments and failed checks; the card is in its PR meanwhile, marked as a rollback. Closed
  without a merge, it leaves the work on main and the card live again. What it reverts is what the
  merge brought: one commit for a squash or a merge commit, several for a rebase merge, of which the
  forge names only the last; Obeya tells them by the pull request's head as merged (the commits
  below the merge whose change together is the head's).

Once the work is off the default branch, Obeya puts it back onto the card's branch as one commit on
top of the default branch with the work's commit messages, and the card waits for the owner's
approval again with its demo: approving it lands the work again, feedback reworks it. Where the work
no longer applies there, the branch stands on the default branch alone and the worker brings it back.
The worker hears what happened (its session resumed where it had ended) and undoes what it did after
the landing that presents the work as done, such as closing an issue. A worker still finishing after
the landing stops first. Review cards (the contributor's pull request), prototypes and work that
changed nothing have no approval to take back, nor do cards whose work went out in pull requests in
several repositories, or landed on `main` and is in a pull request in another repository too, or
whose merge the forge did not name (then nothing tells what to revert).
A restart waits for a revert under way; one Obeya was stopped in all the same finishes on the next
start where the work was off main already, and otherwise leaves the card live, saying so.

### Live and done

Merged (or landed on `main`) → `live`. The demo stays on the card. The worker hears that its work is
on main and may finish what waited for that (see After landing).

Work that changed nothing in the repository (a demo, an analysis, an answer) has nothing to land,
and hands over without a demo where there is nothing to show (see Demos):
when the handover finds no commits of the card's own (measured as in Scheduling) and nothing
uncommitted, the button reads "Close" with a line that no pull request follows, and approving makes
the card `done` ("Done"). The handover's answer tells the worker what the button will do, as
Obeya sees the branch (close the card, or land the files it names), since a worker knows the commits
it made, not those its branch carried from before. A worker whose branch emptied after the approval
closes the card with `close_unchanged`, refused while the workspace holds changes.

Work that went onto pull requests open already instead of onto the card's branch (a fork's pull
request to the original the worker pushed onto, one it opened in another repository) is named at the
handover (`ready_for_review`'s `pull_requests`), refused while the branch holds work, which lands
with the approval instead. The card shows each ("PR boris/bridge#82 · open"), the button reads
"Approve, follow PR" with a line saying that the card follows it until it is merged and nothing
lands from the branch, and approving puts the card in that pull request instead of making it
`done`: the watcher follows it as the card's own (several side by side; see PR loop), its commits
published as on a branch of the owner's (see A branch of the owner's), merged by Obeya where the
owner's account may push to its repository, else by its maintainers, and the card is `live` once
all are merged. The approval cannot be taken back: the work is public in the pull request. A
handover without them closes the card as before.

Work that landed on `main` and also needs a pull request in another repository, which its worker
opens after the landing and reports with `pr_opened` (see PR loop in Landing), puts the card back in
that pull request: it is in its PR again, its landing stands and nothing lands again, and it is
`live` once the pull request is merged, the worker hearing so as after any landing. For the cards
waiting for it (the Coordinator's waits and the owner's arrows), its work counts as landed
throughout, so they start at the landing as for any card, and none is held again. Closed without a
merge, the owner keeps the work on `main` alone or has it opened again; "Stop" while the card asks
about it makes the card `live` with its landing, the pull request no longer followed. Its approval
cannot be taken back while the pull request is open or merged (the work is in two repositories),
only once the owner kept the work on `main` alone.

A finished card an agent worked on keeps its field: a question there resumes that agent (see
Questions after the work).

### Archive

The owner archives a finished card ("Archive" on it, its archive button on the canvas, all
finished ones at once in the archive, or by asking Obeya, which takes the same cards); a prototype goes there when it ends (see Prototypes). A
stopped task ("Stopped") can be archived one at a time, for the owner to come back to, beside "Start
again" and "Delete"; not while it waits to start, nor while its workspace holds work that has not
landed or a clone keeps its branch since its workspace was taken, which would lie unseen in a clone
(the button is greyed and says why), unless its repository does not run on the canvas (see
Repositories and configuration). A stopped card opens like a card an agent worked on, the task
as its conversation's first message.

The archive (its button in the bar, or `A`) drops down like the queue: archived cards on a timeline
by day, newest first, labelled with their kind or state unless plain tasks. One unfolds as on the
canvas and can go back to its place; an ended prototype only shows, read-only, how it ended. A
search field, focused on opening, kept between openings and always in sight (only the list under it
scrolls), filters by every typed word (case and accents aside) in title, text, summary, last status,
open question, a proposal's reason or label, and a project's goal and workstreams, marking the words
in the titles. A word that is a card number (`K42`, also typed `K 42` or `K-42`) also finds the card with
exactly that number, whose row then names it: the owner and the agents name cards by their numbers,
and the number is in none of those fields. A bare `42` stays a word of the text (a year, a port). The bar's search finds cards on the canvas and in the archive the same way (see The
bar). The list stays under the dim while a card from it is open, so the card folds back into it; a
card opened from its address scrolls its row into view first.

The archive grows to thousands of cards and stays quick: the page asks the server for 50 cards at a
time, the next ones as the owner scrolls towards the end of those it has (and as far as a card
opened from its address, whose row it scrolls into view), and the server searches the archive for
the filter, a page of what it found at a time (see Running Obeya). Of the cards that came, only the
rows in view and a margin around them are on the page, the rest held as space of their height
(measured once shown, estimated from the title before), with the row at the top kept in place as
rows above it get measured. The page reads what it shows again, as far as the owner had scrolled,
only when the snapshot's mark of the archive changed (any row it is made of: an archived card, a
workstream of an archived project, a prototype of an archived idea), not with every change on the
canvas; an archived card or project open then is read again too, and closes if it left the archive.

#### Marked to check by hand

Some work needs the owner after it landed: something to check by hand on a server, a note to
themselves. A task of the owner's whose work they approved (approved, in its pull request, live or
done) offers a checkbox beside its "Archive", "Keep out of the archive until checked by hand";
before that the card has decisions enough, and the server refuses a mark. Ticked, a field for the
note opens under the row, saved as typed (it says so, and that unticking ends the mark), with no
button of its own; unticking removes the mark and its note. A mark once set keeps its checkbox in
any state the card goes to (its approval taken back, say). While marked, the card stands out on the canvas
however finished it is: not pushed back like other finished cards, a top bar and stock of their own
colour, and "⚑ To check" with the note in place of its text line (in the minimap too). It stands in
"Needs you" (the phone's, and the navigation's), after the cards that need the owner, and counts
there like them. The archive does not take it: its "Archive" is greyed and says why where the archive
would take it otherwise, its archive button on the canvas is gone, "Archive n finished cards" leaves
it out and does not count it, and nothing archives it by itself (a task planned as a project stays
where it is, and its project stands where a new one does). Nothing else changes: the card's state,
its landing and its agent go on as without the mark, and the agent never hears of it or its note.
The Coordinator's list of cards holds a marked card however finished it is, with the mark and the
note, so the owner can ask which cards are left to check.

### Projects end

A project's work is done when every workstream in its plan doc is ticked on the default branch, or
when the doc is deleted once every workstream was ticked or its card had landed (the last workstream
often takes the doc away with it). A workstream still at work then (or its worker finishing after the
landing) keeps the project at work until that worker is done. Done, the project stays on the canvas
in its place, saying so, with "Archive" in its head while the pointer is over it and "Archive the project" in its sheet; the
owner archives it from there or with all finished cards at once (see Archive). It moves into the
archive with its workstreams, which are not listed on their own, and its sheet there offers "Back onto
the canvas". A doc deleted before its work was done (dropped, or renamed into a new project) takes
its project into the archive at once, for good. Opened from the archive, a project's sheet shows
read-only the goal and workstreams as the doc last stood, each workstream with its conversation and
demo; on the canvas, a project whose doc is gone shows its doc as it last stood too. When the file
comes back on a finished state of main (not for the moment a pull or rebase shows another, see Read
tree), or gets an open workstream, the project returns to its place.

Every project's sheet holds its conversation with its project agent (see Asking in a project's
sheet), lists its decisions and links the idea or task its plan doc came from (see Deciding).

### Decisions

- **A proposal is written for the next worker, with its reason and questions apart.** Rejected: one
  first-person text with the questions buried in it, which went to the next worker as if the owner
  had written it.
- **Obeya checks a proposal for duplicates, and its agent can object** (2026-12-16). Duplicates came
  from agents that reported the same fault within minutes. Rejected: the agent looking the cards up
  itself (two proposals came eight seconds apart, and it would hang on every harness following the
  instruction); the check deciding alone (a fault that only looks alike would be lost); a card marked
  "probably a duplicate" (the cards still pile up). Over a canvas with about a hundred cards to
  compare, a check took 5 seconds on average, 13 at most.
- **A proposal the owner talks about is rewritten by an agent of its own** (2026-10-06). Rejected:
  the proposing worker (may be gone or busy) and the Coordinator's quick turn (a whole card text
  would slow every confirmation).
- **On an open proposal, the owner's words go straight to its reviser** (2026-10-14), as on any card
  with an agent. Rejected: the Coordinator reading them first, which delayed the rework by the undo
  window.
- **The reviser replies, and a settled question stays where it was asked** (2026-10-14). Rejected:
  a silent reviser, after which the owner who asked about a question saw neither it nor an answer.
- **Accepting a proposal does not wait for its rework** (2026-10-06): whoever answered the last
  question knows starting comes next. Rejected: a disabled button.
- **An agent takes back its own proposal** (2026-10-17): an accepted one is only marked, since the
  owner chose it and work may be under way. Rejected: a new proposal saying it replaces an older one;
  the owner started both.
- **A follow-up due later is a proposal with a start time** (2026-10-21), so it does not go under in
  a handover. Rejected: the proposal coming back at the time (the owner decides twice); the worker's
  card staying snoozed after its handover (the approval would hang for weeks); a calendar entry (it
  only reminds, where the card's agent can check part of it itself).
- **A proposed task can be taken as an idea** (2026-10-16), to discuss and prototype it first.
  Rejected: only the proposing worker deciding whether a proposal is an idea.
- **Feedback keeps the approval** (2026-10-08): the owner's words reach the worker at once and the
  approval stays at hand. Rejected: sending the card back to `working` until the next handover,
  which took the approval away and held the feedback for "Undo" like a command.
- **Only words for the owner count as an answer** (2026-10-19). Rejected: counting any end of a
  turn, which left "Agent answered" under a question no agent had seen.
- **An answer given while only the app it started runs on gives the card back** (2026-10-28,
  narrowed 2026-10-29). Rejected: keeping the card at work as long as any background work of that
  turn ran, which showed an agent at work on the owner's words for hours while only the test server
  it had restarted for them ran; and giving the card back whatever background work ran, which read
  "waiting for you" while the tests and render the agent had said it would hand over after still
  ran. The app is told apart by `app_running` rather than by the work's duration or the agent's
  words: the SDK says neither which task serves what nor whether the agent waits for it.
- **A demo a worker reworks after an answer is at work, not the owner's** (2026-10-07). Rejected:
  keeping the badge, where a worker paused for a restart was never resumed.
- **A later handover says only what is new; a reply that changes nothing ends the turn**
  (2026-10-15, 2026-10-16): the owner has the rest in the conversation. Rejected: calling the
  summary the whole report, and a reply that told the worker to carry on; both made handovers repeat
  the reply just before them.
- **An approval can be taken back, also after the landing, by reverting the work the way it
  landed** (2026-11-12, GitHub issue #90): a mistaken approval is often noticed only once the work is
  on main. The button names what it will do (closing the PR or a rollback PR, a revert on main), as
  the owner asked, so the click is never a guess. Rejected: taking back only until the landing (the
  issue asked for undoing the PR too); pushing a revert straight past a repository's pull requests
  (its review and checks are what the repository wants); a "revert of the revert" commit on the
  card's branch for the next approval, where the work's own messages read better.
- **An approve click folds the card at once.** Rejected: the card staying open with no sign of the
  click until the push was through.
- **Work without a change ends in `done`, not `live`** (2026-10-02). Obeya reads it from the
  workspace, not from the worker's word. The owner still approves it: its demo or summary is the
  result. Rejected: waiting in `in PR` for a PR that never comes.
- **Unchanged work that went onto a pull request is named at the handover** (2026-11-13). The worker
  names the pull requests with `ready_for_review`, so the owner sees before approving that the card
  will follow them, and the approval needs no further turn of the worker; its briefing and tools say
  what the approval then does, so it offers the owner nothing Obeya would not do. Rejected:
  accepting `pr_opened` on a card already `done` (its dependents may have started, its page gone
  out); asking the worker after every approval of unchanged work whether a pull request follows,
  which keeps every demo and analysis waiting on a turn.
- **A finished card keeps a field for questions to its agent** (2026-10-08).
- **What the owner archives**: only their own finished cards, ideas once parked or dropped (a parked
  idea's result may have been used outside Obeya, 2026-10-15), and stopped tasks (2026-10-15).
  "Archive n finished cards" takes projects whose work is done and leaves ideas alone, as well as Question cards (done when the owner
  says so) and a task whose agent still finishes after the landing; its button counts exactly what
  it takes, by the same rule as the server, or it offers a click that archives nothing (2026-11-04).
  A workstream goes with its project. Archiving
  keeps the card's position, demo and log.
- **Marking a card to check by hand is the owner's alone** (2026-11-20): a note on the card and a
  hold on the archive, outside the card's states, so the work counts as done for everything that
  waits on it and its agent is not kept or woken. Rejected: a state of its own after `live` (every
  rule that reads finished cards would have to know it), and keeping the card out of the archive by
  leaving it unapproved (its work would not land, and what waits for it would not start). Offered
  only once the work is approved (owner, 2026-11-21): before that the card waits for the owner
  anyway, and one more button there is clutter. A marked card stands in "Needs you" (owner,
  2026-11-21): it waits for the owner, and on the phone the "Done" list would fold it away. A
  checkbox beside "Archive" that names the archive (owner, 2026-11-21): it says what it holds back,
  mass archiving included, and the note needs no button. Rejected: a "Mark to check" button with a
  box at the top and "Checked, remove mark" under the note (unclear what the button does, and the
  note read as if it waited for that button), and "manual review" (taken for the review of the
  agent's work).
- **The archive's list keeps only the rows in view on the page** (2026-11-03): with 800 archived
  cards it held about 4,700 elements, and every change on the canvas (an agent's status line) read
  the whole archive again (2 MB) and drew every row anew, about 150 ms each while the list was open.
  Rejected: pages loaded from the server as the owner scrolls, which would move the search to the
  server and leave the cards that open from the archive or by their address without their full
  data.
- **A project whose work is done waits on the canvas for the owner to archive it** (2026-11-07,
  issue #70): taking it off the canvas with the last landing made the whole project vanish when one
  workstream finished, and the owner had to look for it in the archive. Rejected: archiving it
  automatically after a delay (it still vanishes unasked). A doc deleted before its work was done
  still ends its project at once: nothing of it is left to look at, and a renamed doc would leave a
  husk beside its new project.
- **No card goes into the archive while its worker finishes after the landing** (2026-10-16):
  workers are looked up among the cards on the canvas, so the worker of an archived card never ended
  its turn and held its clone out of the owner's sight.
