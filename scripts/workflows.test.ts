// What the workflows promise about the keys (docs/release.md, The keys): only jobs that build nothing
// see one, and no action can change under the commit it is named by. A key that a later change hands
// to another job fails here, where a release would go through without a word.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SIGNING } from './release-status';

type Step = { name?: string; uses?: string; run?: string; env?: Record<string, string> };
type Job = { environment?: string; needs?: string[]; steps: Step[]; [key: string]: unknown };
type Workflow = { jobs: Record<string, Job>; [key: string]: unknown };

const GITHUB = join(import.meta.dir, '..', '.github');
const files = [
  ...readdirSync(join(GITHUB, 'workflows')).map((f) => `workflows/${f}`),
  ...readdirSync(join(GITHUB, 'actions')).map((d) => `actions/${d}/action.yml`),
];
const text = (file: string) => readFileSync(join(GITHUB, file), 'utf8');
const workflow = (file: string) => Bun.YAML.parse(text(file)) as Workflow;
const build = workflow('workflows/build.yml');

const secrets = (what: unknown) => /\bsecrets\b/.test(JSON.stringify(what) ?? '');
/** The jobs of a workflow that see a key, by name. */
const signing = (w: Workflow) => Object.entries(w.jobs).filter(([, job]) => secrets(job));

test('every action from outside is named by its full commit, with its version behind it', () => {
  let named = 0;
  for (const file of files) {
    for (const [line, uses] of text(file).matchAll(/^\s*(?:- )?uses:\s*(.+)$/gm)) {
      named++;
      if (!uses!.startsWith('./')) expect(uses!, `${file}: ${line.trim()}`).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # \S+/);
    }
  }
  expect(named).toBeGreaterThan(10);
});

test('a key is given to single steps of jobs in the environment that holds the keys, and nowhere else', () => {
  for (const file of files.filter((f) => f.startsWith('workflows/'))) {
    const { jobs, ...rest } = workflow(file);
    expect(secrets(rest), `${file}, outside the jobs`).toBe(false);
    for (const [name, { steps, ...job }] of signing({ jobs })) {
      expect(job.environment, `${file}: ${name}`).toBe(SIGNING);
      // not on the job, whose every step would see it
      expect(secrets(job), `${file}: ${name}, outside its steps`).toBe(false);
      for (const { env, ...step } of steps) {
        expect(secrets(step), `${file}: ${name}, ${step.name ?? step.uses}: only in env`).toBe(false);
        if (secrets(env)) expect(step.run, `${file}: ${name}, ${step.name}`).toMatch(/^node scripts\/[\w-]+\.ts [^\n;&|]*$/);
      }
    }
  }
  expect(signing(build).map(([name]) => name)).toEqual(['sign-mac', 'sign']);
});

test('the jobs that sign or publish build nothing and run no action but GitHub\'s own, after the tests', () => {
  for (const name of ['sign-mac', 'sign', 'release']) {
    const job = build.jobs[name]!;
    expect(job.needs, name).toContain('test');
    expect(job.needs, name).toContain('build');
    for (const step of job.steps) {
      if (step.uses) expect(step.uses, name).toStartWith('actions/');
      expect(step.run ?? '', name).not.toMatch(/\b(bun|bunx|npm|npx|cargo|rustup|pip|curl|brew)\b/);
    }
  }
});

test('only a pushed tag signs a release; a run by hand signs to try the keys and releases nothing', () => {
  const tag = "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/')";
  const tried = "github.event_name == 'workflow_dispatch' && inputs.sign && startsWith(github.ref, 'refs/tags/v') && endsWith(github.ref, '-try')";
  expect(build.jobs['sign-mac']!.if).toBe(`${tag} || ${tried}`);
  expect(build.jobs.sign!.if).toBe(`${tag} || ${tried}`);
  expect(build.jobs.release!.if).toBe(tag);
  // a try's tag opens the keys, but pushing it starts nothing
  expect((build.on as { push: { tags: string[] } }).push.tags).toEqual(['v*', '!v*-try']);
});

test('the Libraries workflow runs the updated libraries only where its token may write nothing, and lands without them', () => {
  const libraries = workflow('workflows/libraries.yml');
  expect(libraries.permissions).toEqual({});
  const { update, land } = libraries.jobs as Record<string, Job & { permissions: Record<string, string> }>;
  expect(update!.permissions).toEqual({ contents: 'read' });
  // nor does the checkout leave a token behind for them
  for (const step of update!.steps.filter((s) => s.uses?.startsWith('actions/checkout@'))) {
    expect((step as { with?: Record<string, unknown> }).with?.['persist-credentials']).toBe(false);
  }
  expect(land!.needs as unknown).toBe('update');
  expect(Object.values(land!.permissions)).toContain('write');
  for (const step of land!.steps) {
    // GitHub's own actions only: setup-bun's cache, say, the update job could have filled
    if (step.uses) expect(step.uses).toStartWith('actions/');
    expect(step.run ?? '').not.toMatch(/\b(bun|bunx|npm|npx|cargo|rustup|pip|curl|brew)\b/);
  }
  expect(land!.steps.map((s) => s.run ?? '').join('\n')).toContain('node scripts/libraries-land.ts');
  // both on the commit the run started from, so the update's files land on the main they were made for
  expect(update!.if).toBe("github.ref == 'refs/heads/main'");
  const checkouts = [...update!.steps, ...land!.steps].filter((s) => s.uses?.startsWith('actions/checkout@'));
  expect(checkouts.map((s) => (s as { with?: Record<string, unknown> }).with?.ref)).toEqual(['${{ github.sha }}', '${{ github.sha }}']);
});
