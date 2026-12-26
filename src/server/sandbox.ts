// The OS sandbox an agent runs in whose harness has none of its own (OpenCode): Anthropic's sandbox
// runtime (`@anthropic-ai/sandbox-runtime`), Seatbelt on macOS and bubblewrap on Linux. What runs in
// it, and everything that starts, writes only where it may; it reads anything and the network is
// open. The operating system refuses the rest, whatever command tries. On a host it is that machine's
// (`hostSandbox`), the same two, started by a command line written here: the runtime writes one only
// for the machine it runs on, and a host need have neither Bun nor Node.

import { AsyncLocalStorage } from 'node:async_hooks';
import { SandboxManager, type SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { messageOf } from '../core/text';
import { HostError, LOST, sh, type SshHost } from './hosts';
import { which } from './path';
import { failureText, spawnOutput } from './spawn';

type Env = Record<string, string | undefined>;

/** Something to start in the sandbox: its command line, the places it may write to, its directory and environment. */
export interface Sandboxed {
  argv: string[];
  write: string[];
  cwd: string;
  env: Env;
}

/** Runs programs so that they write only where they may. */
export interface Sandbox {
  /** Whether the machine has one; where not, the agent runs without. */
  available(): Promise<boolean>;
  /** What starts `what` in it, and what is called once that has ended; fails where the sandbox does not start. */
  start(what: Sandboxed): Promise<{ argv: string[]; ended: () => void }>;
}

/**
 * Where package managers keep what they download, in `dir` instead of the owner's own caches, which
 * the sandbox lets nothing write to: without, they fail at the first package that is not there yet.
 * What a command put into the owner's caches would end up in all of the owner's projects.
 */
export function cachesIn(dir: string): Env {
  const at = (name: string) => `${dir}/${name}`;
  return {
    BUN_INSTALL_CACHE_DIR: at('bun'),
    npm_config_cache: at('npm'),
    npm_config_store_dir: at('pnpm'),
    YARN_CACHE_FOLDER: at('yarn'),
    YARN_GLOBAL_FOLDER: at('yarn-global'),
    COREPACK_HOME: at('corepack'),
    DENO_DIR: at('deno'),
    UV_CACHE_DIR: at('uv'),
    PIP_CACHE_DIR: at('pip'),
    GOPATH: at('go'),
    GOMODCACHE: at('go/pkg/mod'),
    GOCACHE: at('go-build'),
    CARGO_HOME: at('cargo'),
    GRADLE_USER_HOME: at('gradle'),
  };
}

/** What a start fails with where the sandbox does not start; `on`: the host it is on. */
const notStarted = (why: string, on?: string) => new Error(`The sandbox${on ? ` on ${on}` : ''} did not start, so the agent did not start: without it, nothing would keep what the agent runs inside its workspace (${why})`);

/** How long the sandbox may take to run nothing before it counts as not starting. */
const TRY_MS = 15_000;

/** What the names of a Chromium's, Chrome's, Chrome for Testing's and Edge's processes begin with on macOS. */
const BROWSERS = ['org.chromium.', 'com.google.Chrome', 'com.google.chrome.for.testing', 'com.microsoft.edgemac'];

/** What a program draws with on macOS beside the graphics card itself: Metal's compiler of its shaders, and the server that shows what is drawn. */
const GRAPHICS = ['com.apple.MTLCompilerService', 'com.apple.CARenderServer'];

/**
 * What holds for every sandbox. Not the proxies of the sandbox runtime, which would let through only
 * the hosts listed: `allowedDomains` left out leaves the network as it is, an SSH agent's socket and
 * Docker's included. `trustd` checks certificates for Go programs (`gh`) on macOS.
 */
const BASE = {
  network: { deniedDomains: [], allowAllUnixSockets: true, allowMachLookup: [...BROWSERS.map((b) => `${b}*`), ...GRAPHICS, 'com.apple.windowserver.active', 'com.apple.FSEvents', 'com.apple.SystemConfiguration.configd'] },
  filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
  enableWeakerNetworkIsolation: true,
  allowPty: true,
} as unknown as SandboxRuntimeConfig;

/**
 * What the sandbox runtime's Seatbelt profile has no setting for, put in beside its first rule: the
 * names a headless Chrome's processes find each other by, reading system values (Chrome ends
 * without), `ps`, which macOS starts in no sandbox at all, and the graphics card, with Chrome for
 * Testing's cache of the shaders compiled for it. Refused the card, Chrome changes to drawing without
 * one as it starts, and a screenshot taken meanwhile fails; without the cache each start compiles for
 * a second. The installed Chrome's cache is the owner's own browser's, so that one compiles.
 */
const RULES = [
  `(allow mach-register ${BROWSERS.map((b) => `(global-name-prefix "${b}")`).join(' ')})`,
  '(allow sysctl-read)',
  '(allow process-exec (literal "/bin/ps") (with no-sandbox))',
  '(allow iokit-open (iokit-connection "IOAccelerator"))',
  '(allow file-write* (regex #"^/private/var/folders/[^/]+/[^/]+/C/com[.]google[.]chrome[.]for[.]testing[.]helper(/|$)"))',
].join('\n');
const FIRST_RULE = '\n(allow process-exec)\n';

/**
 * The sandbox runtime refuses writing to some files below the directory its process runs in
 * (`.git/config`, `.vscode`, `.mcp.json`) and on Linux searches it for them. That is wherever Obeya
 * was started, `/` as a Mac app: every workspace would lie in it. For the runtime alone it is a
 * directory no agent writes to.
 */
const elsewhere = new AsyncLocalStorage<string>();
const ownCwd = process.cwd.bind(process);
process.cwd = () => elsewhere.getStore() ?? ownCwd();
const NO_WORKSPACE = '/usr';

/** `command` (a shell line) as it runs in the sandbox, writing to `write` only; each wrap is ended with `cleanupAfterCommand`. */
async function wrapped(command: string, write: string[]): Promise<string> {
  if (!SandboxManager.getConfig()) SandboxManager.updateConfig(BASE);
  const line = await elsewhere.run(NO_WORKSPACE, () =>
    SandboxManager.wrapWithSandbox(command, 'bash', {
      // as they are: a directory's name may hold what a pattern would
      filesystem: { denyRead: [], allowWrite: write.map((path) => ({ path, literal: true as const })), denyWrite: [] },
    }),
  );
  if (process.platform !== 'darwin') return line;
  if (!line.includes(FIRST_RULE)) throw new Error('the sandbox runtime’s profile is not the one Obeya knows');
  return line.replace(FIRST_RULE, () => `${FIRST_RULE}${RULES}\n`);
}

/** Runs nothing in the sandbox, to see that it starts: why it does not, and whether it only took too long, if so. */
async function attempt(write: string[], cwd?: string, env?: Env): Promise<{ why: string; late?: true } | undefined> {
  const line = await wrapped('true', write);
  try {
    const r = await spawnOutput(['bash', '-c', line], { timeout: TRY_MS, ...(cwd ? { cwd } : {}), ...(env ? { env } : {}) });
    if (r.signal) return { why: `it did not start within ${TRY_MS / 1000} seconds`, late: true };
    return r.code === 0 ? undefined : { why: failureText(r) };
  } finally {
    SandboxManager.cleanupAfterCommand();
  }
}

/**
 * Has GnuPG's agent run, where commits in `cwd` are signed with GnuPG: in the sandbox `git commit`
 * signs through the agent's socket, but cannot start it (what the agent locks and writes lies in the
 * owner's home). An SSH key needs nothing: its agent is the system's, and a key file is read.
 */
export async function readyToSign(cwd: string, env: Env) {
  const config = async (...args: string[]) => {
    const r = await spawnOutput(['git', 'config', ...args], { cwd, env, timeout: 10_000 }).catch(() => null);
    return r?.code === 0 ? r.stdout.trim() : '';
  };
  if ((await config('--bool', 'commit.gpgsign')) !== 'true' || !['', 'openpgp'].includes(await config('gpg.format'))) return;
  await spawnOutput(['gpgconf', '--launch', 'gpg-agent'], { env, timeout: 10_000 }).catch(() => {});
}

/** `readyToSign` as shell lines for a host, run in the workspace there; what it starts keeps no hold of the connection. */
export const READY_TO_SIGN = [
  'if [ "$(git config --bool commit.gpgsign 2>/dev/null)" = true ]; then',
  '  f=$(git config gpg.format 2>/dev/null); [ "${f:-openpgp}" = openpgp ] && gpgconf --launch gpg-agent </dev/null >/dev/null 2>&1',
  'fi',
].join('\n');

/** Once a sandbox started on this machine, it counts as having one. */
let found: boolean | undefined;

/** This machine's sandbox. */
export const osSandbox: Sandbox = {
  async available() {
    // this machine counts as one without a sandbox (`OBEYA_FAKE_NO_SANDBOX`), for demos and live checks of what agents do there
    if (process.env.OBEYA_FAKE_NO_SANDBOX) return false;
    // Windows: the sandbox runtime's is alpha there and wants an install with admin rights
    if (process.platform === 'darwin') return true;
    if (process.platform !== 'linux') return false;
    if (found) return true;
    if (!which('bwrap')) return false;
    // bubblewrap is there, but the system may let no one make the namespaces it needs
    const failed = await attempt([]).catch(() => ({ why: 'no command for it' }));
    if (failed && !('late' in failed)) return false;
    return (found = true);
  },
  async start({ argv, write, cwd, env }) {
    try {
      const failed = await attempt(write, cwd, env);
      if (failed) throw new Error(failed.why);
      // the sandbox runtime sets a temporary directory of its own, which agents' tools do not know
      const tmp = env.TMPDIR ? `export TMPDIR=${sh(env.TMPDIR)}` : 'unset TMPDIR';
      const line = await wrapped(`${tmp}; exec ${argv.map(sh).join(' ')}`, write);
      return { argv: ['bash', '-c', line], ended: () => SandboxManager.cleanupAfterCommand() };
    } catch (e) {
      throw notStarted(messageOf(e));
    }
  },
};

/**
 * The Seatbelt profile for a Mac reached as a host, under which a program writes to `write` only:
 * the rules of the sandbox runtime's own for `BASE` (sandbox.test.ts holds them against it) with
 * `RULES`, but not its tags for a log of violations, the places it adds for itself, and what it
 * protects below its process's directory.
 */
export function seatbeltProfile(write: string[]): string {
  const list = (kind: string, names: string[]) => names.map((n) => `(${kind} ${JSON.stringify(n)})`).join(' ');
  const services = [
    'com.apple.audio.systemsoundserver',
    'com.apple.distributed_notifications@Uv3',
    'com.apple.FontObjectsServer',
    'com.apple.fonts',
    'com.apple.logd',
    'com.apple.lsd.mapdb',
    'com.apple.PowerManagement.control',
    'com.apple.system.logger',
    'com.apple.system.notification_center',
    'com.apple.system.opendirectoryd.libinfo',
    'com.apple.system.opendirectoryd.membership',
    'com.apple.bsd.dirhelper',
    'com.apple.securityd.xpc',
    'com.apple.coreservices.launchservicesd',
    'com.apple.trustd.agent',
    ...GRAPHICS,
    'com.apple.windowserver.active',
    'com.apple.FSEvents',
    'com.apple.SystemConfiguration.configd',
    'com.apple.SecurityServer',
  ];
  return `(version 1)
(deny default)
(allow process-exec)
${RULES}
(allow process-fork)
(allow process-info* (target same-sandbox))
(allow signal (target same-sandbox))
(allow mach-priv-task-port (target same-sandbox))
(allow user-preference-read)
(allow mach-lookup ${list('global-name', services)} ${list('global-name-prefix', BROWSERS)})
(allow ipc-posix-shm)
(allow ipc-posix-sem)
(allow iokit-open (iokit-registry-entry-class "IOSurfaceRootUserClient") (iokit-registry-entry-class "RootDomainUserClient") (iokit-user-client-class "IOSurfaceSendRight"))
(allow iokit-get-properties)
(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))
(allow sysctl-write (sysctl-name "kern.tcsm_enable"))
(allow distributed-notification-post)
(allow file-ioctl ${list('literal', ['/dev/null', '/dev/zero', '/dev/random', '/dev/urandom', '/dev/dtracehelper', '/dev/tty'])})
(allow file-ioctl file-read-data file-write-data (require-all (literal "/dev/null") (vnode-type CHARACTER-DEVICE)))
(allow network*)
(allow file-read*)
(allow file-write* ${list('subpath', ['/dev/stdout', '/dev/stderr', '/dev/null', '/dev/tty', '/dev/dtracehelper', '/dev/autofs_nowait', ...write])})
(allow pseudo-tty)
(allow file-ioctl (literal "/dev/ptmx") (regex #"^/dev/ttys"))
(allow file-read* file-write* (literal "/dev/ptmx") (regex #"^/dev/ttys"))
`;
}

/** A graphics card's devices on Linux, which a host is often there for: bubblewrap's own `/dev` has none. */
const GPU_DEVICES = ['dri', 'kfd', 'dxg', 'nvidiactl', 'nvidia-modeset', 'nvidia-uvm', 'nvidia-uvm-tools', 'nvidia-caps', ...Array.from({ length: 16 }, (_, i) => `nvidia${i}`)].map((d) => `/dev/${d}`);

/** What starts a program under bubblewrap that writes to `write` only (a place not there is left out), as the sandbox runtime has it for `BASE`, but with the machine's graphics cards. */
const bubblewrap = (write: string[]) => [
  ...['bwrap', '--new-session', '--die-with-parent', '--ro-bind', '/', '/'],
  ...write.flatMap((path) => ['--bind-try', path, path]),
  ...['--dev', '/dev', ...GPU_DEVICES.flatMap((d) => ['--dev-bind-try', d, d])],
  ...['--unshare-pid', '--unshare-user', '--cap-drop', 'ALL', '--proc', '/proc'],
];

/** Says which sandbox a host has: Seatbelt on a Mac, bubblewrap where it runs a program there; with what keeps a program from user namespaces of its own (it might undo the mounts in one) where bubblewrap takes that. */
const WHICH = [
  'case $(uname -s) in',
  'Darwin) echo seatbelt ;;',
  `Linux) for u in --disable-userns ''; do ${bubblewrap([]).join(' ')} $u -- true </dev/null >/dev/null 2>&1 && { echo "bubblewrap $u"; break; }; done ;;`,
  'esac',
  'true',
].join('\n');

/** A host's sandbox. */
class HostSandbox implements Sandbox {
  /** Which it has, as `WHICH` says; once found, the host counts as having it. */
  private which = '';

  constructor(private host: SshHost) {}

  async available() {
    // a line of its own: what the shell's start-up files there print may come first
    const found = this.which || /^(?:seatbelt|bubblewrap.*)$/m.exec((await this.ask(WHICH)).stdout)?.[0].trim();
    // one found meanwhile stays, for a session starting beside a look at the host
    if (found) this.which = found;
    return !!this.which;
  }

  async start({ argv, write, cwd }: Pick<Sandboxed, 'argv' | 'write' | 'cwd'>) {
    if (!(await this.available())) throw notStarted('there is none', this.host.name);
    const [kind, ...more] = this.which.split(' ');
    const inside = kind === 'seatbelt' ? ['/usr/bin/sandbox-exec', '-p', seatbeltProfile(write)] : [...bubblewrap(write), ...more, '--'];
    const r = await this.ask([...inside, 'true'], cwd);
    if (r.code !== 0) throw notStarted(failureText(r), this.host.name);
    return { argv: [...inside, ...argv], ended: () => {} };
  }

  private async ask(command: string[] | string, cwd?: string) {
    const r = await this.host.run(command, { timeout: 30_000, ...(cwd ? { cwd } : {}) });
    if (r.code === LOST) throw new HostError(`${this.host.name} does not answer`);
    return r;
  }
}

/** Each host's sandbox. */
const hostSandboxes = new WeakMap<SshHost, HostSandbox>();

/** The sandbox of a host: what it starts is a command line for that machine. Fails where the host does not answer. */
export const hostSandbox = (host: SshHost): Sandbox => hostSandboxes.get(host) ?? (hostSandboxes.set(host, new HostSandbox(host)), hostSandboxes.get(host)!);
