// Trusting a repository's commands (design: Trusting a repository's commands): what of its own
// files Obeya runs or contacts without a click, or its agents' sessions run outside Claude Code's
// permission checks, counts only as the owner last confirmed it. A command new on the default
// branch, or changed there, is held until the owner confirms it in "Configuration".

import type { SharedRead } from '../adapters';
import { changedFiles, commandLines, filesOf, type RepoCommands, type RepoSettings, type RepoTrust, type SharedSettings, type TrustGroup } from '../core/config';

const GROUPS: TrustGroup[] = ['app', 'site', 'claude'];

/** The commands of a repository's `.obeya/settings.json` (its app's with what of the repository they run) and Claude Code settings as read; a group it has none of is left out. */
export function commandsOf(read: Pick<SharedRead, 'settings' | 'claude' | 'program'> | undefined): RepoCommands {
  const out: RepoCommands = {};
  const { stop, keep } = read?.settings?.app ?? {};
  if (stop?.trim() || keep?.trim()) out.app = { ...(stop?.trim() ? { stop } : {}), ...(keep?.trim() ? { keep } : {}), ...(read?.program && Object.keys(read.program).length ? { program: read.program } : {}) };
  const site = read?.settings?.demo?.site;
  if (site) out.site = { url: site.url, deploy: site.deploy, ...(site.env !== undefined ? { env: site.env } : {}), ...(site.headers ? { headers: site.headers } : {}), ...(site.publish ? { publish: site.publish } : {}) };
  if (read?.claude && Object.keys(read.claude).length) out.claude = read.claude;
  return out;
}

/** JSON with every object's keys in order, so that the same commands read the same however they were written down. */
export function canonical(v: unknown): string {
  return JSON.stringify(v, (_, x: unknown) =>
    x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x,
  );
}

const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);

/**
 * The groups of `now` that do not count: each differs from what the owner confirmed (`trusted`;
 * nothing yet: every group is new), unless this machine's settings (`mine`) set all of it, which
 * then applies instead and needs no confirming.
 */
export function heldGroups(now: RepoCommands, trusted: RepoCommands | null, mine?: RepoSettings): TrustGroup[] {
  const covered = (g: TrustGroup) => (g === 'app' ? mine?.app?.stop !== undefined && mine.app.keep !== undefined : g === 'site' ? mine?.demo?.site !== undefined : false);
  return GROUPS.filter((g) => now[g] !== undefined && !covered(g) && !same(now[g], trusted?.[g]));
}

/**
 * Commands that wait for the owner's trust without the text of their scripts, which runs to
 * hundreds of kilobytes: by held group its command lines (and those last trusted, where they
 * differ) and the files it brings that are new, changed or gone since, with how many are not.
 */
export function trustSummary(trust: RepoTrust) {
  return trust.held.map((group) => {
    const changed = changedFiles(trust, group);
    const files = changed.map(({ file, was, now }) => {
      const { id, text } = (now ?? was)!;
      return { file, change: !was ? ('new' as const) : now ? ('changed' as const) : ('gone' as const), bytes: Buffer.byteLength(text), hash: group === 'app' ? Bun.hash(text).toString(16) : id };
    });
    const [commands, trusted] = [commandLines(trust.now, group), commandLines(trust.before, group)];
    const unchanged = Object.keys(filesOf(trust.now, group)).length - changed.filter((f) => f.now).length;
    return { group, ...(commands.length ? { commands } : {}), ...(trusted.length && !same(commands, trusted) ? { trusted } : {}), files, ...(unchanged ? { unchanged } : {}) };
  });
}

/** What waits for the owner's trust in one line: the commands, and the files that are new, changed or gone by name. */
export const heldText = (trust: RepoTrust) =>
  trustSummary(trust)
    .flatMap((g) => [...(g.commands ?? []), ...(g.files.length ? [`${g.group} files: ${g.files.map((f) => `${f.file} (${f.change}, ${f.bytes} bytes)`).join(', ')}`] : [])])
    .join('; ');

/** What is trusted once the owner trusted the groups `held` of `now`, as the dialog showed them: those groups as they are now, the others as trusted before. */
export function trustHeld(trusted: RepoCommands | null, now: RepoCommands, held: TrustGroup[]): RepoCommands {
  const next: RepoCommands = { ...trusted };
  for (const g of held) (next as Record<TrustGroup, unknown>)[g] = now[g];
  return next;
}

/** The repository's settings without what `held` holds: those fields then come from this machine or the defaults. */
export function withoutHeld(s: SharedSettings | undefined, held: TrustGroup[]): SharedSettings | undefined {
  if (!s) return s;
  const out = { ...s };
  if (held.includes('app') && s.app) {
    const { stop: _, keep: __, ...app } = s.app;
    if (Object.keys(app).length) out.app = app;
    else delete out.app;
  }
  if (held.includes('site') && s.demo) {
    const { site: _, ...demo } = s.demo;
    if (Object.keys(demo).length) out.demo = demo;
    else delete out.demo;
  }
  return out;
}

/**
 * The repository's `.obeya/settings.json` now holds this machine's values (`after`, taken over
 * for everyone, see `Config.takenOver`): a group of commands that holds only what the owner set
 * here (`mine`) or confirmed before is theirs and needs no confirming, nor does what of the
 * repository a command of theirs runs; a trusted one that runs something else now does. Returns what is trusted then,
 * or null where that changes nothing.
 */
export function trustTakenOver(trusted: RepoCommands | null, after: Pick<SharedRead, 'settings' | 'program'>, mine: RepoSettings | undefined): RepoCommands | null {
  const now = commandsOf(after);
  const own = commandsOf({ settings: { ...(mine?.app ? { app: mine.app } : {}), ...(mine?.demo ? { demo: mine.demo } : {}) } });
  const next: RepoCommands = { ...trusted };
  let changed = false;
  const app = now.app;
  // each of the two is the owner's or trusted; one that went, though trusted, needs confirming: a stop without its keep could stop what it kept
  const theirs = (f: 'stop' | 'keep') => (app?.[f] === undefined ? trusted?.app?.[f] === undefined : app[f] === own.app?.[f] || app[f] === trusted?.app?.[f]);
  // what a command runs of the repository is the owner's own choice with the command; one only trusted counts with what it ran then
  const chosen = (['stop', 'keep'] as const).every((f) => app?.[f] === undefined || app[f] === own.app?.[f]) || same(app?.program, trusted?.app?.program);
  if (app && !same(app, trusted?.app) && theirs('stop') && theirs('keep') && chosen) {
    next.app = app;
    changed = true;
  }
  if (now.site && !same(now.site, trusted?.site) && same(now.site, own.site)) {
    next.site = now.site;
    changed = true;
  }
  return changed ? next : null;
}
