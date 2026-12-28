// Reading a shell command line without running it: what Obeya tells from an agent's command alone.

/** A command word that runs what it reads as shell code: a shell, or `ssh` running it elsewhere. */
export const SHELL = /^(?:\S*\/)?(?:(?:ba|z|da|k|mk)?sh|ssh)$/;

/**
 * The command line without the text of its heredocs (`cat > f <<'EOF' … EOF`, a commit message in
 * `"$(cat <<'EOF' … EOF)"`): only data, unless the command it is fed to, or one the heredoc's
 * command pipes into, is a shell. Single quotes hide `<<`, double quotes too, except within `$(…)`.
 */
export function withoutHeredocs(command: string): string {
  // what the scanner is in: code (the line itself or a `$(…)`/`(…)`, closed by `)`) or a double-quoted string
  const modes: ('line' | 'paren' | 'dq')[] = ['line'];
  const pending: { delimiter: string; tabs: boolean; keep: boolean }[] = [];
  let out = '';
  for (let i = 0; i < command.length; ) {
    const mode = modes.at(-1)!;
    const c = command[i]!;
    let unit = c;
    if (c === '\\') unit = command.slice(i, i + 2);
    else if (mode === 'dq') {
      if (c === '"') modes.pop();
      else if (command.startsWith('$(', i)) (unit = '$('), modes.push('paren');
    } else if (c === "'") {
      const end = command.indexOf("'", i + 1);
      unit = command.slice(i, end < 0 ? command.length : end + 1);
    } else if (c === '"') modes.push('dq');
    else if (c === '(') modes.push('paren');
    else if (c === ')' && mode === 'paren') modes.pop();
    else if (c === '#' && /^$|[\s;&|()]$/.test(out.slice(-1))) unit = command.slice(i).match(/^[^\n]*/)![0];
    else if (command.startsWith('<<<', i)) unit = '<<<';
    else if (command.startsWith('<<', i)) {
      const op = command.slice(i).match(/^<<(-?)[ \t]*((?:'[^'\n]*'|"[^"\n]*"|\\.|[^\s;&|()<>'"\\])+)/);
      const delimiter = op?.[2]!.replace(/['"\\]/g, '');
      if (op && delimiter && /[A-Za-z_]/.test(delimiter)) {
        unit = op[0];
        // the pipeline the heredoc belongs to: back to the last command separator, on to the next one in its line
        const before = out.split(/[;&\n(]|\|\|/).at(-1)!;
        const after = command.slice(i + unit.length).split(/[;&\n)]|\|\|/)[0]!;
        const words = `${before} ${after}`.replace(/['"]/g, ' ').split(/[\s|]+/);
        pending.push({ delimiter, tabs: op[1] === '-', keep: words.some((w) => SHELL.test(w)) });
      }
    } else if (c === '\n' && pending.length > 0) {
      // the bodies follow this line, one after another, each up to the line that is its delimiter
      out += '\n';
      i++;
      for (const h of pending.splice(0)) {
        let end = i;
        for (;;) {
          const next = command.indexOf('\n', end);
          const line = command.slice(end, next < 0 ? command.length : next);
          if (next < 0 || (h.tabs ? line.replace(/^\t+/, '') : line) === h.delimiter) {
            end = next < 0 ? command.length : next + 1;
            break;
          }
          end = next + 1;
        }
        if (h.keep) out += command.slice(i, end);
        i = end;
      }
      continue;
    }
    out += unit;
    i += unit.length;
  }
  return out;
}

/** A token of a command line: a word, a separator between commands, or a redirection with its target. */
type Token = { word: string; expands?: boolean } | { op: string } | { redirect: string; to: string; expands?: boolean };

/** Where output may go without writing a file. */
const NO_FILE = /^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/;
/** What `>&` may duplicate or close: a file descriptor, not a file. */
const DESCRIPTOR = /^(?:\d+-?|-)$/;
/** What follows a `$` that the shell expands: a variable's name, `{`, `(` (arithmetic, or a substitution that looks like it), a special parameter. */
const VARIABLE = /[\w{(@*#?$!-]/;
/** A substitution, whose commands run: `$(…)` (not arithmetic `$((…))`) or backticks. */
const SUBSTITUTION = /\$\((?!\()|`/;

/**
 * The command line as words, separators and redirections, quotes taken off; null for what is not
 * read here (a substitution inside double quotes, a process substitution that is written to).
 * A command substitution `$(…)` and backticks separate commands, as the commands inside them run.
 */
function tokens(line: string): Token[] | null {
  const out: Token[] = [];
  let word: string | null = null;
  // the word has a part the shell still expands (a variable, a pattern, `~`): what it stands for is not read here
  let expands = false;
  const end = () => {
    if (word !== null) out.push(expands ? { word, expands } : { word });
    word = null;
    expands = false;
  };
  for (let i = 0; i < line.length; ) {
    const c = line[i]!;
    const rest = line.slice(i);
    if (c === '\\') {
      if (line[i + 1] !== '\n') word = (word ?? '') + (line[i + 1] ?? '');
      i += 2;
    } else if (c === "'") {
      const close = line.indexOf("'", i + 1);
      word = (word ?? '') + line.slice(i + 1, close < 0 ? line.length : close);
      i = close < 0 ? line.length : close + 1;
    } else if (c === '"') {
      let j = i + 1;
      let s = '';
      for (; j < line.length && line[j] !== '"'; j++) {
        if (line[j] === '`' || (line.startsWith('$(', j) && !line.startsWith('$((', j))) return null;
        // in double quotes a backslash escapes only these; before anything else it stays
        if (line[j] === '\\' && /[$`"\\\n]/.test(line[j + 1] ?? '')) j++;
        else if (line[j] === '$' && VARIABLE.test(line[j + 1] ?? '')) expands = true;
        s += line[j] ?? '';
      }
      word = (word ?? '') + s;
      i = j + 1;
    } else if (c === '#' && word === null) {
      const nl = line.indexOf('\n', i);
      i = nl < 0 ? line.length : nl;
    } else if (rest.startsWith('$((')) {
      // arithmetic: a value, no command, unless a substitution in it runs one
      const close = line.indexOf('))', i);
      const text = line.slice(i, close < 0 ? line.length : close + 2);
      if (SUBSTITUTION.test(text.slice(3))) return null;
      word = (word ?? '') + text;
      expands = true;
      i = close < 0 ? line.length : close + 2;
    } else if (rest.startsWith('$(') || c === '`' || rest.startsWith('<(')) {
      end();
      out.push({ op: '(' });
      i += c === '`' ? 1 : 2;
    } else if (rest.startsWith('>(')) return null;
    else {
      const op = /^(?:&>>?|\d*(?:>>|>\||>&|<<<|<<-?|<&|<>|>|<))/.exec(rest)?.[0];
      // a number right before a redirection is its file descriptor, not a word
      if (op && (/^[&<>]/.test(op) || word === null)) {
        end();
        i += op.length;
        while (line[i] === ' ' || line[i] === '\t') i++;
        // the target is the next word, read as any word is
        const text = line.slice(i).match(/^(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^\s;&|()<>'"\\])*/)![0];
        const target = tokens(text);
        // a target that runs a command (`< \`…\``) is not read here
        if (!target || target.some((t) => !('word' in t))) return null;
        i += text.length;
        const to = target.map((t) => ('word' in t ? t.word : '')).join('');
        out.push(target.some((t) => 'word' in t && t.expands) ? { redirect: op.replace(/^\d+/, ''), to, expands: true } : { redirect: op.replace(/^\d+/, ''), to });
      } else if (/^(?:&&|\|\||\|&)/.test(rest)) {
        end();
        out.push({ op: rest.slice(0, 2) });
        i += 2;
      } else if (/[;&|()\n]/.test(c)) {
        end();
        out.push({ op: c });
        i++;
      } else if (c === ' ' || c === '\t' || c === '\r') {
        end();
        i++;
      } else {
        if (/[*?[{~]/.test(c) || (c === '$' && /['"]/.test(line[i + 1] ?? '')) || (c === '$' && VARIABLE.test(line[i + 1] ?? ''))) expands = true;
        word = (word ?? '') + c;
        i++;
      }
    }
  }
  end();
  return out;
}

/** Programs that write no file, whatever their arguments: they read, print, compare or wait. */
const READERS = new Set(
  ('sleep wc cat head tail ls pwd echo printf true false test [ [[ ]] : stat du df date which whoami id uname hostname ' +
    'grep egrep fgrep ag cut tr nl md5 md5sum shasum sha1sum sha256sum sha512sum cksum diff cmp comm basename dirname ' +
    'realpath readlink tree column jq wait cd pushd popd type seq expr od hexdump strings rev tac paste join fold numfmt ps ' +
    'pgrep uptime read exit return break continue let local declare export unset set shift').split(' '),
);

/** Words of the shell's own syntax that start a command or stand where one could: what follows them is the command. */
const KEYWORDS = new Set(['!', 'time', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '{', '}']);

/** Whether `args` of the program `name` (one of the readers with options that write, or one only some of whose uses write) write no file. */
function readOnly(name: string, args: string[]): boolean {
  if (READERS.has(name)) return true;
  const operands = args.filter((a) => !a.startsWith('-'));
  switch (name) {
    case 'sort':
      // `--o` is as good as `--output`
      return !args.some((a) => /^(?:-[^-]*o|--o)/.test(a));
    case 'rg':
      // a preprocessor it runs on each file
      return !args.some((a) => /^--(?:pre|hostname-bin)(?:=|$)/.test(a));
    case 'file':
      // compiling a magic file writes it
      return !args.some((a) => /^(?:-[^-]*C|--c)/.test(a));
    case 'uniq':
      // a second operand is where it writes
      return operands.length <= 1;
    case 'find':
      return !args.some((a) => /^-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/.test(a));
    case 'sed':
      // in place, a script from a file, or one that may write or run a command (`w file`, `s/…/…/wfile`, `e`)
      return !args.some((a) => /^(?:-[^-]*[iIf]|--in-place|--file)/.test(a) || /(?:^|[^A-Za-z])[wWe]/.test(a.replace(/^(?:--expression=|-[A-Za-z]*e)/, '')));
    case 'awk':
    case 'gawk':
      // a program from a file, one that redirects or runs a command, or edits in place
      return !args.some((a) => /[>|]|system\s*\(|^-[if]|^--(?:file|include)/.test(a));
    default:
      return false;
  }
}

/**
 * Whether a command line writes no file, read from the line alone: each of its commands is a
 * program that only reads, prints or waits (`sleep 30; wc -l out/export.csv`), and no output is
 * redirected into a file. What a line runs that is not known here (a script, a program with
 * options that write, `xargs`, a shell, a function) may write, and so does a line that is not
 * read to its end.
 */
export function writesNothing(command: string): boolean {
  const text = withoutHeredocs(command);
  // a substitution in a heredoc's text runs, though the text itself is only data
  const runs = (s: string) => s.match(new RegExp(SUBSTITUTION, 'g'))?.length ?? 0;
  if (runs(text) < runs(command)) return false;
  // a heredoc's delimiter with a quote inside its quotes is not read here
  if (/<<-?\s*(?:"[^"\n]*'|'[^'\n]*")/.test(command)) return false;
  const list = tokens(text);
  if (!list?.some((t) => 'word' in t)) return false;
  let words: string[] = [];
  const done = (): boolean => {
    let i = 0;
    // what precedes the command: keywords, variables set for it, prefixes that run it
    for (;;) {
      const w = words[i];
      if (w === undefined) return true;
      if (KEYWORDS.has(w) || ASSIGNMENT.test(w)) i++;
      else if (w === 'for' || w === 'select') return true;
      else if (w === 'command' || w === 'builtin' || w === 'nice' || w === 'env') {
        i++;
        // of the options, only those that run nothing else (`env -S '…'` runs its string)
        while (words[i]?.startsWith('-')) {
          if (!/^-(?:[inpu]|-ignore-environment|-unset=.*)$/.test(words[i]!)) return false;
          i += words[i] === '-n' || words[i] === '-u' ? 2 : 1;
        }
      } else if (/^g?timeout$/.test(w)) {
        i++;
        while (words[i]?.startsWith('-')) i += /^-[ks]$/.test(words[i]!) ? 2 : 1;
        i++;
      } else break;
    }
    // a program by its path may be anything (`./cat`)
    if (words[i]!.includes('/')) return false;
    return readOnly(words[i]!, words.slice(i + 1));
  };
  for (const t of list) {
    // a substitution even in quotes may run (`let 'a[$(…)]=0'`)
    if ('word' in t && SUBSTITUTION.test(t.word)) return false;
    if ('word' in t) words.push(t.word);
    else if ('redirect' in t) {
      if (/^(?:>|>>|>\||&>|&>>|<>)$/.test(t.redirect) && !NO_FILE.test(t.to)) return false;
      if (t.redirect === '>&' && !NO_FILE.test(t.to) && !DESCRIPTOR.test(t.to)) return false;
    } else {
      if (!done()) return false;
      words = [];
    }
  }
  return done();
}

/** A command of a line as `plainCommands` reads it: its words, quotes taken off, and its redirections. */
export interface PlainCommand {
  words: string[];
  /** Whether the shell still expands the word at the same index (a variable, a pattern, `~`). */
  expands: boolean[];
  redirects: { op: string; to: string }[];
}

/**
 * The commands of a line that runs them one after the other or in a pipe (`;`, `&&`, `||`, `|`, line
 * breaks), each with its redirections; null where the line runs more than it shows or is not read to
 * its end here: a substitution, a heredoc (where its text ends depends on quoting this reading does
 * not follow to the letter), a subshell, a command sent to the background.
 */
export function plainCommands(command: string): PlainCommand[] | null {
  // a carriage return, which this reading takes for a space, is part of a word to the shell
  if (withoutHeredocs(command) !== command || command.includes('\r')) return null;
  // a substitution outside quotes becomes a separator `(`, one in double quotes makes the line unread
  const list = tokens(command);
  if (!list) return null;
  const out: PlainCommand[] = [];
  const fresh = (): PlainCommand => ({ words: [], expands: [], redirects: [] });
  let current = fresh();
  for (const t of list) {
    if ('word' in t) current.words.push(t.word), current.expands.push(!!t.expands);
    else if ('redirect' in t) {
      // where it reads from or writes to is not known here
      if (t.expands) return null;
      current.redirects.push({ op: t.redirect, to: t.to });
    }
    else if (!/^(?:;|&&|\|\||\||\|&|\n)$/.test(t.op)) return null;
    else if (current.words.length || current.redirects.length) {
      out.push(current);
      current = fresh();
    }
  }
  if (current.words.length || current.redirects.length) out.push(current);
  return out;
}

/** Whether a command (its words) only reads, prints or waits, as `writesNothing` tells; a program by its path may be anything. */
export const readsOnly = (words: string[]) => !!words[0] && !words[0].includes('/') && readOnly(words[0], words.slice(1));

/** Whether a redirection writes no file: it reads one, or writes to a device or another descriptor. */
export const writesNoFile = (r: { op: string; to: string }) =>
  !/^(?:>|>>|>\||&>|&>>|<>|>&)$/.test(r.op) || NO_FILE.test(r.to) || (r.op === '>&' && DESCRIPTOR.test(r.to));

/** Where a substitution that opened before `i` (`$(`, `<(`, `>(`) closes in `line`: the index of its `)`, or the line's end. */
function closing(line: string, i: number): number {
  for (let depth = 1; i < line.length; i++) {
    const c = line[i]!;
    if (c === '\\') i++;
    else if (line.startsWith("$'", i)) {
      for (i += 2; i < line.length && line[i] !== "'"; i++) if (line[i] === '\\') i++;
    } else if (c === "'") i = end(line.indexOf("'", i + 1), line);
    else if (c === '"') for (i++; i < line.length && line[i] !== '"'; i++) line.startsWith('$(', i) ? (i = closing(line, i + 2)) : line[i] === '\\' && i++;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return line.length;
}

const end = (found: number, line: string) => (found < 0 ? line.length : found);

/** A word of a command line: its text with quotes taken off, whether any part was quoted, and substitutions it runs. */
type Word = { text: string; quoted: boolean; subs: string[] };
/** A scanned item of a command line: a word, a control operator, or a redirection's target (whose substitutions still run). */
type ShellToken = { word: Word } | { op: string } | { redirect: Word };

/**
 * Scan a command line into words (quotes taken off, substitutions recorded), control operators and
 * redirection targets. Command substitutions inside double quotes and arithmetic expansions are
 * recorded too; single quotes and comments are skipped.
 */
function scan(line: string): ShellToken[] {
  const out: ShellToken[] = [];
  let word: Word | null = null;
  // the word under way is a redirection's target
  let target = false;
  const ensure = () => (word ??= { text: '', quoted: false, subs: [] });
  const endWord = () => {
    if (word !== null) {
      out.push(target ? { redirect: word } : { word });
      target = false;
      word = null;
    }
  };
  const add = (text: string, quoted = false) => {
    const w = ensure();
    w.text += text;
    if (quoted) w.quoted = true;
  };
  // a substitution at `i`: its code is recorded on the current word; returns where it ends, or undefined
  const substitution = (i: number): number | undefined => {
    if (line[i] === '`') {
      let close = i + 1;
      while (close < line.length && line[close] !== '`') close += line[close] === '\\' ? 2 : 1;
      close = Math.min(close, line.length);
      ensure().subs.push(line.slice(i + 1, close));
      return close + 1;
    }
    if (line.startsWith('$((', i)) {
      ensure();
      let j = i + 3;
      for (let depth = 2; j < line.length && depth > 0; ) {
        if (line[j] === '\\') j += 2;
        else if (line[j] === '`' || (line.startsWith('$(', j) && !line.startsWith('$((', j))) j = substitution(j)!;
        else {
          if (line[j] === '(') depth++;
          else if (line[j] === ')') depth--;
          j++;
        }
      }
      return j;
    }
    if (!/^[$<>]\(/.test(line.slice(i, i + 2))) return undefined;
    const close = closing(line, i + 2);
    ensure().subs.push(line.slice(i + 2, close));
    return close + 1;
  };
  for (let i = 0; i < line.length; ) {
    const c = line[i]!;
    const past = substitution(i);
    if (past !== undefined) i = past;
    else if (c === '\\') {
      if (line[i + 1] !== '\n') add(line[i + 1] ?? '', true);
      i += 2;
    } else if (line.startsWith("$'", i)) {
      add('', true);
      for (i += 2; i < line.length && line[i] !== "'"; i++) {
        if (line[i] === '\\' && i + 1 < line.length) {
          const esc = line[++i]!;
          add(esc === 'n' ? '\n' : esc === 't' ? '\t' : esc === 'r' ? '\r' : esc, true);
        } else add(line[i]!, true);
      }
      i++;
    } else if (c === "'") {
      const close = end(line.indexOf("'", i + 1), line);
      add(line.slice(i + 1, close), true);
      i = close + 1;
    } else if (c === '"') {
      add('', true);
      for (i++; i < line.length && line[i] !== '"'; ) {
        const inner = /[$`]/.test(line[i]!) ? substitution(i) : undefined;
        if (inner !== undefined) i = inner;
        else if (line[i] === '\\' && i + 1 < line.length) {
          const next = line[i + 1]!;
          if (next === '\n') i += 2;
          else if (/[$`"\\]/.test(next)) {
            add(next, true);
            i += 2;
          } else {
            add('\\' + next, true);
            i += 2;
          }
        } else {
          add(line[i]!, true);
          i++;
        }
      }
      i++;
    } else if (c === '#' && word === null) i = end(line.indexOf('\n', i), line);
    else {
      const rest = line.slice(i);
      const redirect = /^(?:&>>?|\d*(?:>>|>\||>&|<<<|<<-?|<&|<>|>|<))/.exec(rest)?.[0];
      if (redirect && (/^[&<>]/.test(redirect) || word === null)) {
        endWord();
        target = true;
        i += redirect.length;
        continue;
      }
      const multi = /^(?:&&|\|\||\|&|;;&|;;|;&)/.exec(rest)?.[0];
      if (multi) {
        endWord();
        target = false;
        out.push({ op: multi });
        i += multi.length;
        continue;
      }
      if (/[;&|()\n]/.test(c)) {
        endWord();
        target = false;
        out.push({ op: c });
      } else if (/\s/.test(c)) endWord();
      else add(c);
      i++;
    }
  }
  endWord();
  return out;
}

/**
 * The commands of a command line, each as its words with the quotes taken off: what stands between
 * `;`, `&&`, `||`, `|`, `&`, parentheses and line breaks, and what a substitution runs, in double
 * quotes too. A redirection and its target are no words, nor does a heredoc's text count. Best
 * effort: what a script or a program starts by itself is not seen.
 */
function simpleCommands(line: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [];
  const flush = () => {
    if (words.length) out.push(words);
    words = [];
  };
  const collectSubs = (w: Word) => {
    for (const code of w.subs) out.push(...simpleCommands(code));
  };
  for (const t of scan(line)) {
    if ('word' in t) {
      collectSubs(t.word);
      words.push(t.word.text);
    } else if ('redirect' in t) collectSubs(t.redirect);
    else flush();
  }
  flush();
  return out;
}

/** A variable set before a command (`X=1`, `a[0]+=2`). */
const ASSIGNMENT = /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/;

/** Where `words` go on after the options from `i` on, of which those in `options` take a value of their own; `--` ends them. */
function pastOptions(words: string[], i: number, options: Set<string>): number {
  for (; words[i]?.startsWith('-'); i++) {
    if (words[i] === '--') return i + 1;
    if (options.has(words[i]!)) i++;
  }
  return i;
}

/** Programs that run the command that follows them, with their options that take a value of their own. */
const WRAPPERS = new Map(
  Object.entries({
    env: '-u -C --unset --chdir',
    sudo: '-u -g -h -p -C -D -R -T -r -t -U --user --group',
    doas: '-u -C',
    command: '',
    builtin: '',
    exec: '-a',
    nohup: '',
    setsid: '',
    time: '-f -o',
    nice: '-n',
    ionice: '-c -n',
    stdbuf: '-i -o -e',
    caffeinate: '-t -w',
    timeout: '-k -s --kill-after --signal',
    gtimeout: '-k -s --kill-after --signal',
    xargs: '-I -n -P -L -d -a -E -s',
  }).map(([name, options]) => [name, new Set(options.split(' '))]),
);

/** Non-POSIX shells a command line is given to run, by the option before it: `pwsh -Command …`, `cmd /c …`. */
const GIVEN: [program: RegExp, option: RegExp][] = [
  [/^(?:pwsh|powershell)$/i, /^-c(?:ommand)?$/i],
  [/^cmd$/i, /^\/[ck]$/i],
];
/** ssh's options that take a value of their own. */
const SSH_VALUE = /^-[bcDEeFIiJLlmOopQRSWw]$/;

/** A program's name without the directory it is in. */
const programName = (word: string) => word.replace(/^.*[/\\]/, '').replace(/\.(?:exe|cmd|bat)$/i, '');

/**
 * What a command line runs: each of its commands as its words, from the program on, and beside one
 * that only starts another (`sudo`, `timeout 30`, `bash -c '…'`, `ssh host …`, `eval`) that other.
 */
export function commandsIn(line: string, depth = 0): string[][] {
  return simpleCommands(withoutHeredocs(line)).flatMap((words) => {
    const out: string[][] = [];
    let i = 0;
    for (; words[i] !== undefined; ) {
      const w = words[i]!;
      const options = WRAPPERS.get(programName(w));
      if (KEYWORDS.has(w) || ASSIGNMENT.test(w)) i++;
      else if (options) {
        out.push(words.slice(i));
        i = pastOptions(words, i + 1, options);
        if (/timeout$/.test(w)) i++;
      } else break;
    }
    const rest = words.slice(i);
    if (!rest.length) return out;
    out.push(rest);
    const given = depth < 5 ? givenTo(rest) : undefined;
    return given === undefined ? out : [...out, ...commandsIn(given, depth + 1)];
  });
}

/** The command line a command's program runs in turn, where it is one that does. */
function givenTo(words: string[]): string | undefined {
  const program = programName(words[0]!);
  if (program === 'eval') {
    const start = words[1] === '--' ? 2 : 1;
    return start < words.length ? words.slice(start).join(' ') : undefined;
  }
  if (program === 'ssh') {
    let i = 1;
    for (; i < words.length && words[i]!.startsWith('-'); i++) {
      if (words[i] === '--') {
        i++;
        break;
      }
      if (SSH_VALUE.test(words[i]!)) i++;
    }
    return i + 1 < words.length ? words.slice(i + 1).join(' ') : undefined;
  }
  if (SHELL.test(program)) {
    for (let i = 1; i < words.length; i++) {
      const w = words[i]!;
      if (w === '--' || !/^[-+]/.test(w)) return undefined;
      if (/^-[a-z]*c[a-z]*$/.test(w)) return words[w.includes('o') ? i + 2 : i + 1];
      if (/^[-+][a-z]*o$/.test(w) || w === '--rcfile' || w === '--init-file') i++;
    }
    return undefined;
  }
  const option = GIVEN.find(([p]) => p.test(program))?.[1];
  const at = option ? words.findIndex((w, k) => k > 0 && option.test(w)) : -1;
  return at < 0 ? undefined : words.slice(at + 1).join(' ');
}

/** Whether a command (its words) starts with `prefix` (`git push`), the program's options before its subcommand passed over (`git -C app push`). */
function startsWith(words: string[], prefix: string): boolean {
  const [program, ...wanted] = prefix.trim().split(/\s+/);
  if (!program || (words[0] !== program && programName(words[0]!) !== program)) return false;
  let i = 1;
  for (const w of wanted) {
    while (words[i] !== w) {
      if (!words[i]?.startsWith('-')) return false;
      i++;
      // the option's value, unless the word looked for or another option follows it
      if (words[i] !== undefined && words[i] !== w && !words[i]!.startsWith('-')) i++;
    }
    i++;
  }
  return true;
}

/** Which of the prefixes (`git push`) one of the commands that `lines` run starts with; none where none does. */
export function askedBefore(lines: string[], prefixes: string[]): string | undefined {
  if (!prefixes.length) return undefined;
  const commands = lines.flatMap((l) => commandsIn(l));
  return prefixes.find((p) => commands.some((c) => startsWith(c, p)));
}

/** A foreground command may sleep this long; anything longer keeps the owner's notes from the agent. */
export const FOREGROUND_SLEEP_LIMIT = 30;

/** Short waits the refusal suggests; both pass it (tested), the first also where `timeout` is missing (macOS). */
export const BOUNDED_WAITS = [
  'for i in $(seq 1 15); do curl -sf localhost:3000 && break; sleep 2; done',
  "timeout 30 bash -c 'until curl -sf localhost:3000; do sleep 2; done'",
];

/** Why a command that sleeps too long in the foreground is not run, as both runtimes tell their agents, then `advice` on how to wait instead in that runtime's terms. */
export const waitRefusal = (advice: string) =>
  `Not run: this command sleeps in the foreground for more than ${FOREGROUND_SLEEP_LIMIT} seconds (or in a loop with no bound), and a note from the owner reaches you only once a command is done. ${advice}`;

/** `waitRefusal` for the agents of a harness without background tasks that wake the session (Codex, Gemini, OpenCode). */
export const WAIT_REFUSED = waitRefusal(
  `Wait in commands that sleep ${FOREGROUND_SLEEP_LIMIT} seconds at most, e.g. \`${BOUNDED_WAITS[0]}\`, and run one again until what you wait for is there. For anything longer, snooze (snooze) and end your turn: Obeya wakes you then.`,
);

/** A `PreToolUse` hook's answer that refuses `command` for `reason` when it sleeps in the foreground longer than the limit; nothing when it may run. */
export function refuseLongWait(command: string, reason: string) {
  if (foregroundSleep(command) <= FOREGROUND_SLEEP_LIMIT) return undefined;
  return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } };
}

/** Shell keywords that introduce or continue a command without opening or closing a loop/group of their own. */
const SKIP_KEYWORDS = new Set(['!', 'then', 'else', 'elif', 'do']);

/** Duration token accepted by `sleep` and `timeout`. */
const DURATION = /^(?:\d+(?:\.\d+)?[smhd]?|inf(?:inity)?)$/;

/**
 * How many seconds a shell command sleeps in the foreground, read from the command line alone:
 * `sleep` with its durations (`sleep 90`, `sleep 5m`, `sleep 1m 30s`), times the iterations of the
 * loop it is in (a `for` over a word list, `seq` or `{a..b}`; `while` and `until` have no bound).
 * A command that `timeout N` starts counts at most N, wherever it stands (`cd app && timeout 30 bash
 * -c 'until …; do sleep 2; done'`). What runs behind `&` does not count, nor does quoted text or a
 * heredoc's text unless a shell runs it (`bash -c`, `sh -c`, `ssh host '…'`, `eval`, `bash <<EOF`,
 * `cat <<EOF | sh`); command substitutions in double quotes still count. Commands that only sleep
 * inside scripts or programs they call are not seen.
 */
export function foregroundSleep(command: string, depth = 0): number {
  if (depth > 8) return 0;
  // per open loop or group (and the command line itself): seconds of finished commands, and of the one in progress
  type Frame = { done: number; current: number; iterations: number; closer: string };
  const stack: Frame[] = [{ done: 0, current: 0, iterations: 1, closer: '' }];
  const top = () => stack.at(-1)!;
  const closeFrame = () => {
    const loop = stack.pop()!;
    const body = loop.done + loop.current;
    top().current += body > 0 ? body * loop.iterations : 0;
  };

  let words: Word[] = [];
  let subSleep = 0;
  const runSubs = (w: Word) => {
    for (const code of w.subs) subSleep += foregroundSleep(code, depth + 1);
  };

  const flushCommand = () => {
    if (!words.length && subSleep === 0) return;
    const cmdWords = words;
    const subs = subSleep;
    words = [];
    subSleep = 0;

    let i = 0;
    while (i < cmdWords.length) {
      const w = cmdWords[i]!;
      if (!w.quoted) {
        if (w.text === 'while' || w.text === 'until') {
          stack.push({ done: 0, current: 0, iterations: Infinity, closer: 'done' });
          i++;
          continue;
        }
        if (w.text === 'for') {
          // substitutions in the `for` header run once in the enclosing frame before the loop
          top().current += subs;
          stack.push({ done: 0, current: 0, iterations: forIterations(cmdWords.slice(i + 1)), closer: 'done' });
          return;
        }
        if (w.text === 'if') {
          stack.push({ done: 0, current: 0, iterations: 1, closer: 'fi' });
          i++;
          continue;
        }
        if (w.text === 'case') {
          stack.push({ done: 0, current: 0, iterations: 1, closer: 'esac' });
          top().current += subs;
          return;
        }
        if (w.text === '{') {
          stack.push({ done: 0, current: 0, iterations: 1, closer: '}' });
          i++;
          continue;
        }
        if (w.text === top().closer && (w.text === 'done' || w.text === '}' || w.text === 'fi' || w.text === 'esac')) {
          closeFrame();
          i++;
          continue;
        }
        if (w.text === 'time') {
          i++;
          if (cmdWords[i] && !cmdWords[i]!.quoted && cmdWords[i]!.text === '-p') i++;
          continue;
        }
        if (SKIP_KEYWORDS.has(w.text)) {
          i++;
          continue;
        }
      }
      break;
    }

    // substitutions in a command's words run before the command itself (not bounded by `timeout`)
    top().current += subs;
    if (i < cmdWords.length) top().current += commandSleep(cmdWords.slice(i).map((w) => w.text), depth);
  };

  for (const t of scan(withoutHeredocs(command))) {
    if ('word' in t) {
      runSubs(t.word);
      words.push(t.word);
    } else if ('redirect' in t) {
      runSubs(t.redirect);
    } else {
      flushCommand();
      if (t.op === '(') stack.push({ done: 0, current: 0, iterations: 1, closer: ')' });
      else if (t.op === ')' && top().closer === ')') closeFrame();
      else if (t.op === '&') top().current = 0;
      else if (t.op === ';' || t.op === '\n' || t.op === ';;') {
        top().done += top().current;
        top().current = 0;
      }
    }
  }
  flushCommand();

  // loops left open (a command line cut off) count as they stand
  while (stack.length > 1) closeFrame();
  return top().done + top().current || 0;
}

/** How many seconds one simple command sleeps in the foreground, unwrapping wrappers (`timeout`, `sudo`, `env`, …) and shells (`bash -c`, `ssh`, `eval`). */
function commandSleep(words: string[], depth: number): number {
  let i = 0;
  while (i < words.length) {
    const w = words[i]!;
    if (KEYWORDS.has(w) || ASSIGNMENT.test(w)) {
      i++;
      continue;
    }
    const program = programName(w);
    if (program === 'timeout' || program === 'gtimeout') {
      const options = WRAPPERS.get(program)!;
      i = pastOptions(words, i + 1, options);
      const dur = words[i];
      if (dur === undefined) return 0;
      const bound = DURATION.test(dur) ? seconds(dur) || Infinity : Infinity;
      return Math.min(bound, commandSleep(words.slice(i + 1), depth));
    }
    const options = WRAPPERS.get(program);
    if (options) {
      i = pastOptions(words, i + 1, options);
      continue;
    }
    break;
  }
  const rest = words.slice(i);
  if (!rest.length) return 0;
  const program = programName(rest[0]!);
  if (program === 'sleep') {
    let s = 0;
    let k = 1;
    if (rest[k] === '--') k++;
    while (k < rest.length && DURATION.test(rest[k]!)) s += seconds(rest[k++]!);
    return s;
  }
  const given = givenTo(rest);
  return given === undefined ? 0 : foregroundSleep(given, depth + 1);
}

function seconds(d: string): number {
  if (d.startsWith('inf')) return Infinity;
  const n = Number.parseFloat(d);
  return n * ({ m: 60, h: 3600, d: 86400 }[d.at(-1)!] ?? 1);
}

/** How often a `for` runs from its header (`i in a b c`, `i in $(seq 1 60)`, `i in {1..60}`); unknown counts as unbounded. */
function forIterations(header: Word[]): number {
  const at = header.findIndex((w) => !w.quoted && w.text === 'in');
  if (at < 0) return Infinity;
  let total = 0;
  for (const w of header.slice(at + 1)) {
    if (w.subs.length) {
      if (w.quoted) {
        total += 1;
        continue;
      }
      const seq = w.text === '' && w.subs.length === 1 ? w.subs[0]!.trim().match(/^seq\s+(-?\d+)(?:\s+(-?\d+))?(?:\s+(-?\d+))?$/) : null;
      if (!seq) return Infinity;
      const [first, step, last] =
        seq[3] !== undefined ? [Number(seq[1]), Number(seq[2]), Number(seq[3])] : seq[2] !== undefined ? [Number(seq[1]), 1, Number(seq[2])] : [1, 1, Number(seq[1])];
      if (step === 0) return Infinity;
      total += Math.max(0, Math.floor((last - first) / step) + 1);
      continue;
    }
    if (!w.quoted) {
      const range = w.text.match(/^\{(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?\}$/);
      if (range) {
        const first = Number(range[1]);
        const last = Number(range[2]);
        const rawStep = range[3] !== undefined ? Number(range[3]) : first <= last ? 1 : -1;
        if (rawStep === 0) return Infinity;
        total += Math.floor(Math.abs(last - first) / Math.abs(rawStep)) + 1;
        continue;
      }
      if (w.text.includes('$')) return Infinity;
    } else if (/^\$[@*]$/.test(w.text) || /^\$\{[^}]*\[[@*]\]\}$/.test(w.text)) {
      return Infinity;
    }
    total += 1;
  }
  return total;
}
