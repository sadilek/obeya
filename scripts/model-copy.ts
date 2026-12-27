// Obeya's own copy of the models it fixes to a revision (plugin/lib/pinned_models.json), which an
// Obeya fetches where Hugging Face does not deliver one (plugin/lib/pinned_models.py): the assets of
// the GitHub release `models`. Run after a model was added there or got another revision.
//
//   bun scripts/model-copy.ts
//       uploads the files the release lacks, each checked by its size and SHA-256 first (from this
//       machine's Hugging Face cache, else from Hugging Face), creating the release the first time,
//       and adds to its text who made them, where they come from and under which licence. What is
//       there already stays, files of earlier revisions too: an older Obeya still asks for them.
//   bun scripts/model-copy.ts check
//       says what is missing, and exits with 1 then. A release checks the same (release-status.ts).
//
// It acts on the checkout's origin as the account that owns it (scripts/gh.ts). The release is a
// pre-release and never the latest one, whose installers the download links and the updates want.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import PINNED from '../plugin/lib/pinned_models.json';
import { script } from './common';
import { ghEnv } from './gh';

export const RELEASE = 'models';

export type Pinned = {
  name: string;
  repo: string;
  revision: string;
  files: { path: string; size: number; sha256: string }[];
  license: string;
  credits: { by: string; for: string; repo: string }[];
};
export const MODELS: Pinned[] = Object.values(PINNED.models);

/** The name of a file in the copy, by which `asset` in pinned_models.py asks for it. */
export const assetName = (m: Pinned, path: string) => [...m.repo.split('/'), m.revision, ...path.split('/')].join('--');

/** The release as GitHub tells it; null where there is none. */
export type Copy = { prerelease: boolean; body: string | null; assets: { name: string; size: number; state: string; digest: string | null }[] } | null;

/** GitHub's word on the release `models`, through a gh call that gives its output, or null when it failed. */
export function readCopy(gh: (args: string[]) => string | null): Copy {
  const out = gh(['api', `repos/{owner}/{repo}/releases/tags/${RELEASE}`]);
  return out === null ? null : JSON.parse(out);
}

/** The files the copy lacks, or has with other content. */
export const lacking = (copy: Copy, models = MODELS) =>
  models.flatMap((model) =>
    model.files
      .map((file) => ({ model, file, asset: assetName(model, file.path) }))
      .filter(({ file, asset }) => !copy?.assets.some((a) => a.name === asset && a.state === 'uploaded' && a.size === file.size && a.digest === `sha256:${file.sha256}`)),
  );

/** What is wrong with the copy, for whoever makes a release. `latest`: the tag of the latest release. */
export function copyProblems(copy: Copy, latest: string | null, models = MODELS): string[] {
  const problems: string[] = [];
  const missing = lacking(copy, models);
  if (missing.length) problems.push(`Obeya's copy lacks ${missing.length} of the files of ${[...new Set(missing.map((m) => m.model.name))].join(', ')}: \`bun scripts/model-copy.ts\` uploads them.`);
  if (copy && !copy.prerelease) problems.push(`${RELEASE} is not a pre-release: tick "Set as a pre-release" on it, else it can become the latest release.`);
  if (latest === RELEASE) problems.push(`${RELEASE} is the latest release: the download links would find no installers there. Mark the last version as the latest.`);
  return problems;
}

const LICENSES: Record<string, string> = {
  'CC-BY-4.0': '[CC-BY-4.0](https://creativecommons.org/licenses/by/4.0/)',
  'Apache-2.0': '[Apache 2.0](https://www.apache.org/licenses/LICENSE-2.0)',
};

const INTRO = `Copies of the speech models Obeya downloads when voice is set up. Obeya fetches them from Hugging Face, and from here only where Hugging Face does not deliver them. This is no version of Obeya.

The files are unchanged; only their names have the source and its revision in front.`;

/** The release's text: `before`, with a section for each model and revision it does not name yet. */
export function notes(before = '', models = MODELS): string {
  const hf = (repo: string) => `[${repo}](https://huggingface.co/${repo})`;
  const sections = models
    .map((m) => {
      const heading = `### ${m.name}, revision ${m.revision.slice(0, 12)}`;
      return { heading, text: [heading, '', `Source: ${hf(m.repo)}, licence: ${LICENSES[m.license] ?? m.license}. Made by:`, ...m.credits.map((c) => `- ${c.by}: ${c.for} (${hf(c.repo)})`)].join('\n') };
    })
    .filter((s) => !before.includes(s.heading));
  return [before.trim() || INTRO, ...sections.map((s) => s.text)].join('\n\n');
}

async function sha256(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

if (import.meta.main) {
  const { args, fail } = script('model-copy');
  const { positionals } = args({});
  if (positionals.length > 1 || (positionals[0] && positionals[0] !== 'check')) fail('usage: bun scripts/model-copy.ts [check]');
  let env: NodeJS.ProcessEnv;
  try {
    env = ghEnv().env;
  } catch (e) {
    env = fail((e as Error).message);
  }
  const gh = (args: string[]) => {
    const r = spawnSync('gh', args, { encoding: 'utf8', env, maxBuffer: 64 << 20 });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const latest = () => gh(['api', 'repos/{owner}/{repo}/releases/latest', '--jq', '.tag_name']);
  /** A gh call that has to work, its output shown. */
  const must = (args: string[]) => void (spawnSync('gh', args, { stdio: 'inherit', env }).status === 0 || fail(`gh ${args.slice(0, 3).join(' ')} failed`));
  // a release that could not be read is not taken for one that is missing
  if (gh(['api', 'repos/{owner}/{repo}', '--jq', '.name']) === null) fail('GitHub could not be read (gh login of the repository’s owner?)');

  let copy = readCopy(gh);
  if (!positionals.length) {
    const tmp = mkdtempSync(join(tmpdir(), 'obeya-model-copy-'));
    try {
      const uploads: string[] = [];
      for (const { model, file, asset } of lacking(copy)) {
        const good = async (f: string) => statSync(f).size === file.size && (await sha256(f)) === file.sha256;
        // gh names an asset after its file
        const named = join(tmp, asset);
        const hub = process.env.HF_HUB_CACHE || join(process.env.HF_HOME || join(homedir(), '.cache', 'huggingface'), 'hub');
        const here = join(hub, `models--${model.repo.replace('/', '--')}`, 'snapshots', model.revision, file.path);
        if (existsSync(here) && (await good(here))) symlinkSync(here, named);
        else {
          const url = `https://huggingface.co/${model.repo}/resolve/${model.revision}/${file.path}`;
          console.log(`Fetching ${url}`);
          const res = await fetch(url);
          if (!res.ok) fail(`${url}: HTTP ${res.status}`);
          await Bun.write(named, res);
          if (!(await good(named))) fail(`${url} is not the file pinned_models.json names (size and SHA-256)`);
        }
        uploads.push(named);
      }
      const text = notes(copy?.body ?? '');
      if (!copy) must(['release', 'create', RELEASE, '--title', 'Speech models', '--notes', text, '--prerelease', '--latest=false']);
      else if (text !== copy.body?.trim()) must(['release', 'edit', RELEASE, '--notes', text]);
      // one at a time, so that a try that breaks off keeps what is up
      for (const file of uploads) {
        console.log(`Uploading ${file.slice(tmp.length + 1)} (${Math.ceil(statSync(file).size / 1e6)} MB)`);
        // --clobber replaces only an upload that was cut short or is not the file it should be
        must(['release', 'upload', RELEASE, file, '--clobber']);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    copy = readCopy(gh);
  }
  const problems = copyProblems(copy, latest());
  console.log(problems.join('\n') || `The copy holds all ${MODELS.reduce((n, m) => n + m.files.length, 0)} files of ${MODELS.map((m) => m.name).join(', ')}.`);
  process.exit(problems.length ? 1 : 0);
}
