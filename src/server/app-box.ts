// How an app command runs on macOS and Linux, here and on hosts: one shell script, so that a host
// needs no more than the system has. In the operating system's sandbox where there is one, as an
// agent does (`sandbox.ts`), but not shut off from the machine's other processes, which a stop
// command is there to end; and with an environment of its own rather than Obeya's, whose tokens
// and keys are none of the command's.

import { sh } from './hosts';
import { cachesIn } from './sandbox';

/** What of the environment a program needs to run as its user. */
const KEPT_WINDOWS =
  'PATH PATHEXT COMSPEC SYSTEMROOT SYSTEMDRIVE WINDIR TEMP TMP USERPROFILE USERNAME USERDOMAIN HOMEDRIVE HOMEPATH APPDATA LOCALAPPDATA PROGRAMDATA PROGRAMFILES PROGRAMFILES(X86) PROGRAMW6432 COMMONPROGRAMFILES PUBLIC COMPUTERNAME OS NUMBER_OF_PROCESSORS PROCESSOR_ARCHITECTURE DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG';
const KEPT_POSIX = 'PATH HOME USER LOGNAME SHELL LANG LC_ALL LC_CTYPE TZ TMPDIR XDG_RUNTIME_DIR XDG_CONFIG_HOME XDG_DATA_HOME XDG_STATE_HOME DOCKER_HOST DOCKER_CONTEXT DOCKER_CONFIG';

/** This machine's environment as an app command gets it. */
export function plainEnv(env: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  const windows = process.platform === 'win32';
  const kept = new Set((windows ? KEPT_WINDOWS : KEPT_POSIX).split(' '));
  return Object.fromEntries(Object.entries(env).filter(([k]) => kept.has(windows ? k.toUpperCase() : k)));
}

/** How the script ends where it was to run in a sandbox and the machine has none. */
export const NO_BOX = { code: 97, says: 'obeya: no sandbox on this machine' };

/**
 * The Seatbelt profile: reading and the network are open, as for an agent; writing is to the
 * workspace (`WS`) and the temporary directories (the one `TMPDIR` names, and the user's own,
 * which programs of macOS use whatever it names); other processes may be seen and signalled. The
 * services beyond are those programs need to run at all: none that starts another (launchd,
 * LaunchServices), which would run outside.
 */
const PROFILE = `(version 1)
(deny default)
(allow process-exec)
(allow process-exec (literal "/bin/ps") (with no-sandbox))
(allow process-fork)
(allow process-info*)
(allow signal)
(allow sysctl-read)
(allow user-preference-read)
(allow mach-lookup
  (global-name "com.apple.logd") (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center")
  (global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.system.opendirectoryd.membership")
  (global-name "com.apple.bsd.dirhelper") (global-name "com.apple.securityd.xpc") (global-name "com.apple.SecurityServer")
  (global-name "com.apple.trustd.agent") (global-name "com.apple.SystemConfiguration.configd") (global-name "com.apple.FSEvents"))
(allow ipc-posix-shm)
(allow ipc-posix-sem)
(allow system-socket)
(allow network*)
(allow file-read*)
(allow file-write* (subpath (param "WS")) (subpath (param "TMP")) (subpath (param "USERTMP")) (subpath "/private/tmp")
  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (subpath "/dev/fd") (literal "/dev/stdout") (literal "/dev/stderr"))
(allow file-ioctl (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper") (literal "/dev/random") (literal "/dev/urandom"))
`;

/** A Seatbelt profile that allows everything: whether a sandbox starts at all, as it does not within another. */
const OPEN = '(version 1)(allow default)';

/** bubblewrap's start: the machine as it is, read-only. Not a process namespace of its own, in which no other process is there to end. */
const BWRAP = 'bwrap --die-with-parent --ro-bind / / --dev-bind /dev /dev --unshare-user --cap-drop ALL';

/**
 * The shell script that runs `command` in the current directory, the workspace, in this machine's
 * sandbox; where it has none, as it is, or not at all (`boxed`, then it ends as `NO_BOX` says).
 * `env`: what is set for the command beside what it keeps of the environment. `caches`: the
 * directory for package managers' caches, whose own the sandbox lets nothing write to; one made
 * for this run, and removed after it, where it is left out.
 */
export function appScript(command: string, o: { env: Record<string, string>; boxed: boolean; caches?: string }): string {
  const set = [...Object.entries(o.env).map(([k, v]) => sh(`${k}=${v}`)), ...Object.entries(cachesIn('/')).map(([k, v]) => `"${k}=$c${v!.replaceAll('\\', '/')}"`)];
  return `box=
d=$(pwd -P) || exit 1
t=$(cd "\${TMPDIR:-$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || echo /tmp)}" 2>/dev/null && pwd -P) || t=/tmp
${o.caches ? `c=${sh(o.caches)}` : `c=$(mktemp -d "$t/obeya-app-XXXXXX") || exit 1\ntrap 'rm -rf "$c"' EXIT`}
set -- ${set.join(' ')}
for v in ${KEPT_POSIX}; do eval "[ -z \\"\\\${$v+x}\\" ] || set -- \\"\\$@\\" \\"$v=\\$$v\\""; done
case $(uname -s) in
Darwin)
  if /usr/bin/sandbox-exec -p ${sh(OPEN)} /usr/bin/true >/dev/null 2>&1; then box=1
    u=$(cd "$(getconf DARWIN_USER_TEMP_DIR)" 2>/dev/null && pwd -P) || u=$t
    set -- "$@" /usr/bin/sandbox-exec -D "WS=$d" -D "TMP=$t" -D "USERTMP=$u" -p ${sh(PROFILE)}
  fi ;;
Linux)
  for u in --disable-userns ''; do
    if ${BWRAP} $u -- true </dev/null >/dev/null 2>&1; then box=1
      set -- "$@" ${BWRAP} $u --bind-try /tmp /tmp --bind "$t" "$t" --bind "$d" "$d" --chdir "$d" --
      break
    fi
  done ;;
esac
${o.boxed ? `[ -n "$box" ] || { echo ${sh(NO_BOX.says)} >&2; exit ${NO_BOX.code}; }\n` : ''}${o.caches ? 'exec ' : ''}env -i "$@" sh -c ${sh(command)}`;
}
