// The skill for agents outside Obeya goes into the skill folder of each harness on the machine.

import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installOutsideSkill, OUTSIDE_SKILL_MD, outsideSkillView, skillTargets } from './outside-skill';

let home: string;
beforeEach(() => (home = mkdtempSync(join(tmpdir(), 'obeya-skill-'))));
afterEach(() => rmSync(home, { recursive: true, force: true }));

const file = (...dirs: string[]) => join(home, ...dirs, 'obeya-card', 'SKILL.md');

test('each harness reads it from its own folder, OpenCode from Claude Code’s or the shared one', () => {
  expect(skillTargets(['claude', 'codex', 'gemini', 'opencode'], { home })).toEqual([
    { harness: 'claude', file: file('.claude', 'skills') },
    { harness: 'codex', file: file('.agents', 'skills') },
    { harness: 'gemini', file: file('.gemini', 'config', 'skills') },
    { harness: 'opencode', file: file('.claude', 'skills'), through: 'claude' },
  ]);
  expect(skillTargets(['codex', 'opencode'], { home }).at(-1)).toEqual({ harness: 'opencode', file: file('.agents', 'skills'), through: 'codex' });
  // Claude Code keeping its files elsewhere reads its skills there, where OpenCode does not look
  expect(skillTargets(['claude', 'opencode'], { home, claude: join(home, 'elsewhere') })).toEqual([
    { harness: 'claude', file: file('elsewhere', 'skills') },
    { harness: 'opencode', file: file('.agents', 'skills') },
  ]);
  // alone on the machine, OpenCode gets the shared folder
  expect(skillTargets(['opencode'], { home })).toEqual([{ harness: 'opencode', file: file('.agents', 'skills') }]);
});

test('installing writes it where it is missing or older, and leaves other skills alone', async () => {
  const found = ['claude', 'gemini', 'opencode'] as const;
  expect((await outsideSkillView([...found], { home })).harnesses.map((h) => h.state)).toEqual(['missing', 'missing', 'missing']);
  mkdirSync(join(home, '.gemini', 'config', 'skills', 'obeya-card'), { recursive: true });
  writeFileSync(file('.gemini', 'config', 'skills'), 'an older version');
  writeFileSync(join(home, '.gemini', 'config', 'skills', 'obeya-card', 'notes.md'), 'kept');
  expect((await outsideSkillView([...found], { home })).harnesses.map((h) => h.state)).toEqual(['missing', 'outdated', 'missing']);

  const after = await installOutsideSkill([...found], { home });
  expect(after.harnesses.map((h) => [h.id, h.state, h.through])).toEqual([
    ['claude', 'installed', undefined],
    ['gemini', 'installed', undefined],
    ['opencode', 'installed', 'claude'],
  ]);
  expect(readFileSync(file('.claude', 'skills'), 'utf8')).toBe(OUTSIDE_SKILL_MD);
  expect(readFileSync(file('.gemini', 'config', 'skills'), 'utf8')).toBe(OUTSIDE_SKILL_MD);
  expect(readFileSync(join(home, '.gemini', 'config', 'skills', 'obeya-card', 'notes.md'), 'utf8')).toBe('kept');
});

test('a folder that cannot be written keeps no other harness from the skill, and is told', async () => {
  // a file where Claude Code's folder would be
  writeFileSync(join(home, '.claude'), '');
  await expect(installOutsideSkill(['claude', 'codex'], { home })).rejects.toThrow('.claude');
  expect((await outsideSkillView(['claude', 'codex'], { home })).harnesses.map((h) => h.state)).toEqual(['missing', 'installed']);
});

test('the skill names itself and tells where the inbox is without a port or a key', () => {
  expect(OUTSIDE_SKILL_MD).toStartWith('---\nname: obeya-card\ndescription: ');
  expect(OUTSIDE_SKILL_MD).toContain('`OBEYA_HOME`');
  expect(OUTSIDE_SKILL_MD).toContain('%USERPROFILE%\\.obeya');
  expect(OUTSIDE_SKILL_MD).not.toContain('owner.key');
  expect(OUTSIDE_SKILL_MD).not.toContain('X-Obeya-Key');
});
