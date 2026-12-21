import { expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Item } from '../core/types';
import { StateLine } from './cardSheet';
import { TalkElsewhere } from './conversation';

const card: Item = { id: 'c', number: 1, kind: 'task', state: 'working', title: 'Cart', body: '', x: 0, y: 0, source: 'manual', repo: 'shop', runsOn: { harness: 'claude', model: 'claude-opus-5-5', effort: 'high' } };
const canvas = (item: Item) => renderToStaticMarkup(createElement(StateLine, { item }));
const phone = (item: Item) => renderToStaticMarkup(createElement(TalkElsewhere.Provider, { value: { el: null, open: () => {} } }, createElement(StateLine, { item })));

test("on the phone a card's page names what its agent runs on under the state, also while its conversation is closed", () => {
  expect(phone(card)).toMatch(/<div class="ph-agent"><span class="runs-on"[^>]*>Claude Code · Opus 5\.5 · [^<]*<\/span><\/div>/);
  // done, it still says what it ran on
  expect(phone({ ...card, state: 'live' })).toContain('Claude Code · Opus 5.5');
  // on the canvas it stands beside the conversation's heading, not here
  expect(canvas(card)).not.toContain('runs-on');
});

test('the line keeps its place while the names of the models are on their way, and is empty where no agent runs', () => {
  expect(phone({ ...card, runsOn: { harness: 'codex', model: 'gpt-6.1-sol' } })).toContain('<span class="runs-on">\u00a0</span>');
  // a name heard before stands at once
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => (k === 'obeya-model-name/codex/gpt-6.1-sol' ? 'GPT-6.1-Sol' : null) } });
  try {
    expect(phone({ ...card, runsOn: { harness: 'codex', model: 'gpt-6.1-sol' } })).toContain('>Codex · GPT-6.1-Sol</span>');
  } finally {
    if (before) Object.defineProperty(globalThis, 'localStorage', before);
    else delete (globalThis as Record<string, unknown>).localStorage;
  }
  expect(phone({ ...card, state: 'planned', runsOn: undefined })).toContain('<div class="ph-agent"></div>');
});
