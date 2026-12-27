## Agents and workspaces

A chapter of the [design doc](../design.md), whose header says how it is written.

### Agents

Agents run on one of four harnesses, each the machine's own installation on its own login (the
owner's subscription, no API key): Claude Code through the Agent SDK, Codex through
`codex app-server` (see Codex), Gemini through Antigravity's `agy acp` (see Gemini), or OpenCode
through `opencode acp`, on any model OpenCode reaches, local ones included (see OpenCode). Each group
of agents runs on the harness the owner chose for it (see Harnesses, models and effort). The rest of
this section describes Claude Code. The compiled app
runs the machine's own (`claude` on the `PATH`, else `~/.local/bin`, or `OBEYA_CLAUDE`); the
checkout runs the Claude Code binary the SDK brings, unless the machine's own on the `PATH` is
newer, which it then runs from the next look at Claude Code on (as Obeya starts, in the setup
assistant, ten minutes after the last when a menu of models asks, after an update; see Updating
Claude Code). Agents get
Obeya's environment without the marks of a Claude Code session that may have started Obeya
(`CLAUDE_CODE_*`, `CLAUDECODE`, `CLAUDE_PID`) or of what started it (`OBEYA_SUPERVISED`, `OBEYA_FROM_APP`,
`BUN_BE_BUN`), but with `CLAUDE_CODE_OAUTH_TOKEN`, the login of a machine without a keychain. On
such a machine `claude-token` in Obeya's home, once there, takes the variable's place: it holds the
newest token the owner gave Obeya, which the variable Obeya was started with may not.

On Windows, program lookup and additions to the search path preserve the environment's
case-insensitive variable names even in copies of the environment: `Path` and `PATH` name the
same search path. Where a copy holds several spellings, the one that sorts first counts (`PATH`
before `Path`), the one a started program gets. Unix environment names remain case sensitive.

A worker is one session per card with streaming input, permission mode `auto`, and the repository's
Claude Code settings and CLAUDE.md (only once the owner trusted them, see Trusting a repository's
commands); after a restart it resumes by session id. A project agent is one session per project in
the read tree, resumed for each of the owner's questions about the project, one at a time. Project agents, ideas'
exploration agents and the Coordinator's look-ups have a worker's tools and mode (see Looked-up
questions); agents that only judge from text (reading commands, estimates, the learner) are
read-only: Read, Grep, Glob, mode `dontAsk`.

Every session on this machine that is not read-only works in the owner's own Chrome, signed in, with
Claude in Chrome (`--chrome`), when Claude Code's global config (`.claude.json`) shows the extension,
found in a browser profile or paired, and neither it (`claudeInChromeDefaultEnabled: false`) nor
`CLAUDE_CODE_ENABLE_CFC` turns the integration off. There is no setting for it. Elsewhere the session
starts as without it; where the extension does not answer (Chrome closed), its tools report that and
the agent goes on without them.

Every session refuses long foreground sleeps in Bash (see Waiting without blocking). What changed
since a session's instructions were built reaches the agent once, with its next tool call's result
(not a subagent's), without a message or turn: a preference of the owner learned meanwhile; for a
workstream's worker also its project's new decisions. The owner's notes that came during its turn
reach it at the same moment, as a message of theirs (see How the owner's words reach an agent at work
in Communication). A call the settings want confirmed becomes the question the card waits on (see
Refused and confirmed tool calls); Obeya's own tools are allowed by a `PreToolUse` hook.

Every harness process Obeya starts on this machine (each worker's, the Coordinator's, every other
agent's, on all three harnesses) runs below normal CPU priority, and with it everything the agent
starts: its commands, test runs, builds, headless browsers. On Windows that is the below-normal
priority class, set on the process the moment it is created, which its children inherit; on macOS
and Linux nice 5, given through `nice` so the process starts with it (a shell lowered only once it
runs has started its first commands already, and Linux lowers only the thread it is given). On
Linux the agent's autogroup gets the same nice: the agent runs in a session of its own (see
Stopping), and where the kernel groups by session, a group is weighed against the owner's browser as a
whole, whatever its processes' own nice. Never higher than Obeya's own: an Obeya that itself runs
lowered (a scratch Obeya started by an agent) starts its agents at its own priority. Obeya's server
keeps normal priority: it serves the page and the demo videos. Agents on a host run as that host
schedules them.

#### Codex

A Codex session is one `codex app-server` process (JSON-RPC over stdio, its experimental API on),
with one thread: started with the instructions as developer instructions and Obeya's tools as
dynamic tools of the namespace `obeya` (the model sees them as `obeya__<name>`), or resumed by the
thread's id after a restart, since Codex keeps a thread's tools with it, as they were when the
thread started (see A resumed session's tools). Either way it gets an
explicit model: right before starting or resuming, the session asks its own app server for the
catalog (`model/list`, on the machine it runs on, a host included) and takes the newest model of
the family it is to run on (see Harnesses, models and effort), else the one the catalog marks as
its default; a resumed thread may so move to a newer version. Where the catalog cannot be had
(no answer within half a minute; a Codex too old to list its models, which the card says needs
updating) or has neither, the agent does not start and its card says why:
the model is never left to Codex's own configuration. An effort the model does not take becomes
the nearest one it takes, the higher of two as near. A message to an idle session starts a turn
with the effort of its group; one during a turn steers it (`turn/steer`); one that comes
as the turn ends starts the next. Codex's items reach the card as Claude Code's tool calls would: a
command as `Bash`, a file added as `Write` and changed as `Edit`, Obeya's tools as `mcp__obeya__…`.
What changed since the instructions were built goes with the result of Obeya's next tool, or after
any other step as a message that steers the turn. A repository with a CLAUDE.md and no AGENTS.md is
read as Claude Code reads it (Codex's fallback file names); where its settings wait for the owner's
trust, Codex reads none of its instructions and they come with the system prompt, as for Claude
Code. Obeya's plugin's skills are an extra skill root. The thread starts or resumes once Codex has
fetched its remote plugins' catalog (`plugin/list` answers, about a second after the start; at most
15 s): their skills join Codex's list only then, and a turn begun before has the next one add the
whole list again, some 2,500 tokens the cache does not hold, once per process, so at every resume.

Codex works in its own sandbox: writable are the workspace, the git directory a worktree commits
into, the agent's extra directories and the temporary directory, with the network open; what goes
beyond, Codex's automatic reviewer allows or refuses (a refusal shows on the card as auto mode's
does), and a request it leaves to a person becomes the question the card waits on. Codex's own
question tool gets no answer: the agent asks through Obeya's. Read-only agents run in the read-only
sandbox and are never asked. A turn that fails for Codex's usage limit waits for its reset as Claude
Code's does (the reset of the window used up, from the rate limits Codex reports during the turn); a
missing login offers to log in again on the card (see Conversation on the card).

Codex's hooks tell Obeya of each command and patch before it runs, and after it in a folder without
git, as Claude Code's hooks do: a foreground wait too long is refused (see Waiting without blocking),
a folder's watch reads the folder before the change (see Folders without git). Each session gives
its hooks on Codex's command line (`-c hooks.PreToolUse=…`, `hooks.PostToolUse=…`, for `Bash` and
`apply_patch`), as curl posting what Codex passes to a server on the loopback that only this session's
token opens, and prints the answer. Codex runs no hook it has no trust for, and keeps none for hooks
given that way: the session asks the app server for their hashes (`hooks/list`) and starts its thread
with them trusted (`hooks.state`). A hook that fails (no curl) lets the call run; a folder then hears
of the change as Codex reports it, which may be after it began.

#### Gemini

A Gemini session is one `agy acp` process (Antigravity's CLI, the Agent Client Protocol over stdio:
JSON-RPC 2.0, a message per line), with one session: started with `session/new` or resumed after a
restart with `session/resume` by its id (kept as `gemini:<id>`), the instructions appended to agy's
system prompt (`_meta.antigravity.systemPrompt.append`) and Obeya's tools as an MCP server over HTTP
on the loopback, a path with a token of its own per session, given anew with every start and resume:
a resumed session lists them from the server and so has them as they are now. agy calls them by
two names, both Obeya's own tools, which run without asking the owner and show on the card as
Obeya's: `mcp_obeya_<name>` up to agy 1.5.13, and from 1.5.29 on its one tool `call_mcp_tool`, whose
arguments name the server (`ServerName`), the tool (`ToolName`) and carry its arguments (`Arguments`,
an object or its JSON text); another server's tool there stays a question for the owner. The protocol part (the connection, prompts, Obeya's tools as an MCP server)
stands apart from what is agy's, for another ACP agent later; the owner is offered no "any ACP
agent". Right after opening, the session takes its model from the catalog the session itself
reports: the newest model of the family it is to run on (`gemini-#-neon` stands for `gemini-4-neon`
and its successors, as Codex's families do), with the effort nearest the one chosen that model takes
(agy's highest is `xhigh`, which max goes to); where the catalog has none of the family, the agent
does not start and its card says why. Then the mode, which a resumed session has lost: `auto` for
agents that act, `default` for read-only ones. A message to an idle session starts a turn (a
`session/prompt`), one during a turn steers it (a second `session/prompt`, answered with the turn);
the turn ends once each has its answer. agy's tool calls reach the card as Claude Code's would: a
command as `Bash`, a file written as `Write`, edited as `Edit`, Obeya's tools as `mcp__obeya__…`.
What changed since the instructions were built goes with the result of Obeya's next tool. agy reads
AGENTS.md and GEMINI.md, not CLAUDE.md: a repository without either between the workspace and its
root has its CLAUDE.md appended to the instructions, as Codex reads CLAUDE.md as a fallback name.

Every session runs agy on a Gemini directory of its own (`--gemini-dir`, `gemini/sessions/<id>` in
Obeya's home), whose application data (`--app-data-dir`, which agy takes only relative to the Gemini
directory: `../../antigravity-cli`) is Obeya's, shared by all sessions: conversations and transcripts
lie there, so a session resumed on another directory finds its conversation (measured 2026-12-14).
So what Obeya needs agy to do never touches the owner's own Antigravity configuration: the
login stays the owner's (agy keeps it in the system's keyring; where it reaches none, over SSH or on
a Linux machine without one, in a file of the application data, `antigravity-cli/antigravity-oauth-token`,
which Obeya's links to, so agy writes the token it renews through the link into the
owner's file, measured 2026-11-21), and the owner's global rules
(`GEMINI.md`) and MCP servers are copied into the session's directory as it starts, their skills listed beside Obeya's.
There: Obeya's hook (`config/hooks.json`); the skills of Obeya's plugin and the owner's
(`config/skills.json`); and the grants of agy's terminal sandbox for that session alone
(`config/projects/default-cli-project.json`, the project agy's ACP sessions belong to): readable
the global git configuration and
every file it includes (so commits carry the owner's identity and signing; agy's sandbox blocks
reading outside the workspace, and an agent that could not read an include committed with the global
configuration switched off), writable the git directory a worktree commits into, the agent's extra
directories, the temporary directory and the demo directory (agy asks before its file tools write
outside the workspace, so a worker's demo would otherwise be a question to the owner each time),
each path also by its real one, which agy matches a grant against (a grant of `/tmp/x` lets
nothing into `/private/tmp/x`, which it is on macOS; measured 2026-11-21). agy reads the grants anew
at every command, so a session's directory goes as the session ends, and its grants with it;
directories an Obeya left behind (a crash) go before this one's first session. Commands run in that sandbox; what would
leave it (a command run outside it, a file written outside the workspace) agy's own reviewer in auto
mode allows or refuses, and what it leaves to a person becomes the question the card waits on,
which names agy as the one asking (it gives no reason of its own). Obeya approves nothing of agy's
on its own, but its own tools and a run of Codex confined by Codex's own sandbox: a command line that
runs nothing but `codex exec`, `codex exec review|resume` or `codex review`, beside programs that only
filter its output (`2>&1 | tail -40`), with no heredoc, substitution, background job or redirection
into a file, no word the shell would still expand (a variable, a pattern, `~`), no option Obeya does
not know (so none that adds a directory, changes the one Codex works in, picks a profile or runs it
elsewhere), a sandbox that is `read-only` or `workspace-write`, named in the command or else set at
the top of the owner's Codex configuration (none set counts as Codex's default), and its last message
(`-o`) written only into the workspace or a directory the session's grants make writable, by the real
path of the directory it goes into (no `..`, no link at the file itself). On Windows, agy runs
commands in PowerShell (Windows PowerShell where PowerShell 7 is missing; cmd where that is set as
the shell), and npm's Codex is a batch file that cmd reads once more, so there the line also has to
read the same to PowerShell, cmd and a POSIX shell, or what Codex is given is not what was checked
(`-o C:\x\..\..\evil.md` has no `..` to a POSIX shell, whose backslashes escape, and writes to
`C:\evil.md` from PowerShell): each word wholly unquoted, of letters, digits and `_-./:=+`, or wholly
in quotes, with nothing inside that one of them reads (`%`, `^`, `!`, `&`, `|`, `<`, `>`, `$`, a
backtick, typographic quotes, a backslash before the closing quote or, in double quotes, before
another), no blank or double quote in single quotes (cmd passes them on as they stand), no empty
word, no `--`, no unquoted option with a `.` (Windows PowerShell drops or splits them), and the
commands joined only by `|`, `&&` and `||`. A plain Windows path stays possible
(`-o 'C:\Users\me\out.md'`, or in double quotes where it has a blank); under cmd the quoted one is a
name in the workspace that cannot be made. Rejected: reading the line as
PowerShell reads it, since which shell runs it, and whether a batch file reads it again, is agy's
and the installation's choice. A `.codex` directory in the workspace or above it (a project's own Codex configuration, whose
MCP servers and hooks would run outside Codex's sandbox) allows no run, nor does a session on a
host, where Obeya reads neither configuration; a user configuration Obeya cannot read leaves only a
sandbox named in the command. Codex cannot run in agy's sandbox (its own needs the system's sandbox, which does not
nest, and it writes its sessions under `~/.codex`), so agents bypass agy's for it, and agy's reviewer
left Codex reviews, which repositories ask for as a second opinion, to the owner each time
(2026-12-17). In Codex's own sandbox it writes at most into its workspace and the temporary
directory, as in agy's; it reads beyond the workspace, as a Codex worker does. Rejected: declaring `codex` one of agy's trusted CLIs (a
mechanism agy keeps behind a rollout flag), and allowing every bypass of agy's sandbox.

The work's own code runs in Obeya's sandbox instead of agy's: agy's closes the network to every
address, the loopback included, and no grant opens it (measured 2026-12-17: a connection to
`127.0.0.1` refused; grants for URLs only route HTTP through agy's proxy, which refuses local
addresses), so tests that start a server and connect to it, the browser skill (which drives its
browser over a local port) and demo scripts cannot run there; 34 of Obeya's 217 test files failed in it.
Agents then bypassed agy's sandbox for them (197 of 636 commands in a week's transcripts), and agy's
reviewer left some of those to the owner. A command line that runs nothing but the repository's
checks (followed by arguments of their own), its tests through its package manager (`bun test …`,
`npm test`, a `test:…` script), a script of a skill of the session's plugins (by the plugin's path,
also as a copy of the plugin has it, the workspace's own in Obeya's repository) or a script in a demo
directory, beside what only sets the scene for them (`cd`, `export`, `unset`, `env`, variables set
for one command) and programs that only filter their output, read to its end as for Codex's runs
above, runs in the sandbox OpenCode's agents run in (see OpenCode), whether or not the agent asked
to bypass agy's: Obeya's hook rewrites the call to run outside agy's sandbox inside Obeya's and allows
it, so agy's reviewer has nothing to decide. It writes only where agy's sandbox lets the session
write (the workspace, the git directory a worktree commits into, the temporary and the demo
directory, `/tmp` and the user's caches), reads beyond the workspace and reaches the network, as an
OpenCode agent's commands do; Obeya's tests that need more (a file under `/var/tmp`, WebKit, power
management) skip themselves there. Obeya's sandbox is the boundary, not the reading of the command
line: the agent writes the tests it runs, so whatever such a command runs could have been put into
a test. The rewritten call names the command and a launcher, written once per session into the
session's agy configuration, which starts it in Obeya's sandbox (the sandbox's whole command line in
each call would be what agy shows the agent as a background task's name); since the launcher itself
runs outside both sandboxes, a session whose configuration lies where Obeya's sandbox writes (an
Obeya home under `/tmp`, as a scratch Obeya's) gets none, and all its commands stay agy's.
Not in a session that reviews a stranger's code, which stays in agy's sandbox (a contributor's test
could otherwise read the owner's files and send them out), nor on a machine without a sandbox
(Windows). Everything else stays agy's and its reviewer's. Rejected: allowing every bypass of the
work's own code without a sandbox (what the reviewer allowed until then); granting agy's sandbox the
loopback (it has no such grant); a list of the commands agents ran (the commands are the
repository's own, which its settings name).

agy ends a turn without a word to the
agent when a request is refused: the refusal, with the owner's message, reaches it as the next turn,
which starts by itself. Read-only agents are refused by the hook every tool that does more than read.

The hook runs before and after every tool call (matcher `*`) and posts what agy passes to the
session's server on the loopback, whose URL with its token only that agy process has
(`OBEYA_GEMINI_HOOK` in its environment); it is curl, and prints the answer. A foreground wait too
long is refused with the reason (see Waiting without blocking), which the agent reads and works on
from; a folder's watch hears of each call before and after it (see Folders without git); Obeya's
own tools are allowed. agy takes any output of a `PreToolUse` hook as its decision, `{}` and a hook
that fails included, and refuses the call then: a hook that has nothing to say prints nothing, and
one that cannot reach Obeya (no curl, or a process agy started without Obeya) prints nothing too
and lets the call run.

A turn that fails for the quota (agy's wording of Google's `RESOURCE_EXHAUSTED`, a weekly quota, a
spend cap; not seen yet, as no quota ran out during the checks) waits for its reset as Claude Code's
does: Obeya asks agy for the quota (`agy -p /quota --output-format json`, which starts no turn; on a
host, that host's agy over the connection) and takes the earliest reset of a window used up among
those the model counts against, else the earliest of those begun (an untouched window has no reset
yet). A missing login ("Authentication required") offers to log in again on the card, in a terminal
on this machine (`agy acp --login`, a code pasted there; for a session on a host, the terminal runs
it there over SSH). On a host, see Hosts.

#### OpenCode

An OpenCode session is one `opencode acp` process on the machine its workspace is on (this one, or a
host over SSH, see Hosts), with one session,
started with `session/new` or resumed after a restart with `session/resume` by its id (kept as
`opencode:<id>`; OpenCode resumes a session of the same project in the directory it lives in,
whatever directory it is resumed in, so a session resumed in another workspace, a finished card's
fresh clone say, is first moved there through OpenCode's own server (its plugin posts to a hook
server of its own that decides as the session's does, but whose word that the plugin loaded does
not count for the session), which takes effect at the
session's next run), the instructions in a file of the session's own that the configuration's
`instructions` names (OpenCode's ACP takes no system prompt; the file goes when the session ends),
Obeya's tools as an MCP server over HTTP on the loopback, given with
every start and resume, so a resumed session has them as they are now. They are given as tools of
their own, not through OpenCode's Code Mode (a script that calls them, which small models get
wrong), without a time limit per call (a question to the owner waits). The model is the one the
group or card chose, set right after opening; one OpenCode does not list fails the start with the
reason on the card, rather than run on OpenCode's own choice. Where none is chosen, the session runs
on OpenCode's own default (see Harnesses, models and effort). The effort is the nearest one the
model's variants take, none for a model without variants. Then the mode: `build` for agents that
act, `plan` for read-only ones. OpenCode's tool calls reach the card as Claude Code's would (a
command as `Bash`, a file written as `Write`, edited as `Edit`, Obeya's tools as `mcp__obeya__…`).
OpenCode reads AGENTS.md and CLAUDE.md itself.

A message to an idle session starts a turn. One during a turn goes into it after the step under way,
through OpenCode's steering extension (`_session/steering`, offered in `initialize`); where the turn
ended meanwhile, it starts the next, and messages that OpenCode was not ready to take yet (its first
prompt still being prepared) are tried again in the order they came. One that came just as the turn ended OpenCode keeps for the
session's next turn without starting it: where the agent shows no sign of it before its turn ends,
a turn starts that tells it to go on with it. An OpenCode without that extension has the turn cancelled
(`session/cancel`) and the message starts the next turn at once, since a local model's turn can run
for minutes: a note from the owner, or Obeya's word that it restarts, never waits for the turn's end.
What changed since the instructions were built goes with the result of Obeya's next tool, or after
any other step as a message that steers the turn.

Agents run on OpenCode 2 or later; an older OpenCode counts as not installed (OpenCode 1 reads the
owner's configuration beside Obeya's and does not run Obeya's plugin). Every session runs OpenCode on
a configuration directory of Obeya's own (`OPENCODE_CONFIG_DIR`, `opencode/` in Obeya's home), so the
owner's own OpenCode configuration stays untouched and only what Obeya needs runs: of the owner's
global configuration only its providers are carried over (`providers`, and `provider` in OpenCode
1's format, with the lists that turn providers on or off: a local server set up there, a llama.cpp
or vLLM server behind an OpenAI-compatible API), while its plugins, MCP servers and permission rules
stay out; the logins (OpenCode's data directory) stay the owner's. A repository's own OpenCode
configuration stays out as well, and so does a configuration file Obeya's environment names
(`OPENCODE_CONFIG`): its plugins would run on this machine before anyone trusted them. OpenCode does not update itself
in a session. In Obeya's directory: the skills of Obeya's plugin, OpenCode's own question tool
refused (no one answers it there: the agent asks through Obeya), and Obeya's OpenCode plugin. The
plugin reports itself loaded when OpenCode starts; where it does not within 30 seconds (a policy of
the machine blocks it, say), the agent does not start and the card says why, since nothing would
guard what it does.

OpenCode has no sandbox of its own. Obeya starts it, for every agent that may do
more than read, in the operating system's (Seatbelt on macOS, bubblewrap on Linux), here through
Anthropic's sandbox runtime (`@anthropic-ai/sandbox-runtime`; on a host, see Hosts), which all it starts
inherits. Written to are the places below, OpenCode's own data, state and cache directories (its
conversations and logins) and a cache directory in Obeya's OpenCode directory; the system refuses
everything else, and the agent reads its error ("Operation not permitted"). There is no way to ask
for more: an agent that needs it asks the owner. Reading is open, secrets included, and so is the
network: Obeya's own servers on the loopback, Ollama, the SSH agent's socket. So it stops slips, as
Codex's does, not an agent that sets out to get around it (the git directory it commits into has hooks and a
configuration that git runs outside; Docker's socket writes anywhere). Not available on
Windows (the runtime's support is alpha and wants an installation with admin rights), nor on Linux
without bubblewrap or where the system lets no one make user namespaces. There an agent that may
write starts only once the owner chose to let OpenCode's agents run without a sandbox on that machine:
until then the card says that the machine has no sandbox and what that means, with "Run without a
sandbox on <machine>", the same choice as the Configuration's (see Harnesses, models and effort),
asked at each start; the owner then starts the agent again. Read-only agents need no sandbox. Where
it is available but does not start, neither does the agent, and the card says why.

What tools need inside it, each measured (2026-12-09):

- Package managers fail at the first download, as their caches lie in the owner's home. The
  environment points them (bun, npm, pnpm, yarn, uv, pip, Go, Cargo, Gradle, Deno) into Obeya's cache
  directory: a package an agent put into the owner's caches would reach all of the owner's projects.
- Commits are signed through the agent's socket, SSH keys without more. GnuPG's agent cannot be
  started inside, so where the repository signs with GnuPG, Obeya has it run before.
- On macOS the runtime's profile stops headless Chrome (its processes find each other by Mach
  names, which begin with the browser's app ID, Chrome for Testing's among them, and it ends without reading system values), file watching (FSEvents), `ps`, and Go
  programs' certificate checks (`trustd`). The runtime has settings for some of it; for the rest (registering
  Chrome's names, `sysctl`, `ps`) Obeya adds rules to the profile it writes, and fails the start
  where that profile is not the one it knows. Chrome itself has to run with `--no-sandbox`, as
  Playwright starts it. Playwright's WebKit does not run.
- On macOS the graphics card is open inside, here and on hosts (2026-12-26): the card itself, Metal's
  shader compiler and the display server. Refused it, Chrome changes to software drawing just after
  its start, and a screenshot taken in that moment fails (Chrome for Testing 160: at nearly every
  start). Rejected: starting the browser with `--disable-gpu` inside, which takes a way to tell the
  sandbox on a host, leaves out the browsers a project's own tests start, and keeps agents from
  computing on the card (MLX, PyTorch). Without the display server each first screenshot waits half a
  second. Metal's cache of compiled shaders lies outside the places written to; without it each start
  compiles for about a second, so Chrome for Testing's is writable, but not the installed Chrome's,
  which the owner browses with. Where Chrome finds no card it can use (a virtual Intel Mac), the first
  screenshot fails outside the sandbox as well.
- The runtime refuses writing to some files (`.git/config`, `.git/hooks`, `.vscode`, `.mcp.json`)
  below the directory its own process runs in, and on Linux searches it for them at every start. That
  is Obeya's, `/` for the Mac app, and every workspace would lie in it, so the runtime is told
  another.
- Obeya's OpenCode directory itself is not written to: a plugin an agent put there would run
  unsandboxed when Obeya asks OpenCode for its models.

Beside it, what runs and what is refused, Obeya's plugin decides. It posts every tool
call before and after it runs, and every permission OpenCode evaluates, to the session's server on
the loopback, whose URL with its token only that OpenCode process and the commands it runs have
(`OBEYA_OPENCODE_HOOK`). A permission Obeya cannot be asked about (its server gone) is refused, and
so is any request for permission OpenCode makes over ACP, which comes only where the plugin did not
decide.
Anything runs inside the workspace and the places workers write to on the other harnesses too (the
git directory a worktree commits into, the agent's extra directories, the temporary directory, the
demo directory); a file tool writing elsewhere is refused, with the reason the agent reads. Commands
run, except a foreground wait too long (see Waiting without blocking) and one the settings ask
before, which waits for the owner (see Refused and confirmed tool calls); on a machine without a
sandbox, a command that writes outside the workspace is not caught. A file
tool's path counts where it really leads: a link in the workspace to a directory elsewhere lets no
write through. Read-only agents are refused every tool that does more than read. A
folder's watch hears of each call before and after it (see Folders without git). A turn that fails
ends with the provider's error on the card (a missing login at OpenRouter, say). OpenCode can start a
turn by itself, when a command it left running in the background ends: what the agent says and does
then shows on the card as it comes, and the turn counts as ended once it has been quiet for ten
seconds.

A local server gives a model less context than OpenCode counts with (Ollama 32k by default, whatever
the model takes) and, beyond it, cuts the start of the conversation off without an error, Obeya's
instructions with it, and reports only what it kept. So Obeya's plugin measures each request to the
model as it leaves (its size in characters, about four to a token: 16,400 estimated for 15,600
counted); once a request reaches 80 % of what the local server gives the model (Ollama's `/api/ps`),
the card says so in its log, with how to give more (the server's context length setting), once until
the context has room again. Obeya's instructions with OpenCode's own take some 17,000 tokens, so a
server set to 16k cuts them off at the first request. A cloud model's context OpenCode compacts by
itself; it gets no such line. On a host, the server asked is the host's own (its `OLLAMA_HOST`
there, else `127.0.0.1:11434`, asked there with curl, or wget where there is no curl), and what it
said stands for 30 seconds per model, since every request to the model asks and the host is a
command away. The request waits for that answer, so asking gives up after 3 seconds, without
retrying (wget would try up to 20 times), and no answer stands for 30 seconds as well: an Ollama
that takes connections but never answers then holds the agent 3 seconds every 30 seconds rather
than each request for the 15 seconds after which a command there counts as a lost connection,
which also made the host count as unreachable though it answered (2026-12).

### Harnesses, models and effort

Every agent belongs to one of four groups: the Coordinator (voice commands, estimates and schedules,
look-ups, project agents, learner, retrospective, proposal rewrites), workers, ideas' exploration agents,
and small jobs (checking proposals for duplicates, the work retrospective's notes and proposals, a shared demo page's text, a card's
title). The Configuration dialog's "Agents and models" sets for each group, in column "Runs on", the
harness (Claude Code, Codex, Gemini or OpenCode; one not installed or not logged in is shown, not offered), the
model (for Claude Code an alias: Fable, Opus, Sonnet, Haiku; for Codex a model family, Sol, Terra,
Luna and whatever else its catalog for the login on this machine lists; for Gemini one of Gemini's
own families agy lists, Neon, Argon, Hydrogen, Flash, while the Claude and GPT models agy also
offers are left out, since they repeat what the other harnesses run directly; for OpenCode every
model it lists, see below) and the effort (low to max, for a Codex or Gemini family those its newest
model here takes, for an OpenCode model the variants it has, none for one without), all three in one picker that names them ("Claude
Code · Opus 5.5 · effort medium") and opens the same menu as the chip button among a card's buttons (see below), and marks the presets: Claude Code with Opus
throughout, high effort for workers and exploration agents, medium otherwise. A Codex family shows
by its name (Sol, Terra; Codex Max for `gpt-#-codex-max`; one named only by its version, as `o#`,
by its newest model here, o3) and stands for whatever is newest of it where an agent runs (see
Codex), as Opus does for Claude Code; a version cannot be pinned. A Gemini family likewise (Neon for
`gemini-#-neon`; see Gemini), its models listed by `agy models` (a line per model and effort). Both menus (this dialog's and a
card's) show after each name the version it stands for on this machine,
in the card's menu greyed (Opus 5.5, Sol 6.1): for Codex its newest model's, for an alias the model
Claude Code says it stands for (the one it lists under the alias, else the newest of the family it
lists): the newest of its family Claude Code lists, by its id or under the alias, since a new model
(Fable 5.2) comes listed by its id while the alias still names the one before. An agent on this
machine is then given that model's id instead of the alias where the two differ, so Fable runs on
Fable 5.2; one on a host likewise by what that host's Claude Code lists (see Updating Claude Code, Codex and Gemini),
the alias as it is until it has said. Claude Code is asked by an idle session of its own
as Obeya starts, again after ten minutes or once its version changed, in the background: until it
has answered, the aliases show without a version and go to Claude Code as they are. No menu waits
for any harness: Codex, Gemini and OpenCode take seconds each to list their models, so they are asked
in the background too, and the menus have what is known by then. A harness that has not listed its
models yet (or that Obeya is still looking for) shows "Loading models …" under its name, OpenCode on
a host "Loading the models on gpu-box …", while the other harnesses' models can be chosen already; an
open page asks again each second until the rest is there, and the open menu stays where it is as it
grows, so nothing moves from under a finger about to pick. A list heard before stays in the menu while
it is asked for again. A harness that failed to list its models says so there, and is asked again once
a menu asks 20 seconds later or more. Which version runs shows on a started card's conversation
heading, as Claude Code's does (Codex · GPT-6.1-Sol).
A family is the model id with its version number taken out (`gpt-6.1-sol` and `gpt-5.6-sol` are both `gpt-#-sol`;
an id without a number is a family of its own), so families with other names (`gpt-#-codex`, `o#`)
work alike. Claude Code's default is no entry of its own; Codex's needs none. A family the catalog no
longer lists stays shown as chosen. Another harness starts from its own preset model (for Codex the
Sol family, for Gemini Neon, for OpenCode its own default) and keeps the effort. A group the owner
chose no harness for runs on Claude Code, unless it is not ready on this machine and Codex is (else
Gemini, else OpenCode); there the presets are Codex with Sol (Gemini with Neon, OpenCode on its
default), and the dialog's hint says so. Stored in `settings.json` under `agents` (`{ "worker": { "harness": "codex", "model":
"gpt-#-terra" } }`), only where it differs from the preset; a model belongs to the harness stored
beside it, Claude Code's where none is. A Codex or Gemini model id stored there (or with a card)
reads as its family and `default` as the harness's preset; the next save writes the family. The API takes a model id as well and
stores its family. Saving restarts nothing; agents starting afterwards take it, a
running session keeps its own, except the voice commands' session, which reopens when the
Coordinator's setting changes (as for another language).

OpenCode's models are not families: each of the several hundred OpenCode lists for the providers it
is logged in to, the local servers it finds and those the owner's OpenCode configuration names
(`opencode models`, with names, providers, prices and variants from OpenCode's own server, `opencode
serve`) is an entry of its own, stored by its id (`ollama/qwen3-coder:30b`). OpenCode looks for a
local server's models in the background, so its list may come before it found them (a server busy
with a model, say): Obeya takes them from OpenCode's server too, once that has listed the same models
for a moment, since a list it missed them in would stand for ten minutes. OpenCode on each host of
the configuration is asked the same way over the connection (its version at each look at the host's
harnesses, its models every ten minutes, through its server there reached through a forwarded port):
its local servers' models join the menu under the host ("gpu-box · localhost:11434"; the same
model there and here stands in both groups, and runs where the card's workspace is), its cloud
providers' models join this machine's under their provider where they are not listed here already;
OpenCode's own default stays this machine's. In the menu they stand
under their provider ("Local · localhost:11434" for a server on this machine, else the provider's
name and how many models it has), local servers first (this machine's, then the hosts'), then
providers with free models, then the rest, free models first within each; each provider shows its first five with "N more", and a search
field above filters all of them by name and id. OpenCode's own default (whatever its configuration or
the last model used names) is the preset, "OpenCode's default model", above the providers with the
model it is.
The Configuration says under "Agents and models", while any group runs on OpenCode, that small and
free models often do not carry a task through cleanly, and names each machine without a sandbox
(this one and hosts with OpenCode, where they have none): its agents' commands could write anywhere
there, so they start there only once the owner ticks "Let them run without a sandbox" for that
machine (`withoutSandbox` in `settings.json`; a machine allowed stays listed, to take it back, while
no group runs on OpenCode).

#### At the limit

Each group may also have a fallback on another harness, chosen in the dialog's second column, "At
the limit", in a picker of the same kind whose menu offers "Wait" (the preset) and the other
harnesses' models and efforts ("Codex · Sol 6.1 · effort high"; the group's effort until one is picked
for it); stored beside the group's choice (`"fallback": { "harness": "codex", "model": "gpt-#-sol",
"effort": "high" }`, the effort only where picked).
A group moved onto its fallback's harness has none any more. While a harness is at its usage limit,
or the Claude API cannot be reached (see Turns that end without a handover in Communication), every
agent of a group with a fallback that starts anew runs on the fallback, where that harness is ready
and not at its limit itself; one that resumes a session stays on the harness the session began on
(a conversation cannot move between harnesses), with the fallback's model where that is the
fallback's harness. A card chosen for the fallback's harness falls back on its group's own setting.
Which harness is at its limit Obeya learns from the agents' turns, for every canvas at once: a turn
the limit stopped says until when, a turn that works again says it lifted. A host's harnesses run on
its own logins: a limit there is that host's, and agents working on a host wait for it as before,
without a fallback or "Continue with …".

An agent the limit stops before it did anything (its first turn, nothing said, no tool called)
starts afresh on the fallback at once, with what it was sent: the Coordinator's check before a card
starts, naming a card, a look-up, a worker's first turn. One that waits for the limit (every agent
but a worker and Obeya's chat) and has done nothing moves the moment the owner sets a fallback.
Obeya's chat reads words the limit stopped once more in a fresh session, which then runs on the
fallback, and reads the words the limit held at once when a fallback is set. A worker placed on the
fallback says so in its conversation ("Claude Code has reached its usage limit (until 14:40): this
card's agent runs on Codex · Sol instead."); other agents move without a word.

A worker that the limit stops in the middle of its work waits for it as before (see Usage limit in
Communication), and its card offers "Continue with Codex" (or another harness) above the
conversation, saying until when the limit holds. Beside the button stands the chip button of a card's
buttons (see below), here always naming what the new agent will run on ("Sol 6.2 · effort high"),
which opens the other harnesses' models and efforts: the workers' fallback, else their own setting where it is on another harness, else the preset
of the first other harness that can take over, until the owner picks another there. That harness
has to be ready and not at its limit; the box goes as soon as none is, and a pick of one that is not
is refused. The click ends the waiting
session and, once it has gone (its background work with it), starts a new one on that harness in the card's workspace, briefed as a worker
resumed on its branch, with the card's conversation so far (who said what, oldest first) and the
path of the transcript of the agent before it (none on a host). The card runs there from then on,
after a restart too: its own harness and model become that one's. The same goes for the model the
owner switches to when a model's safeguards stop the worker (see A model's safeguards in
Communication), which may be one the menus do not list.

A card may run on another harness, model or effort than its groups. The choice is the card's,
stored with it, and holds for every agent that works on it: an idea's exploration agent, the worker
who builds or plans it, a prototype of the idea and a task split off it (which start with it); what
it leaves out is each agent's group's. Among the buttons of every card whose buttons start an agent
or hand one work (a planned task, a proposal, a Question card, an idea), after those that start one,
stands one small button with a chip icon. It is there as soon as the card's other buttons are,
whatever is still loading (before Obeya has answered at all, too): that shows in the menu it opens.
It holds whichever of those buttons starts the agent
("Start agent", "Discuss as an idea", "Plan as a project", "Build it like this", "Split off a task",
"Have a prototype built", "Accept and start", "Start as task"): on hover it names what the agent
will run on, the card's choice over the group's setting, with the version ("Runs on Claude Code ·
Opus 5.5 · effort high"), and a click opens the same menu as the Configuration's pickers, headed by
that line: each ready harness's models, as "Agents and models" lists them, and the efforts the model
takes, with what applies checked. The group it names is the explorers' on an idea or a proposed
idea, the workers' elsewhere; where the card chose no harness and model and the other group's
setting differs, it names that one too ("as an idea: …", "building it: …"). Picking what the group
has is no choice of the card's: it follows the setting. Only while the card has a choice of its own
does the button name it beside the icon ("Fable 5.2 · effort high"; a Codex model with "Codex"),
with a × that goes back to the groups' settings. Those cards' conversation heading names no model
until an agent has a session there: once an agent is at work (or a card waits in the queue, which
has no such button), and on an idea once its exploration agent has started, it names what that
session runs on, and the host where it works on one. On an idea the two may differ for a while: the
heading names the model the discussion runs on now, the chip what the owner's next message runs on.
Beside the chip stands a second button for the machine, where the repository has several (see
Choosing the machine).

The choice goes with every session of the next run of a worker, the ones resumed after a restart
included, and with the instructions that differ by harness (how a worker waits). It changes only
while the card waits to start (planned, proposed, in the queue, an idea, a Question card not
archived; the Question card's own agent it leaves alone); once a worker is at work the choice stays
as it began. An idea's discussion takes it from the owner's next message on: each message resumes
the idea's session with the model and effort chosen then; on another harness than the session's,
the discussion goes on in a new session there, briefed with where the idea stands and the
conversation so far (as after a lost session, see Ideas), unless that harness is at its limit, when
the session goes on where it is. The same holds for a change of the explorers' setting.

#### Updating Claude Code, Codex and Gemini

Which Claude Code is the newest, npm's registry says (the dist-tag of the channel Claude Code's own
settings update from, `autoUpdatesChannel`: `latest`, or `stable`), asked in the background as Obeya
first looks at Claude Code and again after an hour. Where it is newer than the one the agents run
on, the Claude Code part of a card's menu of models and the Configuration's "Agents and models" say
"Claude Code 2.1.322 is out" with an "Update" button (on hover: the version the agents run on now).
The click runs `claude update` on the machine's own installation (it updates one of a package
manager through that manager), or, where there is none (the checkout on the SDK's binary), the
official installer; then Obeya looks at Claude Code again and asks it for its models before the
line goes: meanwhile it says "Updating Claude Code…", after a failure why, with "Try again".
Agents that start afterwards run on the new version, one at work keeps its own.

Codex alike: the newest is npm's `latest` of `@openai/codex` (Codex has no channels), asked once
Codex is found installed, and a Codex behind it gets the same line in the Codex part of the menu
and in "Agents and models" ("Codex 0.167.0 is out"). The click runs `codex update`, which updates
Codex through whatever installed it (npm, bun, pnpm, Homebrew, the standalone installer); a Codex
older than that command (its `update --help` is the general help) is updated by the package manager
it lives in, by its real path: npm's or bun's global packages, Homebrew's cask; any other says it
cannot update itself. Then Obeya looks at Codex again and asks it for its models before the line
goes, so a model that came with the new version is in the menus (and a family's agents run on it,
see Codex). Obeya looks at both again ten minutes after the last look when a menu of models asks,
so one updated on the command line shows its version and models then.

Gemini gets no such line: agy updates itself, looking for a newer version each time it runs as a
command, at most every 15 minutes, in the background, and Obeya's own looks at it (its version, its
models, its quota for the bar; on a host its version and login) are such runs. Obeya looks at it
again as at the others, so the version it shows follows. OpenCode gets none either: it is updated
the way it was installed, and Obeya shows the version it finds.

Sessions on a host run that host's own `claude`, `codex` and `agy`, which Obeya looks at over the
connection, each host the configuration names: as Obeya starts, again ten minutes after the last
when a menu of models asks (a host whose agy was not logged in, 20 seconds after), on a host that
did not answer once it does. The look asks for each
one's version, for OpenCode also for whether that machine has a sandbox, for Claude Code for the channel its settings there update from, whose newest
npm says (asked from this machine); an idle Claude Code session started there, as here, lists its
models, which an agent there then runs on (an alias as the newest of its family; a Codex agent
there picks its family's newest from that host's catalog as it starts). A host whose Claude Code or
Codex is behind gets a line of its own under this machine's, in both places: "Claude Code 2.1.322
is out, build-box has 2.1.300" with an "Update" button that runs `claude update` (or Codex's update
as here) there, then looks again and asks for the models, with "Updating Claude Code on build-box…"
meanwhile and why it failed after a failure. A host whose agy is not logged in there (its `/quota`
fails) gets the line "Gemini is not logged in on build-box" with a "Log in" button, which opens a
terminal on this machine that runs agy's login there over SSH (see Logins and files); the line goes
once a look finds it logged in. A host without the harness, or one that has not answered yet, shows
no line for it.

### What agents cost

Obeya counts what every agent on a canvas costs, whether or not the owner has costs shown: after
each turn its harness reports the session's estimated cost in US dollars so far, a running total
(Claude Code's `total_cost_usd` on each result, its own estimate at API list prices; for Codex the
thread's tokens from `thread/tokenUsage/updated`, priced at OpenAI's list prices in a table Obeya
keeps, `src/server/prices.ts`; for Gemini the tokens each turn reports, added up over the session's
process, priced at Google's list prices in a table of the same file; for OpenCode the session's cost
it reports itself after each step, at its providers' prices, nothing for a local or free model). A session's cost is its latest total; a total below the one before
means the harness started counting afresh (a resume without the earlier total, a cleared context),
and what it had counted stays. The cost of an agent working for a card (its worker, an idea's
exploration agent, a project's agent, the rewrite of its proposal) counts to that card, any other
agent's (the Coordinator's, the small jobs') to the canvas alone. Kept per session, by canvas and
card, in Obeya's database, with each card's sum on its row.

Codex prices input uncached, cached or written to the cache, and output with its reasoning, at the
standard tier for prompts up to 272K tokens; the surcharge for longer prompts, which applies per
request, is left out (the thread's total does not tell the requests apart). A model the table lacks
takes the price of the newest of its family the table has, else of the Sol family's, as Claude Code
prices a model it does not know at its default's. A thread priced at the model it runs on now, all of
its tokens are, also those of a resume on an older version of its family.

Gemini prices input uncached, cached (at the context caching price) and output with the thinking, at
the standard tier, each at the price of the day it is counted, since Google names the days some
prices rise on (Argon's on 2026-12-01, Flash's on 2027-01-01). The storage of the context cache by
the hour, which Google bills for explicit caches only, is left out. A model the table lacks takes
the price of the newest of its family the table has, else Neon's.

"Costs" under Configuration → General shows them (off until then; `costs: true` in `settings.json`
in Obeya's home), on every open page at once: a card's beside its conversation heading, after what
it runs on ("≈ $2.47"; below a cent "< $0.01"), a project's in its sheet under the plan doc (its
project agent's and its workstreams', archived ones included) with each workstream's in its line,
and the canvas's in the bar (see The bar). Each says on hover that it is an estimate at API list
prices, which on a subscription is what the same work would have cost through the API, not what is
billed. The phone view shows a card's figure too, after what the card runs on (under its state); its bar
has none.

### Workspaces

A card works in a worktree of its own, unless the repository's settings say clones or its
configuration names some here (`clones`, `workspaces`). On another machine (see Hosts) it works in a
clone either way. Worktrees: any number in parallel
unless the repository has `slots`. Clones (for tools that break in a worktree, or an app stack per
clone): a pool, each clone leased by one card. `clones` is how many Obeya makes in its own directory
(`workspaces/<canvas>/<repo>/1..n`), on top of the existing ones `workspaces` lists (on the command
line `--clones <n>`, `--workspace <path>`); the Configuration dialog shows the sum. Where work lands
on the local main, the checkout itself is never one of them, even where `workspaces` lists it (see
Decisions). The dialog does not count it and says why; listed alone, the cards work in worktrees, as
without the list. A card keeps its workspace across stop and restart until its work has landed and
its worker finished what remains.

Starting a card does not block the server: the workspace is taken at once (so slots and the queue
see it taken), and git makes it ready in the background: `git worktree add` (a minute in a large
repository on Windows), or a clone's fetch and checkout of the card's branch (over SSH on a host;
no fetch where the clone's `origin` is a repository on this machine whose branches and tags the clone
has already),
the temporary worktree of a finished card's question likewise. Meanwhile the card is at work, its
status line "Preparing the workspace …"; it holds a slot, a restart waits for it, and the
owner's words wait unread until the worker starts with its task. Worktrees of one repository are
added in parallel (a project's workstreams start together), but git does not support that fully:
an add that reads the repository's list of worktrees while another add is writing its entry fails
("failed to read .git/worktrees/…/commondir"). Obeya tries such an add again a few times after a
short pause, rather than adding one worktree at a time, which would hold every start back for
however long the slowest checkout takes (2026-11-13). A card stopped meanwhile gives
the workspace back once git is done. Where git fails, the workspace goes back, the card returns to
where it was (planned, its snooze gone, the words kept for its next start) and its conversation
says why; a clone git failed on is passed over for a while, like a dirty one, so a fetch that keeps
failing does not take it again and again.

Choosing a clone does not block the server either: `git status` in each free clone takes a while in
a large repository, and over SSH on a host. Obeya chooses by its last look at each free clone (clean,
uncommitted changes, or not there, its host unreachable), which git takes in the background (writing
no index, see below): when a clone is given back, and again when a look is older than a minute (half
a minute where it found the clone not clean, so a waiting card takes a clone within a minute of it being put right) as Obeya
looks for a free clone (at every change of the board while cards wait for one, and every minute). A clean clone goes first, then one not
looked at yet; a look that changes the answer changes the board, so a waiting card takes a clone
turned clean. The clone a card takes is looked at again before it works there (a look that began as
it was chosen is that look): one no longer clean
is given back and the next one taken, and where none is left the card goes back to planned and waits
in the queue as when none is free at once. What else Obeya asks git about a card's workspace runs in
the background as well: whether it holds work (uncommitted changes, commits beyond the main branch),
where its branch left the main branch, and the plan docs its branch adds.

Where Obeya only looks at a repository (a free clone, a card's workspace while its agent works there,
the owner's checkout before a landing or before taking over settings, Obeya's own checkout for its
update), git writes no index. A plain `git status` or `git diff` refreshes the index and writes it
under git's index lock, and a git command another process needs the lock for meanwhile fails: a
card's checkout of the clone it took (the card would go back to planned), an agent's commit, the
owner's own, Obeya's landing. `git diff` against the working tree, its refresh turned off, names a
file whose timestamps alone changed (one a formatter wrote back as it was) as well; such a file
counts as changed only where its content differs. Where Obeya changes the repository itself
(committing a taken card's uncommitted work, a landing's rebase), git refreshes the index as part of
that.

A stopped card is planned at once and gives its workspace back once git has said that it holds nothing (not if it started
again meanwhile); an approval ends the owner's turn at once, the card landing, and
lands the work, opens the pull request or closes the card once git has told which; a handover is
recorded once git has told whether it changes anything.

The pool is what the configuration names. A clone no longer named leaves it: a free one at once, a
leased one when its card gives it back (no card moves mid-work). A clone Obeya made is then deleted
from disk, after its app stopped (see Parking), if nothing would be lost: no uncommitted or untracked files
(ignored ones aside), no stash, no submodules, no worktree from it in use, and no branch, tag or
detached HEAD with commits on no branch of `origin` (fetched with pruning) nor reached by a tag
`origin` has too at the same commit (a release tagged on a branch since deleted: `origin` keeps what
its tag reaches), unless its changes are on `origin`'s main branch already. A local tag `origin`
lacks, or has at another commit, counts like a branch. Changes count as on the main branch where
merging the branch into the main branch's head changes nothing, or, where that merge conflicts,
merging it into one of the main branch's last 50 commits that changed the branch's files does
(with a git before 2.38: where each file it changed is there as the branch has it): a branch
squashed or rebased in its pull request counts as landed, also once the main branch changed the
same files again. A merge into the head that is clean but changes something ends the search, so
work not landed costs a handful of git calls, not one per commit (over SSH each is a round trip).
Where work lands on the local main, `origin` is the Obeya checkout. The folder is moved aside first, so a
clone named again meanwhile (here or by another canvas) is never removed under a card. Otherwise it
stays: the log says once what lies in it, the pool's list shows "stays, as work not landed lies
there:" with what (a branch or tag by name with how many commits, uncommitted changes, a stash) and
the path, and a later start looks again; raising the number takes it back as it is. Clones the owner listed, and folders on a host no longer configured, are never touched. A
workspace on this machine whose folder is gone (moved or deleted by hand) and that the configuration
no longer names leaves at once, clone or worktree, held or not: its card names no workspace any
more, one at work is planned again, its log says so, and its next start takes another; one that
waits for the owner or is in its pull request keeps its state and takes another once something comes
for its agent (below). Only a
card's own worktree, where the repository makes them, stays the card's.

A card gives its workspace back once it will not work there again, checked at every board change and
at start: deleted; a workstream no worker is on once the plan doc on the default branch ticks it off
or no longer has it; or a lease that outlived its card's work (finished and its worker done, or the
card names another workspace). What the card ran there (its app, a dev server) is stopped, also in a
clone that leaves the pool as the card gives it back, and only that: the owner's own programs there
and another card's run on (see Parking). Another card takes the workspace only once that is done, also one that
moves on to it from a clone it found dirty. A clone keeps the card's branch and the rest and is free
for others once clean; a worktree goes once nothing in it is uncommitted, its branch kept. A deleted card
brought back with the undo takes its clone back if still free, and git puts it back on the card's
own branch, since another card may have worked there meanwhile. Where git cannot (that card left
uncommitted changes there, say), or the clone is taken, the card holds none and its next start
takes a clone as after a taken workspace (below), with its branch from that one where it still
holds it; it never works on another card's branch. A card in its pull request (deleting one does not
stop it) whose clone is taken ends its session there, and its agent goes on elsewhere as below.

#### Taking a card's workspace

While every clone of a repository is taken (or blocked) and a card waits for one (or a finished
card's question for a clone), the pool's list has a faint "⋯" beside each card that holds a clone
and is at work, waits for the owner, or was stopped with work in it (not a card whose work landed,
nor a prototype). It opens "Give to the waiting card" with a sentence on what that does. A click
there gives that clone to the card waiting longest: after eight seconds in which "Undo" (in
the confirmation, and in the row, which says "giving it up") takes it back, the card's worker stops
as with "Stop", the app in the clone stops (`app.stop`, whatever `app.keep` says, since another
card works there next), and what is uncommitted there (untracked files too, ignored ones aside)
goes into a commit of Obeya's on the branch, marked by the trailer `Obeya-Kept: uncommitted work`.
The clone is then free and clean; the card is planned without a workspace and remembers the clone
that keeps its branch. A card whose worker was on it waits in the queue for a workspace, behind the
cards that waited already, and starts again once one is free; a card stopped before stays planned.
Its next start takes that clone if it is free, else another on the same machine (git takes the
branch from one clone to another only there, so the card waits for one of that machine's): the
clone fetches the branch from the one that kept it, which then drops its copy, and the commit of
Obeya's is taken apart again, its work uncommitted as before. The worker is a new session, as with
"Start again", told that the branch holds earlier work, perhaps uncommitted. The undo window is not
kept across a restart of Obeya: the card then keeps its workspace. Repositories in worktrees have
no such button: a worktree is the card's own, and a card waiting for a slot gets one when a busy
worker is paused or stopped; their clones on other machines have it.

Giving a workspace back does not block the server either: in a large repository (a checkout of
thousands of files) or over SSH, git takes a while to look into a worktree and remove it, to remove
a landed card's worktree and branch, to put a discarded prototype's clone back on the main branch
(its changes and branch thrown away), or to rename the branch of a prototype an idea is built on.
Git does all of it in the background, one step after the other on the same workspace, and the
workspace stays taken until git is done with it: no other card takes a clone half cleaned, and a
card's worktree made again meanwhile is added once the old one is gone. The card itself moves at
once (a discarded prototype into the archive, a deleted card off the canvas), and the pool shows the
workspace free once git is through; a restart waits for git as for a landing. Landing finds the
main branch the same way, without blocking.

#### Slots

Workers in clones are capped by slots, not clones: a slot is room for one busy worker (in a turn or
waiting for background work), counted per machine and repository (`slots` here, per host for the
others; as many as clones when left out). A new card takes a clean free clone on the first machine
(this one, then the hosts in order) with a slot left; with none, it waits ("Waiting for a free slot")
until a turn ends somewhere. A card holds its clone until its work lands, a slot only while its
worker is at work. A message to a waiting card is never held back for a slot, so a machine may go
over its slots for a while. A repository in worktrees can have slots here too (in the Configuration
dialog under its row), which cap its busy workers the same way: once they are taken, a new card goes
to the next machine with room, and with none waits for a slot. Left out, there is no cap here, so every new card
starts here and another machine gets only the cards the owner sends there; the dialog says so beside
the machines. With 0, none starts here.

#### Choosing the machine

Where a repository's workers run on several machines (see Hosts), the owner may choose one for a
card: a button with a computer, beside the chip button on every card that has one (see Harnesses,
models and effort), names on hover where the agent will work. It opens the machines with the room
each has now ("2 free", "no slot free", "no workspace free", "not reachable"; "no limit" for worktrees without slots), above them "First
machine with room", which applies until the owner chooses. Only a card with a machine of its own
names it beside the icon, with a × back to the first with room. Obeya sets it by voice or text too
(see Commands to the Coordinator). On an idea it is the machine its task is built on; the
exploration agent works where Obeya runs. A prototype and a task split off start with the idea's.

The card then takes a workspace on that machine alone. While there is none, it waits in the queue
("Waiting for gpu-box"), whatever is free elsewhere, and leaves that to the cards behind it; its waiting box
says so and has the same button, so another machine (or the first with room) starts it there. While
cards wait for one machine, "⋯" in the pool's list offers that machine's clones to them, though
others are free elsewhere. The choice can change until a workspace holds work of the card: from
then on its branch lies in a clone there, which git takes to another clone only on the same
machine, so the card goes on there and the button goes. A finished card's question goes to the
machine its session lies on while that has a workspace free, else to any. A machine that leaves the configuration is no choice any more: the card takes the first
with room. A repository with one machine, and a card to be built in a new repository, have no such
button.

#### A finished card's question

The owner's question to a finished card waits for neither slot nor clone. It takes a clean free
clone if there is one, else a temporary worktree (hooks off) detached at the head of the card's
branch, from the clone here that holds the branch or else the configured checkout (at `origin`'s
copy of the branch, else the default branch), under
`follow-up/<card>` in the repository's workspaces directory, removed when the follow-up ends. Its
session resumes where the workspace is on the machine it ran on (Obeya remembers which), since its
transcript lies there; on another, a new one starts with the card's text and conversation. The
worker is told the app stack may not run there; if it needs it, it calls `need_clone`, tells the
owner with `reply` and ends its turn, and the card waits for the next clean free clone ("Waiting for a
workspace"), ahead of queued cards, where its session resumes by itself; what the owner says
meanwhile waits for it.

#### A card waiting without a workspace

A card that waits for the owner (handed over, asking) or is in its pull request can be left without
workspace or session without being planned again: its folder was deleted by hand, or it was restored
after another card took its clone. Whatever then comes for its agent (the owner's words, news of its
pull request such as review comments or a failed check) waits for it, the owner's words marked as
not read yet, and the card takes a fresh workspace on its branch at once, as a finished card's
question does: a clean free clone, whatever its slots, on the machine of the clone that still holds
its branch where one does, else on any. Its session resumes there, told that its workspace went and
that only what was committed came along, and hears all that waited, also what came while git made
the workspace ready; where the card never had a session, or the workspace is on another machine
than the one its session lies on, a new session starts with the card's task. A clone that lacks the
branch takes it from the clone that still holds it, else `origin`'s copy, else the configured
checkout's (a worktree, `origin`'s where the checkout lacks it); never a new branch off the default
branch, which would pass for the card's work without it. Where none has it, the conversation says
so, and what came waits for the next try.

Where no clone is clean and free, the card waits for the next ("Waiting for a workspace", and the
log says the agent goes on by itself), ahead of queued cards, as a follow-up that needs a full clone
does (one bound to a machine leaves the others to the cards behind it); it takes no temporary
worktree, which its landing could not work from. Meanwhile nothing on
the card says an agent works on the owner's words: a handed-over card shows "Agent works on your
message" only once its session runs. Stopping the card ends the wait.

#### The pool in the bar

For each repository in clones the top bar shows the pool ("Workspaces"): per machine (named once
there is more than one) a dot per clone, solid while its card's worker is at work, pale while merely
held, orange while free but blocked, and how many new cards could start ("2 free", "all taken",
"none free · 1 blocked"). A click (a tap) drops down a list, closed again by a click beside it,
Escape or another click on the pill: per machine its slots at work and clones taken, then each workspace on a line of its own, free ones included, with its path
(cut at the front where too long, so its end stays readable), the dot the pill shows for it, and
the card in it, "free" or "blocked"; then how many cards wait for a workspace or a slot. While
none is free and a card waits, "⋯" beside the cards whose clone may go to it (see Taking a card's
workspace). The card
is a link: a click closes the list, flies to the card and opens it; for a card on another canvas
the page switches to that canvas at the card's address (see Addresses in The canvas), which opens
it once the canvas has loaded. A card not on any canvas (archived, say) shows by its title without a link. A
repository in worktrees shows a dot per slot here, and none without slots; its
list names the cards' worktrees. Its clones on other machines stand beside that, so it has a pill
wherever it has slots or other machines.

A free clone is blocked when the last look at it (see Workspaces) says no new card gets it: it has
uncommitted or untracked changes (the list names the first five files), git fails in it, its
folder is missing, its machine does not answer over SSH (one line per machine), or git failed making
it ready for a card in the last minute. Blocked clones do not count as free, and the list says in
orange, per clone, why and what puts it right: for uncommitted changes, the card whose branch the
clone is on (a link, as in the rows) and whether its work has landed, and "Commit to a new branch
and free the clone" (see Leftovers in a free clone); repair it, or delete a clone Obeya made, which its next start
makes again; clone it again or take the path out of the configuration; check the network and SSH
access. Showing the pool looks again, in the background, at free clones whose look is old by the
same measure or that were never looked at, so the pill tells before a card waits what a waiting card
would find. A card queued for want of a workspace points to the pill for the reason.

#### Leftovers in a free clone

What a card leaves uncommitted in its clone (files of a landed task, a generated file a tool wrote
back with other line endings) would keep every other card out of it. "Commit to a new branch and
free the clone" on such a clone's line in the pool's list, with a line beside it saying where the
changes go, puts it all (untracked files too, ignored ones aside) into a commit of Obeya's, marked by
the trailer `Obeya-Kept: leftovers`, on a branch of its own in that clone, `obeya-leftovers/<branch
it was on>-<date>-<time>` in the machine's local time, made from the commit checked out (a file
staged otherwise than the working tree has it first gets a commit of its own as staged, so neither
is lost); nothing is pushed. The clone is then clean on the branch it was on, and a confirmation
names the branch. Changes of line endings alone, none of them staged, are dropped without a branch.
A clone stays as it is, with a message, where files are marked assume-unchanged (`add` leaves those
out and the reset would overwrite them) or a submodule has changes of its own (no commit here holds
them, and the clone would stay dirty); so does one where git fails on the way, its index put back as
it was. It takes effect at once,
without an undo window: the work is on the branch. A clone Obeya made is freed so by itself once a
card would take it but for the leftovers (a card starting or waiting finds no clean free clone),
once for the changes as it found them, the first such clone not tried already, so one that could not
be freed does not keep a card from the next; the line beside the button says so. A clone the owner
listed is freed only by the button, since it may be one they also work in by hand. The button acts on
the clone of the machine its line is under, never on one with the same path elsewhere. The leftovers'
branch is work not on `origin`, never counted as landed in another form (its staged snapshot may
hold what its last commit undoes): a clone holding one stays on disk when it leaves the pool (see
above).

### Folders without git

A repository may be a folder that is to stay without git: a family archive in a cloud drive, where a
`.git` would mean sync conflicts and copies of every scan. Its configuration entry says `"git":
false`; the first canvas and "+ Repository" offer it beside setting up git (see Setting up git in a
folder). It has no branch, landing, pull requests, prototypes, hosts or clones, and the UI offers
none of them (nor "Take over into the repository for everyone": `.obeya/settings.json` is written
into the folder like any file). The folder is its own read tree, its plan docs, settings and Claude
Code configuration read as they are; a plan doc "Plan as a project" writes is named at the start, as
in a plan folder outside the repository, since nothing of it lands.

Every card works in the folder itself, any number at once. Nothing lands: approving makes the card
`done` ("Approved. The changes stay in the folder: done."). The worker is told others work
in the folder at the same time and that the card lists what it changed; a demo is needed only where
something can be seen (an HTML artifact for a draft).

**Each card's changes.** Obeya keeps a manifest of the folder (path, size, mtime, ctime, inode, time
of creation), skipping what Finder, Drive and office suites keep for themselves. A tool call that
may write (not Read, Grep, Glob and the like) opens a window from its `PreToolUse` to its
`PostToolUse` hook; the folder is read before and after, and each change goes to the cards whose
windows were open at its ctime, which no tool sets (a deleted file by its directory's). So a change
is a card's own even while others, a scanner or the sync client change the folder; one outside every
window is no card's, and one during two cards' calls is listed by both and undone by neither. A
shell command whose line writes no file (each of its commands only reads, prints or waits, such as
`sleep 30; wc -l out/export.csv`, and no output goes into a file) opens a window too, but what
changes in it alone may come from another program (a nightly export landing while the agent waits
for it): the card keeps it apart as uncertain, below its own changes under "Changed meanwhile,
perhaps by another program", never as its result, its size or what discarding puts back. A writing
call open at the same time, of any card, takes the change instead; the card's own later change of
such a file makes it the card's, from as it was then; an uncertain change of a file the card changed
leaves its entry as it was, so undo finds it changed since. A command that may write keeps all it
changes, whoever else wrote meanwhile. The window opens at a time read off the ctime of a file Obeya
writes then, since Linux stamps ctime from a coarse clock up to 10 ms behind the system clock. An
editing tool's call reads only its file; a script's call reads the whole folder (0.3 s for 4,615
files). Background work keeps a window open; the end of a turn closes any left open. A file only in
the cloud (dataless) is never read, hashed or copied, which would download it. Per path, a card's
change runs from before its first change to after its last (added, changed, moved, deleted; a moved
directory is one move), with a hash of what it wrote, kept after the card is done. A move is told by
the inode together with the time of creation: ext4 gives a deleted file's inode to the next file
created, which is no move of it. Agents that only read (the Coordinator, project agents) are not
followed. A Codex worker's calls are followed through its hooks the same way (see Codex).

The card shows the list in the place of its branch ("Changed in the folder: 4 files +12 −1 ·
Undo: full"), whose size shows it over the page with diffs of the text files whose
earlier version Obeya kept, and in full as the change list at the top of its left column (see The
files beside the demo), with what discarding would leave. Where the card shows no files beside its
conversation (before its first handover), the same list stands above the conversation, a click on a
file's name or line counts opening its diff, with "See the whole diff" beside it.

**Undo.** "Discard changes" on a card waiting for approval puts back what the card changed after
eight seconds in which the button counts down and a hint beside it says a second click calls it
off, since this undo cannot
itself be undone. While the worker is at work on the owner's words, the button is greyed out and the
server refuses it: what the worker still changes would come after the undo. Before a card's first write, Obeya prepares it under `undo/<canvas>/<repo>/<card>`
in its home: where the file system clones (APFS `clonefile`, reflink on btrfs and XFS; probed with
`COPYFILE_FICLONE_FORCE`), a clone of the whole folder, sharing bytes until a file changes (8.1 GB in
0.86 s, no space taken): full undo. Elsewhere (another volume, NTFS, ext4, Windows' ReFS and Dev
Drive, which Bun reaches no clone call for), copies of the text files: partial undo. An editing
tool's file is also copied just before its first write. Undo deletes added files, puts back changed
and deleted ones from the copy matching their state before the card (size and mtime), then reverses
moves. It leaves alone a file changed after the card (ctime, inode and hash or size and mtime differ
from what the card left), one with no copy, and a change two cards shared: the log names them, the
list keeps them, and the worker hears of them with its next message. Before the owner decides, the
card says which undo it has and what discarding does with each entry. The undo goes when the card is
done or discarded, and is made afresh if its worker goes on.

### Parking

A card waiting for the owner (handed over, asked, pull request open), its worker idle, has the app in
its workspace stopped after five minutes, so a quick reply does not pay for a restart
(`OBEYA_PARK_GRACE`, in seconds, for demos and live checks). Obeya runs the settings' `app.stop`
there (once the owner trusted it, see Trusting a repository's commands), unless `app.keep` exits 0
(the app holds data that must stay; the card says it keeps running). An app the owner opened from the
card runs at least 30 minutes (see Trying the app by hand). The card's log says the app was stopped,
and the next message to the worker tells it to start the app again as the recipe says; a message
arriving during the stop waits for it. A failed stop is an error on the card; the worker hears
nothing of it. A `stop` or `keep` still running after two minutes has failed and ends with all it
started: ended alone, what it ran (a shell's command, the sandbox's) went on and held its output
open. After a restart, waiting cards are parked the same way. Only processes go; the workspace
stays the card's.

A stop command whose script the workspace lacks (`node .obeya/app.mjs stop` on a branch older than
the script) does not run: nothing of it can run there, so there is nothing to stop, no error and no
"stopped" on the card. The script is the program itself, given by a relative path, or the file a
runtime or shell runs (`node`, `python`, `sh`); the command's other words are not looked at, since a
missing one says nothing (a file of process IDs it reads, an address like `localhost:3000/stop`, a
log it writes). The same holds for `keep`.

Nobody looks at what these commands run before they do: a workspace's scripts are the agent's to
change. So Obeya runs `stop` and `keep`, wherever it does (here, and as a workspace is given back or
goes), only with the program the owner trusted (see Trusting a repository's commands), in the
machine's sandbox, and with little of its environment:

- *The program.* Where the workspace has another one than was trusted, the command does not run: the
  card says so and the app keeps running (a `keep` that does not run
  counts as one that keeps); a workspace that is cleaned up has its processes ended by Obeya itself.
- *The sandbox.* Writable are the workspace and the temporary directories; reading and the network
  are open, as for an agent. The git directory a worktree commits into is not writable (hooks in it
  run outside). Seatbelt on macOS, bubblewrap on Linux, on hosts too: one POSIX shell script does it
  here and there, since a host need have neither Bun nor Node. Unlike OpenCode's, it lets the
  command see and end processes outside it, which a stop is there for: no process namespace of its
  own on Linux (its own user namespace still keeps it from `/proc/<pid>/root` of the others, a way
  around the mounts). That also hides which process holds a port (`lsof -i`, `fuser`) on Linux,
  measured 2026-12-11: there a stop goes by process ID, name or a request to the app. Docker's
  socket stays reachable, and writes anywhere.
- *The environment.* The path, home, user, locale, temporary and XDG directories and Docker's
  settings, the card's id, and package managers' caches in a directory of that run's; on Windows
  what programs need there. None of the tokens Obeya, or the host's GitHub login, runs with.

Where there is no sandbox (Windows, Linux without bubblewrap, a host without one, Obeya itself in
one), a command runs only where Obeya can tell that all it runs is what the owner trusted; else the
card says so and the app keeps running. A sandbox that is there but fails fails the command.

Every agent session of a card, and every app command Obeya runs for it, starts with the environment
variable `OBEYA_CARD=<card id>`, which all they start inherits, a detached server included. When a
card gives its workspace back and the folder stays, `app.stop` runs in it, and then Obeya ends the
processes running from the folder (as told below) that carry that card's id, with what each started
(so too for a prototype, as the card that builds on it takes its workspace).
Obeya reads the variable from the processes' environments: on Linux, macOS, Windows and, over SSH, on
hosts. Where an agent changed or cleared it, the process runs on. macOS shows no other process the
environment of its own programs (`/bin/sh`, `/usr/bin/ruby`): one of those counts as the card's where
it started a process that carries the id, and runs on otherwise. macOS's `ps -E` misses processes that
changed their title, as Next's dev server does, so Obeya asks the kernel (`KERN_PROCARGS2`; over SSH
too, through the Perl macOS comes with). `app.stop` is the repository's and stops what it stops, the
owner's app too where they started it the same way; it reads `OBEYA_CARD` if it wants to tell them apart.

Before a workspace's folder goes from disk (a worktree once its card has landed, was discarded or is
done with it, a follow-up's temporary worktree, a clone left the pool), `app.stop` runs in it, and
then Obeya ends every process still running from the folder, with what each started, wherever that
works: one whose program lies in the folder, whose working directory does, or whose command line
runs something there (its program, or what a runtime is given: `node /ws/node_modules/vite/bin/vite.js`).
A command line that only names a file there is not enough (an editor with one of the folder's files
open, an `ssh` session naming the path), nor is a working directory there for a shell that waits for
input (a terminal opened in the folder): those are someone's, not the app's. The folder is matched by
its path and by the one its links lead to (macOS reports `/var/…` as `/private/var/…`). On
Windows a process keeps the ID of a parent long gone, and Windows gives that ID to another process:
only one no older than its parent counts as started by it, or the owner's programs would end too.
For the same reason Obeya ends a process there by its ID together with its start, both as listed
(the listing can take seconds), and asks and ends it through one handle, since Windows gives an ID
to no other process while a handle to its process is open (2026-12-16). Rejected: `taskkill`, which
takes the ID alone, so another program can get it even between a check and the kill. Obeya's own
process, those that started it and those it started itself are spared (on another machine, the
shell that lists the processes there); a card's agent has ended before its folder goes. A clone
that left the pool is looked at for files that would be lost once its app has been stopped and its
processes ended (an app may save its state as it ends), and stays where there are any. Decided
2026-11-06, after a card's app ran on for days: the stop command finds only what its own
bookkeeping names (a file of process IDs written at the start, which an app started otherwise
lacks, or which went first), and on Windows the files a running process holds keep the folder from
going, so the removal stopped halfway with the bookkeeping gone and the app still running. The
working directory is part of the match since a dev server often names its folder nowhere else
(`node index.mjs` started there). Windows tells another process's working directory through no
command, so Obeya reads it from the process's own memory, in a thread of its own (on a machine
short of memory each read may wait for the disk): first for the processes started since the folder
was made, then for older ones (which can only have moved into it later) while 25 seconds have not
passed; a listing that does not answer within 30 leaves the folder to go without it. Rejected:
matching command lines alone (misses such a server), and asking each repository's stop command to
be thorough (a fault in one leaves its apps running).

On Windows git runs with `core.longpaths` on, whatever the machine's configuration says: Git for
Windows otherwise fails on paths over 260 characters, which a workspace's `node_modules` easily has,
and a removal failing so takes the worktree off git's list and leaves its folder on disk ("Filename
too long"). Where git takes a worktree off its list and still fails on its folder, Obeya deletes the
folder itself; a worktree git still lists after failing (one locked, say), a folder that was none of
its worktrees, and a folder that does not go are failures (2026-12-07).

On Windows a git call also fails where another git is replacing the repository's configuration at
that moment ("unable to access '.git/config': Permission denied"), which deleting any branch does;
reading a setting or a remote then answers that there is none. In a clone where branches came and
went without a pause that was up to 0.7 % of the calls. Obeya runs such a call again, up to four times
within 0.2 seconds, and only where git gave up before doing anything (2026-12-16). Rejected: having
every call wait for the branch deletions Obeya knows of, as the agents and the owner delete branches
in the same repositories too.

### Resting agents

Every agent session (a card's worker, an idea's exploration agent, a project's agent, the
Koordinator's) gives up its process once it has waited with nothing running (its turn over, no
other turn to follow, no background work of its own) for 65 minutes, past the hour Claude Code keeps
the prompt cached, on Codex and Gemini alike (`OBEYA_REST_AFTER`, in seconds, sets it, for demos and live
checks). The next message resumes the session by its id, as after a restart, in
a process on the same instructions, tools and model; the card and the agent see one conversation
throughout, and nothing on the card says the process was gone. A resumed Claude Code session takes
its first message once its MCP servers are all listed (Obeya's own among them) and none is still
connecting, at most after 15 s; claude.ai's connectors take one to two and a half seconds. What the
agent started outside its background tasks (a server sent off with `&`) runs on, as after a
snooze.

Resuming costs no more tokens than the process kept would have. Claude Code on a subscription
writes every prompt to the one-hour cache (an API key's five minutes are shorter still): past the
hour, the kept process too writes its whole conversation to the cache again with its next request,
and the resumed one writes the same amount (measured: 81,315 and 81,278 tokens for a conversation
of 81,000, and alike after it). Within the hour a resume reads the whole conversation from the
cache: 666 of 669 sessions Obeya's restarts resumed over a week did (the other three resumed on
instructions Obeya had built anew; a resting session keeps its own), as did every controlled
resume of `scripts/measure-resume-cache.ts`, which runs a session kept against one rested, with
the same messages after the same pause. Codex's cache has no fixed lifetime: after four hours one
session read its whole conversation from it and another nothing, and earlier sessions on the same
machine read it all after ten hours and nothing after two (measured 2026-11-09). A resumed Codex
session reads it as well as the process kept: all of its 42,000 to 80,000 tokens after pauses of
2, 30, 65 and 120 minutes and four hours, where the kept one missed once. Waiting for the MCP
servers is what makes a resume cost the same: one that takes its message before claude.ai's
connectors are listed and connected has Claude Code tell the agent their tools are gone and, once
they connect, back again, about 2,300 tokens a kept process never pays; the status Claude Code
reports lists those connectors only after a moment, before Obeya's own server. On Codex, waiting
for its remote plugins' skills does the same (see Codex).

### A resumed session's tools

A session resumed (after a restart, a rest, a snooze, or for a finished card's question) keeps
Obeya's tools as it first heard of them, on either harness: Claude Code resends the tool definitions
its session began with, so a tool search brings back the old definition too, and adds only tools
that are new; a Codex thread keeps the tools it started with and can take none that came later. A
Gemini session needs none of what follows: it lists Obeya's tools anew from their server at every
resume, so it has them as they are now.
A tool whose parameters or description Obeya changed meanwhile would so go on being called the
old way (a parameter added since left out). Obeya therefore remembers for every session the
tools it has heard of (a print of each one's description and schema, by name, kept 90 days after
the session last started), and a resumed session whose tools differ hears with its first message,
before it: each changed tool's description and input schema as they are now, to call it so (both
harnesses pass a parameter missing from their old definition on to the tool, measured 2026-11-14
on Claude Code 2.1.325 and Codex 0.169); the tools that are gone; and on Codex the new tools it
cannot reach. Once the session took that message (it works on it), it has heard of them as they
are and is not told again; a turn that failed before hears it again at the next resume. A tool new
since a Codex thread started is named once and stays out of its reach, whatever it becomes. A
session Obeya never saw start hears nothing. Tool descriptions therefore stay the same from one
message to the next: what changes with each (a question's output directory, say) goes in the
message, or every resume would describe the tool anew.

### Hosts

Other machines a repository's workers run on, over SSH. The configuration lists them per repository
(`hosts`: name, SSH target, directory for the clones, number of clones and of slots); the
Configuration dialog edits them as table rows under the clones, as the Coordinator's `configure` does
by voice. Every git repository can have them, whether its cards work in worktrees or clones here and
wherever its work lands; a name means one
machine across the configuration. Obeya clones the repository there in the background (retrying an
unreachable host every two minutes, logging a failure once until it changes) and registers each clone
as `ssh://<host>/<path>`; a new card goes there when the machines before it have no slot (see Slots).
A directory left empty is `~/obeya/<the repository's folder name>`.
Where git there has no name and email for commits, the clones get the checkout's: without them neither
an agent's commit nor a landing's rebase goes through.

Where work goes out through pull requests, the clones there have the repository's remote as
`origin`. Where it lands on the local main (or the repository has no remote), that main holds
commits no other machine can reach, so Obeya keeps a bare repository beside the clones
(`origin.git`) that stands for the checkout and is their `origin`: the main branch, the tags and
`origin`'s main branch as the checkout knows it are pushed there before a card's clone is made ready,
after each landing, before its worker hears that a landing met a conflict, and as the canvas sees
the main branch move. The repository's own remote is named `remote` in these clones. Finished work
is fetched from the clone into the checkout and lands as from a clone here. All of this starts on
this machine, through git's `ext::` transport over the same `ssh` as every other command there: the host needs no
way back to this one, and gets no login to it. The bare repository remembers the first commit of the
repository it is for; another repository given the same directory is refused, its clones not made.
Where work lands may change while Obeya runs; the clones then follow the other `origin`.

#### Running there

Every git call, stack command and worker session (Claude Code, Codex's app server, agy's or
OpenCode's ACP server, whichever its group runs on) in such a workspace runs there through `ssh`,
unseen by its callers: `ssh <target> exec sh -c '…'` with the installers' directories first on the
`PATH`; `exec`, so a shell that forks for a command (dash) does not stay as the session's parent under
another pid. That shell is neither a login shell nor interactive, so it lacks what a terminal there
adds (`/etc/paths.d` on a Mac, the profile and rc files), which agents need to find what a terminal
there finds (`dotnet`, say). Obeya asks the host's login shell for its `PATH` as it does here (see
Setup assistant in Running Obeya: `SHELL` there as a login shell and interactive, without a terminal, at most 10
seconds, then ended with what it started) before the host's first command, the one that finds an
unreachable host back included, and again at each look at its harnesses, so what was installed there
since is found. The shell starts from the `PATH` ssh gives, not from the one read before, so a
directory gone from the profile goes; what it says goes after the installers' directories and before
what ssh gives. A shell that says nothing leaves the `PATH` read before; only the `PATH` is taken,
for the same reason as here (a token in an rc file would change the logins there). One shared connection where `ControlMaster` exists (not Windows), its sockets in
`/tmp/obeya-ssh-<uid>` for the owner alone, since whoever reaches a socket uses its connection;
`BatchMode`; keep-alives that notice a dropped link within 45 s. A command with forwards (a
session, an app's port) goes on a connection of its own, also where the owner's ssh config would
share one, so its forwards end with it: OpenSSH keeps a forward asked of a shared connection after
the command that asked ended, as long as the connection lasts, so the port there would stay taken
and lead to a server here that closed (tried against OpenSSH 10.3). A port forwarded for a session
that cannot be had there (taken) ends the session as a dropped connection does, rather than let it
run without what reaches Obeya: hooks that fail let every call run, a read-only agent's writes too. So
it is picked below the ports a system gives out by itself (from 32768 on Linux, 49152 on a Mac),
which some program there may hold by now, and is none taken on this machine's loopback, which the
host may share (a container on its network, say). The server never waits on a call
there: each runs beside its other work. A host whose connection failed counts as unreachable until a
call there answers again (the pool's next look at its free clones, a minute on, say); then waiting cards look
again.

#### Logins and files

Nothing secret is stored there: the repository's GitHub login (the token of the GitHub account set
for it, see GitHub account in Repositories and configuration, else from `git credential fill` here;
read in the background, see Stalls) and
the Claude login (`claude-token` in Obeya's home, from `claude setup-token`, else
`CLAUDE_CODE_OAUTH_TOKEN`) travel as the first line
of stdin of each command and session (a Codex session gets no Claude login); the clones' credential helper reads `GH_TOKEN` (after an empty
helper, so macOS's keychain does not keep it). The clones are marked trusted in the host's
`~/.claude.json`, since nobody answers the folder dialog there and the repository's own permission
rules would not apply.

The session runs through the SDK's `spawnClaudeCodeProcess`: Claude Code started over `ssh`, with
Obeya's tools and hooks over its stdin and stdout. Before a host's first session, the plugin and the
`playwright-core` its demo skill needs go to `~/.obeya/remote` there (again when changed), with the
owner's demo settings without a key file (no API key goes to a host) and without the demo directory
(a path of this machine: demos there go into the host's `~/demos`, which the brief names), and that is the session's
`OBEYA_HOME`. Its `OBEYA_URL` is a port forwarded
(`-R`) to a server of Obeya's that answers only narration clips, inline as base64, and hearing such
a clip back for its captions' times, so demos rendered there get the owner's voice, which only this
machine runs. A Codex session's hooks reach their
session's server here through a port of their own forwarded the same way, as do a Gemini session's
hook and Obeya's tools (the MCP server agy connects to), and an OpenCode session's plugin and Obeya's
tools, each through a port of its own.

A Gemini session there runs agy on Obeya's Gemini directory there (`gemini` in `~/.obeya/remote`),
written over the connection at each start as the one here is (see Gemini): Obeya's hook, the skills
of the plugins as copied there and the host's own, agy's global rules and MCP servers there, and the
sandbox's grants of the session: readable the host's global git
configuration and what it includes, writable the git directory a worktree commits into, the agent's
extra directories, the temporary directory and `~/demos` there. As here, each session has a directory
of its own there (`gemini/sessions/<id>`) with its own grants, on the application data shared there,
removed as it ends (where the host still answers; one left behind grants nothing, since no agy runs on it). What a session needs to know of the
host for that (those paths, the repository's own agy configuration where it waits for the owner,
its CLAUDE.md where agy reads no instructions there) is asked in one command. Images of the owner's
messages go inline in the prompt, read here; the message names them by their copies there.

An OpenCode session there runs the host's own OpenCode (2 or later; a host without it, or with an
older one, fails the start with that reason on the card) on Obeya's OpenCode configuration directory
there (`opencode` in `~/.obeya/remote`), written over the connection as the one here is (see
OpenCode): the providers of the host's own OpenCode configuration, the skills of the plugins as
copied there, OpenCode's question tool refused, and Obeya's plugin; the configuration goes on
stdin, not on a command line, since a provider's key may be in it, and is for the owner alone
there. The session's instructions go into a file of its own there, removed as it ends. Its checks
are those here: the places it may write to are the workspace, the agent's extra directories, the
temporary directory, the git directory a worktree commits into and `~/demos` there, and where a
file tool's path really leads is asked on the host, one command per write. A session resumed in
another workspace is moved there through OpenCode's server on the host, reached through a port
forwarded from here (whatever address it prints), its plugin's hook through a port of its own.

It runs in the host's sandbox as it does here in this machine's (see OpenCode), with the same
places to write to: those above, OpenCode's own directories there, and a cache directory for package
managers in Obeya's OpenCode directory there, which itself is not written to. The command line for
it is written here for the host's system: the sandbox runtime writes one only for the machine it
runs on, whose files it looks at meanwhile, and a host need have neither Bun nor Node. On a Mac that is Seatbelt
with the profile the runtime writes here; a test on macOS fails once the runtime's differs. On Linux it is
bubblewrap with the runtime's options, without user namespaces of its own where bubblewrap can forbid
them (0.8 or later: in one, a command might undo the mounts), and with the devices of graphics cards,
which bubblewrap's `/dev` lacks. Whether a host has one Obeya asks at each look at its harnesses and as a
session starts: a Mac has, Linux where bubblewrap runs a program there (in a container, only one
started with the rights for it); once found, the host counts as having it. Where it then runs
nothing, the agent does not start, and the card names the host and what its sandbox said. Where the
environment of an SSH command on a Mac names no temporary directory, the one its programs use anyway
(`getconf DARWIN_USER_TEMP_DIR`) counts as it.

Codex there runs on the host's own Codex login: none travels, since Codex keeps its login as a file
whose refresh token it renews, and one login used on two machines would end the other's. When it
lost it, the card's "Log in to Codex" renews it there (see Conversation on the card). OpenCode
there runs on the host's own logins and providers, the local servers on that machine included. Gemini there
runs on the host's own agy login too: the one here lives in this machine's keyring, out of reach.
Over SSH agy reaches no keyring and keeps the login as a file in `~/.gemini` there, which Obeya's
Gemini directory there links to (see Gemini). Its login is agy's own over SSH (`agy acp --login` there, which prints a sign-in page and takes the
code pasted back), in a terminal here that Obeya opens: from the card's "Reauthenticate" where a
session lost it, or from the host's line in "Agents and models" before any card needs it.

Screenshots in the owner's message are copied to `~/.obeya/remote/images` there and named by those
paths, as are the copies of dropped files whose paths the message holds (to `~/.obeya/remote/files`;
a file named by its own path stays on this machine, out of the worker's reach); a demo named in a handover is copied here (`<home>/hosts/<host>/<path>`) afresh at each
handover and served and shared from that copy (a path with `.` or `..` is refused, since the copy
replaces what lies at its place); the work retrospective reads
transcripts from there; gh runs here, on the pull request's URL.

#### A dropped connection

A dropped connection (ssh's exit code 255), or a host unreachable before the session starts, ends the
session as a restart does: the card says so, Obeya asks every 30 s whether the host answers, then
resumes the session by id with the message not yet taken, or word of the drop if it was at work (a
session that never started there starts anew with its first message); a
card waiting for the owner needs no session until their next message. The resumed session first ends
the one the drop may have left running there, by the pid it wrote, never itself (a restarted host,
a container say, reuses pids). A host needs git, Claude Code, Codex, Gemini or OpenCode (Codex and
Gemini with their own logins and curl for their hooks; OpenCode with curl or wget for a local
server's context), and what the repository's work needs.

### Decisions

- **An idle agent's process goes once its prompt cache has expired, not sooner** (owner, 2026-11-09):
  waiting sessions held memory for nothing (15 sessions 3.9 GB on one day, five of them older than
  a day 661 MB), and resuming must not cost more tokens than keeping the process. Ending it before
  the cache expires would have the resumed session write its whole conversation to the cache again,
  where the process kept would have read it. Measured first, against a process kept (see Resting
  agents). Rejected: a shorter idle time (pays the cache again); resuming without waiting for the
  MCP servers (about 2,300 tokens more per resume); a setting (the time follows from the harness,
  not from taste). Codex goes after the same 65 minutes (owner, 2026-11-09): its cache has no fixed
  lifetime to wait for, and a resumed session reads it as a kept one does, once Codex has listed its
  remote plugins' skills before the first turn. Rejected for Codex: 24 hours, OpenAI's longest
  retention (memory held a day for nothing).
- **A resumed session reads its changed tools' definitions in its message, and keeps its
  conversation** (2026-11-14): its tools are the harness's to give, and neither gives a resumed
  session the current ones (tried on both). Rejected: asking the agent to load the tools again with
  a tool search (Claude Code's search returns the definition the session began with); starting a
  fresh session when a tool changed (the agent loses what it knows of its work, for a change it
  can be told in a paragraph); the tools' definitions in every resumed session's message (thousands
  of tokens for nothing on most resumes). A tool new since a Codex thread started stays out of its
  reach: Codex takes tools only when a thread starts.
- **Costs are opt-in, and counted while hidden** (owner, 2026-11-08, GitHub issue #66): the figures
  make the interface busier for something most owners never need, so a setting shows them; counting
  them all along means turning it on later shows what the cards cost from the start.
- **Codex's costs from a price table Obeya keeps** (owner, 2026-11-08): Codex reports tokens only.
  Rejected: showing token counts for Codex (no figure to add to Claude Code's dollars), and showing
  nothing for Codex. The table needs keeping up as OpenAI changes its prices.
- **A session's cost is its harness's running total, not a sum of turns** (2026-11-08): Claude Code
  reports the total so far after each turn, and a resumed session goes on from it, so adding the
  turns would count the earlier ones again.
- **Claude in Chrome for every session here that may act, without a setting** (2026-11-05): a card
  can then read what only the owner's login shows (a dashboard, a console). Claude Code turns it on
  in a session started from a program only with `--chrome`, whatever its own settings say. The flag
  goes only where Claude Code knows the extension: on a machine without it the flag would still
  have Claude Code write its native-host manifests for all seven browsers it knows (creating their
  folders, on Windows their registry keys), and it would override an owner's "off". Rejected: the
  flag always (those side effects); a setting or a choice per card (nothing to decide for whoever
  has the extension); finding the extension in the browsers' profiles (macOS refuses reading
  Chrome's folder to most processes, and Claude Code records what it found in its config anyway).
  Checked with the extension unreachable (its socket and bridge blocked): the session started as
  fast as without the flag, and its Chrome tools said the extension was not connected.
- **Agents run below normal priority, the server at normal** (2026-12-05): on a machine saturated
  by agents, the owner's browser competed with them at the same priority; on Windows demo videos on
  a card stalled unless the owner moved the mouse (input lends the foreground window a boost), and
  Obeya's server waited for seconds. Lowered a little (below normal, nice 5), not to idle or nice
  10: agents still get the machine whenever the owner's apps leave it. Rejected: lowering Obeya as
  a whole (its server serves the page and the videos); lowering each process once it runs on macOS
  and Linux (what a fast program starts at once escapes it); a setting (nothing to choose for most
  owners).
- **Codex through its app server** (2026-11-03, GitHub issue #52): one `codex app-server` per
  session, Obeya's tools as dynamic tools. Rejected: `codex exec` per turn (no tool calls back into
  Obeya, no steering, a process per message); the Codex SDK, which wraps `codex exec`; Obeya's tools
  as an MCP server over HTTP that Codex connects to, which needs a port, a token per session and
  resuming the connection after a restart, where dynamic tools come with the thread.
- **Codex's hooks come on its command line and post to the session over the loopback**
  (2026-11-04): they run before a command or patch and Codex waits for them, so a refusal and a
  folder's copy come before the change. Their trust comes from `hooks/list` at each start, since the
  hash of a hook naming its session's port and token changes every time. Rejected: interrupting the
  turn when Codex reports a command started (part of it may have run by then); Obeya's own binary
  as the hook (a host has none, and Bun starts slower than curl); trust written into the owner's
  Codex configuration, or `bypass_hook_trust`, which would also run hooks the owner never trusted.
- **Codex on a host runs on that host's own login** (2026-11-04). Rejected: carrying this machine's
  `auth.json` along as the Claude token travels, since Codex renews its refresh token and the copy
  there would end the login here (or the other way round).
- **Gemini on a host runs on that host's own agy login, given in a terminal here over SSH**
  (owner, 2026-11-21). agy keeps its login in the system's keyring, which a session over SSH does not
  reach even on a Mac, so the login here cannot travel, and agy's own login over SSH (a code pasted
  back) is made for exactly that. Rejected: a fallback to another harness on hosts (the behaviour
  until then), which left a group on Gemini without Gemini wherever its cards ran on a host;
  carrying a login along (none to read, and a refresh there would end it here, as for Codex); a
  login line for every harness on every host (only agy's login can be looked at without a turn,
  through `/quota`, and Codex has its own sign-in from the card).
- **Codex logs in again from the card in the browser** (2026-11-04), through the app server's
  ChatGPT sign-in, whose page returns to a port on the machine Obeya runs on (forwarded for a host).
  Rejected: a terminal with `codex login` (the UI sends the owner to no command line, and on a host
  it would not reach the sign-in's return); the device-code sign-in, which works from a phone but
  has to be switched on in ChatGPT's settings first.
- **A card's own harness, model and effort are kept with the card** (2026-11-04): starting stays one
  click on the group's setting, and a card picked for another (a hard one for a bigger model or more
  effort, one for Codex to compare) keeps it for every session of its run. Where it is chosen, see
  the decision on the chip button below. Rejected: a part of the start button naming the group's
  setting on every card (owner, 2026-11-04: too prominent for what is rarely wanted); the choice in
  a menu that starts the card at once; changing it while a worker works (a session cannot move to
  another harness, and a model changed between turns would not be what the owner saw it start
  with).
- **A fallback per group for the usage limit, and the owner moves a worker at work** (owner,
  2026-11-14, GitHub issue #92): with Claude Code at its limit, a card started for Codex stayed
  at "Obeya checking", since the check ran on Claude Code and waited for its reset, and changing the
  Coordinator's harness did not move what waited already. Only agents that did nothing yet move by
  themselves: they lose nothing. A worker at work keeps its conversation in its harness, so moving
  it loses what it had in mind beyond the conversation and its transcript; the owner decides that
  with "Continue with …". Rejected: overriding everything ad hoc per use, which leaves the owner to
  find every waiting agent; a worker moving by itself with a summary of its run, which would trade
  context away unasked; "Wait" being something other than the preset, which would spend the other
  plan's quota without the owner having chosen it. The dialog shows each choice, the group's and the
  fallback's, in one picker with the card's menu of models (owner, 2026-11-17): a row of three
  selects beside a fourth that picked only a model read as if the fallback had no effort of its own,
  and the owner picks model and effort the same way everywhere; "Continue with …" offers the same
  menu, since the owner may want another model or effort for the takeover.
- **A card's choice holds for every agent on it, the one discussing it as an idea as well as its
  worker, chosen at one small button among the card's buttons** (owner, 2026-11-17/18): the owner
  picked a model beside "Start agent", clicked "Discuss as an idea", and could not tell whether the
  idea's agent took it (it did not: the choice went to the worker alone). One choice per card is
  what the owner has in mind, and a card worth a bigger model to build is worth it to think through.
  A discussion takes a change from its next message, since it ends its session after each reply
  anyway; a model changed between turns reads the conversation as it stands, and only the prompt
  cache is lost once. The button is an icon until the card chooses, so the usual case stays quiet,
  and the model shows once on the card, not also over the conversation. Rejected: a menu part on
  each button that starts an agent (three or four identical menus in a row, and a line "for every
  agent on this card" that left unclear what "every agent" meant: it meant "whichever button you
  click"); a picker naming the setting in a line of its own under the buttons (large, prominent, a
  second mention of the model beside the conversation's, and the extra line pushed the buttons up
  from the card's edge); a separate choice for the exploration agent (two menus that look alike and
  mean different things).
- **Harness, model and effort are set per group and per card, nowhere else** (owner, 2026-11-05):
  the two levels cover what the owner picks in use, and each further level makes it harder to tell
  what a card will run on. Rejected: defaults per canvas and per project over the machine-wide
  ones; a recommended model per card, from a size estimate, shown beside the default.
- **Gemini as a third harness, through `agy acp`** (owner, 2026-11-20): Gemini 4 Neon came to
  Google AI Pro and Ultra, and an owner with such a subscription runs agents on it as on Codex. The
  Gemini CLI is gone; its successor, Antigravity's `agy` (a closed-source binary for macOS, Windows
  and Linux), serves ACP. On hosts it runs as Codex does (see below).
  Rejected: `agy -p` with stream-json, a process per turn (a refused permission ends the turn without
  a word, a message during the turn cannot steer it, auto mode does not reach print mode); Google's
  API directly (Obeya runs on the harnesses' subscriptions; agy signs in with an API key or Vertex
  itself where the owner wants that); Claude and GPT through agy (what Claude Code and Codex run
  directly); "any ACP agent" in the menus (no need named; the protocol part stands apart for the
  next one). This replaces the decision of 2026-11-05 that Claude Code and Codex were the only
  harnesses, which named GitHub Copilot's ACP as the first candidate for a third.
- **OpenCode as a fourth harness, through `opencode acp`, for local and other models** (owner,
  2026-12-04): agents on a model of the owner's choosing, a local one on Ollama or LM Studio, a
  llama.cpp or vLLM server behind an OpenAI-compatible API, OpenRouter's free models. OpenCode
  reaches all of them with its own logins and configuration, speaks ACP, and steers a turn under
  way. Rejected: Codex with a local provider (local models only); Claude Code with
  `ANTHROPIC_BASE_URL` (needs a server that speaks Anthropic's API); an agent loop of Obeya's own;
  "any ACP agent" as a setting; a setting of Obeya's own for a local model server (OpenCode finds
  local servers itself, and the owner's own OpenCode configuration names the rest).
- **OpenCode on hosts on the host's own OpenCode, its models in the menus beside this machine's**
  (2026-12-08): a host is often the machine with the GPU, and its local server is the reason
  to run there. The host's local servers stand under its name, since the same server program on
  two machines serves different models; a model is stored by its id alone and runs where the
  card's workspace is. Rejected: the menus offering only this machine's models (a model only the
  host serves could not be chosen); a model stored with its machine (the card's machine is a choice
  of its own, see Choosing the machine); reaching the host's server from OpenCode here through a tunnel
  (the agent's commands must run where its workspace is).
- **The model button is always there, loading shows in its menu** (owner, 2026-12-21): a button that
  appears only once every harness has listed its models (over ten seconds after a start) looks like
  one that is missing. What is there can be chosen; rejected: a menu that waits for the slowest harness.
- **Every model OpenCode lists in the menus, by provider, with a search** (owner, 2026-12-04): what
  the owner set up in OpenCode is what they want to run on. Rejected: a short list Obeya picks
  (whichever it leaves out is someone's model); families as for Codex (OpenCode's ids name no
  versions to follow).
- **OpenCode on a configuration directory of Obeya's own, the repository's left out** (2026-12-04):
  OpenCode takes plugins from its global and the project's configuration, and a plugin runs on this
  machine as OpenCode starts. The owner's providers come along, so the menus show what the owner's
  OpenCode does. Rejected: the owner's configuration as it is (their plugins and permission rules
  would decide over Obeya's); a repository's `opencode.json` (a plugin in a cloned repository would
  run unasked).
- **OpenCode in the operating system's sandbox** (owner, 2026-12-09): OpenCode has none, and its
  permission prompts would make every command a question to the owner. The system enforces where
  commands write, whatever they are; Obeya's plugin decides the rest. Rejected: a second model that
  judges each command, as Claude Code's auto mode has it (costly with each command, slow on a local
  model, and it judges the command's text, not what it does); a container per agent (the owner's
  toolchain, logins and local servers are not in it, and it needs Docker); guessing from a command's
  text what it writes (misses as much as it catches); approving every call to a person.
- **OpenCode without a sandbox only where the owner allows it, per machine** (owner, 2026-12-14):
  on a machine without one, a shell command of an agent could write anywhere, which a hint in the
  Configuration alone did not stop. The choice is the owner's, once per machine, and offered on the
  card whose agent did not start, so a Windows machine stays usable. Rejected: refusing OpenCode
  there altogether (Windows has no sandbox the runtime supports); a choice per card (asked again and
  again, it becomes a click without thought).
- **A host's sandbox from a command line written here** (2026-12-11): it needs nothing on the host
  but the system's own sandbox. Rejected: the sandbox runtime copied to the host (it needs Node or
  Bun there); the runtime asked here for the host's command line (it looks at this machine's files,
  leaving out or rewriting paths that are not there or links here, and knows only the system it runs on).
- **A message during an OpenCode turn steers it, else cancels it** (2026-12-04): a local model's
  turn ran for five minutes, during which the owner's note and Obeya's restart waited. OpenCode's
  steering extension puts the message in after the step under way; without it, cancelling the turn
  loses the step under way but not the session.
- **A local model's context nearly full is said on the card** (2026-12-04): Ollama gives a model
  32k unless set otherwise and drops the conversation's start beyond it without an error, so an agent
  went on without Obeya's instructions. Rejected: setting the server's context from Obeya (a server
  setting of the owner's, and a larger context needs memory the machine may not have).
- **A Gemini directory of Obeya's own** (2026-11-20): agy reads hooks only from files (the
  workspace's `.agents/`, its global configuration, plugins), none per session or process, and its
  sandbox's grants only from a project's settings. Obeya's own `--gemini-dir` (one per session, see
  above) holds them without
  writing into the owner's configuration or the repositories, and the login stays the keyring's.
  Rejected: installing Obeya's hook and grants in the owner's `~/.gemini` (every own agy session of
  the owner would carry them); a workspace's `.agents/hooks.json` (a file in every repository, which
  git would show). The owner's global rules, skills and MCP servers are carried over so a session
  reads what agy would read without Obeya.
- **A Gemini directory per session, the application data shared** (2026-12-14): agy reads the
  sandbox's grants anew at every command, from the one project its ACP sessions belong to, so one
  directory for all sessions gave each the grants of every other running, and an ended one's until
  the next start (measured with two sessions at once). agy's ACP takes no project or settings per
  session. Rejected: the places to write as the session's `additionalDirectories` (they become
  workspace roots: agy reads their AGENTS.md and runs the hooks of their `.agents/`, outside its
  sandbox, so one agent's hook in the shared demo directory would run in every other session;
  measured); a Gemini directory per session with its own application data (a resumed session would
  not find its conversation in another).
- **agy's hook before every command, not its permission request** (2026-11-20): a hook can refuse a
  command with a reason, which the agent reads and works on from; a refused permission request ends
  the turn without a word (measured: a refused ten-minute sleep ended the turn after 4.4 seconds,
  without text). So a long wait is refused by the hook, as by Codex's, and a refusal the owner gives
  reaches the agent as a turn of its own.
- **Gemini in auto mode, its sandbox granted the git configuration** (2026-11-20): the counterpart of
  Codex's sandbox with its reviewer. Rejected: approving what agy asks on Obeya's own (that would
  drop agy's check the owner did not choose to drop); default mode (every command a question).
- **Gemini's quota from `agy -p /quota`** (2026-11-20): it answers in under a second (2.5 s with the
  process's start), starts no turn and names each window's remaining share and reset. How a turn
  fails at a used-up quota is taken from agy's wording and Google's (`RESOURCE_EXHAUSTED`), not seen
  yet: the account the checks ran on never ran out.
- **Gemini's costs from Google's list prices** (2026-11-20), as Codex's: agy reports tokens, no price.
- **Codex models are chosen by family, and every Codex start passes an explicit model** (owner,
  2026-11-06): the owner picks a family by name (Sol, Terra), as Claude Code's aliases, and an
  agent runs on its newest version. What an agent runs on must not depend on the local Codex
  `config.toml`, which may name a model the login's catalog lacks (`model_not_found`), so without a
  catalog to resolve the family against the agent does not start. The family resolves in the
  session, against the catalog of the machine the agent runs on, since a host's login and Codex
  version may list other models than this machine's. Rejected: a "Use Codex settings" entry
  deferring to Codex's own configuration (nobody needed it); starting without a model where the
  catalog cannot be had (the same `model_not_found`); resolving the family from this machine's
  cached catalog before the start (wrong for a host); storing model ids, which pin a version the
  catalog later drops; Codex's whole list, or its versions side by side (only noise); "Claude Code
  default" and "Codex default (GPT-6.1-Sol)" as entries beside the models (the default named twice).
- **The harness column is called "Runs on"** (owner, 2026-11-03), under the title "Agents and
  models", which names the rows. Rejected: "Harness", jargon beside that title; "Tool",
  which agents' commands are called already, and which undersells a coding agent.
- **Codex in its sandbox with its automatic reviewer** (2026-11-03): the counterpart of Claude Code's
  auto mode, and what Codex's own users get by default. Rejected: full access without approvals,
  which drops every check; the owner answering every escalation, which would ask about each
  `bun install`.
- **The checkout runs the machine's own Claude Code once it is newer than the SDK's** (2026-11-10):
  a new model comes with a new Claude Code, which the SDK's binary got only with a new SDK in
  `package.json`, so a model released that day stayed out of the menus however current the
  machine's installation was. Rejected: following the SDK's releases with dependency updates alone,
  which lag behind the installation the owner updates anyway; the SDK's binary for good, which the
  app gave up for the same reason.
- **An update of Claude Code at the owner's click** (owner, 2026-11-10), shown where models are
  chosen. Rejected: updating by itself, which Claude Code does in interactive use and may be turned
  off there; a pill in the bar, which Claude Code's near-daily releases would keep there.
- **Codex's update runs `codex update`** (2026-11-10), which knows each way Codex is installed and
  updates it the same way, with a package manager's own command only for a Codex older than it.
  Rejected: Obeya choosing the package manager itself every time, which would guess wrong for the
  standalone installer and for any manager Codex adds later.
- **Each host's Claude Code and Codex are checked and updated there, over the connection** (owner, 2026-11-10),
  with `claude update` (`codex update`) on the host, so its own kind of installation (npm, the installer) updates as
  it would by hand. Rejected: copying this machine's Claude Code there, which may be built for
  another platform and would leave the host's own installation behind on its `PATH`.
- **An alias stands for the newest of its family Claude Code lists** (owner, 2026-11-10), and an
  agent gets that model's id where the alias names an older one. Rejected: the alias as Claude Code
  resolves it, which kept Fable on 5.1 for as long as Claude Code listed 5.2 only by its id;
  offering every listed id as a model of its own, which pins versions the menus otherwise leave out.
- **The installed app runs the machine's own Claude Code**, not the SDK's binary (2026-10-07): that
  would add 224 MB to every download, put Anthropic's proprietary binary into an MIT app and pin its
  version to Obeya's releases. Their protocols may drift; it held with every version tried, on macOS,
  Windows and Linux, and the setup assistant names the version Obeya was checked with.
- **Exploration agents and look-ups have a worker's tools** (2026-10-12). Rejected: read-only tools,
  with which they answered from the text, or said they could not see, what they could have checked.
- **Obeya's tools are allowed by a hook** (2026-10-10). Rejected: `allowedTools`, which makes the SDK
  log a `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` warning with a stack trace at every worker start.
- **Workers run on more than one machine, capped by busy workers rather than workspaces**
  (2026-10-10). Measured on the owner's Mac (M4 Pro, 48 GB), 1–8 Oct 2026: workers were in a turn for
  74 of the 963 worker-hours they held a workspace (8 %), at most 8 at once, busy beyond 3 at once for
  17.6 worker-hours in 5 working days; the 5–9 held clones' app stacks filled the 48 GB and 20 GB of
  swap, while Claude Code took 2.3 GB. So waiting cards park, machines count slots for busy workers,
  and a card finding none goes to another machine, where it stays until its work lands. Rejected:
  clones as the only cap; stacks running until stopped by hand.
- **Worktrees by default** (2026-10-14); a canvas whose configuration names clones keeps them.
- **Other machines for repositories in worktrees and for work that lands on the local main**
  (owner, 2026-12-16): how cards are kept apart here says nothing about another machine, where Obeya
  makes the clones itself. Machines alone put a repository in clones no more, so its cards keep
  starting here in worktrees. Rejected: worktrees on the other machine too (they need a clone there
  first, and the pool caps the disk space and app stacks of a machine nobody watches); a repository
  having to land through its remote for it (one whose work lands on the local main, or without a
  remote, had no other machine at all); the host fetching from this machine (it would need an SSH
  login here); pushing cards' main to the repository's remote for the host to fetch (publishes what
  the owner has not pushed); git bundles copied over (a second way of moving commits, whole each
  time, where `ext::` sends only what is missing).
- **The checkout where work lands is never a workspace** (2026-10-30, a tester's report): work lands
  there and the read tree is read there, and a card's branch checked out in it stopped every
  landing.
- **A command with forwards takes a connection of its own to its host** (2026-12-09), at the cost
  of a login per session. Rejected: cancelling its forwards on the shared connection as it ends
  (`ssh -O cancel`), which a command killed with Obeya never does.
- **A host's forwarded port reaches a server that answers only narration clips** (2026-10-16).
  Rejected: forwarding to Obeya itself, which let anyone on that machine run commands here.
- **A finished card's question takes a temporary worktree when no clone is free** (2026-10-15).
  Rejected: failing; queuing it (clones are often held for days by cards in review); the read tree
  (other agents read there at the same time).
- **A waiting card that lost its workspace takes a fresh clone for what comes for its agent**
  (2026-11-21): a note or pull request news to it reaches the agent, resumed there. Rejected:
  failing (the owner's note was refused, and pull request news was lost); a temporary worktree where
  no clone is free (its work lands from its workspace later, and a worktree outside the pool cannot
  carry that), so it waits for the next clone instead.
- **A folder may stay without git** (2026-10-20): a cloud-drive archive (8.1 GB, 4,615 files, mostly
  PDFs) cannot take a `.git` without sync conflicts and copies of every scan. Cards work in place, in
  parallel with the Coordinator's overlap check on files; changes are told apart by ctime; undo is
  full where the file system clones. Rejected: a shadow git outside the folder (copies every file
  into git and the folder into each worktree); a copy per card applied on approval (cheap only where
  cloning works).
- **A change during a command that writes nothing is uncertain, not the card's** (2026-11-04): a
  Codex worker counting the rows of an export that a background process wrote while it waited in
  `sleep 30` steps got the export as its result, and "Discard changes" would have deleted it.
  The command line tells which commands cannot write (a fixed list of readers, options that write
  excluded, no output redirected into a file); anything not known may write. Rejected: telling the
  writing process apart (macOS `fs_usage`, Endpoint Security and Linux fanotify need root or an
  entitlement, Windows has no counterpart reachable from Bun); hiding such a change entirely, since a
  command misread as writing nothing would then lose the card's own change from its list.
- **The pool follows the configuration; a clone leaving it is deleted** (2026-10-21), so a lowered
  number gives disk space and app stacks back. Rejected: clones staying once registered; leaving the
  folder; asking when saving (a step more, and a leased clone is freed only later).
- **A workspace whose folder is gone leaves the pool at once, even from its card** (2026-10-23):
  waiting for the card to give it back never ends, since nothing (git, `app.stop`) runs in a missing
  folder, and the canvas showed every moved repository twice. Rejected: keeping it until the folder
  comes back (a moved home never does).
- **Each step asks git as few times as it can** (2026-11-07): on Windows every process start costs
  50 ms to over 2 s (the virus scanner looks at each, other workers add load), and the machine starts
  only 20 to 40 a second. One answer of git serves every question it holds (a clone's branches tell
  its main branch and whether the card's branch exists), and the same question asked side by side
  is asked once. A fetch from a path on this machine runs `git-upload-pack` through a shell (msys on
  Windows, seconds under load), so a start skips it where the other repository has nothing the
  clone lacks, told by that repository's own branches and tags. Whether a fetch goes there, and
  what it would write or delete, is git's configuration as git reads it (includes, the global one,
  rewritten URLs, pruning); where it may write more than the remote's branches, the card's branch
  is looked for after it. Rejected: reading the clone's configuration file without git, which
  missed what git takes from elsewhere; keeping git's answers between steps (the main branch per
  clone), since an agent working in the clone can change them unseen.
- **A lease is given back from the card's state** (2026-10-21), whatever brought it there. Rejected:
  freeing only on a card's normal path, which left stopped, ticked-off workstreams holding clones.
- **A workspace given back has what its card ran there stopped** (2026-12-07), before another card
  takes it: parking stops the app only of a card that waits for the owner, so without it the dev
  servers of finished cards run on in free clones, some 40 GB between them on one machine, where a
  full disk then kept Windows from growing the page file and Obeya's server died of the shortage.
  Rejected: stopping them only when the folder goes, which a clone in the pool may not do for weeks.
- **What a card ran is told by a variable its agents hand down** (2026-12-09), not by the folder it
  runs from: in a clone the owner listed, or their own checkout in the pool, they work too, and every
  card given back there ended their dev server, test watcher or language server. Only a folder Obeya
  made itself and now removes is cleared of all that runs from it, since what stays would keep it from
  going or run on in nothing. Rejected: following who started whom, which breaks once the session that
  detached a server ends; keeping a list of the processes a card started, which misses those started
  between two looks.
- **An unreachable host fails fast** (2026-10-12): asking it on every look for a free clone (almost a
  minute with five clones there) left Obeya unresponsive while a card waited.
- **Git frees workspaces in the background, the workspace taken until it is done** (2026-10-21):
  removing a worktree, or a checkout back to the main branch in a discarded prototype's clone, held
  the server on every canvas in a large repository or over SSH. Rejected: freeing the workspace first
  and cleaning it afterwards (another card could take it half cleaned).
- **The pool shows why a free clone goes to no card** (2026-10-26, GitHub issue #9): a clone with
  uncommitted changes counted as free in the pill while cards waited for one, with nothing saying
  why; the card's own line ("The free workspaces have uncommitted changes") named
  neither the clone nor the files.
- **The pool lists each workspace with its path and card** (2026-10-26, GitHub issue #10): a summary
  of counts and titles did not say which folder a card works in, nor which clone is free, and gave
  no way to the card. It opens on a click, so its links can be reached and it works by touch (and
  only on a click, see The bar's lists open on a click in The canvas). Rejected: a path cut at its
  end (the clone's number and the repository are at the end); the list on the phone (owner, 2026-10-27: the phone view stays simple).
- **The owner can take a card's clone for a card waiting for one** (2026-10-27, GitHub issue #11):
  a card in review, or stopped with work, held its clone for days while a more urgent card waited.
  Its uncommitted work goes into a commit on its branch, taken apart again when the card goes on,
  so the override loses nothing and needs no question first. Rejected: asking what to do with
  uncommitted work at each click; refusing while the clone holds uncommitted work (a worker at work
  nearly always has some). It shows only while no clone is free and a card waits (the card it was
  taken from queues again and would otherwise take the clone straight back), and behind a faint
  "⋯" rather than a button per row (owner, 2026-10-27: a rare action whose label alone did not
  say what it is for, and buttons in every row crowded the list).
- **Obeya's looks at a repository write no index** (2026-11-09): a look still running as a card took
  a free clone held git's index lock as the card's checkout needed it, and the card went back to
  planned. `git status --no-optional-locks`; `git diff` has no such switch, so its refresh is off and
  the files it then names only by their timestamps are compared by content. Rejected: a copy of the
  index for each look (one more file to copy per look, and over SSH a shell on the host); retrying
  the command that found the lock held (each of Obeya's, the agents' and the owner's own would need it).
- **App commands run in the sandbox, and only as trusted** (2026-12-11): Obeya runs them by itself in
  a folder an agent has written to, so with Obeya's own rights a changed script reached whatever the
  owner can, past the harness's checks. Rejected: the sandbox alone (reading and the network stay
  open in it, so a script could still send secrets off unasked); comparing alone (what a script
  loads beyond its imports is not seen); running the main branch's script in place of the
  workspace's (it finds its files, process IDs say, by where it lies); no commands at all without a
  sandbox (on Windows no app would stop); stopping the app without its command while the card waits
  (Obeya could not tell it from a test that runs for days).
- **Leftovers in a free clone go onto a branch of their own, by themselves in a clone Obeya made**
  (2026-11-11): files a landed card left uncommitted, or a generated file with other line endings,
  blocked a clone for every card until the owner cleaned it up by hand, while cards waited. Kept on a
  branch, nothing is lost and the clone is free; Obeya does it once a card needs the clone, not at
  every look, so a tool still writing there does not leave a branch a minute. Rejected: discarding
  them (they may be work); a stash (shared by the clone's branches and found by no one); committing
  them onto the card's own branch (a landed card's branch would hold work again); doing it in a clone
  the owner listed without being asked; a button "Save leftovers and free it" with the rest in a
  tooltip (it left the owner guessing what happens and where the changes go).
- **A tag `origin` has, and a branch whose changes the main branch had at some point, count as
  landed** (2026-11-11): two clones stayed on disk for good as "work not landed", held by a release
  tag that origin has but no branch of origin holds; and a squashed pull request's branch counted
  only while each of its files was still as on the main branch's head. Older commits are tried only
  where merging into the head conflicts: a clean merge that changes something is work not landed,
  and trying all 50 for each such branch took thousands of round trips on a host over SSH (counting
  a branch whose changes main took and later removed as landed is what that gives up, on the safe
  side). Rejected: comparing patch-ids of the main branch's commits (git needs them piped in, which a
  run over SSH does not offer).
- **Free clones are chosen by their last look, the one taken looked at again** (2026-10-21): in a
  large repository (GitHub issue #2: 9,188 files, on Windows) or over SSH, `git status` in every free
  clone at each look held the server, on every canvas. Rejected: asking git while choosing; a start
  that waits for the look before taking a clone (slots and the queue would not see it taken meanwhile).
- **A card with a chosen machine waits for it** (2026-12-15; the owner wanted to say where a task
  runs): a machine is chosen for what it has (a GPU, a system, data), so a start elsewhere would be
  the wrong one. The wait is on the card, with the button that changes the machine. Rejected:
  falling back to the first machine with room (the choice would hold only while it makes no
  difference); choosing the machine in the menu of models (most repositories have one machine, and
  its availability needs room of its own); moving a begun card to another machine (its uncommitted
  work, its session and its app's state lie there).
