// The skills' scripts that import Obeya's server code, which a released Obeya does not carry as
// files: the build (scripts/build.ts) bundles each with its imports into one file in its place.

/** The scripts, by their path in the checkout, which is their path among the resources too. */
export const BUNDLED_SCRIPTS = ['plugin/skills/demo/lib/recipe.ts', 'plugin/skills/settings/lib/check.ts', 'plugin/skills/theme/lib/preview.ts'] as const;

/** The command that bundles `file` into `outfile`, run in the checkout. */
export const bundleCommand = (file: string, outfile: string) => [process.execPath, 'build', file, '--target', 'bun', '--outfile', outfile];
