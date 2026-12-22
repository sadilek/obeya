// The skill that lets an agent outside Obeya (Claude Code, Codex, Gemini or OpenCode in a terminal
// or an editor, in any folder) propose a card: one SKILL.md, which has the agent write a file into
// the inbox in Obeya's home (inbox.ts) with its own file tool. Obeya installs it into the skill
// folder of each harness it finds on this machine, at the owner's click in the settings or on their
// word to Obeya; the app and the checkout install the same file.

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { HARNESSES, type Harness } from '../core/agents';
import { messageOf } from '../core/text';
import type { OutsideSkillView } from '../core/types';

/**
 * The home the harnesses' skill folders lie in: the user's, or for a demo or a live check the one
 * `OBEYA_SKILL_HOME` names, so a scratch Obeya leaves the owner's skill folders as they are.
 */
export const skillHome = () => process.env.OBEYA_SKILL_HOME || homedir();

/** Where the skill folders lie: under `home`, Claude Code's in its own folder where that is not `~/.claude`. */
export interface SkillPlaces {
  home: string;
  claude?: string;
}

/** This machine's: Claude Code reads its skills from `CLAUDE_CONFIG_DIR` where that is set. */
export const skillPlaces = (): SkillPlaces => ({ home: skillHome(), ...(process.env.CLAUDE_CONFIG_DIR && !process.env.OBEYA_SKILL_HOME ? { claude: process.env.CLAUDE_CONFIG_DIR } : {}) });

/** The skill's name, and its folder's in each skill folder. */
export const OUTSIDE_SKILL = 'obeya-card';

/**
 * The skill folder each harness reads, under the user's home. OpenCode has none of its own here: it
 * reads Claude Code's and the shared one (`~/.agents/skills`), and would find the skill twice.
 */
const DIRS: Record<Exclude<Harness, 'opencode'>, string[]> = {
  claude: ['.claude', 'skills'],
  // the user's folder of Codex's skills, which many other harnesses read too
  codex: ['.agents', 'skills'],
  // the Antigravity CLI: its versions read this one, not all of them the shared one
  gemini: ['.gemini', 'config', 'skills'],
};

/** Where the skill goes for each harness found on this machine: OpenCode through Claude Code's folder or the shared one. */
export function skillTargets(found: Harness[], { home, claude }: SkillPlaces): { harness: Harness; file: string; through?: Harness }[] {
  const at = (h: Exclude<Harness, 'opencode'>) => join(...(h === 'claude' && claude ? [claude, 'skills'] : [home, ...DIRS[h]]), OUTSIDE_SKILL, 'SKILL.md');
  return HARNESSES.filter((h) => found.includes(h)).map((h) => {
    if (h !== 'opencode') return { harness: h, file: at(h) };
    // without Codex here, or Claude Code in its usual folder, the shared folder is OpenCode's
    const through = found.includes('claude') && !claude ? 'claude' : found.includes('codex') ? 'codex' : undefined;
    return through ? { harness: h, file: at(through), through } : { harness: h, file: at('codex') };
  });
}

/** Whether the skill is there for each harness found, as it is now, older, or not at all (or not readable). */
export async function outsideSkillView(found: Harness[], places = skillPlaces()): Promise<OutsideSkillView> {
  return {
    harnesses: await Promise.all(
      skillTargets(found, places).map(async ({ harness, file, through }) => {
        const there = await readFile(file, 'utf8').catch(() => null);
        return { id: harness, state: there === null ? 'missing' : there === OUTSIDE_SKILL_MD ? 'installed' : 'outdated', file, ...(through ? { through } : {}) } as const;
      }),
    ),
  };
}

/**
 * Writes the skill for each harness found where it is missing or older; returns the view after.
 * Throws where a folder could not be written, once the others have it.
 */
export async function installOutsideSkill(found: Harness[], places = skillPlaces()): Promise<OutsideSkillView> {
  const failed: string[] = [];
  for (const { file } of skillTargets(found, places)) {
    try {
      if ((await readFile(file, 'utf8').catch(() => null)) === OUTSIDE_SKILL_MD) continue;
      await mkdir(dirname(file), { recursive: true });
      const tmp = join(dirname(file), `.${randomUUID()}.tmp`);
      await writeFile(tmp, OUTSIDE_SKILL_MD);
      await rename(tmp, file);
    } catch (e) {
      failed.push(messageOf(e));
    }
  }
  if (failed.length) throw new Error([...new Set(failed)].join('; '));
  return outsideSkillView(found, places);
}

/** The skill. Its format, the inbox file's, is one Obeya reads for good (design: Cards from outside). */
export const OUTSIDE_SKILL_MD = `---
name: ${OUTSIDE_SKILL}
description: Put a card on the user's Obeya canvas from here, in any folder - a task for one of Obeya's coding agents, now or from a later date on, or an idea to think through. Use when the user asks for a card, task or idea in Obeya or on the canvas, or wants Obeya to do or check something (later). An agent that works for Obeya itself proposes cards with its propose_card tool.
---

# A card on Obeya's canvas

Obeya is the user's canvas for directing coding agents. A file written into its inbox becomes a proposed card there, which the user accepts or dismisses. A proposal with a start time starts by itself at that time once the user has accepted it.

## Write the card

Obeya's home is the folder named by the environment variable \`OBEYA_HOME\`, or else \`.obeya\` in the user's home directory (\`~/.obeya\`; on Windows \`%USERPROFILE%\\.obeya\`). Its inbox is the folder \`inbox\` in it.

Write a new file \`inbox/<name>.json\` there with your file-writing tool, \`<name>\` new and telling (\`2026-12-21-1432-tax-notice\`: day, time, matter), as JSON in UTF-8:

\`\`\`json
{
  "title": "Check the tax notice for 2025",
  "text": "Compare the notice in Taxes/2025 with the return we filed ...",
  "idea": false,
  "startAt": "2027-04-01T08:00:00+02:00",
  "reason": "The notice is due in March.",
  "folder": "/Users/alex/Documents",
  "from": "Claude Code"
}
\`\`\`

- \`title\`: short and precise.
- \`text\`: the card's task, written for the agent who will take it on, which has seen neither this conversation nor this folder: what is wrong or wanted, where (files, names), what done looks like.
- \`idea\`: \`true\` for something to think through with the user before anyone builds it; left out, the card is a task.
- \`startAt\`: only for a card that is to start later, ISO 8601 with the timezone offset. It counts once the user accepts the proposal. An idea takes none.
- \`reason\`: optional, why the card is proposed, for the user.
- \`folder\`: the absolute path of the directory you work in. Obeya puts the card on the canvas this folder belongs to.
- \`canvas\`: only when the user names a canvas, or when Obeya asks for one (below): the canvas's name.
- \`from\`: your name as an agent (Claude Code, Codex, Gemini, OpenCode, ...).

The file lies outside your working directory, so your tool may ask the user to allow the write: that is the card going to Obeya.

## What became of it

About five seconds later, look for the file of the same name:

- In \`inbox/done/\`: its \`result\` names the proposed card (\`card\`, a number like K42), its \`canvas\` and a link to it (\`url\`). Tell the user the proposal waits for them there. With \`sameAs\`, Obeya holds it for the same as that card on the canvas (\`sameAs.why\`; \`sameAs.state\` says where that card stands, the user may have dismissed it); with \`overlaps\`, it shares a part with that card. Tell the user that too: they decide on the proposal.
- In \`inbox/failed/\`: \`result.error\` says why, and \`result.canvases\` lists the canvases with their folders. If the folder belongs to no canvas or to several, ask the user which canvas the card goes on and write the file again under the same name, with \`canvas\` set to its name: Obeya then clears the failed one.
- Still in \`inbox/\`: if Obeya's home has no \`server.json\`, or the process with the \`pid\` named there is not running (\`kill -0 <pid>\`; on Windows \`tasklist /FI "PID eq <pid>"\`), tell the user: "Obeya isn't running. The card will appear the next time it starts." It does so only if this folder belongs to one of the user's canvases, which nobody can ask about then: if you do not know that it does, ask the user which canvas the card goes on, and add \`canvas\` to the file. Otherwise look again a few seconds later.
- In none of the three folders: Obeya has it in hand and compares it with the cards on the canvas, which takes up to two minutes. Look again. Still in none of them after that, its canvas does not run right now: tell the user the card appears once it does.
`;
