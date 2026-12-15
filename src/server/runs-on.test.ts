import { describe, expect, test } from 'bun:test';
import { AGENT_DEFAULTS, AGENT_EFFORTS, agentDefault, type AgentSetting, type HarnessView } from '../core/agents';
import { chosenLine, findModel, modelsLine, runsOn, type RunsOnArgs } from './runs-on';

const harnesses: HarnessView[] = [
  { id: 'claude', ready: true, models: [{ id: 'fable', resolved: 'claude-fable-5-2' }, { id: 'opus', resolved: 'claude-opus-5-5' }, { id: 'haiku', resolved: 'claude-haiku-5-5' }] },
  { id: 'codex', ready: true, models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['low', 'medium', 'high'], isDefault: true }, { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', efforts: ['low', 'medium'] }] },
  { id: 'gemini', ready: false, models: [] },
  {
    id: 'opencode',
    ready: true,
    models: [
      { id: 'zen/haiku-like', name: 'Haiku Like', provider: { id: 'zen', name: 'Zen' }, free: true },
      { id: 'zen/river-small', name: 'River Small', provider: { id: 'zen', name: 'Zen' } },
      { id: 'lake/river-small', name: 'River Small', provider: { id: 'lake', name: 'Lake' } },
    ],
  },
];
const setting: AgentSetting = AGENT_DEFAULTS.worker;
const presetOf = (h: Parameters<typeof agentDefault>[1]) => agentDefault('worker', h).model;
const machines = [{ name: 'desk', host: null }, { name: 'gpu-box', host: 'gpu-box' }];
const found = (said: string) => {
  const f = findModel(harnesses, said, presetOf);
  return typeof f === 'string' ? f : [f.harness, f.choice.value];
};
const choose = (args: RunsOnArgs, own?: Parameters<typeof runsOn>[1]['own']) => runsOn(args, { harnesses, setting, presetOf, own, machines });

describe('a model as the owner says it', () => {
  test('is found by its id, by its name with or without the version, and by its harness', () => {
    expect(found('fable')).toEqual(['claude', 'fable']);
    expect(found('Fable 5.2')).toEqual(['claude', 'fable']);
    expect(found('Claude Opus')).toEqual(['claude', 'opus']);
    expect(found('Codex')).toEqual(['codex', 'gpt-#-sol']);
    expect(found('Codex Terra')).toEqual(['codex', 'gpt-#-terra']);
    expect(found('zen/river-small')).toEqual(['opencode', 'zen/river-small']);
    expect(found('River Small Lake')).toEqual(['opencode', 'lake/river-small']);
    // a harness's own model goes before one through OpenCode that has the word in its name
    expect(found('haiku')).toEqual(['claude', 'haiku']);
  });

  test('is refused with what there is where none fits, several do, or its harness is not set up', () => {
    expect(found('Llama')).toStartWith('no model Llama; the models are: Claude Code: fable (Fable 5.2), opus (Opus 5.5)');
    expect(found('River Small')).toContain('may be several models: OpenCode zen/river-small');
    expect(found('Gemini')).toBe('Gemini is not set up on this machine');
  });

  test('the list names the models of every harness that is set up', () => {
    const line = modelsLine(harnesses);
    expect(line).toContain('Codex: gpt-#-sol (');
    expect(line).not.toContain('Gemini');
  });
});

describe('what an action chooses for a card', () => {
  test('a machine by its name, however it is written, this one, or the first with room again', () => {
    expect(choose({ machine: 'GPU Box' })).toEqual({ machine: { host: 'gpu-box' } });
    expect(choose({ machine: 'desk' })).toEqual({ machine: { host: null } });
    expect(choose({ machine: 'here' })).toEqual({ machine: { host: null } });
    expect(choose({ machine: 'any' })).toEqual({ machine: null });
    expect(choose({ machine: 'attic' })).toContain('its agents work on desk, gpu-box');
    expect(runsOn({ machine: 'attic' }, { harnesses, setting, presetOf })).toContain('only on the machine Obeya runs on');
  });

  test("a model and effort; what equals the setting is no choice of the card's", () => {
    expect(choose({ model: 'fable' })).toEqual({ agent: { harness: 'claude', model: 'fable' } });
    expect(choose({ model: 'fable', effort: 'max' })).toEqual({ agent: { harness: 'claude', model: 'fable', effort: 'max' } });
    expect(choose({ effort: 'low' })).toEqual({ agent: { effort: 'low' } });
    expect(choose({ model: 'opus', effort: 'high' })).toEqual({ agent: null });
    expect(choose({})).toEqual({});
  });

  test('goes over what the card has: an effort stays with a new model that takes it, and the settings take all back', () => {
    const own = { harness: 'claude' as const, model: 'fable', effort: 'max' as const };
    expect(choose({ model: 'haiku' }, own)).toEqual({ agent: { harness: 'claude', model: 'haiku', effort: 'max' } });
    expect(choose({ model: 'codex' }, own)).toEqual({ agent: { harness: 'codex', model: 'gpt-#-sol' } });
    expect(choose({ effort: 'low' }, own)).toEqual({ agent: { harness: 'claude', model: 'fable', effort: 'low' } });
    expect(choose({ model: 'settings' }, own)).toEqual({ agent: null });
    expect(choose({ model: 'settings', effort: 'low' }, own)).toEqual({ agent: { effort: 'low' } });
  });

  test('an effort the model does not take is refused with those it takes', () => {
    expect(AGENT_EFFORTS).toContain('max');
    expect(choose({ model: 'codex', effort: 'max' })).toBe('gpt-#-sol takes no effort max, only low, medium, high');
  });

  test('stands in a line on the card', () => {
    expect(chosenLine({ harness: 'claude', model: 'fable', effort: 'max' }, machines[1])).toBe('on gpu-box, with Claude Code fable, effort max');
    expect(chosenLine(undefined, undefined)).toBe('');
  });
});
