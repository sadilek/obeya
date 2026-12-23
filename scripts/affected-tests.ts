// Which test files a change can break, for `scripts/ci-tests.ts --changed`: those that import a
// changed file, directly or through others, and those that reach one by its name. `bun test --changed`
// follows the imports alone. It runs nothing for a change to what a test reads or starts instead of
// importing it (a workflow, a voice's Python, a script a test runs, the overlay a demo loads into
// its page), to a file that is gone, or to what every test runs with (the preload, `package.json`,
// Bun's version). So here
//
// - a test counts too that names, in its code, a changed file or one that imports it;
// - a changed file no module imports counts as imported by the modules that name it;
// - a change to what every test runs with (`EVERY_TEST`) affects them all.
//
// Names are compared without their directories, so a namesake brings a few tests more. A test that
// goes through a whole directory names none of its files and is missed: what such a test finds is
// the same on every system, and the run on the agent's own machine has it.
import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { inert } from '../src/core/inert';
import { git } from './common';

/** A test file, as `bun test` finds them here. */
const TEST = /\.test\.tsx?$/;
const CODE = /(?<!\.d)\.[cm]?[jt]sx?$/;
/** What every test runs with, or what decides how they run: files, and directories with a slash behind them. */
const EVERY_TEST = [
  'package.json', 'bun.lock', 'bunfig.toml', '.bun-version', 'tsconfig.json', '.github/actions/',
  'src/server/test-setup.ts', 'src/server/test-leftovers.ts', 'src/server/patience.ts', 'scripts/test.ts', 'scripts/test-rounds.ts',
];

/** Paths `git` prints one per line, whatever characters they hold. */
const paths = (root: string, ...args: string[]) => {
  const out = git(root, '-c', 'core.quotePath=false', ...args);
  if (out === null) throw new Error(`git ${args.join(' ')} failed in ${root}`);
  return out.split('\n').filter(Boolean);
};

/**
 * The commit the work checked out in `root` starts from: where it left `main`, here or on GitHub,
 * whichever is nearer. On `main` itself that is what GitHub has of it. Undefined where nothing is new.
 */
export function startOf(root: string): string | undefined {
  const head = git(root, 'rev-parse', 'HEAD');
  let nearest: { commit: string; ahead: number } | undefined;
  for (const main of ['refs/heads/main', 'refs/remotes/origin/main']) {
    const commit = git(root, 'merge-base', 'HEAD', main);
    if (!commit || commit === head) continue;
    const ahead = Number(git(root, 'rev-list', '--count', `${commit}..HEAD`));
    if (!nearest || ahead < nearest.ahead) nearest = { commit, ahead };
  }
  return nearest?.commit;
}

/** The files that differ between `from` and HEAD, a renamed one under both its names; without docs, the site and the like, which no test on another system tells anything about. */
export const changedSince = (root: string, from: string) =>
  paths(root, 'diff', '--name-only', '--no-renames', from, 'HEAD').filter((f) => !inert(f) || f.startsWith('.github/'));

/** Whether `text` holds `name` as a whole file name. */
function names(text: string, name: string): boolean {
  for (let i = text.indexOf(name); i >= 0; i = text.indexOf(name, i + 1)) {
    if (!/[\w.-]/.test(text[i - 1] ?? '') && !/[\w-]/.test(text[i + name.length] ?? '')) return true;
  }
  return false;
}

/** What a run before landing tests: the affected test files, those of them the change adds or edits, and how many there are in all. */
export type Affected = { files: string[]; changed: string[]; of: number };

/** The test files of `checkout` (its files as committed) that a change to the files `changed` affects. */
export function affectedBy(checkout: string, changed: string[]): Affected {
  // as the resolved imports spell it: a link to it, or a short name on Windows, would be another folder
  const root = realpathSync.native(checkout);
  const files = paths(root, 'ls-files');
  const tests = files.filter((f) => TEST.test(f));
  const result = (affected: Set<string>) => ({ files: tests.filter((f) => affected.has(f)), changed: tests.filter((f) => changed.includes(f)), of: tests.length });
  if (changed.some((f) => EVERY_TEST.some((e) => (e.endsWith('/') ? f.startsWith(e) : f === e)))) return result(new Set(tests));

  const importers = new Map<string, string[]>();
  /** Each module's code without its comments and imports: what it names, it reads or starts. */
  const code = new Map<string, string>();
  for (const file of files.filter((f) => CODE.test(f))) {
    // the transpiler takes no first line that names an interpreter
    const source = readFileSync(join(root, file), 'utf8').replace(/^#!.*/, '');
    const transpiler = new Bun.Transpiler({ loader: extname(file).endsWith('x') ? 'tsx' : 'ts' });
    for (const { path } of transpiler.scanImports(source)) {
      if (!path.startsWith('.')) continue;
      let imported: string;
      try {
        imported = relative(root, Bun.resolveSync(path, dirname(join(root, file)))).split(sep).join('/');
      } catch {
        // made by a build, or gone: the type check names it
        continue;
      }
      importers.set(imported, [...(importers.get(imported) ?? []), file]);
    }
    code.set(file, transpiler.transformSync(source).replace(/^(?:import|export)\b.*\bfrom ".*";?$/gm, ''));
  }
  const naming = (file: string) => [...code].filter(([, text]) => names(text, basename(file))).map(([f]) => f);

  const affected = new Set(changed);
  // a set goes on to what is added to it meanwhile
  for (const file of affected) {
    const named = naming(file);
    const by = changed.includes(file) && !importers.has(file) ? named : named.filter((f) => TEST.test(f));
    for (const f of [...(importers.get(file) ?? []), ...by]) affected.add(f);
  }
  return result(affected);
}
