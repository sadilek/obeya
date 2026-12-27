// What a release is decided from (the release skill, `.claude/skills/release/SKILL.md`, and
// docs/release.md): what a run of `git` and `gh` shows, in one place, with what stands in the way.
//
//   bun scripts/release-status.ts
//       the last version tag and the commits since then that change what runs, the version to
//       propose, how far GitHub's main is behind, whether `site-media` is still a pre-release and not
//       the latest release, when the site's video went up next to the last commit to the UI,
//       whether Obeya's copy of the speech models holds every file it pins (scripts/model-copy.ts), and
//       whether the keys the build workflow signs with are there, and only where signing jobs read them.
//   bun scripts/release-status.ts draft <tag>
//       what the build workflow's draft release for <tag> holds: every installer, update and
//       signature (of updates and of the Windows and Linux packages), SHA256SUMS, and a latest.json of the tag's version that names every platform;
//       and once more the copy of the models, as another one may have landed meanwhile.
//
// It reads `main` and asks GitHub about the checkout's origin as the account that owns it (with
// the token of its gh login, without switching the account gh has active), through
// scripts/gh.ts. It changes nothing,
// and exits with 1 when something stands in the way.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { git } from './common';
import { CHECKOUT, ghEnv } from './gh';
import { copyProblems, readCopy } from './model-copy';
import { RUNS, type Latest } from './release';
import { toSign } from './sign-packages';
import { TARGETS } from './targets';

const MAIN = 'main';
/** What the build workflow signs with (docs/release.md); APPLE_NOTARY_ISSUER only with a team key. */
export const SECRETS = ['APPLE_CERTIFICATE', 'APPLE_CERTIFICATE_PASSWORD', 'APPLE_NOTARY_KEY', 'APPLE_NOTARY_KEY_ID', 'TAURI_SIGNING_PRIVATE_KEY'];
/** The others it signs with where they are set. */
const OPTIONAL = ['APPLE_NOTARY_ISSUER', 'TAURI_SIGNING_PRIVATE_KEY_PASSWORD'];
/** The GitHub environment that holds them, and what alone may use it. */
export const SIGNING = 'signing';
const MAY_SIGN = ['tag v*'];
/** A tag ruleset that keeps every tag v* from all but the admins: no tag left out, and the bypass
 * list readable (GitHub omits it for whoever may not edit the ruleset) and naming the admins alone. */
const GUARDS = [
  '.target == "tag" and .enforcement == "active"',
  '(.conditions.ref_name.include | index("refs/tags/v*") != null) and (.conditions.ref_name.exclude | length == 0)',
  '([.rules[].type] | contains(["creation", "update", "deletion"]))',
  '.bypass_actors == [{"actor_id": 5, "actor_type": "RepositoryRole", "bypass_mode": "always"}]',
].join(' and ');
const UI = 'src/ui';

/** A gh call: its output, or null when it failed. */
export type Gh = (args: string[]) => string | null;

type Commit = { hash: string; date: string; subject: string };

export type Status = {
  /** package.json's version in the checkout. */
  version: string;
  /** The last version tag on main and its date. */
  tag?: { name: string; date: string };
  /** The commits since the tag that change what runs, newest first, and how many there are in all. */
  changes: Commit[];
  commits: number;
  /** The version to propose: package.json's when it is past the tag, else the next minor one. */
  propose: string;
  /** Whether `v<propose>` is a tag already, here or on GitHub. */
  tagTaken: boolean;
  /** GitHub's main against ours: commits it lacks, commits only it has (both null: it has some never fetched here). */
  github: { behind: number | null; ahead: number | null } | null;
  /** The latest release, `site-media`, and drafts left over. */
  latest: string | null;
  siteMedia: { prerelease: boolean; latest: boolean; video?: string } | null;
  drafts: string[];
  /** The last commit to the UI, and how many came after the video went up. */
  ui?: Commit;
  uiSinceVideo: number;
  /** Secrets signing needs that the environment does not have (null: they could not be read). */
  missing: string[] | null;
  /** What stands in the way. */
  problems: string[];
};

const commits = (out: string | null): Commit[] =>
  (out ?? '').split('\n').filter(Boolean).map((l) => {
    const [hash, date, ...subject] = l.split('\t');
    return { hash: hash!, date: date!, subject: subject.join('\t') };
  });

/** The next minor version: 0.1.0 → 0.2.0 (while the version is 0.x a minor bump is a release). */
export function nextVersion(v: string): string {
  const [major, minor] = v.replace(/^v/, '').split('.').map(Number);
  return `${major}.${(minor ?? 0) + 1}.0`;
}

const newer = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.replace(/^v/, '').split('.').map(Number));
  for (let i = 0; i < 3; i++) if ((x![i] ?? 0) !== (y![i] ?? 0)) return (x![i] ?? 0) > (y![i] ?? 0);
  return false;
};

type GhRelease = { tag_name: string; draft: boolean; prerelease: boolean; body?: string; assets: { name: string; updated_at: string }[] };

function releases(gh: Gh): GhRelease[] | null {
  const out = gh(['api', 'repos/{owner}/{repo}/releases']);
  return out === null ? null : JSON.parse(out);
}

export function status(cwd: string, gh: Gh): Status {
  const problems: string[] = [];
  const version = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).version as string;

  const tagName = git(cwd, 'describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', MAIN);
  const tag = tagName ? { name: tagName, date: git(cwd, 'log', '-1', '--format=%cI', tagName)! } : undefined;
  const range = tagName ? `${tagName}..${MAIN}` : MAIN;
  const changes = commits(git(cwd, 'log', '--no-merges', '--format=%h%x09%cI%x09%s', range, '--', ...RUNS));
  const all = Number(git(cwd, 'rev-list', '--count', range) ?? 0);
  const propose = !tagName || newer(version, tagName) ? version : nextVersion(tagName);
  if (tagName && !changes.length) problems.push(`Nothing that runs changed since ${tagName}.`);

  const remoteTags = git(cwd, 'ls-remote', '--tags', 'origin', `refs/tags/v${propose}`);
  const tagTaken = git(cwd, 'rev-parse', '--verify', '--quiet', `refs/tags/v${propose}`) !== null || !!remoteTags;
  if (tagTaken) problems.push(`The tag v${propose} exists already.`);

  // ls-remote reads GitHub's main without fetching it
  const theirs = git(cwd, 'ls-remote', 'origin', `refs/heads/${MAIN}`)?.split('\t')[0];
  let github: Status['github'] = null;
  if (!theirs) problems.push(`GitHub's ${MAIN} could not be read.`);
  else {
    const known = git(cwd, 'cat-file', '-e', `${theirs}^{commit}`) !== null;
    const behind = known ? Number(git(cwd, 'rev-list', '--count', `${theirs}..${MAIN}`)) : null;
    const ahead = known ? Number(git(cwd, 'rev-list', '--count', `${MAIN}..${theirs}`)) : null;
    github = { behind, ahead };
    if (ahead !== 0) problems.push(`GitHub's ${MAIN} has commits that ${MAIN} here lacks: fetch and see where they come from before pushing.`);
  }

  const list = releases(gh);
  const site = list?.find((r) => r.tag_name === 'site-media');
  const latest = list ? (gh(['api', 'repos/{owner}/{repo}/releases/latest', '--jq', '.tag_name']) ?? null) : null;
  const drafts = list?.filter((r) => r.draft).map((r) => r.tag_name) ?? [];
  const siteMedia = site ? { prerelease: site.prerelease, latest: latest === 'site-media', video: site.assets.find((a) => a.name === 'hero.mp4')?.updated_at } : null;
  if (!list) problems.push(`GitHub's releases could not be read (gh login of the repository's owner?).`);
  else if (!site) problems.push('There is no release site-media (scripts/hero-video/publish.ts creates it).');
  else {
    if (!site.prerelease) problems.push('site-media is not a pre-release: tick "Set as a pre-release" on it, else it can become the latest release.');
    if (siteMedia!.latest) problems.push('site-media is the latest release: the download links would find no installers there. Mark the last version as the latest.');
  }
  if (list) problems.push(...copyProblems(readCopy(gh), latest));
  if (drafts.length) problems.push(`Drafts left over: ${drafts.join(', ')}.`);

  const ui = commits(git(cwd, 'log', '-1', '--format=%h%x09%cI%x09%s', MAIN, '--', UI))[0];
  const since = siteMedia?.video;
  const uiSinceVideo = since ? Number(git(cwd, 'rev-list', '--count', `--since=${since}`, MAIN, '--', UI) ?? 0) : 0;

  const named = (...where: string[]) => gh(['secret', 'list', ...where, '--json', 'name', '--jq', '.[].name'])?.split('\n') ?? null;
  const secrets = named('--env', SIGNING);
  const missing = secrets && SECRETS.filter((s) => !secrets.includes(s));
  if (missing === null) problems.push(`The secrets of the environment ${SIGNING} could not be read (docs/release.md, The keys).`);
  else if (missing.length) problems.push(`Secrets missing in the environment ${SIGNING}: ${missing.join(', ')} (docs/release.md, The keys).`);
  // a job that only names the environment makes it, open to every branch, so its being there says little
  const rules = gh(['api', `repos/{owner}/{repo}/environments/${SIGNING}/deployment-branch-policies`, '--jq', '.branch_policies[] | .type + " " + .name']);
  if (rules?.split('\n').sort().join() !== MAY_SIGN.join()) problems.push(`The environment ${SIGNING} is not limited to the tags v* (docs/release.md, The keys).`);
  // only the owner sets a tag that opens the keys
  const guarding = (gh(['api', '--paginate', 'repos/{owner}/{repo}/rulesets?targets=tag', '--jq', '.[] | select(.enforcement == "active") | .id']) ?? '').split('\n').filter(Boolean);
  const guarded = guarding.some((id) => gh(['api', `repos/{owner}/{repo}/rulesets/${id}`, '--jq', GUARDS]) === 'true');
  if (!guarded) problems.push('No active tag ruleset keeps everyone but the admins from setting, moving or deleting tags v* (docs/release.md, The keys).');
  const tries = git(cwd, 'ls-remote', '--tags', 'origin', 'refs/tags/v*-try');
  if (tries) problems.push(`Tags of a signing try are left: ${tries.split('\n').map((l) => l.split('refs/tags/')[1]).join(', ')} (scripts/try-signing.ts deletes them).`);
  const repository = named();
  const everywhere = repository?.filter((s) => SECRETS.includes(s) || OPTIONAL.includes(s)) ?? [];
  if (repository === null) problems.push("The repository's secrets could not be read.");
  if (everywhere.length) problems.push(`Every job can read ${everywhere.join(', ')}: remove from the repository's secrets what the environment ${SIGNING} holds (docs/release.md, The keys).`);

  return { version, tag, changes, commits: all, propose, tagTaken, github, latest, siteMedia, drafts, ui, uiSinceVideo, missing, problems };
}

/** A time in the local zone, git's and GitHub's (UTC) alike: 2026-10-12 11:16. */
const day = (iso?: string) => (iso ? new Date(iso).toLocaleString('sv-SE').slice(0, 16) : '?');

export function report(s: Status): string {
  const out: string[] = [];
  const bumped = s.propose === s.version ? ' (package.json has it)' : '';
  out.push(`Version: package.json ${s.version}, last tag ${s.tag ? `${s.tag.name} of ${day(s.tag.date)}` : 'none'}. Propose ${s.propose}${bumped}.`);
  out.push(`Since then: ${s.commits} commits on ${MAIN}, ${s.changes.length} of them change what runs (the release notes):`);
  for (const c of s.changes) out.push(`  ${c.hash} ${c.date.slice(0, 10)} ${c.subject}`);
  if (s.github?.ahead === null) out.push(`GitHub: its ${MAIN} has commits never fetched here.`);
  else if (s.github) out.push(`GitHub: its ${MAIN} lacks ${s.github.behind} of ours${s.github.ahead ? `, and has ${s.github.ahead} that ${MAIN} here lacks` : ''}.`);
  if (s.siteMedia) {
    out.push(`Releases: the latest is ${s.latest ?? '?'}; site-media is ${s.siteMedia.prerelease ? '' : 'not '}a pre-release${s.siteMedia.latest ? ' and the latest' : ''}.`);
    out.push(`Video: published ${day(s.siteMedia.video)}; the last UI commit ${s.ui ? `is of ${day(s.ui.date)} (${s.ui.subject})` : 'is none'}; ${s.uiSinceVideo} UI commits since the video went up.`);
  }
  if (s.missing) out.push(`Secrets for signing: ${SECRETS.map((n) => `${n} ${s.missing!.includes(n) ? 'missing' : 'there'}`).join(', ')}.`);
  out.push(s.problems.length ? `\nIn the way:\n${s.problems.map((p) => `- ${p}`).join('\n')}` : '\nNothing in the way.');
  return out.join('\n');
}

/** Every file a release holds, as the build workflow makes it. */
export function expectedAssets(): string[] {
  const names = new Set<string>(['SHA256SUMS', 'latest.json']);
  for (const r of Object.values(TARGETS)) {
    for (const a of r.installers) names.add(a.name);
    names.add(r.update.name);
  }
  for (const f of toSign()) {
    if (f.minisig) names.add(`${f.name}.minisig`);
    if (f.sig) names.add(`${f.name}.sig`);
  }
  return [...names].sort();
}

/** What the draft for `tag` holds, and what is missing or wrong in it. */
export function draft(tag: string, gh: Gh): { problems: string[]; notes: string; latest?: Latest } {
  const problems: string[] = [];
  const release = releases(gh)?.find((r) => r.tag_name === tag);
  if (!release) return { problems: [`No release ${tag} (yet): has the build run finished?`], notes: '' };
  if (!release.draft) problems.push(`${tag} is published already, not a draft.`);
  problems.push(...copyProblems(readCopy(gh), null));
  const have = release.assets.map((a) => a.name);
  const missing = expectedAssets().filter((n) => !have.includes(n));
  if (missing.length) problems.push(`Missing: ${missing.join(', ')}.`);
  let latest: Latest | undefined;
  const json = have.includes('latest.json') ? gh(['release', 'download', tag, '--pattern', 'latest.json', '--output', '-']) : null;
  if (json !== null) {
    latest = JSON.parse(json) as Latest;
    if (latest.version !== tag.replace(/^v/, '')) problems.push(`latest.json says version ${latest.version}, not ${tag}.`);
    const platforms = Object.values(TARGETS).map((r) => r.platform).filter((p) => !latest!.platforms[p]);
    if (platforms.length) problems.push(`latest.json names no update for ${platforms.join(', ')} (TAURI_SIGNING_PRIVATE_KEY?).`);
  } else if (have.includes('latest.json')) problems.push('latest.json could not be read.');
  return { problems, notes: release.body ?? '', latest };
}

/** gh on the checkout's origin as its owner, without switching the account gh has active (scripts/gh.ts). */
function ghAsOwner(cwd: string): Gh {
  let env: NodeJS.ProcessEnv;
  try {
    env = ghEnv(cwd).env;
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  return (args) => {
    const r = spawnSync('gh', args, { encoding: 'utf8', env, maxBuffer: 64 << 20 });
    return r.status === 0 ? r.stdout.trim() : null;
  };
}

if (import.meta.main) {
  const [command, tag] = process.argv.slice(2);
  const gh = ghAsOwner(CHECKOUT);
  if (command === 'draft' && tag) {
    const d = draft(tag, gh);
    if (d.latest) console.log(`latest.json: ${d.latest.version}, ${Object.keys(d.latest.platforms).join(', ') || 'no platform'}`);
    if (d.notes) console.log(`Notes:\n${d.notes}`);
    console.log(d.problems.length ? `\nIn the way:\n${d.problems.map((p) => `- ${p}`).join('\n')}` : `\nThe draft holds everything (${expectedAssets().length} files).`);
    process.exit(d.problems.length ? 1 : 0);
  } else if (!command) {
    const s = status(CHECKOUT, gh);
    console.log(report(s));
    process.exit(s.problems.length ? 1 : 0);
  } else {
    console.error('usage: bun scripts/release-status.ts [draft <tag>]');
    process.exit(2);
  }
}
