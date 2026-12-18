import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CodexPlace, codexConfiguration, configuredSandbox, confinedCodex, readsAlikeOnWindows } from './codex-confined';
import { removeDir } from './testing';

// the temporary directory a session's grants make writable, and on macOS and Linux `/tmp`, where agents
// there put Codex's last message (on Windows, `/tmp` is a directory at the root of the drive instead);
// command lines read as a POSIX shell reads them (as the shells on Windows do, under `on Windows`)
const windows = process.platform === 'win32';
const place: CodexPlace = { cwd: import.meta.dir, writable: [tmpdir(), ...(windows ? [] : ['/tmp', '/private/tmp'])], configured: undefined, here: true, windows: false };
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await removeDir(d);
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'obeya-codex-confined-'));
  dirs.push(dir);
  return dir;
};

describe('confinedCodex', () => {
  test("Codex runs non-interactively in a sandbox of its own that writes at most into its workspace", async () => {
    for (const c of [
      'codex exec "Review the current uncommitted changes (git diff and untracked src/server/converse-cloud.ts) for bugs. Be concise."',
      `codex exec --sandbox read-only --skip-git-repo-check -o '${join(tmpdir(), 'codex-out.md')}' 'Review \`src/a.ts\`' </dev/null`,
      ...(windows ? [] : ["codex exec --sandbox read-only --skip-git-repo-check -o /tmp/codex-out.md 'Review `src/a.ts`' </dev/null"]),
      'codex exec -s workspace-write "Fix the failing test"',
      'codex exec "Any bugs? Look at src/*.ts" | grep -v "^$"',
      'codex exec --sandbox=read-only -m gpt-6.3-astra -c model_reasoning_effort=high "Review"',
      'codex exec - < /tmp/prompt.md',
      'codex review --uncommitted',
      'codex exec review --base main --json 2>&1 | tail -n 40',
      `codex exec resume --skip-git-repo-check -c sandbox_mode='"read-only"' -o out.md --last "follow-up" </dev/null`,
      'codex exec "Review" 2>/dev/null | head -80',
      'codex exec -o review.md "Review"',
    ])
      expect([c, await confinedCodex(c, place)]).toEqual([c, true]);
  });

  test('what may run outside such a sandbox, or is not read here, is not', async () => {
    for (const c of [
      'codex exec --dangerously-bypass-approvals-and-sandbox "Review"',
      'codex exec -s danger-full-access "Review"',
      'codex exec --sandbox=danger-full-access "Review"',
      `codex exec -c sandbox_mode='"danger-full-access"' "Review"`,
      'codex exec -c sandbox_workspace_write.network_access=true "Review"',
      'codex exec --add-dir ~ "Review"',
      'codex exec -C /etc -s workspace-write "Review"',
      'codex exec -p yolo "Review"',
      'codex exec --remote host:1 "Review"',
      'codex exec --trust "Review"',
      'codex exec -o ~/.zshrc "Review"',
      'codex exec -o /etc/hosts "Review"',
      'codex exec -o ../../outside.md "Review"',
      'codex exec -o "$HOME/out.md" "Review"',
      'codex exec "Review" > review.md',
      'codex exec "Review" | tee review.md',
      'codex exec "Review" && rm -rf build',
      'cd /etc && codex exec -s workspace-write "Review"',
      'codex exec "Review" &',
      'codex exec "$(cat prompt.md)"',
      'codex exec "Review" $(touch x)',
      'CODEX_HOME=/tmp/c codex exec "Review"',
      '/tmp/codex exec "Review"',
      'codex "Review the diff"',
      'codex login',
      'codex app-server',
      'echo hi',
      'git diff | codex exec -',
      "codex exec - <<EOF\n$(rm -rf build)\nEOF",
      "codex exec - <<'E\\OF'\nReview.\nEOF\nrm -rf build\nE\\OF",
      "codex exec - <<'EOF'\nReview the diff.\nEOF",
      'export CODEX_HOME=/tmp/c; codex exec "Review"',
      'codex exec $OPTIONS "Review"',
      'codex exec -s read-only "Review" | tree -o report.txt',
      'codex exec fork 0199 "Review"',
      'codex exec --full-auto "Fix"',
      'codex exec -s read-only -o ~/out.md "Review"',
      'codex exec Review*',
      'codex exec "$((pwd); true)"',
      'codex exec "Review" | uniq - /outside/report',
      'codex exec Review >"/dev/nu\\ll"',
      'codex exec Review <"$INPUT"',
      'codex exec Review <"$((1+2))"',
      'codex exec -s danger-full-access -c sandbox_mode=read-only Review',
      'codex exec Review >/dev/null\r',
      // on Windows, `/tmp` is not the temporary directory but one at the root of the drive
      ...(windows ? ['codex exec -o /tmp/codex-out.md "Review"'] : []),
    ])
      expect([c, await confinedCodex(c, place)]).toEqual([c, false]);
  });

  test("without a sandbox named in the command, the owner's configuration decides", async () => {
    const c = 'codex exec "Review"';
    expect(await confinedCodex(c, { ...place, configured: 'workspace-write' })).toBe(true);
    expect(await confinedCodex(c, { ...place, configured: 'danger-full-access' })).toBe(false);
    expect(await confinedCodex(c, { ...place, configured: null })).toBe(false);
    expect(await confinedCodex('codex exec -s read-only "Review"', { ...place, configured: 'danger-full-access' })).toBe(true);
    expect(await confinedCodex('codex exec --ignore-user-config "Review"', { ...place, configured: null })).toBe(true);
  });

  test('its last message goes only where the session may write, by the real path, and on a host nowhere', async () => {
    const work = scratch();
    const outside = scratch();
    symlinkSync(outside, join(work, 'link'));
    const here: CodexPlace = { ...place, cwd: work, writable: [] };
    expect(await confinedCodex('codex exec -o review.md "Review"', here)).toBe(true);
    expect(await confinedCodex('codex exec -o link/review.md "Review"', here)).toBe(false);
    expect(await confinedCodex('codex exec -o review.md "Review"', { ...here, here: false })).toBe(false);
    // a link that `..` would pass over, and one at the file itself that leads nowhere yet
    mkdirSync(join(outside, 'sub'));
    symlinkSync(join(outside, 'sub'), join(work, 'deep'));
    expect(await confinedCodex('codex exec -o deep/../review.md "Review"', here)).toBe(false);
    symlinkSync(join(outside, 'later.md'), join(work, 'later.md'));
    expect(await confinedCodex('codex exec -o later.md "Review"', here)).toBe(false);
    expect(await confinedCodex('codex exec -o missing/review.md "Review"', here)).toBe(false);
  });

  test("the configuration: the user's, unless the workspace or a directory above it has a Codex configuration of its own", async () => {
    const home = scratch();
    const codexHome = join(home, '.codex');
    const work = join(home, 'work', 'repo');
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(work, { recursive: true });
    expect(await codexConfiguration(work, codexHome)).toBeUndefined();
    writeFileSync(join(codexHome, 'config.toml'), 'sandbox_mode = "workspace-write"\n');
    expect(await codexConfiguration(work, codexHome)).toBe('workspace-write');
    mkdirSync(join(work, '.codex'));
    expect(await codexConfiguration(work, codexHome)).toBe(false);
    // not even a sandbox named in the command holds what the project's configuration may start
    expect(await confinedCodex('codex exec -s read-only "Review"', { ...place, configured: false })).toBe(false);
  });
});

describe('on Windows', () => {
  const onWindows: CodexPlace = { ...place, windows: true };

  test('a line PowerShell, cmd and a POSIX shell all read alike is read as on the other systems', async () => {
    for (const c of [
      'codex exec "Review the current uncommitted changes for bugs. Be concise."',
      `codex exec -s read-only --skip-git-repo-check -o '${join(tmpdir(), 'codex-out.md')}' 'Review src/a.ts'`,
      'codex exec -s workspace-write -m gpt-6.3-astra -c model_reasoning_effort=high "Fix the failing test"',
      'codex exec review --base main --json 2>&1 | tail -n 40',
      'codex exec -o review.md "Review" && cat review.md',
      `codex exec "Review what it's for, and C:\\Users\\me\\src"`,
    ])
      expect([c, await confinedCodex(c, onWindows)]).toEqual([c, true]);
    // plain Windows paths in single quotes, as an agent there writes them
    for (const c of [
      "codex exec -o 'C:\\Users\\me\\AppData\\Local\\Temp\\out.md' 'Review'",
      "codex exec -o 'C:\\Users\\me\\My Documents\\out.md' \"Review\"",
    ])
      expect([c, readsAlikeOnWindows(c)]).toEqual([c, true]);
  });

  test('a line another shell there reads otherwise is not', async () => {
    for (const c of [
      // a POSIX shell takes the backslashes for escapes and finds no `..`; PowerShell passes them on, and Codex writes to C:\evil.md
      'codex exec -o C:\\x\\..\\..\\evil.md "Review"',
      'codex exec -o C:\\x\\out.md "Review"',
      // a backslash before the closing quote, which PowerShell's passing on makes an escaped quote
      "codex exec -o 'C:\\my dir\\' -s read-only \"Review\"",
      'codex exec "Review \\"src\\" now"',
      'codex exec "Review C:\\\\server"',
      // cmd's variables and escapes, PowerShell's escape, variables and typographic quotes
      'codex exec "Review %USERPROFILE%"',
      'codex exec "Review ^& del x"',
      "codex exec 'Review `$HOME'",
      "codex exec 'Review $HOME'.Length",
      'codex exec \u2018Review\u2019',
      "codex exec 'Review \u2019 & del x \u2018'",
      // what cmd, or a batch file of Codex's, runs in quotes
      "codex exec 'Review & del x'",
      'codex exec "Review | more"',
      "codex exec 'Review > out.md'",
      // a double quote in single quotes, which cmd takes for one
      `codex exec 'say "hi' "there"`,
      // words that are part quoted, part not, empty or doubled quotes
      `codex exec -c sandbox_mode='"read-only"' "Review"`,
      'codex exec -o out"put.md" "Review"',
      `codex exec "Review ""all"" of it"`,
      `codex exec -o '' "Review"`,
      // PowerShell's arrays, splatting, comments
      'codex exec Review,Fix',
      'codex exec @args',
      'codex exec Review # and more',
      // what Windows PowerShell drops or splits
      'codex exec -- "Review"',
      "codex exec '--' \"Review\"",
      'codex exec --model=gpt-6.3-astra "Review"',
      // separators cmd does not know, line breaks, redirections into a file there
      'codex exec "Review"; cat out.md',
      'codex exec "Review\nmore"',
      'codex exec "Review" 2>/dev/null',
      'codex exec - < prompt.md',
      'codex exec "Review"|tail',
    ])
      expect([c, await confinedCodex(c, onWindows)]).toEqual([c, false]);
  });
});

describe('configuredSandbox', () => {
  test("reads the top level of Codex's config.toml", () => {
    expect(configuredSandbox(undefined)).toBeUndefined();
    expect(configuredSandbox('model = "gpt-6.3-astra"\n')).toBeUndefined();
    expect(configuredSandbox('sandbox_mode = "workspace-write"\n[projects."/x"]\ntrust_level = "trusted"\n')).toBe('workspace-write');
    expect(configuredSandbox('[profiles.yolo]\nsandbox_mode = "danger-full-access"\n')).toBeUndefined();
    expect(configuredSandbox('profile = "yolo"\n[profiles.yolo]\nsandbox_mode = "danger-full-access"\n')).toBeNull();
    expect(configuredSandbox('"sandbox_mode" = "danger-full-access"\n')).toBe('danger-full-access');
    expect(configuredSandbox('sandbox_mode = "read-only" # for reviews\n')).toBe('read-only');
    expect(configuredSandbox('developer_instructions = """\n[Notes]\n"""\nsandbox_mode = "danger-full-access"\n')).toBe('danger-full-access');
    expect(configuredSandbox('"sandbox\\u005fmode" = "danger-full-access"\n')).toBe('danger-full-access');
    expect(configuredSandbox('sandbox_mode = \n')).toBeNull();
  });
});
