// A forge kept in a JSON file, for a scratch Obeya (scripts/scratch-obeya.ts) whose demo needs pull
// requests without a real forge: the file holds them as a forge would answer for them, Obeya's
// comments, reviews and merges go into it, and whoever stages the demo edits it to play the people on
// the forge (a contributor answering, pushing). A merge squashes the PR's head onto the default
// branch of the repository the file names, as the forge would on its side; a PR that conflicts with
// that branch is not mergeable, unless the file says otherwise.

import { readFileSync, writeFileSync } from 'node:fs';
import { botName, type ContributionInfo, type Forge, type ForgeEntry, type PrStatus } from './forge';
import { gitAsync } from './git';

/** One pull request in the file. */
export interface FilePr {
  url: string;
  number: number;
  title: string;
  author: string;
  state?: PrStatus['state'];
  /** Its head commit; in the repository as `refs/pull/<number>/head` too. */
  head: string;
  canModify?: boolean;
  headRepo?: string;
  headRef?: string;
  checks?: PrStatus['checks'];
  comments?: PrStatus['comments'];
  /** Unset: as `git merge-tree` finds the head against the default branch. */
  mergeable?: PrStatus['mergeable'];
  mergeCommit?: string;
  body?: string;
  /** `owner/name` of the repository it is in, where that is another than the file's (a fork's pull request to the original): its maintainers merge it. */
  base?: string;
  draft?: boolean;
  /** When it was opened and last changed; unset: long ago. */
  at?: string;
  updated?: string;
}

/** One issue in the file. */
export interface FileIssue {
  url: string;
  number: number;
  title: string;
  author: string;
  state?: 'OPEN' | 'CLOSED';
  at?: string;
  updated?: string;
  body?: string;
}

/** The file: the repository its PRs are of, the account Obeya acts as, the PRs. */
export interface ForgeFile {
  repo: string;
  viewer: string;
  prs: FilePr[];
  issues?: FileIssue[];
  /** Set, the forge's list of entries fails with it, as one out of reach does. */
  down?: string;
}

/** An entry without a time in the file: older than every other. */
const LONG_AGO = '2020-01-01T00:00:00.000Z';

const listed = (e: FilePr | FileIssue): ForgeEntry & { body: string } => ({
  url: e.url,
  number: e.number,
  title: e.title,
  author: e.author,
  at: e.at ?? LONG_AGO,
  updated: e.updated ?? e.at ?? LONG_AGO,
  ...(botName(e.author) ? { bot: true as const } : {}),
  ...('draft' in e && e.draft ? { draft: true as const } : {}),
  body: e.body ?? '',
});
const isOpen = (e: FilePr | FileIssue) => (e.state ?? 'OPEN') === 'OPEN';

export function fileForge(path: string): Forge {
  const read = () => JSON.parse(readFileSync(path, 'utf8')) as ForgeFile;
  const write = (f: ForgeFile) => writeFileSync(path, `${JSON.stringify(f, null, 2)}\n`);
  const pr = (f: ForgeFile, url: string) => f.prs.find((p) => p.url === url) ?? (() => { throw new Error(`no pull request ${url}`); })();
  const say = (url: string, kind: string, body: string) => {
    const f = read();
    const p = pr(f, url);
    const id = `c${Date.now()}${(p.comments ?? []).length}`;
    p.comments = [...(p.comments ?? []), { id, author: f.viewer, body: kind ? `${kind}\n\n${body}` : body, at: new Date().toISOString(), url: `${url}#${id}` }];
    write(f);
    return `${url}#${id}`;
  };
  // a push onto the PR's branch in the forge's repository moves its head (and `refs/pull/<n>/head`), as on the forge
  const headOf = async (f: ForgeFile, p: FilePr) => {
    const pushed = p.headRef && (await gitAsync(f.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${p.headRef}`).catch(() => ''));
    if (!pushed) return p.head;
    await gitAsync(f.repo, 'update-ref', `refs/pull/${p.number}/head`, pushed).catch(() => {});
    return pushed;
  };
  // whether the head merges into the branch checked out in the forge's repository without a conflict
  const conflicts = (f: ForgeFile, head: string) =>
    gitAsync(f.repo, 'merge-tree', '--write-tree', '--quiet', 'HEAD', head).then(
      () => false,
      () => true,
    );
  const mergeableOf = async (f: ForgeFile, p: FilePr, head: string): Promise<PrStatus['mergeable']> => p.mergeable ?? ((await conflicts(f, head)) ? 'CONFLICTING' : 'MERGEABLE');
  return {
    async status(_cwd, url, known) {
      const f = read();
      const p = pr(f, url);
      const head = await headOf(f, p);
      // closed unmerged: whether its head (as last seen open, where known) is on the branch checked out in the forge's repository
      const onBase = p.state === 'CLOSED' ? await gitAsync(f.repo, 'merge-base', '--is-ancestor', known ?? head, 'HEAD').then(() => true, () => false) : undefined;
      return {
        ...(onBase === undefined ? {} : { onBase }),
        state: p.state ?? 'OPEN',
        ...(await mergeableOf(f, p, head).then((m) => ({ mergeable: m, mergeState: m === 'CONFLICTING' ? 'DIRTY' : 'CLEAN' }))),
        head,
        checks: p.checks ?? [],
        comments: p.comments ?? [],
        author: p.author,
        viewer: f.viewer,
        mayMerge: !p.base,
        ...(p.mergeCommit ? { mergeCommit: p.mergeCommit } : {}),
      };
    },
    async body(_cwd, url) {
      return pr(read(), url).body ?? '';
    },
    async setBody(_cwd, url, body) {
      const f = read();
      pr(f, url).body = body;
      write(f);
    },
    async close(_cwd, url) {
      const f = read();
      pr(f, url).state = 'CLOSED';
      write(f);
    },
    // a pull request from a branch pushed to the forge's repository, at the next number, with a URL like the others'
    async open(_cwd, o) {
      const f = read();
      const head = await gitAsync(f.repo, 'rev-parse', '--verify', `refs/heads/${o.head}`);
      const number = Math.max(0, ...f.prs.map((p) => p.number)) + 1;
      const url = f.prs[0] ? f.prs[0].url.replace(/\d+$/, String(number)) : `https://github.com/acme/repo/pull/${number}`;
      await gitAsync(f.repo, 'update-ref', `refs/pull/${number}/head`, head);
      f.prs.push({ url, number, title: o.title, author: f.viewer, head, headRef: o.head, checks: [], comments: [], body: o.body });
      write(f);
      return url;
    },
    // the owner's open pull request from a branch of the file's repository, in it or against the original
    async branchPr(_cwd, branch) {
      const f = read();
      const p = f.prs.find((x) => x.headRef === branch && x.author === f.viewer && (x.state ?? 'OPEN') === 'OPEN');
      return p ? { url: p.url, number: p.number, ...(p.base ? { repo: p.base, maintainers: true as const } : {}) } : null;
    },
    // one in another repository than the file's is its maintainers' to merge
    async mayMerge(_cwd, url) {
      const p = read().prs.find((x) => x.url === url);
      return p ? !p.base : null;
    },
    async entries(_cwd, kind) {
      const f = read();
      if (f.down) throw new Error(f.down);
      const open = (kind === 'issue' ? (f.issues ?? []) : f.prs.filter((p) => !p.base)).filter(isOpen).map(listed);
      return { viewer: f.viewer, entries: open.sort((a, b) => b.at.localeCompare(a.at)) };
    },
    async entry(_cwd, kind, url) {
      const f = read();
      const e = (kind === 'issue' ? (f.issues ?? []) : f.prs).find((x) => x.url === url);
      return e ? { ...listed(e), open: isOpen(e) } : null;
    },
    async urlOf(_cwd, n) {
      const p = read().prs.find((x) => x.number === n);
      if (!p) throw new Error(`no pull request #${n}`);
      return p.url;
    },
    async contribution(_cwd, url): Promise<ContributionInfo> {
      const f = read();
      const p = pr(f, url);
      return {
        title: p.title,
        author: p.author,
        state: p.state ?? 'OPEN',
        head: await headOf(f, p),
        canModify: !!p.canModify,
        ...(p.headRepo ? { headRepo: p.headRepo } : {}),
        ...(p.headRef ? { headRef: p.headRef } : {}),
      };
    },
    async comment(_cwd, url, body) {
      return say(url, '', body);
    },
    async requestChanges(_cwd, url, body) {
      return say(url, '**Changes requested**', body);
    },
    async merge(_cwd, url, head) {
      const f = read();
      const p = pr(f, url);
      if ((await headOf(f, p)) !== head) throw new Error('Head branch was modified. Review and try the merge again.');
      if (p.base) throw new Error(`${f.viewer} does not have the correct permissions to execute \`MergePullRequest\``);
      if ((p.state ?? 'OPEN') !== 'OPEN') throw new Error('Pull request is not open');
      if ((await mergeableOf(f, p, head)) === 'CONFLICTING') throw new Error(`Pull request #${p.number} is not mergeable: the merge commit cannot be cleanly created.`);
      await gitAsync(f.repo, 'merge', '--squash', '--quiet', head);
      await gitAsync(f.repo, '-c', `user.name=${p.author}`, '-c', `user.email=${p.author}@users.noreply`, 'commit', '--quiet', '-m', `${p.title} (#${p.number})`);
      const commit = await gitAsync(f.repo, 'rev-parse', 'HEAD');
      const now = read();
      Object.assign(pr(now, url), { state: 'MERGED', mergeCommit: commit });
      write(now);
      return commit;
    },
  };
}
