## Landing

A chapter of the [design doc](../design.md), whose header says how it is written.

### How work lands

In a folder without git nothing lands (see Folders without git). Elsewhere the setting `land`
decides (see Repository settings), read at each approval: `pr` sends the worker into the PR loop;
`main` brings the branch onto `main` (below) and fast-forwards the local checkout, and the card is `live`.
Unset, it is `pr` where `origin` is on GitHub (github.com or a subdomain, Enterprise Cloud's
`*.ghe.com`, or a host gh is logged into: one in gh's `hosts.yml`, or `GH_HOST` with a token for it
in the environment; not `gh auth status`, which checks each login over the network), else `main`: on another forge the
agents can open a PR only with the repository's own tooling. A card whose own branch changes `land`
or `direct` (the settings card, say) lands as its branch says unless the machine's settings
override it; the handover records how, so the approve button says so before the click. Where such
a branch sends the work out as a PR from a repository that lands on main, the watcher follows it
once the worker reports it.

The branch goes onto `main` as the local checkout has it, also from a clone whose `origin` is the
remote (one listed in the settings, or made while work went out as pull requests): what other cards
landed there and nobody pushed yet is under it, so the fast-forward cannot fail for a diverged
`main`; the clone fetches that commit from the checkout only where none of its branches stands on
it. With `push` (see Repository settings), Obeya then pushes the local `main` to `origin` within the
same landing, never forced, so a `main` shared there is current right after the approval; the log
says "Pushed to origin/<main>". The push carries all of the local `main`, also what landed earlier
and was not pushed. A refused push (`main` moved on `origin`, protection, rights) does not undo the
landing: the card stays `live`, its conversation shows why as an error (the remote's own words and
git's reason, without the command; where `main` moved on `origin`, that it has commits the local one
lacks, which Obeya never pushes over), a line above the microphone says it too, and the worker hears
that its work is not on `origin` yet. The next landing pushes again. A push gets two minutes, so a
remote that does not answer holds up no other landing for longer. A branch that builds on `main` already lands as it is. One with merge commits (another
repository's line merged in, say) is never rebased or squashed, which would flatten its merges or
rewrite the commits they brought in: where `main` moved on since it left it, it merges into `main`
with a merge commit ("Merge branch '<branch>' into <main>"), and where that conflicts, the worker
hears to merge `main` into its branch. Any other branch is rebased onto `main`; commits that
conflict one by one but not as a whole land squashed. Where `main` moved meanwhile (a commit made in
the checkout by hand), the branch is brought onto it once more. The last commit landed for a card
with a shared demo carries the trailer `Demo-Video: <url>` (see Publishing on approval), unless a
remote has that commit already (a branch moved forward to another repository's commit): amended,
it would land as a copy, so it lands as it is, without the trailer. Uncommitted
work or a real conflict sends the card back to its worker with the approval kept: its next handover
lands by itself, without a new demo. A local checkout found on another branch (or none), because an
agent worked in the project folder instead of its workspace or the owner switched it, Obeya switches back to
`main` itself where nothing there is uncommitted or untracked, no merge or rebase is under way and a
detached `HEAD` stands on a commit some ref holds; the card's log says from where, and the worker
hears it with the landing, along with commits on that branch that `main` lacks, which may be its own
stray work. Otherwise that goes to the worker as uncommitted work does, with what is in the way:
the owner gets no git instruction for a checkout an agent may have left so (2026-10-30). What blocks
the landing outside the work (local changes in the checkout the
fast-forward would overwrite, a push the remote turns away) goes to the owner, the card back in
review; its worker hears so with its next message, unless the work has landed by then, so it does
not answer the owner as if the approval had not happened.

A pull request needs its base on `origin`. Where the checkout knows no main branch of `origin`
(a clone of an empty remote, whose first commit Obeya made: see Setting up git in a folder) and
`origin` confirms it has none, Obeya pushes the local main there at the approval, never forced, so
the worker's pull request has a base; the card's log says so. A refused push goes into the log as an
error, and the worker hears why with the approval. Where `origin` cannot be asked, nothing is pushed
and the pull request goes as it would. Until `origin` has the main branch, a card's clone starts from the
checkout's main instead of `origin`'s.

Where a `pr` repository's settings allow `direct`, the owner may approve "Straight to main": in the
card's clone or worktree Obeya fetches, rebases onto `origin/<default>` and runs `git push origin
HEAD:<default>`, never forced. A push refused because the branch moved is rebased and pushed once
more; any other refusal (protection, rights) goes to the owner, the card back in review. Conflicts
go back to the worker as above, and its next handover is pushed directly too. A card already in its
PR does not switch. The local checkout is left alone; the read tree is refreshed at once, so plan docs
the card adds show as projects, and the worker hears its work is on main. Obeya does not watch the CI
on the default branch.

Landing runs git without blocking the server. Landings of one repository run one after the other;
a card whose work is landing refuses another approval, and a restart of Obeya waits for it. The
click ends the owner's turn at once (see Approval and landing).

### PR loop

On approval the worker opens the pull request the repository's way (its skills and conventions, a
description for readers who have not seen Obeya) and reports it with `pr_opened(url)`: GitHub on
github.com or an Enterprise server (`https://<host>/<owner>/<repo>/pull/<n>`), or Forgejo and Gitea
(`…/pulls/<n>`, also below a path). The host decides the forge, and Obeya records the URL with
that forge's path: a Codeberg PR reported as `…/pull/<n>` (which Codeberg answers with 404) as
`…/pulls/<n>`. Work that also needs a pull request in another repository (one that is no
workspace of the card) gets it reported the same way, a call for each: the card's own is the one in
its repository (by `origin`), which its landing names; one elsewhere is watched beside it, a PR
reported again (opened again after it was closed) as before, and one in the card's repository
reported anew replaces the card's own. Work that landed on `main` (there directly, or through the
card's merged pull request) may need one in another repository too: its worker, finishing after the
landing, reports it the same way, and the card goes back into its PR loop for it (see Live and done
in Card lifecycle); one in the card's own repository is refused then, a further change there being
a card of its own. Work that went onto pull requests open already instead of
onto the card's branch is named at the handover and followed from the approval on (see Live and
done in Card lifecycle). Whatever form a URL was recorded in, each call reads it afresh: gh gets GitHub's
`/pull/<n>` (an Enterprise PR recorded as `…/pulls/<n>` before gh was logged in there), and a PR
already on a card is recognised in any form (a slash at the end, the host in capitals). An address
with a login, a query or a fragment before the repository is no PR URL: the host it would be told
by could differ from the one it is sent to. From then on it may push its
branch, never merges, and ends its turn after each round instead of handing over; a round that changes
what the card's demo showed brings a new demo with `show_demo` first (see The demo on the card in
Demos).

#### Watching the PR

A watcher polls each open PR every two minutes (state, mergeability, checks, all comments), and at
once when the owner comes back to an Obeya page (at most every 15 s), since the owner merges on the
forge and returns.

Every call to the forge (reading, merging, opening a PR, editing its description) runs without
blocking the server. A round asks for all open PRs side by side and handles each card as its answer
comes in, as the card is by then (one approved, stopped or closed meanwhile is left alone). A card
whose PR is merged is not watched again, also while its worker, finishing, waits for the owner. A gh
call gets a minute: a PR GitHub does not answer for counts as unreadable for that round and holds up
no other card.

- GitHub through `gh`, on the PR's host (`GH_HOST`; for a PR being opened, the host of `origin`) and
  as the GitHub account set for the repository on this machine (see GitHub account in Repositories
  and configuration), else as the account that owns the repository where gh has a login for it
  there (its token as `GH_TOKEN`, on an Enterprise server `GH_ENTERPRISE_TOKEN`, the variable gh
  reads for such a host): the active account may not see the owner's private repository, nor an
  organisation's that only another of the owner's accounts belongs to. Thread
  resolution and comment edit times only GraphQL gives.
- Forgejo and Gitea through `<server>/api/v1` with curl and git's login for `origin`'s URL (`git
  credential fill`, never prompting; else an access token stored as git's password for the host,
  which a push over https with it stores). Quirks: no review threads, so the inline comments on one line
  form one, resolved when any of them is; mergeability is false while a new push is checked, so a
  conflict counts only if it holds at the next look; times are compared in UTC; checks are the head
  commit's statuses and the conversation its comments, all pages; a dismissed request for changes
  keeps its state and says so in a field of its own.

A PR unreadable for ten minutes says why on its card, once.

New comments, failed checks (once per check and commit), a conflict (once per commit) and a branch
behind its base that branch protection wants up to date (once per commit) go to the worker as a
message saying what happened, naming the PR where the card has several, leaving the how to the
repository. Each comment on the code gets a reply in its own thread and the thread is resolved,
unless the worker still wants the reviewer's answer; one summary comment is not enough. A summary
or verdict that asks for nothing (a review without findings, an approval) gets no reply. The owner's log gets a line per event.
Comments by the PR's author (the worker) and by accounts in `prNoise` are skipped; `<name>[bot]`
counts as `<name>`. Only what needs judgement (a review comment that questions a decision, a
conflict with product meaning) comes to the owner, as a question on the card; a PR closed without a
merge asks the owner whether to open it again or drop the work. While the owner is asked, news
waits.

A PR closed without a merge whose head commit is on its base branch already counts as merged: its
changes landed another way (merged by hand, a forge error that merged but left the PR open, the
branch brought up to a base that has them, after which the forge closes it as empty). The head
compared is the one Obeya last saw the PR open with, not the one it was closed with: a branch reset
to its base (the work discarded) and then closed would otherwise count as landed. Only a PR Obeya
never saw open is compared by its head as closed. The forge tells by comparing that head with the
base (GitHub's compare status "identical" or "behind", Forgejo's comparison with no commits); where
it cannot tell (the commit gone from the forge, say), the PR is treated as closed. A card
in its PR loop with every PR closed (none open, none merged that would make it live), its worker
not at it, never hangs there: once the owner's answer came to nothing (GitHub refuses to reopen a
PR without changes of its own, say), each round reads its closed PRs again, one found merged or on
its base counts as merged, one open again is watched again, and otherwise the owner is asked the
closed-PR question again ("The pull request is still closed and not merged."). One the forge cannot
read holds up none of the others: it is read again next round (and says so on the card after ten
minutes, as an open one does), and the owner is asked again only once each was read. The card's
conversation shows why it went on: the line that a closed PR counts as merged, or that it is still
closed, stands as a line of its own, not folded into an agent's steps. Decided 2026-12-12,
after a card stayed in its PR with no way to finish, stop, archive or delete it; rejected: a
separate "close as done" action for such cards, since the question already offers the way out and
the forge usually knows the answer.

#### Ready to merge

"Ready to merge" when the forge sees nothing in the way (on Forgejo: mergeable and no draft),
every check passed, every thread is resolved, the worker is not in a turn, every reviewer who wrote
has written since the PR's newest non-merge commit (merging the base in brings changes reviewed
there), and whoever the author last asked for another look has answered (a rewritten summary
counts, as bots often answer that way), and no reviewer's request for changes stands (GitHub's
"Request changes" and Forgejo's counterpart, until that reviewer approves or it is dismissed).
Asking is a conversation comment of the author's that answers a reviewer whose latest word in the
conversation before it was no passing verdict (a request for changes in a plain comment names
nobody; the answer waits for that reviewer, another reviewer's word does not stand in for theirs),
or that mentions an account (`@greptileai review`, outside code and quotes; then any reviewer's
word answers). Passing is an approval or a confidence of at least 4/5; a thank-you that mentions
nobody while every reviewer's latest word passes asks for nothing. A reviewer's words in a thread on
the code count for the thread, not for the conversation. A comment a reviewer rewrites into
anything but a passing verdict reaches the worker again. A review older than the changes makes the worker ask for a
new one the repository's way (its skill, or a comment mentioning the bot), once per commit; a PR no
reviewer wrote on waits for nobody.

Obeya then merges it itself (the repository's allowed method, squash first, pinned to the checked
head so a later push is never merged unchecked) and the card is `live`. It does not when the
reviewer's latest confidence is below 4/5 (Greptile's "Confidence Score"): the card needs the owner
("Review only 3/5"). A refused merge (branch protection) shows why and needs the owner; Obeya retries
each round. In a repository the owner's account may not push to (someone else's project that a fix
went to, say, reported with `pr_opened` or named at the handover), its maintainers review and merge:
Obeya never tries, nudges nobody for a review, and the card does not need the owner while it waits
("PR #82 · waits for maintainers"). The permission comes with each round's look at the PR, so one
granted later counts from then on; where the forge does not say, Obeya tries the merge. With `autoMerge: false` ("Merge automatically") the team merges on the forge: the card
needs the owner and says Obeya does not merge here, the worker hears so on approval, and the merge
makes it `live`; the setting is read each round, so a change applies to open PRs too. Anything new
for the worker takes readiness back.

A card with several pull requests (see PR loop) has each treated so, with its own repository's
settings for all of them: the card is `live` once every one is merged, its own repository's merge
being its landing; until then a merged one says what the card still waits for, on the card and in
its log. One closed without a merge asks the owner as the card's own does, and holds up nothing
unless it is reported again. After a landing on `main`, none of them is the card's own: one merged
is enough, each closed one holds up nothing, and the owner is asked about a closed one with "Reopen
it" or "Keep it on main only" instead of discarding the work, which is on `main`. Such a card may
also be stopped while in its PR loop, with its Stop button (whose hint says so), also where its
repository does not run: it is live with its landing, and nothing follows the PRs any more.

#### The PR on the card

The card shows the PR link, its checks (each linked to its run), a conflict or a failed merge,
and while it is not ready what it still waits for, in the order it is in the way: a conflict, the
branch behind its base, a draft, branch protection (an approval, say), the forge still working out
mergeability, checks red or running, open threads, a standing request for changes, a review of the newest commit, the reviewer's
answer to a request for another look, the agent at work on it. Folded, "PR #42 · 1 check red ·
Conflict", or what it waits for first ("PR #42 · waits for review"); a PR in another repository
is named with it ("PR docs #7"), and each of a card's open PRs has its block and its part of the
folded line. Below, the review as last polled, oldest first: per round
a reviewer commented in ("Round 2 · greptile-apps · 3 comments, 1 open"), each comment folded to
its first line with its thread's state and reply count, unfolded with file, comment and replies; the
conversation between the rounds. Bots' HTML is stripped except badge names (Greptile's "P1").

### Pull requests to the original

A fork whose main branch is an integration branch (the original's main branch plus features of its
own) and whose work lands on main may name the original's main branch as the checkout knows it
(`upstream`, `<remote>/<branch>`; detected from a remote named `upstream`). Each of its cards then
has a start point, picked on the unstarted card beside the repository picker: the fork's main
branch ("team", say: built and tested with the fork's own features, landing there alone) or the
original's main ("main of <owner/repo>": built on the original, going to it as a pull request and
onto the fork's main branch too). The pick names the base rather than where the work goes, since
that is what decides what it was tested on; each of its buttons says what it means in its tooltip.
The approval may still
send any card to the original: a card started on the original shows "Approve + PR to
<owner/repo>" first and "Approve, for me only" beside it, any other card "Approve" first and
"Approve + PR to <owner/repo>" beside it. The tooltips say what each does in one line: "Catches
up team with main, lands the change on team, and opens a PR to <owner/repo>" (the catching up only
where the original has commits the fork's main branch lacks, counted at the handover), on a card
started on the fork's main branch "… applies it to main untested …", and for the fork alone "Lands
the change on team, without a PR to <owner/repo>". Approving by word goes the card's way.

A card started on the original starts from the newest commit of its main branch, fetched first.
On the way Obeya brings the fork's copy of that branch (the local branch of the same name, and
`origin`'s) forward to it, never forced: a copy with commits of its own, or one checked out, stays
as it is, and the card's log says what became of it. The worker hears that its branch carries
nothing of the fork's own and keeps it that way. Approved:

- A branch that left the fork's main branch at a commit of the original's is the pull request's
  branch: it merges into the main branch with a merge commit, never rebased (made in git's object
  store, the checkout fast-forwarded to it, pushed with `push`), bringing the original's commits it
  builds on along, and the worker pushes it to `origin` and opens the pull request against the
  original from there.
- Any other (a card started on the fork's main branch, approved with "Approve + PR to …") lands as
  usual, rebased; the worker then makes the pull request's branch anew from the original's newest
  main, in a worktree of its own, carrying the change over without what only the fork has, runs the
  checks there and asks the owner where it no longer does what the demo showed. The head the pull
  request is reported with counts as on the main branch already: where it builds on nothing of the
  original the main branch lacks, Obeya records it as merged without taking its changes (a merge
  with the main branch's tree), so later fixes merge alone; otherwise it merges it for real,
  bringing the original's new commits along, and a conflict with the change already landed goes to
  the worker as any below.

The card is then in its pull request (`pr_opened`, the original's repository being the card's own
there) and the watcher follows it as any (see Watching the PR), except that the original's
maintainers merge it: Obeya never does, does not nudge them for a review of new commits, and the
card does not need the owner while it waits ("PR #82 · waits for maintainers"). Every head pushed
onto it, once the worker is out of its turn, is merged into the main branch as well, and the
merged head goes there before the card goes `live`; never the other way round. A merge that
conflicts goes to the worker, once per head: it makes the merge itself on
`<branch>-into-<main>` (from the main branch, merging the head), which Obeya takes at its next look
(fast-forwarding to it, or merging it where the main branch moved on); the card's PR block says so.
What stands in the checkout's way is logged for the owner once, and tried again each round. Closed
without a merge, the owner chooses between "Reopen it" and "Keep it on <main> only", which makes the
card `live`. Taking back the approval is not offered: the work is public on the original and on the
main branch alike. Dependents in the queue wait for the merge as for any PR.

### A branch of the owner's

A task may work on a branch of the owner's that exists already (their own work from before, an
approach left lying, the branch of a pull request of theirs) instead of a new one from the main
branch: one of the checkout's or `origin`'s, but the main branch, Obeya's own (`obeya/…`) and one
the owner has checked out. A branch another card works on (not finished, or finishing in its
workspace) is that card's: picked, that card opens instead. A contributor's branch stays with its
review card ("Change it myself" there). Taking a branch looks up its open pull request on the forge:
one from it in `origin`'s repository, else one from it against the repository `origin` is a fork of
(the original); the card shows it, and the approval looks again.

The workspace starts on the branch as it stands: `origin`'s copy fetched first, the checkout's own
brought forward to it where it is behind and not checked out (never forced), the newer of the two
taken; where both have commits of their own, the checkout's, and the worker hears that `origin`'s
must be merged in before a push. A workspace that cannot have the branch (a clone on another
machine, a branch only in the checkout) fails to start rather than start from the main branch. The worker hears that the branch holds earlier work and, where
`origin` has it, that its commits there are published: nothing of them is rewritten (no rebase,
amend or force push), the main branch comes in by a merge, and a push goes onto `origin`'s branch
fast-forward only. Where it has a pull request, the worker pushes nothing before the approval.

Approved, the work goes the way the branch does:

- With an open pull request: Obeya pushes the card's branch onto the branch on `origin`, never
  forced, and the card is in that pull request, which the watcher follows as the card's own,
  wherever it is (see Watching the PR): comments, checks and conflicts go to the worker, which
  brings in its base by a merge. Obeya merges it where the owner's account may merge there and
  `autoMerge` allows; a pull request against the original, or in a repository where the owner may
  not merge, its maintainers merge: Obeya never tries, nudges nobody for a review, and the card does
  not need the owner while it waits ("PR #82 · waits for maintainers"). Merged, the card is `live`;
  closed without a merge, the owner is asked as for any pull request. A push turned away because
  `origin`'s branch moved (pushed from elsewhere) goes back to the worker with the approval kept, to
  merge it in; any other refusal goes to the owner. The approve button reads "Push to the PR branch",
  with no "Straight to main" beside it; taking back the approval is not offered, the pull request
  being the owner's from before. A pull request the worker reports in that repository later takes
  its place, its maintainers' as well; a "Straight to main" approval is refused once the approval's
  look finds a pull request opened on the branch since. Fixes after the approval the worker pushes
  onto the branch at the checkout's `origin` (a clone's own `origin` may be the checkout).
- Without one: as any task of the repository (see How work lands). With `pr` the worker opens the
  pull request from the branch under its name; with `main` it lands like a card's own
  branch (see How work lands), and the copy on `origin` stays as it was, since nothing is force-pushed.

The owner has a task take a branch through Obeya only: by word („arbeite auf feature/x weiter“), or
with the link of a pull request of their own: one whose branch is in `origin` (also one from there
against the original) becomes a task on that branch, started at once, the owner's words its task,
instead of a review card. The tip under Obeya's field that names "Review PR #5" says so too, until
the canvas has had such a card or the owner closed it. A task on such a branch names it above its
title, with its pull request ("on feature/x · PR #82 (upstream)"); in a fork, the branch takes the
place of the start point.

### Review cards

A pull request someone outside opened (a contributor's) gets a card on the owner's word only (one
of the owner's own, from a branch of `origin`'s, becomes a task on that branch instead; see A branch
of the owner's):
"Review PR #5" to Obeya, typed or said, or the PR's link (see Other commands). What the owner says
with it („schau besonders auf Security“, „die Demo nur auf dem Handy“) becomes the card's task, on
top of the fixed review below. A PR that has a card already opens that card, and the words go to its
worker; one closed or merged gets none. Obeya never makes such a card by itself; where the owner
turned that on, it proposes open PRs, and "Start review" on one makes its review card (see Proposals
from the forge in The canvas). The card starts as any (see Scheduling) and names the PR's number, author and link above
its title, on the canvas and opened.

Its workspace stands on the PR's head (`refs/pull/<n>/head`, which GitHub and Forgejo both keep),
fetched from `origin` where that is the PR's repository, else from the repository on its forge. Its
Claude Code settings and CLAUDE.md there are the contributor's: the worker's session reads none of
them (hooks and MCP servers would run before anyone looked), and gets the default branch's CLAUDE.md
in its instructions instead.
The worker's instructions for the review are Obeya's own for this kind of card, in a fixed order,
since the code is a stranger's and whatever of it runs, runs on the owner's machine:

1. Read the diff before anything of it runs, for network access, install and postinstall scripts,
   new dependencies, changed test and build scripts and access to files outside the repository;
   where something looks suspicious, run nothing and ask the owner.
2. Review the code the repository's way (its CLAUDE.md and docs, a second reviewer where they name
   one): correctness, security, quality, whether it fits the design docs.
3. A demo before (the merge base) and after (the head), the app run as `app.run` says.
4. The checks on the head, and a merge probe against the current `main`.

The findings are an element of the card of their own, beside the demo, above it in the left column:
each with its number, a short title, a sentence or two and whether it is about security. The worker
keeps them as it keeps nothing else, like an idea's agent its brief: the whole list after its review,
and again whenever the owner's words or a push change one („Befund 2 ist egal“), each by its number,
with what came of it: open, sent to the contributor (linking the review it went in), fixed by the
worker, settled (a push fixed it, or it no longer applies), not pursued, a follow-up task (linking
that task; several findings may link one). With each the worker names the findings it would make one
follow-up task with, only what one worker would sensibly do in one go; such a bundle stands in a
bracket of its own on the card ("Findings 2 + 4: one follow-up task") while its findings are open or
made one, and picks nothing for the others: the choice stays per finding. Above them stand the
checks on the head and the merge probe ("✓ bun test · ✓ no conflicts"), and a collision with
unpushed commits on the local `main` where there is one (see Unpushed commits the PR collides
with); on the canvas the card shows them on one line ("Review: 2 findings open (1 security)"). The handover brings the checks'
results and the merge probe; a handover without findings recorded (an empty list where there are
none) is refused. Its demo report asks a question only beyond what the findings' choices cover
(whether to wait for the contributor's reasons first, say): what to do about a finding is that
finding's choice. The findings are for the owner: nothing of them reaches the contributor unless the
owner sends it. Obeya records the head the worker handed over.

On each open finding the owner decides "To contributor", "Change it myself", "As a follow-up task" or
"Ignore" (a second click takes it back), as they pick a question's options: the decisions stand in the card's draft, show above the
field ("Finding 1: To contributor") and go to the worker with the one Send of every card, with words
of the owner's or alone; with several chosen as follow-up tasks the field says how many tasks they
make as bundled ("→ 1 follow-up task"). Decisions still standing unsent at the approval go with it
where they fit a merge: "As a follow-up task" and "Ignore" are decided as on the Send, shown in the
card's log before the merge, and the worker hears them with it (on their own where the approval
merges nothing, or the forge refuses the merge). "To contributor" and "Change it myself" hold the PR
up: while one stands unsent, the approve buttons are greyed and a line below them says to send it
first or take it back. The finding then reads what is under way ("Going to amerlander
…", "Becoming a follow-up task …") until the worker records what came of it.

An open finding also takes a comment of the owner's own: "Comment", shown while the pointer is over
the finding (always on a screen without hover), opens a field under its choices, typed or dictated
into; emptied and left, it goes again. A comment stands in the card's draft like the decisions,
shows above the field with the finding's decision ("Finding 3: Change it myself – “only the
desktop”", or the comment alone) and goes with the same Send; the worker reads it with its finding,
and the card's log shows it on the finding's line. A comment on a finding decided for a follow-up
task or ignored goes with the merge as its decision does; one on a finding left undecided, or with a
decision that holds the PR up, holds the merge up too, until it is sent. Words alone that ask the same („schick ihm Befund 1“) count the
same; anything else the owner says (a question, more to look at) stays on the card.

- To the contributor: the worker writes the findings sent as one review asking for changes (GitHub's
  "Request changes", Forgejo's counterpart) in the PR's language, posted by Obeya with the owner's
  account; the findings it names are sent, linking it, and the card waits for the contributor (`in
  PR`, "Waiting for the contributor"), its log linking the review. Their comments since then and a new
  head (once per commit) go to the worker, which reviews again, updates the findings and hands over
  anew. This goes out at once only while none of the worker's own changes are under way or held
  (below); otherwise the request goes with them. Obeya posts a request only on the owner's word and
  refuses the worker's otherwise: each finding it names decided for the contributor, or words of the
  owner's (a message, an answer, a comment on a finding) the worker has read since its latest
  handover or request to the contributor; before the first of these, what the owner said with
  "Review PR #5" when making the card ("send the findings to the contributor directly") counts as such words, the
  bare request alone as none. Decisions alone ask for nothing beyond themselves, and words still
  waiting for the worker's next step don't count. The one request without the owner's
  word is Obeya's own: after "Push main" made the PR conflict, where the contributor allows no
  maintainers' edits, the worker asks them to bring it up to date. (2026-12-14: checked by Obeya
  rather than left to the worker's instructions, which a worker the contributor's code misled could
  disregard and post in the owner's name before they had seen anything.)
- Itself: only where the PR allows edits by maintainers (GitHub's "Allow edits by maintainers";
  otherwise the choice is greyed with the reason). The worker commits the change on the card's
  branch, which stands on the PR's head, marks the finding fixed and hands over with a new demo and
  the text for the PR: what it changed and why, in the PR's language. The worker pushes and posts
  nothing itself (see Own changes wait for the approval). The squash merge keeps the contributor as
  author.
- As a follow-up task: for what is worth doing but no reason to hold the PR up (the same gap in
  files the PR does not touch, say). The worker makes the tasks with a tool of its own, as tasks
  (not proposals) beside the review card, following up on it, each started at once and waiting in
  the queue behind the review card until the PR is merged (see Follow-up tasks of a review).
  Findings that belong together become one task: as the owner's words with the Send say
  first („2 und 3 zusammen“, „fasst zusammen, wie ihr wollt“, „alle einzeln“), else as the worker
  bundled them, a bundle counting only among the findings chosen. It writes each task from what its
  review knows (the files concerned, the cause), for an agent who has seen neither; Obeya adds the
  PR's link where the text lacks it. Each such finding is then settled for the PR and links its
  task, and goes into no change request. Until all of them have a task, Obeya refuses the worker's
  handover, its reply (which may end its turn) and its change request.
- Ignored: for what the owner accepts as it is. Obeya marks the finding not pursued ("Ignored") on the Send,
  with nothing under way first, and it goes neither to the contributor nor into a change or a task.
  Ignoring alone, without words, starts no turn of the worker: it hears of it with its next message
  or step, and until then a list it records keeps the finding not pursued. Words of the owner's can
  take it up again („Befund 2 doch an ihn“), as the worker then reopens it.

The next step may be the contributor's even though nothing is sent to them: an answer to a question
already on the PR, or a push they announced. For that, "Later …" on a review card handed over
offers "Until amerlander responds" above the times, also on the line of a card snoozed until a time
("Change"), and by voice („bis er sich meldet“). The card is snoozed as one waiting for the owner
(see Snoozing a card: out of "Needs you", its handover standing and approvable, "Wake now"),
reading "Snoozed until amerlander responds", with "at the latest …" once a time
is picked as well, which then comes first or not. It comes back as soon as the contributor comments
on the PR or pushes, counting from when the card came to wait for the owner, so what they did
between the handover and the click counts too: the line that it is back says what they did, and the
worker hears it (and that the owner waited for it), reviews again as after a change request, and
hands over anew; the handover before gives way to that review. Closing the PR is a response too:
the card comes back with "Pull request closed without a merge." and the owner's question whether it
can go, and the worker gets the comments the contributor left when closing it. Merged, the card is
live and no longer snoozed.

"Merge (PR #5)" approves: Obeya reads the PR, and at a head other than the one handed over (the
contributor pushed since) it pushes, posts and merges nothing, and the worker reviews the PR as it
is, its own commits not pushed yet put on top of the new head. Otherwise the
demo goes on its page as with any approval ("Share the demo and link it on the PR", see Publishing on
approval), its link goes into a comment on the PR once the page is online (the description stays the
contributor's), and Obeya merges with the repository's allowed method, squash first, pinned to the
reviewed head. A merge the forge refuses leaves the card waiting for the owner, with the reason,
unless the PR conflicts with `main` (as the forge reads the PR before the merge, or after it refused
one). Then the conflict goes to the worker with the approval kept, as a conflict on landing does:
it merges `main` into its branch on top of the PR's head (never rewriting the contributor's
commits), resolves it, runs the checks and hands over with a note for the contributor on what it
resolved; Obeya then pushes that onto the PR's branch, posts the note and merges, without a new
approval and with the demo already on the card. A handover that brings nothing new for a PR still in
conflict leaves the merge to the owner. Where the contributor allows no maintainers' edits, only
they can resolve it: the worker records the conflict as a finding, the approval lapses, and the
owner decides whether it goes to them (2026-11-07: the owner got gh's advice to resolve it on the
command line instead).
Until the merge is through (the push of the worker's commits, their comment, the merge on the
forge), the card is landing as any approved card is: every page shows it
under way ("pushing …", then "merging …"), also one loaded or opened on another device meanwhile,
it does not count as needing the owner, and a restart of Obeya waits for it (2026-11-07: a restart
cut a merge off after the owner's click folded the card with its demo, which a restart also waits
for; the reloaded page showed "Demo ready" until the PR watcher saw the merge on GitHub).
Merged, the card is `live`, and where work lands on `main` the checkout pulls the merge as `git pull`
does it there. Where neither the repository nor the global git configuration sets a way of pulling
and the local `main` has commits of its own, it pulls with a rebase, as Obeya brings its own work
onto `main`; without commits of its own it fast-forwards, uncommitted changes outside the merge
kept. A pull that rebases (Obeya's, or by the owner's configuration) gives the unpushed commits new
hashes, as does the pull before "Push main": the cards that landed them name the new commits from
then on, each found again by its change (`git patch-id`), or by its subject where a resolved
conflict altered the change, between the commits found around it; where a card's range started
after a commit the rebase dropped (its change was on `origin` already), it starts after the commit
before it now. Their shared pages go out again with the new link
(see The page and the commit in Sharing demos). A PR closed without a merge asks the owner whether the card can go; "Yes, close the card"
closes it as done.

#### Own changes wait for the approval

What Obeya does on a contributor's PR in the owner's name goes out only with the owner's approval of
the demo, except a request to the contributor alone, which the owner sent with their decision. The
worker's own commits stay on the card's branch; at a handover Obeya reads the PR's head on the
forge and counts the commits of the card's branch on top of it. A branch that does not build on that
head (the contributor pushed, and the worker had not fetched it) cannot be handed over. With commits
of its own, the handover brings the text that goes onto the PR with them, and the card shows it in
the PR's block under "Goes to PR #5 with the approval" with the number of commits; the owner's words
to the worker change it, and it hands over the new text, the demo standing where nothing else
changed. The owner may also rewrite the text themselves, as they edit a card's text (see Conversation on
the card): a click into it opens its Markdown, and leaving the field (closing the card with the
cursor in it, too), or the approval, makes their wording the text that goes out; what they typed
survives a reload until then. Emptied, the commits go onto the PR without a comment ("Push only"
beside the merge), and a later handover without a new text keeps it empty; a text that asks the
contributor for changes cannot be emptied, since it is that request. The
worker hears the owner's text with its next message or tool step (only the latest edit), so that a
later handover starts from it; a handover with a new text the worker gave before it heard of the
edit is refused with the owner's text, and one without a new text keeps theirs. Findings decided for the contributor in the same Send as "Change it myself", or while the
worker's own changes are under way or held, go in the same text as one message, and read "goes to
amerlander with your changes" until the approval; the owner's choice for them is not asked again.
Follow-up tasks are made at once, as always: they are the owner's, not the contributor's.

The approve button names what it does:

- own changes alone: "Push and merge (PR #5)", and beside it "Push and comment only" for
  when the merge waits on something else (an answer of the contributor's, say), after which the card
  waits with "Merge (PR #5)" again;
- own changes and requests to the contributor: "Push and send to amerlander", which merges
  nothing: the card then waits for the contributor as after any change request;
- no own changes: as above.

On the approval Obeya acts, not the worker: it pushes the card's branch onto the PR's branch in the
contributor's repository (the head repository and branch the forge names), fast-forward only and
without the workspace's git hooks, since the PR's code ran there; then it posts the text with the
owner's account, as a comment, or with requests as one review asking for changes, and marks the
findings fixed or sent, linking the post. A merge after it is pinned to the head just pushed. A push
the contributor's repository rejects as no fast-forward is a push of theirs that the forge had not
shown yet: nothing is posted or merged, and the worker reviews the PR as it is now, as for a moved
head. Any other refusal (rights, the network) stays with the owner, with the reason. A text the
forge refuses after the push stops it there: nothing is merged, the card waits with "Merge" and
the reason, and the findings it asked the contributor for are open again, to be decided anew.

#### Unpushed commits the PR collides with

Where work lands on `main` without being pushed, the local `main` collects landings nobody pushed
while others build on the remote's. Obeya tells, without touching the checkout, whether the pull
after the merge would stop on a conflict with them: it fetches the remote's `main`, merges the
reviewed head onto it and replays the unpushed commits onto the result one by one as the rebase
would (as a whole where the owner's git configuration pulls by a merge), all in git's object store
(`git merge-tree`; a git older than 2.45, which merges only commits there, gets each tree as a
commit of its own without parents or refs). It does so when the review is handed over, whenever the local `main` moves
while the card waits for the owner, at each round of the watcher (the remote's `main` moves with
others' pushes) and once more on "Merge". Commits the remote has already (cherry-picked there) are
skipped, as the rebase skips them. Where the PR conflicts with the
remote's `main` itself, that is the forge's to show, and this check says nothing.

A collision shows on the card above the findings: the commit the pull would stop at, the card
that landed it (a link to it), the files, and the two ways out, each naming whose agent does the
work. The recommended one is "Push main, adapt the PR": after an undo window Obeya pushes the
local `main` to the remote, never forced (what the remote has of its own pulled first, as above;
where that would conflict, nothing is pushed and the card says why), and the review card's agent
brings the PR up to date with it: itself on the card's branch where the contributor allows
maintainers' edits (pushed with the next approval, as Own changes wait for the approval says),
else by a change request to them; then it hands over again. The other is to
merge anyway, which leaves `main` unpushed (below). The approve button then reads "Merge
anyway (PR #5)", and the card on the canvas says "⚠ collides with local main". A collision the card did
not show yet when the owner clicks ("Merge" while a landing just moved `main`) holds the merge
back once and shows itself; a second click merges.

After the merge, a pull that would stop is not made, and a worker resolves it instead: the worker
of the card whose landing holds the commit it stops at, else the review card's own, while its
session can go on (finishing after its landing, or resumed in a fresh workspace as for a question
after the work). It hears the pull request, the commit, the files and where the local `main` and
the remote's stood; it rebases the unpushed commits onto the remote's `main` in its workspace,
resolves the conflict, runs the checks and hands over with `ready_for_review`, without a demo.
Obeya then puts the local `main` at the worker's `HEAD` with whatever landed on it meanwhile on top,
without the owner (`git reset --keep`, so uncommitted changes in the checkout survive or stop it);
those commits were never pushed, so no published history is rewritten. The cards that landed them
name the rebased commits from then on, as after any pull that rebases. Both cards' conversations
say what happened, and the resolving card's status line names the PR. What is wrong in the
worker's workspace (its `HEAD` not on the merge, the commits landed meanwhile conflicting with its
own) goes back to it; what blocks the checkout goes to the owner. A worker that ends its turn
without handing over is reminded once, then the pull goes to the owner, as it does where no worker
can take it: the review card says which commit conflicts, in which files, and asks them to pull by
hand. A pull that fails for another reason (the checkout off `main`, a merge of the owner's under
way) is undone, and the card says so.

The watcher follows review cards in every repository, also one that lands on `main`. For them the
PR's author is the contributor: their comments count, and only the owner's (the account Obeya acts
as, which the worker writes with too) and `prNoise` are skipped. It never merges such a PR by itself,
and checks and conflicts only show on the card.

### After landing

The worker is told its work is on main (or its PR merged) and may finish what remains in its
workspace (the card is `live`, "Live · agent working"; notes, pause and "Stop" work as usual).
Ending a turn with nothing to wait for ends its session and frees the workspace. That message (and
the one for work closed without a change) also names the demo's page, which the worker links where it
points people at the work, such as an issue it closes (see The page and the landing). Where the work
landed on a local `main` that `origin` lacks yet (no `push`, or a push refused), the worker hears
to link no commit of it outside this machine and to name it by its subject: a pull before the push
gives it a new hash, which a link posted now would miss, while the page's link follows it. Work approved while
a reply's turn ends lands, and the landing notice starts a turn of its own: each message Obeya sends
carries a uuid, checked against those the turn's result names as taken (the CLI also lists those
taken mid-turn), and the session stays until the turn that took the last one ends.

#### Restarts for landed code

When the landing changed Obeya's own code, or `workspaces` in a repository's settings (see Live
configuration), the worker is told Obeya, or that repository's agents, restart with it; other
settings changes apply at once. What needs the new code waits through `after_restart`: the worker
ends its turn, the restart happens, and the resumed worker hears its change now runs. Work pushed
straight to the remote's main applies once the read tree fetches it. A worker that ends its turn
while a restart is due pauses for it and is resumed after it.

#### Failed turns while finishing

A turn there that an error cut off is retried once, then becomes a question to the owner
("Try again" or "Stop"); while a restart is due it pauses for that instead. A turn the
usage limit stopped waits for the reset (see Turns that end without a handover).

#### How a finishing card looks

A finishing card looks awake: live stock and "Live", not faded, its state line in working ink with
the moving line ("Live · agent working", "Done · agent working", "Live · agent answering" for
a follow-up), its status line shown, and a workstream keeps task size instead of becoming a chip.
While its worker has paused for a due restart, the line says so (see Waiting for the workers).

#### Questions after the work

What the owner says on a finished card whose worker has ended (typed, or spoken with the card open)
resumes that session in a fresh workspace on the card's branch (see A finished card's question).
The card stays `live` or `done`, "agent answering"; the worker answers with `reply`, and its turn's
end frees the workspace. "Stop" ends a wait for a full clone. Commits there do not land: a change
becomes a card of its own (`propose_card`).
A card no agent worked on, a prototype or an archived card has no field.

### Decisions

- **Obeya itself lands directly on `main`**, without branches or PRs.
- **A pull request in another repository is followed after a landing on `main` too** (2026-11-13):
  the landing stands and is not repeated, the card goes back into its PR loop until that pull
  request is merged, and counts as landed for the cards waiting for it, since what they build on is
  on `main` and the landing had let them start already. Rejected: refusing it once the work has
  landed (a repository that lands on `main` could never have a pull request its work needed
  elsewhere followed); holding the waiting cards until that pull request is merged too (they
  would be held again after the landing let them go, for a repository they do not build on).
- **An empty `origin` gets the main branch at the first pull request's approval** (2026-11-21):
  that is when the pull request needs a base, and the approval already sends the work to that
  remote. Rejected: pushing right after the first commit (a network step in the setup, with a
  failure to handle there before any work needs it, and only for repositories whose first commit
  Obeya made); asking the owner before the push (a second confirmation of what the approval says).
- **The worker tends its PR the repository's way** (2026-10-01). Rejected: Obeya scripting rebase
  and `--force-with-lease`, which clashed with a repository that merges `main` in and never
  force-pushes.
- **A card that changes how work lands lands the new way; gh runs as the repository's owner**
  (2026-10-16). Rejected: reading `land` only from the default branch (the settings card went out
  as a PR against the owner's answer); gh as the active account (it could not see the merge).
- **Landing is detected from the remote** (2026-10-14). Rejected: `pr` by default, which asked for
  PRs where no remote existed.
- **Direct push is chosen per card at approval** (2026-10-06), allowed by `direct`, off by default;
  Obeya pushes, fast-forward only. Rejected: rules by path.
  Only by the card's button, never by word (2026-10-28): the Coordinator read "deploy it" as "straight
  to main" and pushed past a repository's pull requests. An approval by word goes the way the
  repository sets; words that explicitly ask to bypass the pull request get a reply pointing at the
  button instead of a pull request someone would have to close again. Rejected: direct by word after
  a question back (a misheard yes still pushes); approving by word as a pull request, then pointing at
  the button (leaves a pull request to close).
- **Landing problems are classified**: uncommitted work, conflicts and emptied branches go to the
  worker; a blocked checkout or refused push to the owner.
- **Landing on `main` may push it to `origin`** (`push`, 2026-11-12), off by default, never forced:
  a fork whose main branch is shared on `origin` fell behind there until the owner pushed by hand.
  A refused push leaves the card `live` and tells the owner, since the work is on the local `main`
  and other cards build on it. Rejected: the card back in review (a new approval would land nothing
  new); pulling `origin`'s `main` first where it moved, which rewrites landed commits without the
  owner.
- **A commit `origin` lacks yet is named by its subject, not linked** (2026-11-17): issue comments
  and pages linked commits that a pull rebased before `main` went out, which GitHub never had. The
  cards and their pages follow the rebase; a comment the worker posted cannot. Rejected: holding the
  worker's session until `main` is pushed (that can take days, the workspace held all the while);
  Obeya correcting the comments afterwards (it does not know where the worker posted them).
- **An approval holds through fixes to land it**; a stop or a problem for the owner takes it back.
- **Landing does not block the server** (2026-10-10). Rejected: landing inside the request, which
  froze the server and kept the card needing the owner.
- **The forge is asked without blocking the server, each call with a time limit** (2026-10-26,
  GitHub issue #6, from a contributor's pull request). Rejected: gh run synchronously, one call after
  the other: each is a round trip to GitHub (a second idle, several under load, ten and more when
  GitHub is slow), so with two open PRs the server answered nothing for up to 40 s every two minutes
  (canvas switches, conversations and demo videos hung).
- **A PR's forge is told by its URL's host; GitHub Enterprise is GitHub on another host**
  (2026-10-26, GitHub issue #16; host 2026-10-29; Enterprise Cloud 2026-10-30). A host is
  GitHub's when it is github.com or a subdomain, Enterprise Cloud's `*.ghe.com` (gh may reach it
  through `GH_TOKEN` alone, with no login in its files), or gh is logged into it, read from gh's
  own files, for a PR's URL as for `origin` where no URL exists yet (the landing default, opening a
  PR); every other host is Forgejo or Gitea. The price: a PR on an Enterprise server gh is not
  logged into goes to the Forgejo API, as opening a PR there does; where that answers it has no
  such path (404) or git has no login for the host, the card names `gh auth login --hostname
  <host>` in case the host is GitHub Enterprise. Rejected: the path alone (`/pull/<n>` GitHub's,
  `/pulls/<n>` Forgejo's), since agents write a Codeberg PR as `…/pull/<n>` and gh then asks
  Codeberg, which answers HTTP 405; a list of Enterprise hosts in the settings (one more setting for what gh already knows); asking `gh auth
  status` (checks each login over the network) or probing the host's API (a round trip, and a
  server behind a VPN that is down would turn a PR into an unknown one).
- **Forgejo and Gitea through curl and git's login** (2026-10-17). Rejected: `tea`/`fj`, which
  hardly any machine has.
- **The watcher polls when the owner comes back**: otherwise a merged card stood "In PR" for up to
  two minutes.
- **A rewritten summary is an answer, an old review no review** (2026-10-02). Rejected: waiting for
  new comments only (cards stuck) and counting any review (a PR merged on a stale 3/5).
- **A comment after a passing verdict asks for another look only by a mention** (2026-11-02,
  issue #45): a PR with Greptile's 5/5 and no findings sat an hour unmerged because the worker's
  thank-you for the summary counted as a request no reviewer would answer. After any other word of
  a reviewer, the author's answer still waits for theirs: reviewers' requests for changes on the
  owner's PRs name nobody, and a plain reply that keeps the code must not let the PR merge. Rejected:
  counting any comment of the author's (that stall), only mentions (an early merge after such a
  reply), and dropping the request altogether (a push committed before the last review but pushed
  after it shows only through the request).
- **The card says what its PR waits for** (2026-11-02, issue #45), from the same reasons that
  decide readiness, so the two cannot disagree. Rejected: saying it only after a long wait, which
  leaves the owner guessing until then.
- **A card's PRs in other repositories are watched with it, and merged by the same rules**
  (2026-11-02, issue #45): the approval covers the whole work, and a card went `live` while its
  second PR was still open. Rejected: a follow-up card per further PR (the owner made one by hand),
  and leaving such PRs to the owner.
- **Approval covers the PR, its monitoring and the merge; Obeya merges ready PRs itself**
  (2026-10-05): the owner approves the demo, not the code. Rejected: leaving the merge to the owner,
  which added only waiting (PRs sat for days).
- **A repository may leave the merge to its team** (`autoMerge`, 2026-10-21): a ready PR then waits
  for the owner; review comments and failed checks still go to the worker. Rejected: Obeya stopping
  to watch such PRs.
- **A contributor's pull request is reviewed on a card of its own, an Obeya feature** (2026-10-27).
  The flow holds for any repository on a forge; what a repository has of its own comes from its
  settings (`app.run`, its demo site), its conventions and the forge's merge methods, with no new
  setting. Rejected: a skill `review-pr` (Obeya would know nothing of the review: the card said
  "Close" (no pull request), comment and merge ran outside it, a push after the review went
  unnoticed); a repository setting; a card for every open PR (a stranger's code runs on the owner's
  machine only on their word).
- **One card per PR, the demo linked in a comment on it** (2026-10-27): each demo gets a page of its
  own, and the description is the contributor's.
- **Obeya merges only the head the worker reviewed** (2026-10-27).
- **The worker's own changes to a contributor's PR wait for the owner's approval, and one approval
  sends everything** (2026-11-02, the review of PR #34: the commits for three findings were pushed
  onto the contributor's branch and commented on before the owner had seen the demo). Obeya, not the
  worker, pushes and posts, so nothing goes out in the owner's name that they have not seen; requests
  to the contributor beside own changes go in the same text, so the contributor gets one message and
  does not work on a branch that is pushed to afterwards. Rejected: two approvals, one for the push
  and one for the merge (a round more where the owner merges after their own correction anyway;
  "Push and comment only" covers the other case); requests at once and own changes after the approval (two
  messages to the contributor, who may by then be working on the branch pushed to afterwards).
- **"Push and comment only" is a button of its own beside the approval** (2026-11-03, the
  owner, waiting on a contributor's answer, looked for it in the action row and did not find it in
  "Later …", where it had been). Rejected: keeping it in "Later …" (the clock names snoozing, not
  a second way to approve).
- **The findings are an element of the card, decided on one by one, the decisions going with the
  one Send** (2026-10-27, the owner after the first demo). Rejected: a switch below the field for
  where a change request goes (it read as if what is typed into the field went to the contributor or
  the agent); choosing in the conversation alone (a misunderstanding is a public comment or a push
  into a stranger's fork); a click on a choice acting at once, or a button of its own under the list
  (two Sends where every card has one).
- **What to do about the findings is decided on each finding, not in the demo report's question**
  (2026-11-02, the review of PR #37: the report asked "How should the open findings
  go on?" with options for all open findings at once, beside each finding's own choice, and
  too coarse to answer with them). The worker's instructions name the findings as the place where
  the owner decides on a defect in the PR, so its question is left for what lies beyond them.
  Rejected: Obeya refusing any question at a review card's handover (one beyond the findings, such
  as whether to wait for the contributor's reasons first, is the owner's to answer too).
- **"As a follow-up task" is a third choice per finding** (2026-10-29, the owner: reviews often find
  something worth fixing that should not hold the PR up). Rejected: the worker proposing the card (a
  second decision for one already made); only asking Obeya for a follow-up in words (it works, but
  is not found beside the other two choices).
- **"Ignore" is a fourth choice per finding** (2026-11-03, the owner: some findings are fine
  as they are). It goes with the one Send like the other choices, but asks the worker for nothing,
  so alone it costs no turn. Rejected: only saying so in words („Befund 2 ist egal“; it works, but is
  not found beside the other choices, and costs a turn of the worker); a click that ignores at once
  (every other choice goes with the Send).
- **A comment per finding, opened on request** (2026-11-21, the owner: they wrote comments on single
  findings into the general field, naming each finding's number, and wanted the field on the
  finding itself, but not standing open on every one, which would crowd a long list). Comments go
  with the one Send like the choices, and attach to the finding for the worker rather than being
  folded into the owner's words. Rejected: a field standing open under every finding (too busy);
  a comment only with a decision (a question about a finding comes before deciding it).
- **Decisions on findings left unsent go with the merge where they fit it** (2026-11-06, the review
  of PR #57: the owner chose "As a follow-up task" for both findings and clicked "Merge" without
  Send; the choices stayed in the field and no task was made). A follow-up task or an ignored finding
  asks nothing of the PR, so the approval carries it. Rejected: carrying a request to the
  contributor or the worker's own change too (either means the PR is not to be merged as it is);
  greying "Merge" while any decision stands unsent (the owner's intent is plain for the other two).
- **Waiting for the contributor without a request is a snooze of the handover** (2026-11-03, the
  review of PR #37: the owner waited for the contributor's answer to a question on the PR, while the
  card went on asking for the merge). A snooze keeps the handover approvable and "Wake now"
  at hand, and "Later …" is where the owner already sets a card aside. Rejected:
  putting the card into the state a change request leaves it in (no merge without a new handover,
  and no way back); a button of its own in the action row (rarely used, and beside "Later …" it
  would be a second way to set a card aside).
- **A follow-up task starts at once and waits for the PR's merge** (2026-11-02, the review of PR
  #34: its three follow-up tasks stood planned, and the owner did not dare start them, unsure
  whether Obeya would see that they build on the PR). Choosing "As a follow-up task" is the decision to
  do it; what it waits for is known for certain, so Obeya sets it rather than estimating it.
  Rejected: planned tasks the owner starts after the merge (a second decision, and a wait the owner
  has to remember); starting them through the Coordinator's estimate (it may miss that a task builds
  on a PR not merged yet).
- **The worker bundles findings in its list and makes the follow-up tasks after the Send**
  (2026-10-31, the review of PR #33: four findings chosen as follow-ups became four tasks at once,
  and the owner's „fasst zusammen, wie ihr wollt“ reached the worker only after that). The owner
  sees a bundle before deciding, and their words with the Send still count; the worker knows the
  review better than a finding's two sentences. The tasks are still made, not proposed (the
  decision above). Rejected: Obeya making a task per finding on the Send (the words came too late);
  a bundle choosing for its other findings (the choice stays per finding). What goes wrong anyway
  Obeya mends by merging or deleting planned tasks (see Commands to the Coordinator).
- **The pull after a merge rebases where git sets no way of pulling** (2026-10-29): without one,
  git refuses to pull diverged branches. A way the owner set (`pull.rebase`, `pull.ff`,
  `branch.<name>.rebase`) still decides. Rejected: rebasing whatever is set (overrides the owner's
  choice); rebasing also where nothing diverged (git then refuses beside uncommitted changes, which a
  fast-forward keeps); merging (a merge commit on `main` where Obeya otherwise keeps it linear).
- **A collision with unpushed commits is told before the merge and resolved by a worker after it**
  (2026-11-02), as an ordinary landing's conflict goes back to its worker. The check runs in git's
  object store so that it can run at any time beside the owner's checkout. The conflict goes to the
  agent that made the conflicting commit, which knows what it meant, and lands without a new
  approval, as any landing fixed after its approval does. Pushing `main` and adapting the PR is
  the recommended way, offered as a button (the owner, after the first demo): several commits on
  `main` may collide with one PR, which is cleaner to adapt once than to rebase them all, and a
  push from the command line does not fit Obeya. Rejected: taking the pull back with a line in the
  review card's log only (the owner found out late, and had to rebase by hand); naming the push
  without doing it (the owner would have to leave Obeya for git); refusing the merge while the
  collision stands (keeping `main` unpushed is the owner's choice); pushing the local `main` before
  the merge without asking (publishes what the owner has not pushed); the review
  card's agent alone (it knows the PR, not the change it collides with); a question to the owner
  for every stopped pull (the agents can do it, and the owner works at the level of requirements).
- **A fork's card may go to the original as a pull request too, chosen per card by its start
  point** (2026-11-12): a fork with an integration branch knew only one main branch and one way of
  landing, so workers carried changes to the original by hand and then synced each review fix back
  (commits "Sync … with the PR branch" twice over). The pick names the base the task is built on
  (the fork's main branch or the original's newest main), not where it goes: what matters to the
  owner is what the work was tested on, not which branches the agent makes (the owner, after the
  second demo). A card started on the original builds on the original's newest main, which Obeya
  brings the fork's copy of forward first; its merge into the fork then brings the original's new
  commits along, which the approval says beforehand (the owner chose this over keeping them out).
  What is pushed onto the pull request merges into the fork, never the fork into the pull request.
  The approval may still change the choice, since the need for the pull request often shows only
  in the work. Rejected: starting from the original's state the fork already has (the pull request
  lags behind the original, and what was tested is not what the maintainers merge); rebasing the
  branch onto the fork's main at the approval (it would no longer be the pull request's branch);
  cherry-picking review fixes into the fork (copies of each commit, the history the owner wanted
  gone); a setting per repository instead of per card (in a fork most cards are the fork's own,
  some go upstream); naming the pick by where the work goes ("For me only", "Also as PR"), which
  hid that the two differ in what is tested. The explanations are tooltips on the buttons, not
  lines on the card (the owner: always-visible text made the card restless and took the height of
  the approval).
- **A task may take over a branch of the owner's; its work goes where that branch goes**
  (2026-11-12, the owner's pull request from a fork against the original: a card meant to take it
  over and record a demo would have landed copies of its commits on the fork's main branch). With an
  open pull request the approval pushes onto it and the card follows it; without one the work lands
  as the repository's tasks do (the owner). Published commits are never rewritten, so the base comes
  in by a merge. Obeya merges only where the owner's account may, never a pull request against the
  original. Rejected: taking over only the owner's pull request from a fork by its link (a special
  case: a branch without a pull request, earlier handwork or an approach left lying, is taken the
  same way); a review card for it (it reviews a stranger's code and sends findings to a contributor);
  branches of contributors or of other cards (they belong to their review card or card). Taken
  through Obeya only, by word or a pull request's link (the owner, 2026-11-13, after the first
  demo): a "Branch" field on every new task made creating a task more complicated for something
  rarely needed. It is found through the tip under Obeya's field.
- **A branch with merge commits lands as it is, merged where `main` moved** (2026-11-13): the
  rebase flattened a merge of another repository's line into copies of its commits, which
  conflicted one by one and landed squashed under the first one's message; the merge's second
  parent was lost, and the forge counted the branch behind that repository although it held all of
  it. Rejected: `git rebase --rebase-merges` (it rebases the merged line too where it left from the
  branch's own starting point, so its commits land as copies); replaying the first-parent line and
  remaking each merge (resolutions inside a merge are easily lost, for a rare case).
- **Landing on main rebases onto the checkout's `main`, not the clone's `origin`** (2026-10-29,
  GitHub issue 23): a clone of the remote rebased onto the remote's `main`, which lacked the
  unpushed landings of other cards, and the fast-forward failed with a raw git error at every
  approval. Rejected: pushing the checkout's `main` first (publishes what the owner has not pushed);
  merging instead of fast-forwarding (a merge commit on `main`).
- **The review reads the diff before anything of it runs; its findings go to the owner** (2026-10-27),
  to the contributor only when the owner sends them.
- **The worker keeps workspace and session until done**, so the agent that knows the change does
  what it needs once on main, at the cost of one short worker turn per landing.
- **The landing notice is a turn of its own** (2026-10-13). Rejected: counting the reply's turn,
  which ended the session before the worker heard.
- **A direct push restarts like a landing; workers pause for restarts** (2026-10-09). Rejected:
  ending the card, which dropped post-restart work.
- **Failed turns after landing are retried** (2026-10). Rejected: ending the card silently.
- **A finishing card looks awake** (2026-10-13). Rejected: fading it like a finished card (it
  suggested a small remainder where a release still has tag, build and uploads to do); an at-work
  stock with an "on main" stamp (it sorted with cards at work); several landings per card (a second
  change would have no demo or approval of its own).
