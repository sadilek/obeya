import { afterEach, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Item } from '../core/types';
import { CardFace, Minimap } from './parts';
import { setLanguage } from './strings';

afterEach(() => setLanguage('de', []));

const ws: Item = { id: 'w', number: 7, kind: 'task', state: 'live', title: 'Cart model', body: '', x: 0, y: 0, parent: 'p', source: 'plan', repo: 'shop', label: 'W1' };
const face = (item: Item, chip?: boolean) => renderToStaticMarkup(createElement(CardFace, { item, chip }));

test('a delivered workstream keeps its label before its title as a chip', () => {
  expect(face(ws, true)).toContain('<div class="ttl"><span class="ws-no">W1</span>Cart model</div>');
  // at a task's size the kind line says it
  expect(face(ws)).toContain('<div class="ttl">Cart model</div>');
  expect(face(ws)).toContain('<span>W1</span>');
});

test('the minimap colours a card as the canvas does: a Question card as a question, one taking in an answer as at work, a snoozed one muted', () => {
  const card = (id: string, more: Partial<Item>): Item => ({ id, number: 1, kind: 'task', state: 'waiting', title: id, body: '', x: 0, y: 0, source: 'manual', repo: 'shop', ...more });
  const items = [card('q', { kind: 'question', state: 'live' }), card('a', { need: 'demo', answering: true }), card('s', { snoozed: { until: '2026-11-11T08:00:00Z', by: 'agent' } as Item['snoozed'] }), card('w', { state: 'working' })];
  const cam = { x: 0, y: 0, s: 1 };
  const side = { left: 0, right: 0 } as never;
  // the window the minimap's frame stands for
  Object.assign(globalThis, { innerWidth: 1600, innerHeight: 1000 });
  let html: string;
  try {
    html = renderToStaticMarkup(createElement(Minimap, { cam, side, all: { x: 0, y: 0, w: 1000, h: 600 }, placed: items.map((item, n) => ({ item, b: { x: n * 250, y: 0, w: 200, h: 100 } })), territories: [], onJump: () => {}, onFollow: () => {} }));
  } finally {
    delete (globalThis as Record<string, unknown>).innerWidth;
    delete (globalThis as Record<string, unknown>).innerHeight;
  }
  expect(html.match(/fill:var\(--[a-z]+\)/g)).toEqual(['fill:var(--question)', 'fill:var(--working)', 'fill:var(--muted)', 'fill:var(--working)']);
});

test("a handed-over card's face says what its agent said last: the handover's start, a reply since then, never the task", () => {
  const card: Item = { id: 'h', number: 3, kind: 'task', state: 'waiting', need: 'review', title: 'Cache', body: 'Make the parser cache bounded.', x: 0, y: 0, source: 'manual', repo: 'shop', summary: '**The cache** holds 500 entries now.\n\nOlder ones go first.' };
  expect(face(card)).toContain('<div class="meta">The cache holds 500 entries now.</div>');
  // the status line on a handed-over card is the latest handover's start, or a reply since
  expect(face({ ...card, statusLine: 'Kept it at 500: more cost memory.' })).toContain('<div class="meta">Kept it at 500: more cost memory.</div>');
  // a word at the start of the report is not taken for the "Goal:" of a task's text
  expect(face({ ...card, summary: 'Goals are editable now.' })).toContain('<div class="meta">Goals are editable now.</div>');
  // without a summary, the task's text as before
  expect(face({ ...card, summary: undefined })).toContain('<div class="meta">Make the parser cache bounded.</div>');
});

test('a proposal from an agent outside Obeya names that agent and its folder on its face', () => {
  setLanguage('en', []);
  const card: Item = { id: 'o', number: 4, kind: 'task', state: 'proposal', title: 'Check the tax notice', body: '', x: 0, y: 0, source: 'manual', repo: 'docs', proposal: { questions: [] }, outside: { from: 'Claude Code', folder: '~/Documents' } };
  expect(face(card)).toContain('✦ Proposal from outside · Claude Code in ~/Documents');
  // without a name, an agent
  expect(face({ ...card, outside: { folder: '~/Documents' } })).toContain('✦ Proposal from outside · An agent in ~/Documents');
  // accepted, the face is a planned card's
  expect(face({ ...card, state: 'planned', proposal: undefined, proposed: true })).not.toContain('✦');
});
