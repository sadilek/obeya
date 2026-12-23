// What the workflows promise about the keys (docs/release.md, The keys): only jobs that build nothing
// see one, and no action can change under the commit it is named by. A key that a later change hands
// to another job fails here, where a release would go through without a word.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PREFIX } from './ci-tests';
import { BRANCH } from './libraries-land';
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

test('a failed build starts again from the code on main, unless it is the library update\'s, which does that itself', () => {
  const w = workflow('workflows/build-again.yml');
  expect((w.on as { workflow_run: unknown }).workflow_run).toEqual({ workflows: [build.name], types: ['completed'] });
  expect(w.permissions).toEqual({});
  const job = w.jobs.again!;
  expect(job.permissions).toEqual({ contents: 'read', actions: 'write' });
  expect(job.if).toBe(`github.event.workflow_run.conclusion == 'failure' && github.event.workflow_run.head_branch != '${BRANCH}'`);
  // the token may start runs: the build's own code, from whatever branch, stays out
  expect(job.steps.map((s) => s.run ?? s.uses!.split('@')[0])).toEqual(['actions/checkout', 'actions/setup-node', 'node scripts/build-again.ts']);
  expect((job.steps[0] as { with?: unknown }).with).toEqual({ 'persist-credentials': false });
});

/** The systems a job runs on: its matrix, with the expression in it worked out for a `ref` and the inputs of a run by hand. */
function systems(job: Job, { ref = 'refs/heads/main', inputs = {} }: { ref?: string; inputs?: Record<string, unknown> } = {}): string[] {
  const { matrix } = job.strategy as { matrix: { os?: string | string[]; include?: { os: string }[] } };
  if (matrix.include) return matrix.include.map((i) => i.os);
  if (Array.isArray(matrix.os)) return matrix.os;
  // GitHub's expressions read as JavaScript as far as these go
  const expression = /^\$\{\{ (.+) \}\}$/.exec(matrix.os!)![1]!;
  return new Function('github', 'inputs', 'startsWith', 'fromJSON', `return ${expression}`)({ ref }, inputs, (a: string, b: string) => a.startsWith(b), JSON.parse) as string[];
}

test('a push needs one Mac with Apple silicon, to build the app; the library update tests on an Intel Mac; a tag checks everything on every system', () => {
  const on = (ref: string) => Object.fromEntries(['test', 'voices', 'scratch', 'build'].map((name) => [name, systems(build.jobs[name]!, { ref }).filter((s) => s.startsWith('macos'))]));
  const app = ['macos-latest', 'macos-15-intel'];
  for (const ref of ['refs/heads/main', 'refs/heads/dependabot/cargo/app/tar-1']) expect(on(ref)).toEqual({ test: [], voices: [], scratch: [], build: app });
  expect(on(`refs/heads/${BRANCH}`)).toEqual({ test: ['macos-15-intel'], voices: [], scratch: ['macos-15-intel'], build: app });
  for (const ref of ['refs/tags/v1.2.3', 'refs/tags/v1.2.3-try']) expect(on(ref)).toEqual({ test: ['macos-latest'], voices: ['macos-latest'], scratch: ['macos-latest'], build: app });
  // Linux and Windows always
  for (const name of ['test', 'voices', 'scratch']) {
    for (const ref of ['refs/heads/main', `refs/heads/${BRANCH}`, 'refs/tags/v1.2.3']) expect(systems(build.jobs[name]!, { ref }), `${name}, ${ref}`).toEqual(expect.arrayContaining(['ubuntu-latest', 'windows-latest']));
  }
});

test('the Tests workflow starts by hand only, reads only, and takes its inputs through the environment', () => {
  const w = workflow('workflows/tests.yml');
  expect(Object.keys(w.on as object)).toEqual(['workflow_dispatch']);
  expect(w.permissions).toEqual({ contents: 'read' });
  const { steps, ...job } = w.jobs.test!;
  expect(job.permissions).toBeUndefined();
  expect(systems(w.jobs.test!, { inputs: { landing: false } })).toEqual(['ubuntu-latest', 'windows-latest', 'macos-latest']);
  // before landing on the systems the agent's machine is not, with the scratch check a build runs
  expect(systems(w.jobs.test!, { inputs: { landing: true } })).toEqual(['ubuntu-latest', 'windows-latest']);
  expect(systems(w.jobs.scratch!)).toEqual(['ubuntu-latest', 'windows-latest']);
  expect(w.jobs.scratch!.if).toBe('inputs.landing');
  expect(w.jobs.scratch!.steps).toEqual(build.jobs.scratch!.steps);
  expect((steps[0] as { with?: Record<string, unknown> }).with?.['persist-credentials']).toBe(false);
  // in a script, an input would run as code
  for (const { run } of [...steps, ...w.jobs.scratch!.steps]) expect(run ?? '').not.toContain('${{');
  // set up as the tests of a build are
  const setup = './.github/actions/test-setup';
  expect(steps.map((s) => s.uses)).toContain(setup);
  expect(build.jobs.test!.steps.map((s) => s.uses)).toContain(setup);
});

test('the temporary branch scripts/ci-tests.ts pushes starts no workflow', () => {
  for (const file of files.filter((f) => f.startsWith('workflows/'))) {
    const on = workflow(file).on as { push?: { branches?: string[] } | null; create?: unknown };
    expect('create' in on, file).toBe(false);
    if (!('push' in on)) continue;
    expect(on.push?.branches, file).toBeDefined();
    for (const pattern of on.push!.branches!) expect(new Bun.Glob(pattern).match(`${PREFIX}0123abcd-01234567`), `${file}: ${pattern}`).toBe(false);
  }
});

type With = Record<string, unknown>;
/** What restores from the Actions cache in a step, or undefined where nothing does. */
function restoresCache(step: Step & { with?: With }): string | undefined {
  const [action] = (step.uses ?? '').split('@');
  const w = step.with ?? {};
  switch (action) {
    case 'oven-sh/setup-bun': return w['no-cache'] === true ? undefined : 'setup-bun without no-cache: true';
    case 'actions/setup-node': return w.cache || w['package-manager-cache'] !== false ? 'setup-node with a cache' : undefined;
    case 'actions/setup-python':
    case 'actions/setup-java': return w.cache ? `${action} with a cache` : undefined;
    case 'actions/setup-go': return w.cache === false ? undefined : 'setup-go with a cache';
    case 'astral-sh/setup-uv': return w['enable-cache'] === false ? undefined : 'setup-uv with a cache';
    case 'actions/cache':
    case 'actions/cache/restore':
    case 'Swatinem/rust-cache': return action;
  }
  return undefined;
}
/** A job's steps, with those of the repository's own actions it runs in their place. */
const stepsOf = (steps: Step[]): Step[] =>
  steps.flatMap((s) => s.uses?.startsWith('./')
    ? stepsOf((Bun.YAML.parse(readFileSync(join(GITHUB, '..', s.uses, 'action.yml'), 'utf8')) as { runs: { steps?: Step[] } }).runs.steps ?? [])
    : [s]);

test('a job that may write or publish, or sees a key, restores nothing from the Actions cache', () => {
  // whatever job runs on the default branch may fill that cache, those that install fresh packages too
  const trusted: string[] = [];
  for (const file of files.filter((f) => f.startsWith('workflows/'))) {
    const w = workflow(file);
    for (const [name, job] of Object.entries(w.jobs)) {
      // without permissions, the token gets the repository's defaults, which may write
      const permissions = (job.permissions ?? w.permissions) as Record<string, string> | undefined;
      const writes = !permissions || Object.values(permissions).some((p) => p !== 'read' && p !== 'none');
      if (!writes && !secrets(job)) continue;
      trusted.push(`${file}: ${name}`);
      for (const step of stepsOf(job.steps)) expect(restoresCache(step), `${file}: ${name}, ${step.name ?? step.uses}`).toBeUndefined();
    }
  }
  expect(trusted.sort()).toEqual([
    'workflows/build-again.yml: again', 'workflows/build.yml: release', 'workflows/build.yml: sign', 'workflows/build.yml: sign-mac',
    'workflows/libraries.yml: land', 'workflows/pages.yml: deploy',
  ]);
  // and it would see one: the jobs that only build do restore
  const restored = Object.values(build.jobs).flatMap((job) => stepsOf(job.steps)).map(restoresCache).filter(Boolean);
  expect(restored).toContain('setup-bun without no-cache: true');
  expect(restored).toContain('Swatinem/rust-cache');
});
