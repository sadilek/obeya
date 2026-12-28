import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountLogin, type Forge, ghCli, githubRepo, landedUrl, makeGhForge, parsePrUrl, routedForge, type PrStatus, useGithubAccount } from './forge';
import { confidence, lastAsked, readable, reviewOf, reviewStale, waitsOf } from './pr-review';
import { onGitHub } from './repo';
import { fakeGh, noContributions, noForge, removeDir } from './testing';

test('landedUrl: the commit, or the comparison over several, on the forge of any remote but a path', () => {
  expect(landedUrl('git@github.com:example-org/app.git', 'b2')).toBe('https://github.com/example-org/app/commit/b2');
  expect(landedUrl('https://github.com/example-org/app.git', 'b2', 'a1')).toBe('https://github.com/example-org/app/compare/a1...b2');
  expect(landedUrl('https://user:token@codeberg.org/example/app', 'b2')).toBe('https://codeberg.org/example/app/commit/b2');
  expect(landedUrl('ssh://git@git.example.dev:2222/team/app.git', 'b2')).toBe('https://git.example.dev/team/app/commit/b2');
  expect(landedUrl('http://localhost:3000/forgejo/team/app.git/', 'b2')).toBe('http://localhost:3000/forgejo/team/app/commit/b2');
  expect(landedUrl('git@gitlab.com:group/sub/app.git', 'b2', 'a1')).toBe('https://gitlab.com/group/sub/app/-/compare/a1...b2');
  expect(landedUrl('/srv/git/app.git', 'b2')).toBeNull();
  expect(landedUrl('file:///srv/git/app.git', 'b2')).toBeNull();
});

test('parsePrUrl: GitHub and GitHub Enterprise, and Forgejo or Gitea on any server', () => {
  const github = (url: string) => /^https?:\/\/(github\.com|github\.example\.com)(\/|$)/i.test(url);
  expect(parsePrUrl('https://github.com/example-org/app/pull/813', github)).toEqual({ forge: 'github', base: 'https://github.com', host: 'github.com', owner: 'example-org', repo: 'app', number: 813, url: 'https://github.com/example-org/app/pull/813' });
  expect(parsePrUrl('https://GitHub.Example.com/team/app/pull/7/', github)).toEqual({ forge: 'github', base: 'https://github.example.com', host: 'github.example.com', owner: 'team', repo: 'app', number: 7, url: 'https://github.example.com/team/app/pull/7' });
  expect(parsePrUrl('https://github.com/a/b/issues/1', github)).toBeNull();
  expect(parsePrUrl('https://github.example.com/a/b/pull/x', github)).toBeNull();
  expect(parsePrUrl('https://codeberg.org/acme/app/pulls/12', github)).toEqual({ forge: 'forgejo', base: 'https://codeberg.org', host: 'codeberg.org', owner: 'acme', repo: 'app', number: 12, url: 'https://codeberg.org/acme/app/pulls/12' });
  expect(parsePrUrl('https://git.example.org/forge/team/app/pulls/3/', github)).toEqual({ forge: 'forgejo', base: 'https://git.example.org/forge', host: 'git.example.org', owner: 'team', repo: 'app', number: 3, url: 'https://git.example.org/forge/team/app/pulls/3' });
  // Forgejo's form on a GitHub host (an Enterprise PR recorded before gh was logged in there): GitHub's PR
  expect(parsePrUrl('https://github.com/a/b/pulls/1', github)?.url).toBe('https://github.com/a/b/pull/1');
  expect(parsePrUrl('https://git.example:bad/a/b/pull/1', github)).toBeNull();
  expect(parsePrUrl('https://github.com/x/a/b/pull/1', github)).toBeNull();
  expect(parsePrUrl('https://codeberg.org/a/b/pulls', github)).toBeNull();
  // GitHub's form on a host that is not GitHub's: a Forgejo PR, at the address the server knows
  expect(parsePrUrl('https://codeberg.org/BuendnisOst/bo-website/pull/62', github)).toEqual({ forge: 'forgejo', base: 'https://codeberg.org', host: 'codeberg.org', owner: 'BuendnisOst', repo: 'bo-website', number: 62, url: 'https://codeberg.org/BuendnisOst/bo-website/pulls/62' });
  expect(parsePrUrl('https://git.example.org/forge/team/app/pull/3', github)?.url).toBe('https://git.example.org/forge/team/app/pulls/3');
  // GitHub Enterprise Cloud, with no login of gh's for it (a token in the environment alone)
  expect(parsePrUrl('https://acme.ghe.com/team/app/pulls/4', (u) => onGitHub(u, () => []))).toMatchObject({ forge: 'github', host: 'acme.ghe.com', url: 'https://acme.ghe.com/team/app/pull/4' });
  // by default, the hosts gh is logged into are GitHub's
  expect(parsePrUrl('https://github.com/a/b/pull/1')?.forge).toBe('github');
  expect(parsePrUrl('https://codeberg.org/a/b/pull/1')?.forge).toBe('forgejo');
});

test('parsePrUrl: the host a PR is told by is the host it goes to', () => {
  const asked: string[] = [];
  const github = (url: string) => (asked.push(url), onGitHub(url, () => []));
  // a fragment, a login or a query in the server's address: the host seen in it is not the one gone to
  expect(parsePrUrl('https://attacker.example#@github.com/a/b/pulls/1', github)).toBeNull();
  expect(parsePrUrl('https://attacker.example?@github.com/a/b/pull/1', github)).toBeNull();
  expect(parsePrUrl('https://attacker.example\\@github.com/a/b/pull/1', github)).toBeNull();
  expect(parsePrUrl('https://me:secret@github.com/a/b/pull/1', github)).toBeNull();
  expect(parsePrUrl('https://git.example.org/x?y/a/b/pulls/1', github)).toBeNull();
  // the forge is asked of the server's host as the URL parser reads it, port and all
  expect(parsePrUrl('https://GIT.example.org:3000/forge/a/b/pulls/1', github)).toMatchObject({ forge: 'forgejo', base: 'https://git.example.org:3000/forge', host: 'git.example.org:3000', url: 'https://git.example.org:3000/forge/a/b/pulls/1' });
  expect(asked).toEqual(['https://git.example.org:3000']);
});

test('gh gets a GitHub PR recorded with Forgejo’s /pulls/ as /pull/, which it takes', async () => {
  const args: string[] = [];
  const forge = makeGhForge((_at, ...a) => (args.push(a.join(' ')), a[1] === 'view' ? JSON.stringify({ body: 'Text' }) : ''));
  await forge.body('/repo', 'https://github.example.com/team/app/pulls/7');
  await forge.setBody('/repo', 'https://github.example.com/team/app/pulls/7/', 'B');
  expect(args[0]).toBe('pr view https://github.example.com/team/app/pull/7 --json body');
  expect(args[1]).toStartWith('pr edit https://github.example.com/team/app/pull/7 --body-file ');
});

test('a pull request goes to the forge its URL is on; one is opened on the forge of origin', async () => {
  const seen: string[] = [];
  const fake = (name: string): Forge => ({
    ...noContributions,
    status: async () => (seen.push(`${name} status`), {}) as never,
    body: async () => (seen.push(`${name} body`), ''),
    setBody: async () => void seen.push(`${name} setBody`),
    merge: async () => void seen.push(`${name} merge`),
    open: async () => (seen.push(`${name} open`), ''),
  });
  const origins: Record<string, string> = { '/gh': 'git@github.com:a/b.git', '/cb': 'https://codeberg.org/a/b.git' };
  const forge = routedForge(fake('github'), fake('forgejo'), async (cwd) => origins[cwd] ?? null, (r) => /github\.(example\.)?com/.test(r));
  await forge.status('/x', 'https://codeberg.org/a/b/pulls/1');
  await forge.status('/x', 'https://codeberg.org/a/b/pull/1');
  await forge.merge('/x', 'https://github.com/a/b/pull/1', 'h');
  await forge.body('/x', 'https://github.example.com/a/b/pull/1');
  await forge.setBody('/x', 'https://codeberg.org/a/b/pulls/1', '');
  await forge.open('/gh', { base: 'main', head: 'x', title: 't', body: '' });
  await forge.open('/cb', { base: 'main', head: 'x', title: 't', body: '' });
  expect(seen).toEqual(['forgejo status', 'forgejo status', 'github merge', 'github body', 'forgejo setBody', 'github open', 'forgejo open']);
});

test('the forge a call goes to gets everything the caller gave, the head a pull request was last seen open with included', async () => {
  const given: { [M in keyof Required<Forge>]: Parameters<Required<Forge>[M]> } = {
    status: ['/gh', 'https://github.com/a/b/pull/1', 'work'],
    body: ['/gh', 'https://github.com/a/b/pull/1'],
    setBody: ['/gh', 'https://github.com/a/b/pull/1', 'text'],
    merge: ['/gh', 'https://github.com/a/b/pull/1', 'work'],
    close: ['/gh', 'https://github.com/a/b/pull/1'],
    open: ['/gh', { base: 'main', head: 'x', title: 't', body: '' }],
    urlOf: ['/gh', 1],
    contribution: ['/gh', 'https://github.com/a/b/pull/1'],
    comment: ['/gh', 'https://github.com/a/b/pull/1', 'text'],
    requestChanges: ['/gh', 'https://github.com/a/b/pull/1', 'text'],
    visibility: ['/gh'],
    branchPr: ['/gh', 'x'],
    mayMerge: ['/gh', 'https://github.com/a/b/pull/1'],
    entries: ['/gh', 'issue'],
    entry: ['/gh', 'issue', 'https://github.com/a/b/issues/1'],
  };
  const got: Record<string, unknown[]> = {};
  const github = Object.fromEntries(Object.keys(given).map((m) => [m, async (...args: unknown[]) => void (got[m] = args)])) as unknown as Forge;
  const forge = routedForge(github, noForge, async () => 'https://github.com/a/b.git', () => true) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  for (const [m, args] of Object.entries(given)) await forge[m]!(...args);
  expect(got).toEqual(given);
});

test('githubRepo: host, owner and name on github.com or an Enterprise server gh is logged into', () => {
  const hosts = () => ['github.com', 'github.example.com'];
  expect(githubRepo('git@github.com:acme/app.git\n', hosts)).toEqual({ host: 'github.com', owner: 'acme', repo: 'app' });
  expect(githubRepo('https://github.com/acme/app', hosts)).toEqual({ host: 'github.com', owner: 'acme', repo: 'app' });
  expect(githubRepo('ssh://git@github.com/acme/app.git', hosts)).toEqual({ host: 'github.com', owner: 'acme', repo: 'app' });
  expect(githubRepo('ssh://git@ssh.github.com:443/acme/app.git', hosts)).toEqual({ host: 'github.com', owner: 'acme', repo: 'app' });
  expect(githubRepo('https://github.example.com/team/app.git', hosts)).toEqual({ host: 'github.example.com', owner: 'team', repo: 'app' });
  expect(githubRepo('git@github.example.com:team/app.git', hosts)).toEqual({ host: 'github.example.com', owner: 'team', repo: 'app' });
  expect(githubRepo('https://github.example.com/team/app.git', () => [])).toBeUndefined();
  expect(githubRepo('/home/me/app', hosts)).toBeUndefined();
  expect(githubRepo('git@gitlab.com:acme/app.git', hosts)).toBeUndefined();
});

test('gh runs on the host and as the account that own the repository: of the pull request, or of the origin a new one goes to', async () => {
  const ats: string[] = [];
  const forge = makeGhForge(
    (at, ...args) => {
      ats.push(`${at.host}/${at.owner}`);
      return args[1] === 'view' ? JSON.stringify({ body: 'Text' }) : 'https://github.com/acme/app/pull/1\n';
    },
    async (cwd) => (cwd === '/repo' ? { host: 'github.com', owner: 'acme' } : cwd === '/work' ? { host: 'github.example.com', owner: 'team' } : undefined),
  );
  await forge.body('/elsewhere', 'https://github.com/someone/private/pull/42');
  await forge.body('/elsewhere', 'https://github.example.com/team/app/pull/42');
  expect(await forge.open('/repo', { base: 'main', head: 'x', title: 'T', body: 'B' })).toBe('https://github.com/acme/app/pull/1');
  await forge.open('/work', { base: 'main', head: 'x', title: 'T', body: 'B' });
  await forge.open('/local', { base: 'main', head: 'x', title: 'T', body: 'B' });
  expect(ats).toEqual(['github.com/someone', 'github.example.com/team', 'github.com/acme', 'github.example.com/team', 'undefined/undefined']);
});

test('gh is sent to the pull request\'s host, with the token of the owner\'s login there in the variable gh reads for that host', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obeya-gh-host-'));
  // as on a machine where gh's login is its own, not the environment's
  const names = ['GH_HOST', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];
  const saved = names.map((n) => [n, process.env[n]] as const);
  for (const n of names) delete process.env[n];
  try {
    const gh = ghCli(fakeGh(dir, {}));
    await gh({ cwd: dir, host: 'github.com', owner: 'acme' }, 'api', 'repos/acme/app');
    await gh({ cwd: dir, host: 'github.example.com', owner: 'team' }, 'api', 'repos/team/app');
    await gh({ cwd: dir, host: 'example.ghe.com', owner: 'team' }, 'api', 'repos/team/app');
    await gh({ cwd: dir }, 'pr', 'create');
    expect(readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n')).toEqual([
      'auth token --hostname github.com --user acme | GH_HOST=',
      'api repos/acme/app | GH_HOST=github.com GH_TOKEN=token:github.com:acme',
      'auth token --hostname github.example.com --user team | GH_HOST=',
      'api repos/team/app | GH_HOST=github.example.com GH_ENTERPRISE_TOKEN=token:github.example.com:team',
      'auth token --hostname example.ghe.com --user team | GH_HOST=',
      'api repos/team/app | GH_HOST=example.ghe.com GH_TOKEN=token:example.ghe.com:team',
      'pr create | GH_HOST=',
    ]);
  } finally {
    for (const [n, v] of saved) if (v !== undefined) process.env[n] = v;
    await removeDir(dir);
  }
});

test('gh works on a repository as the GitHub account set for it, and as the owner\'s login again once the setting ends', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'obeya-gh-account-'));
  const names = ['GH_HOST', 'GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];
  const saved = names.map((n) => [n, process.env[n]] as const);
  for (const n of names) delete process.env[n];
  try {
    const program = fakeGh(dir, {});
    const forge = makeGhForge(ghCli(program));
    const ended = useGithubAccount({ host: 'github.com', owner: 'Acme-Org', repo: 'App' }, 'work-alice');
    await forge.body(dir, 'https://github.com/acme-org/app/pull/7');
    // another repository of the same owner keeps gh as it was
    await forge.body(dir, 'https://github.com/acme-org/other/pull/8');
    ended();
    await forge.body(dir, 'https://github.com/acme-org/app/pull/9');
    const calls = readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');
    expect(calls.filter((c) => c.startsWith('pr view'))).toEqual([
      'pr view https://github.com/acme-org/app/pull/7 --json body | GH_HOST=github.com GH_TOKEN=token:github.com:work-alice',
      'pr view https://github.com/acme-org/other/pull/8 --json body | GH_HOST=github.com GH_TOKEN=token:github.com:acme-org',
      'pr view https://github.com/acme-org/app/pull/9 --json body | GH_HOST=github.com GH_TOKEN=token:github.com:acme-org',
    ]);
    // an agent's environment gets the account's token, on an Enterprise server in the variable gh reads there
    const login = accountLogin('github.com', 'work-alice', program);
    expect(login.env()).toBeUndefined();
    await login.ready();
    expect(login.env()).toEqual({ GH_TOKEN: 'token:github.com:work-alice' });
    expect(login()).toBe('token:github.com:work-alice');
    const enterprise = accountLogin('github.example.com', 'alice', program);
    await enterprise.ready();
    expect(enterprise.env()).toEqual({ GH_ENTERPRISE_TOKEN: 'token:github.example.com:alice' });
  } finally {
    for (const [n, v] of saved) if (v !== undefined) process.env[n] = v;
    await removeDir(dir);
  }
});

test('gh output becomes a PR status', async () => {
  const calls: string[][] = [];
  const forge = makeGhForge((_cwd, ...args) => {
    calls.push(args);
    if (args[0] === 'pr')
      return JSON.stringify({
        state: 'OPEN',
        mergeable: 'CONFLICTING',
        mergeStateStatus: 'DIRTY',
        headRefOid: 'abc',
        author: { login: 'owner' },
        statusCheckRollup: [
          { __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://ci/1' },
          { __typename: 'CheckRun', name: 'test', status: 'IN_PROGRESS', conclusion: '' },
          { __typename: 'CheckRun', name: 'docs', status: 'COMPLETED', conclusion: 'SKIPPED' },
          { __typename: 'StatusContext', context: 'greptile', state: 'SUCCESS', targetUrl: 'https://g/1' },
        ],
        comments: [{ id: 'IC_1', author: { login: 'greptile-apps' }, body: 'Summary', url: 'https://gh/c1', createdAt: '2026-10-02T08:00:00Z' }],
        reviews: [
          { id: 'PRR_1', author: { login: 'lead' }, body: '', state: 'COMMENTED' },
          { id: 'PRR_2', author: { login: 'lead' }, body: 'Please split this.', submittedAt: '2026-10-02T08:05:00Z', state: 'COMMENTED' },
          // a request for changes without words of its own still holds the merge
          { id: 'PRR_3', author: { login: 'lead' }, body: '', submittedAt: '2026-10-02T08:06:00Z', state: 'CHANGES_REQUESTED' },
        ],
      });
    if (args[1] === 'graphql')
      return JSON.stringify({
        data: {
          repository: {
            viewerPermission: 'READ',
            pullRequest: {
              reviewThreads: { nodes: [{ isResolved: true, comments: { nodes: [{ databaseId: 7 }] } }] },
              comments: { nodes: [{ id: 'IC_1', updatedAt: '2026-10-02T08:09:00Z' }] },
              // the last commit merges the base in: the PR's own changes are older
              commits: {
                nodes: [
                  { commit: { committedDate: '2026-10-02T07:58:00Z', parents: { totalCount: 1 } } },
                  { commit: { committedDate: '2026-10-02T08:20:00Z', parents: { totalCount: 2 } } },
                ],
              },
            },
          },
        },
      });
    return JSON.stringify([
      { id: 7, user: { login: 'greptile-apps[bot]' }, body: 'Null check.', path: 'src/a.ts', line: 3, html_url: 'https://gh/i7', created_at: '2026-10-02T08:01:00Z', pull_request_review_id: 90 },
      { id: 8, user: { login: 'owner' }, body: 'Added.', path: 'src/a.ts', line: 3, html_url: 'https://gh/i8', created_at: '2026-10-02T08:03:00Z', pull_request_review_id: 91, in_reply_to_id: 7 },
    ]);
  });
  const s = await forge.status('/repo', 'https://github.com/acme/app/pull/42');
  expect(calls[1]).toEqual(['api', 'repos/acme/app/pulls/42/comments', '--paginate']);
  expect(calls[2]!.slice(0, 8)).toEqual(['api', 'graphql', '-F', 'owner=acme', '-F', 'repo=app', '-F', 'number=42']);
  expect(s).toEqual({
    state: 'OPEN',
    mergeable: 'CONFLICTING',
    mergeState: 'DIRTY',
    head: 'abc',
    changedAt: '2026-10-02T07:58:00Z',
    author: 'owner',
    // an account that may only read the repository cannot merge there
    mayMerge: false,
    checks: [
      { name: 'build', state: 'failure', url: 'https://ci/1' },
      { name: 'test', state: 'pending' },
      { name: 'docs', state: 'success' },
      { name: 'greptile', state: 'success', url: 'https://g/1' },
    ],
    comments: [
      { id: 'cIC_1', author: 'greptile-apps', body: 'Summary', at: '2026-10-02T08:00:00Z', edited: '2026-10-02T08:09:00Z', url: 'https://gh/c1' },
      { id: 'rPRR_2', author: 'lead', body: 'Please split this.', at: '2026-10-02T08:05:00Z' },
      { id: 'rPRR_3', author: 'lead', body: '', at: '2026-10-02T08:06:00Z', verdict: 'changes' },
      { id: 'i7', author: 'greptile-apps', body: 'Null check.', at: '2026-10-02T08:01:00Z', path: 'src/a.ts', line: 3, url: 'https://gh/i7', round: '90', resolved: true },
      { id: 'i8', author: 'owner', body: 'Added.', at: '2026-10-02T08:03:00Z', path: 'src/a.ts', line: 3, url: 'https://gh/i8', round: '91', replyTo: 'i7' },
    ],
  });
});

test('a PR closed unmerged says whether its head is on its base already', async () => {
  const of = (compared: string | Error) => {
    const calls: string[][] = [];
    const forge = makeGhForge((_cwd, ...args) => {
      calls.push(args);
      if (args[0] === 'pr') return JSON.stringify({ state: 'CLOSED', mergeable: 'UNKNOWN', headRefOid: 'abc', baseRefName: 'main', author: { login: 'owner' }, statusCheckRollup: [], comments: [], reviews: [] });
      if (args[1] === 'graphql') return JSON.stringify({ data: {} });
      if (args[1]?.includes('/compare/')) {
        if (compared instanceof Error) throw compared;
        return `${compared}\n`;
      }
      return '[]';
    });
    return { calls, status: () => forge.status('/repo', 'https://github.com/acme/app/pull/42') };
  };
  const behind = of('behind');
  expect((await behind.status()).onBase).toBe(true);
  expect(behind.calls.at(-1)).toEqual(['api', 'repos/acme/app/compare/main...abc', '--jq', '.status']);
  expect((await of('identical').status()).onBase).toBe(true);
  expect((await of('diverged').status()).onBase).toBe(false);
  expect((await of('ahead').status()).onBase).toBe(false);
  // GitHub not answering leaves it untold
  expect((await of(new Error('HTTP 502')).status()).onBase).toBeUndefined();
});

test('a PR closed unmerged is compared by the head it was last seen open with, its base branch encoded in the path', async () => {
  const calls: string[][] = [];
  const forge = makeGhForge((_cwd, ...args) => {
    calls.push(args);
    if (args[0] === 'pr') return JSON.stringify({ state: 'CLOSED', mergeable: 'UNKNOWN', headRefOid: 'reset', baseRefName: 'release/2.0#{a,b}', author: { login: 'owner' }, statusCheckRollup: [], comments: [], reviews: [] });
    if (args[1] === 'graphql') return JSON.stringify({ data: {} });
    if (args[1]?.includes('/compare/')) return 'diverged\n';
    return '[]';
  });
  // its branch reset to the base before the close: the work it was seen with is not there
  expect((await forge.status('/repo', 'https://github.com/acme/app/pull/42', 'work')).onBase).toBe(false);
  expect(calls.at(-1)).toEqual(['api', 'repos/acme/app/compare/release/2.0%23%7Ba%2Cb%7D...work', '--jq', '.status']);
});

test('the review: rounds of threads with their replies, and the conversation between them', () => {
  const c = (id: string, author: string, at: string, more: Partial<PrStatus['comments'][number]> = {}) => ({ id, author, body: `${id} text`, at: `2026-10-02T08:${at}:00Z`, ...more });
  const s: PrStatus = {
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    head: 'h',
    author: 'owner',
    checks: [],
    comments: [
      c('cSUM', 'greptile-apps', '30', { edited: '2026-10-02T08:49:00Z' }),
      c('cDEPLOY', 'deploy-bot', '31'),
      c('cPING', 'owner', '37', { url: 'https://gh/ping' }),
      c('i1', 'greptile-apps', '34', { round: 'A', path: 'docs/a.md', resolved: true }),
      c('i2', 'greptile-apps', '34', { round: 'A', path: 'docs/a.md', line: 5, resolved: false }),
      c('i3', 'owner', '36', { round: 'B', replyTo: 'i1' }),
      c('i4', 'greptile-apps', '38', { round: 'C', replyTo: 'i1' }),
      c('i5', 'greptile-apps', '39', { round: 'D', resolved: true }),
    ],
  };
  const r = reviewOf(s, ['deploy-bot']);
  expect(r.map((e) => ('threads' in e ? `round:${e.threads.length}` : e.body))).toEqual(['round:2', 'cPING text', 'round:1', 'cSUM text']);
  expect(r[3]).toMatchObject({ at: '2026-10-02T08:49:00Z', edited: true });
  const first = r[0] as Extract<(typeof r)[number], { threads: unknown[] }>;
  expect(first).toMatchObject({ author: 'greptile-apps', at: '2026-10-02T08:34:00Z' });
  expect(first.threads[0]).toMatchObject({ body: 'i1 text', path: 'docs/a.md', resolved: true });
  expect(first.threads[0]!.replies).toEqual([
    { author: 'owner', mine: true, body: 'i3 text', at: '2026-10-02T08:36:00Z' },
    { author: 'greptile-apps', body: 'i4 text', at: '2026-10-02T08:38:00Z' },
  ]);
  expect(first.threads[1]).toMatchObject({ line: 5, resolved: false, replies: [] });
  expect(r[1]).toEqual({ author: 'owner', mine: true, body: 'cPING text', at: '2026-10-02T08:37:00Z', url: 'https://gh/ping' });
});

test('a review bot’s HTML becomes text: badges by name, folded and code parts gone', () => {
  // as Greptile writes them on a real PR
  expect(
    readable(
      '<a href="#"><img alt="P1" src="https://x/p1.svg" align="top"></a> **Sessions remain on both servers** Step 5 adds\\-on.\n\n<details><summary>Prompt To Fix With AI</summary>\n\nfix it\n</details>',
    ),
  ).toBe('P1 **Sessions remain on both servers** Step 5 adds-on.');
  expect(
    readable(
      '<!-- greptile_summary -->\n\n<h2><a href="r"><picture><img alt="Retrigger" src="r.svg"></picture></a>Confidence Score: 5/5</h2>\n\nSafe&nbsp;to merge\\.\n\n<h3>Diagram</h3>\n\n```mermaid\nflowchart LR\n```\n\n<sub>Reviews (4)</sub>',
    ),
  ).toBe('**Confidence Score: 5/5**\n\nSafe to merge.\n\nReviews (4)');
  expect(readable('x'.repeat(4000))).toHaveLength(3002);
});

test('ready to merge: GitHub clean, checks green, threads resolved, the last re-review request answered', () => {
  // a real PR on 2026-10-02: Greptile answered the third re-review request by rewriting its
  // summary to 5/5, with no new comment
  const at = (m: string) => `2026-10-02T08:${m}:00Z`;
  const s: PrStatus = {
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeState: 'CLEAN',
    head: 'e238bbc',
    author: 'owner',
    checks: [{ name: 'CI', state: 'success' }, { name: 'Greptile Review', state: 'success' }],
    comments: [
      { id: 'cDEPLOY', author: 'cloudflare', body: 'Deployed', at: at('31'), edited: at('46') },
      { id: 'cSUM', author: 'greptile-apps', body: 'Confidence Score: 5/5', at: at('34'), edited: at('49') },
      { id: 'cPING1', author: 'owner', body: '@greptile re-review', at: at('37') },
      { id: 'cPING3', author: 'owner', body: '@greptile re-review', at: at('46') },
      { id: 'i1', author: 'greptile-apps', body: 'Sessions on both servers', at: at('43'), round: 'A', resolved: true },
      { id: 'i2', author: 'owner', body: 'Split the steps.', at: at('46'), round: 'B', replyTo: 'i1' },
    ],
  };
  expect(waitsOf(s, ['cloudflare'])).toEqual([]);
  const without = (f: (s: PrStatus) => void) => {
    const c = structuredClone(s);
    f(c);
    return waitsOf(c, ['cloudflare']);
  };
  // the re-review not answered yet: only the deploy bot has written since
  expect(without((c) => delete c.comments[1]!.edited)).toEqual(['answer']);
  expect(without((c) => (c.comments[4]!.resolved = false))).toEqual(['threads']);
  expect(without((c) => (c.checks[1]!.state = 'pending'))).toEqual(['checks']);
  expect(without((c) => (c.mergeState = 'BLOCKED'))).toEqual(['protection']);
  expect(without((c) => (c.mergeable = 'UNKNOWN'))).toEqual(['forge']);
  // no reviewer asked for anything
  expect(without((c) => (c.comments = []))).toEqual([]);
  // the PR's changes are older than the reviewer's last word; a change after it is not reviewed yet
  expect(without((c) => (c.changedAt = at('45')))).toEqual([]);
  expect(without((c) => (c.changedAt = at('50')))).toEqual(['review']);
});

test('a push since the review is not ready to merge until the reviewer has seen it', () => {
  // a PR on 2026-10-02: Greptile rated the first commit 3/5; the worker pushed a fix,
  // replied in the threads and resolved them, but asked for no new review, and the PR was merged
  const s: PrStatus = {
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeState: 'CLEAN',
    head: 'ae384ff',
    changedAt: '2026-10-02T12:49:20Z',
    author: 'owner',
    checks: [{ name: 'CI', state: 'success' }],
    comments: [
      { id: 'cDEPLOY', author: 'cloudflare', body: 'Deployed', at: '2026-10-02T12:40:45Z', edited: '2026-10-02T12:53:00Z' },
      { id: 'cSUM', author: 'greptile-apps', body: 'Confidence Score: 3/5', at: '2026-10-02T12:44:56Z' },
      { id: 'i1', author: 'greptile-apps', body: 'Session tokens can remain active', at: '2026-10-02T12:45:00Z', round: 'A', resolved: true },
      { id: 'i2', author: 'owner', body: 'Fixed in ae384ff.', at: '2026-10-02T12:52:13Z', round: 'B', replyTo: 'i1' },
    ],
  };
  expect(reviewStale(s, ['cloudflare'])).toBe(true);
  expect(waitsOf(s, ['cloudflare'])).toEqual(['review']);
  // asked, not answered yet
  s.comments.push({ id: 'cPING', author: 'owner', body: '@greptile re-review', at: '2026-10-02T12:53:00Z' });
  expect(lastAsked(s)).toBe('2026-10-02T12:53:00Z');
  expect(waitsOf(s, ['cloudflare'])).toEqual(['review']);
  // the reviewer rewrites its summary
  s.comments[1]!.edited = '2026-10-02T12:57:00Z';
  expect(reviewStale(s, ['cloudflare'])).toBe(false);
  expect(waitsOf(s, ['cloudflare'])).toEqual([]);
  // a PR no reviewer wrote on waits for nobody
  expect(reviewStale({ ...s, comments: [s.comments[0]!] }, ['cloudflare'])).toBe(false);
});

test('only a comment of the author that mentions an account asks for another look', () => {
  const s: PrStatus = { state: 'OPEN', mergeable: 'MERGEABLE', mergeState: 'CLEAN', head: 'h', author: 'owner', checks: [], comments: [] };
  const ask = (body: string) => lastAsked({ ...s, comments: [{ id: 'c1', author: 'owner', body, at: '2026-11-02T12:43:00Z' }] });
  expect(ask('@greptileai review')).toBe('2026-11-02T12:43:00Z');
  expect(ask('Could you look again, @coderabbitai?')).toBe('2026-11-02T12:43:00Z');
  // a thank-you to a summary without findings (2026-11-02), an address, code and a quote mention nobody
  expect(ask('Thanks for the review, nothing to change.')).toBe('');
  expect(ask('Reported to ops@example.com')).toBe('');
  expect(ask('See `@types/node` and\n```\n@decorator\n```')).toBe('');
  expect(ask('> @greptile said this\n\nAgreed.')).toBe('');
  expect(ask('  > @greptile review\n\nAgreed.')).toBe('');
  expect(ask('~~~\n@greptile review\n~~~\nDone.')).toBe('');
  expect(ask('Output:\n\n    @greptile review\n\nDone.')).toBe('');
  expect(ask('```\ncode\n```\n@greptileai review')).toBe('2026-11-02T12:43:00Z');
  // a reply in a thread on the code is no request either
  expect(lastAsked({ ...s, comments: [{ id: 'i1', author: 'owner', body: '@greptile fixed', at: '2026-11-02T12:43:00Z', replyTo: 'i0' }] })).toBe('');
});

test('a plain reply to a reviewer who asked for changes waits for the reviewer, whom nobody mentioned', () => {
  // a human reviewer's request in a plain comment, naming nobody, as on the owner's PRs so far
  const s: PrStatus = {
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeState: 'CLEAN',
    head: 'h',
    changedAt: '2026-11-02T12:00:00Z',
    author: 'owner',
    checks: [{ name: 'CI', state: 'success' }],
    comments: [
      { id: 'cSUM', author: 'greptile-apps', body: 'Confidence Score: 5/5', at: '2026-11-02T12:10:00Z' },
      { id: 'cLEAD', author: 'lead', body: 'Please rename the export to invoices.csv.', at: '2026-11-02T12:20:00Z' },
      // the worker keeps the name, without a push and without mentioning anybody
      { id: 'cWHY', author: 'owner', body: 'Kept the name: the importer expects export.csv.', at: '2026-11-02T12:30:00Z' },
    ],
  };
  expect(lastAsked(s)).toBe('2026-11-02T12:30:00Z');
  expect(waitsOf(s)).toEqual(['answer']);
  // the reviewer answers: through
  s.comments.push({ id: 'cOK', author: 'lead', body: 'Fine, thanks.', at: '2026-11-02T12:40:00Z' });
  expect(waitsOf(s)).toEqual([]);
  // a thank-you after a verdict below 4/5 asks for an answer too
  const low: PrStatus = { ...s, comments: [{ id: 'cSUM', author: 'greptile-apps', body: 'Confidence Score: 3/5', at: '2026-11-02T12:10:00Z' }, { id: 'cTHX', author: 'owner', body: 'Thanks!', at: '2026-11-02T12:11:00Z' }] };
  expect(waitsOf(low)).toEqual(['answer']);
  // one after an approval does not
  const approved: PrStatus = { ...s, comments: [{ id: 'r1', author: 'lead', body: '', at: '2026-11-02T12:10:00Z', verdict: 'approved' }, { id: 'cTHX', author: 'owner', body: 'Thanks!', at: '2026-11-02T12:11:00Z' }] };
  expect(waitsOf(approved)).toEqual([]);
});

test('a request waits for the reviewer who made it, whatever other reviewers write', () => {
  const base: PrStatus = { state: 'OPEN', mergeable: 'MERGEABLE', mergeState: 'CLEAN', head: 'h', author: 'owner', checks: [], comments: [] };
  const at = (m: number) => `2026-11-02T12:${String(m).padStart(2, '0')}:00Z`;
  // the lead asks for a rename, a bot then gives 5/5, the worker explains why it kept the name
  const s: PrStatus = {
    ...base,
    comments: [
      { id: 'cLEAD', author: 'lead', body: 'Please rename the export.', at: at(10) },
      { id: 'cSUM', author: 'greptile-apps', body: 'Confidence Score: 5/5', at: at(15) },
      { id: 'cWHY', author: 'owner', body: 'Kept the name: the importer expects it.', at: at(20) },
    ],
  };
  expect(waitsOf(s)).toEqual(['answer']);
  // the bot rewriting its summary is no answer of the lead's
  s.comments[1]!.edited = at(25);
  expect(waitsOf(s)).toEqual(['answer']);
  s.comments.push({ id: 'cOK', author: 'lead', body: 'Fine.', at: at(30) });
  expect(waitsOf(s)).toEqual([]);
  // a reviewer's word in a resolved thread after a 5/5 does not turn a thank-you into a request
  const thread: PrStatus = {
    ...base,
    comments: [
      { id: 'cSUM', author: 'greptile-apps', body: 'Confidence Score: 5/5', at: at(10) },
      { id: 'i1', author: 'greptile-apps', body: 'P2: null check', at: at(10), round: 'A', resolved: true },
      { id: 'i2', author: 'greptile-apps', body: 'Verified, this is fixed.', at: at(15), replyTo: 'i1' },
      { id: 'cTHX', author: 'owner', body: 'Thanks.', at: at(20) },
    ],
  };
  expect(waitsOf(thread)).toEqual([]);
});

test('a standing request for changes holds the merge until the reviewer approves or it is dismissed', () => {
  const s: PrStatus = {
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeState: 'CLEAN',
    head: 'h',
    changedAt: '2026-11-02T12:00:00Z',
    author: 'owner',
    checks: [],
    comments: [{ id: 'r1', author: 'lead', body: 'Split this.', at: '2026-11-02T12:10:00Z', verdict: 'changes' }],
  };
  expect(waitsOf(s)).toEqual(['changes']);
  // a later comment of the reviewer's leaves the request standing, as on GitHub
  s.comments.push({ id: 'r2', author: 'lead', body: 'One more thing.', at: '2026-11-02T12:20:00Z' });
  expect(waitsOf(s)).toEqual(['changes']);
  s.comments.push({ id: 'r3', author: 'lead', body: '', at: '2026-11-02T12:30:00Z', verdict: 'approved' });
  expect(waitsOf(s)).toEqual([]);
  s.comments[0]!.verdict = 'dismissed';
  s.comments.pop();
  expect(waitsOf(s)).toEqual([]);
});

test('what a pull request waits for, in the order it is in the way', () => {
  const s: PrStatus = {
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeState: 'CLEAN',
    head: 'h',
    changedAt: '2026-11-02T12:40:00Z',
    author: 'owner',
    checks: [{ name: 'CI', state: 'success' }],
    comments: [{ id: 'cSUM', author: 'greptile-apps', body: 'Confidence Score: 5/5', at: '2026-11-02T12:42:00Z' }],
  };
  const waits = (f: (c: PrStatus) => void) => {
    const c = structuredClone(s);
    f(c);
    return waitsOf(c);
  };
  expect(waitsOf(s)).toEqual([]);
  expect(waits((c) => (c.mergeable = 'CONFLICTING'))).toEqual(['conflict']);
  expect(waits((c) => (c.mergeState = 'BEHIND'))).toEqual(['behind']);
  expect(waits((c) => (c.mergeState = 'DRAFT'))).toEqual(['draft']);
  expect(waits((c) => (c.mergeState = 'BLOCKED'))).toEqual(['protection']);
  expect(waits((c) => (c.mergeable = 'UNKNOWN'))).toEqual(['forge']);
  // GitHub's UNSTABLE is a check not passed, which the checks name
  expect(waits((c) => ((c.mergeState = 'UNSTABLE'), (c.checks[0]!.state = 'failure')))).toEqual(['checksFailed']);
  expect(waits((c) => (c.mergeState = 'UNSTABLE'))).toEqual(['forge']);
  expect(waits((c) => (c.checks[0]!.state = 'pending'))).toEqual(['checks']);
  expect(waits((c) => c.comments.push({ id: 'i1', author: 'greptile-apps', body: 'P1', at: '2026-11-02T12:42:00Z', round: 'A', resolved: false }))).toEqual(['threads']);
  expect(waits((c) => (c.changedAt = '2026-11-02T12:45:00Z'))).toEqual(['review']);
  expect(waits((c) => c.comments.push({ id: 'cPING', author: 'owner', body: '@greptileai review', at: '2026-11-02T12:45:00Z' }))).toEqual(['answer']);
  // a PR merged or closed waits for nothing
  expect(waits((c) => ((c.state = 'MERGED'), (c.mergeable = 'UNKNOWN')))).toEqual([]);
  expect(waits((c) => (c.state = 'CLOSED'))).toEqual([]);
});

test('the confidence a reviewer gave last', () => {
  const s: PrStatus = { state: 'OPEN', mergeable: 'MERGEABLE', head: 'h', author: 'owner', checks: [], comments: [] };
  expect(confidence(s)).toBeUndefined();
  // Greptile's summary as it writes it, rewritten each round
  s.comments.push({
    id: 'cSUM',
    author: 'greptile-apps',
    body: '<h2><a href="r"><picture><img alt="Retrigger" src="r.svg"></picture></a>Confidence Score: 3/5</h2>\n\n<!-- greptile_confidence_score:3 -->',
    at: '2026-10-02T12:44:56Z',
  });
  s.comments.push({ id: 'cME', author: 'owner', body: 'Confidence Score: 5/5', at: '2026-10-02T12:50:00Z' });
  expect(confidence(s)).toEqual({ score: 3, of: 5, by: 'greptile-apps' });
  s.comments[0]!.body = 'Confidence Score: 4/5';
  s.comments[0]!.edited = '2026-10-02T12:57:00Z';
  expect(confidence(s)).toEqual({ score: 4, of: 5, by: 'greptile-apps' });
});

test('the description is read with gh pr view and replaced through a file', async () => {
  const calls: string[][] = [];
  let written = '';
  const forge = makeGhForge((_cwd, ...args) => {
    calls.push(args);
    if (args[1] === 'edit') written = readFileSync(args.at(-1)!, 'utf8');
    return args[1] === 'view' ? JSON.stringify({ body: 'Text' }) : '';
  });
  const url = 'https://github.com/acme/app/pull/42';
  expect(await forge.body('/repo', url)).toBe('Text');
  expect(calls[0]).toEqual(['pr', 'view', url, '--json', 'body']);
  await forge.setBody('/repo', url, 'Text\n\nDemo-Video: https://d/a/');
  expect(calls[1]!.slice(0, 4)).toEqual(['pr', 'edit', url, '--body-file']);
  expect(written).toBe('Text\n\nDemo-Video: https://d/a/');
});

test('a merge uses the method the repository allows, and only the commit that was found ready; it returns the merge commit', async () => {
  const calls: string[][] = [];
  let allows = { squash: true, merge: false, rebase: false };
  const forge = makeGhForge((_cwd, ...args) => {
    calls.push(args);
    return args[0] === 'api' ? JSON.stringify(allows) : args[1] === 'view' ? 'f00d\n' : '';
  });
  const url = 'https://github.com/acme/app/pull/42';
  expect(await forge.merge('/repo', url, 'abc')).toBe('f00d');
  expect(calls[0]!.slice(0, 2)).toEqual(['api', 'repos/acme/app']);
  expect(calls[1]).toEqual(['pr', 'merge', url, '--squash', '--match-head-commit', 'abc']);
  expect(calls[2]).toEqual(['pr', 'view', url, '--json', 'mergeCommit', '--jq', '.mergeCommit.oid']);
  allows = { squash: false, merge: true, rebase: true };
  await forge.merge('/repo', url, 'abc');
  expect(calls[4]).toEqual(['pr', 'merge', url, '--merge', '--match-head-commit', 'abc']);
});

test('GitHub’s open entries: issues and pull requests with who opened them, and one read whole', async () => {
  const calls: string[][] = [];
  const node = (n: number, author: object | null, more = {}) => ({ url: `https://github.com/acme/shop/issues/${n}`, number: n, title: `T${n}`, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z', author, ...more });
  const nodes = [node(3, { login: 'octocat', __typename: 'User' }, { isDraft: true }), node(2, { login: 'dependabot', __typename: 'Bot' }), node(1, null)];
  const forge = makeGhForge(
    (_at, ...a) => {
      calls.push(a);
      if (a[1] === 'graphql') return JSON.stringify({ data: { viewer: { login: 'me' }, repository: { [a.at(-1)!.includes('pullRequests(') ? 'pullRequests' : 'issues']: { pageInfo: { hasNextPage: true }, nodes } } } });
      if (a[1]!.endsWith('/9')) throw new Error('gh api: gh: Not Found (HTTP 404)');
      // an issue moved to another repository answers from there
      const repo = a[1]!.endsWith('/8') ? 'acme/other' : 'acme/shop';
      return JSON.stringify({ html_url: `https://github.com/${repo}/issues/${a[1]!.split('/').at(-1)}`, number: 3, title: 'T3', body: null, state: 'open', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z', user: { login: 'octocat', type: 'User' } });
    },
    async () => ({ host: 'github.com', owner: 'acme', repo: 'shop' }),
  );
  const list = await forge.entries!('/repo', 'pr');
  expect(list).toMatchObject({ viewer: 'me', more: true });
  expect(list.entries.map((e) => [e.number, e.author, !!e.bot, !!e.draft])).toEqual([[3, 'octocat', false, true], [2, 'dependabot', true, false], [1, 'ghost', false, false]]);
  expect(calls[0]!.at(-1)).toContain('orderBy: {field: CREATED_AT, direction: DESC}');
  expect((await forge.entries!('/repo', 'issue')).entries).toHaveLength(3);
  expect(await forge.entry!('/repo', 'issue', 'https://github.com/acme/shop/issues/3')).toMatchObject({ open: true, body: '', author: 'octocat' });
  expect(await forge.entry!('/repo', 'issue', 'https://github.com/acme/shop/issues/8')).toBeNull();
  expect(await forge.entry!('/repo', 'issue', 'https://github.com/acme/shop/issues/9')).toBeNull();
});
