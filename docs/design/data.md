## Data

A chapter of the [design doc](../design.md), whose header says how it is written.

Everything that has to survive a restart of Obeya lives in one SQLite database; what git, GitHub
and the repositories already know is read from them, not stored.

Persistent (SQLite):

- canvases, their per-canvas settings (home repository, whether the owner paused its agents, the card collecting each repository's
  CLAUDE.md rules, the places of the notes for issues and pull requests and whether the owner answered the offer of them, the retrospective's and work retrospective's counts and when they last ran), groups
  and each card's group; owner-drawn dependencies between cards;
- cards with everything shown on them or needed to resume them: kind, state, position, parent, the
  card they came from; the agent session, workspace, branch and status line; the open question or
  handover (with the reason when there is no demo); queue, scope, snooze (until when, by whom,
  why); the pull request and what of it was already passed on to the worker; on a review card, the
  contributor's pull request (author, whether maintainers may push, the head handed over, the
  checks and merge probe, the findings with what came of each, the change request waiting for the
  contributor); an approval held until the work can land; landed work whose worker still finishes;
  the commits its landed work spans and whether it went straight past a pull request, and the pull
  request that takes merged work back (see Taking back an approval in Card lifecycle);
  a waiting card's stopped app, or where its app runs for the owner to try; the clone that keeps a
  card's branch since its workspace was taken from it; the model its session runs on; the files its
  worker named as its result, and the demos of earlier handovers;
  proposals waiting for the owner; what other cards' agents reported of the same matter; the new repository a card is to be built in, and that Obeya made
  it; an idea's brief, open questions and picks; a prototype's idea
  and outcome; a project's plan doc as last read and the plan docs its landed work added; its short
  code for addresses (see Addresses in The canvas), unique across the database, and its number
  (see Card numbers in The canvas);
- each canvas's open issues and pull requests as last read from the forge (address, number, title,
  author, dates), which of them are new to the owner, and the card made from each, kept after the
  card was dismissed so it is not proposed again; on a card, the issue it was made from;
- card events (the conversation log, with the owner's screenshots and agents' mocks), workspaces
  and their leases, what a card changed in a folder without git and its undo there;
- the Coordinator's conversation with the owner (with what was said in the conversation mode, marked
  as such), the cards whose agents the owner told something aloud, and the threads of looked-up questions (the
  question, its answer and files, the card it moved onto, the step to take once the answer is in),
  and the cards that left the canvas for another;
- confirmed commands waiting out their undo window;
- shared demo pages (slug, link, what the page shows, the change it was published after, whether it
  is publishing or withdrawing) and a running re-share of outdated pages;
- paired devices (a hash of the cookie, never the cookie itself; name; push subscription; the
  address its home-screen app opens);
- the browsers signed in on this machine (hashes of the session and of its link key, name, when signed
  in and last seen);
- each repository's commands as the owner last trusted them;
- the files of the inbox whose card is made, by the id Obeya gave them, with what it wrote into them
  (see Cards from outside in Running Obeya);
- the decision log, preferences, the friction noted on each card's runs and the settings changes
  the work retrospective proposed from it.

Files under `~/.obeya/` (the same for the app and a checkout): the database (`obeya.db`), the
owner's screenshots (`images/<canvas>/`), other files the owner dropped into a field
(`files/<canvas>/<uuid>/<name>`), the configuration (`canvases.json`), the settings
(`settings.json`, `demo.json`, `voice.json`, `personal-site.json`), the owner's key (`owner.key`),
the Claude token the owner gave Obeya (`claude-token`), where the running Obeya answers
(`server.json`), the `tailscale serve` entry Obeya made (`tailscale-serve.json`) and those for cards' apps opened
from the phone (`tailscale-serve-apps.json`), the proxies in front of cards' apps on this machine
(`app-proxies.json`), the key it signs
pushes with (`vapid.json`), the app's server log (`app.log`) and its shell's failed rebuilds
(`app-build.log`), the inbox for cards from outside with what became of them (`inbox/`, see Cards from
outside in Running Obeya), the stalls of the server and its pages (`stalls.log`, see Running Obeya), voices
and models (`voices/`), the workers' clones and worktrees (`workspaces/`), copies of demos and
transcripts from SSH hosts (`hosts/<host>/`), the read tree's worktrees (`read/`), the cards' undo
in folders without git (`undo/`), the files of looked-up answers (`answers/<canvas>/<thread>/`), the
static sites Obeya keeps (`sites/<key>/`), the env files their repositories' settings name (relative
to the home, `sites/demos/deploy.env`, say), and `share/`, the directory deploys run in.

Derived, not stored: git, PR and CI state (read from git and GitHub), plan-doc content (read from
the repository; the copy on the project is only for the archive).
