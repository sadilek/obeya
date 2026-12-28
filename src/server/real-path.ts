// Where a path really leads, here and on a host, for the directories a sandbox lets an agent write
// to: also for a path that does not exist yet, or a link to one, since a write creates it.

import { readlink, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { HostError, LOST, sh, type SshHost } from './hosts';
import { failureText } from './spawn';

/**
 * Where `path` really leads: its deepest part that exists with every link in it followed, and the
 * rest as written (a file about to be written does not exist yet).
 */
export async function realPath(path: string): Promise<string> {
  let head = resolve(path);
  // the parts not there yet, the last one first
  let rest: string[] = [];
  for (let links = 0; links < 40; ) {
    try {
      return join(await realpath(head), ...[...rest].reverse());
    } catch {
      // a link to what does not exist yet: a write through it lands where it points
      const target = await readlink(head).catch(() => null);
      if (target !== null) {
        links++;
        head = resolve(dirname(head), target);
        continue;
      }
      const up = dirname(head);
      if (up === head) return resolve(path);
      rest = [...rest, basename(head)];
      head = up;
    }
  }
  return resolve(path);
}

/**
 * A shell function that prints where a path there really leads (`realPath`'s answer, there): its
 * deepest part that exists with every link in it followed, and the rest as written.
 */
const REAL_PATH = `real() {
  p=$1; rest=; n=0
  while [ $n -lt 40 ]; do
    if [ -L "$p" ]; then
      t=$(readlink "$p") || break
      u=$(dirname "$p"); case $t in /*) p=$t ;; *) [ "$u" = / ] && u=; p=$u/$t ;; esac
      n=$((n + 1)); continue
    fi
    if [ -d "$p" ]; then d=$(cd -P "$p" 2>/dev/null && pwd -P) || break; f=
    elif [ -e "$p" ]; then d=$(cd -P "$(dirname "$p")" 2>/dev/null && pwd -P) || break; f=/$(basename "$p")
    else
      u=$(dirname "$p"); [ "$u" = "$p" ] && break
      rest=/$(basename "$p")$rest; p=$u; continue
    fi
    [ "$d" = / ] && d=
    r=$d$f$rest; printf '%s\\0' "\${r:-/}"; return
  done
  printf '%s\\0' "$1"
}`;

/**
 * Where each of `paths` (absolute, there) really leads on a host, as `realPath` says here, asked in
 * one command, each answer ended by a NUL; a path with a line break in it, as asked or where it
 * leads, leads nowhere it may be written to (the shell's `$(…)` drops a directory name's last ones).
 * Fails where the host does not answer.
 */
export async function realPathsThere(host: SshHost, paths: string[]): Promise<string[]> {
  const asked = paths.filter((p) => !/[\r\n]/.test(p));
  if (!asked.length) return paths.map(() => '');
  const r = await host.run(`${REAL_PATH}\nfor x in ${asked.map(sh).join(' ')}; do real "$x"; done`, { timeout: 30_000 });
  if (r.code === LOST) throw new HostError(`${host.name} does not answer`);
  if (r.code !== 0) throw new Error(`${host.name}: ${failureText(r)}`);
  const answers = r.stdout.split('\0');
  let i = 0;
  return paths.map((p) => {
    if (/[\r\n]/.test(p)) return '';
    const real = answers[i++] ?? '';
    return /[\r\n]/.test(real) ? '' : real;
  });
}
