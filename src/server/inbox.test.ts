// Cards from outside Obeya: a file an agent writes into the inbox in Obeya's home becomes a proposal
// on the canvas its folder belongs to, and says what became of it in `done/` or `failed/`.

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canvas, dir, eachTest, item, main, runtime } from './canvas-fixture';
import { Inbox } from './inbox';

// a folder without git, as a canvas for documents has it
eachTest({ repo: { git: false } });

const tick = () => new Promise((r) => setTimeout(r, 0));
const inboxOf = () => join(dir, 'inbox');
const inbox = () => new Inbox({ home: dir, canvases: () => [canvas], url: () => 'http://127.0.0.1:4417', userHome: dir });
/** Writes `name` into the inbox. */
const put = (name: string, card: unknown) => {
  mkdirSync(inboxOf(), { recursive: true });
  writeFileSync(join(inboxOf(), name), typeof card === 'string' ? card : JSON.stringify(card));
};
const read = (where: 'done' | 'failed', name: string) => JSON.parse(readFileSync(join(inboxOf(), where, name), 'utf8'));
const proposals = () => canvas.board.items().filter((i) => i.state === 'proposal');

describe('a file in the inbox', () => {
  test('becomes a proposal on the canvas its folder belongs to, which says who proposed it and where', async () => {
    const later = new Date(Date.now() + 30 * 24 * 3_600_000);
    later.setUTCHours(7, 0, 0, 0);
    const startAt = later.toISOString().replace('T07:00:00.000Z', 'T08:00:00+01:00');
    put('tax.json', { title: 'Check the tax notice', text: 'Compare it with the return.', reason: 'It is due in March.', folder: join(main, 'Taxes'), from: 'Claude Code', startAt });
    await inbox().look();

    const [p] = proposals();
    expect(p).toMatchObject({ title: 'Check the tax notice', body: 'Compare it with the return.', outside: { from: 'Claude Code', folder: '~/main/Taxes' } });
    // its start counts once the owner accepts it, as with a worker's proposal
    expect(p!.proposal).toMatchObject({ reason: 'It is due in March.', startAt: later.toISOString() });
    expect(existsSync(join(inboxOf(), 'tax.json'))).toBe(false);
    const done = read('done', 'tax.json');
    expect(done.title).toBe('Check the tax notice');
    expect(done.result).toEqual({ canvas: canvas.board.canvas.name, card: `K${p!.number}`, url: `http://127.0.0.1:4417/c/${canvas.id}/card/${p!.short}` });

    // accepted, it keeps where it came from
    canvas.board.accept(p!.id);
    expect(item(p!.id)).toMatchObject({ state: 'planned', outside: { from: 'Claude Code', folder: '~/main/Taxes' } });
  });

  test('naming a canvas goes there whatever its folder; an idea stays one', async () => {
    put('idea.json', { title: 'Sort the receipts by year', idea: true, folder: '/somewhere/else', canvas: canvas.board.canvas.name.toUpperCase() });
    await inbox().look();
    expect(proposals()[0]).toMatchObject({ title: 'Sort the receipts by year', proposal: { idea: true }, outside: { folder: '/somewhere/else' } });
    expect(read('done', 'idea.json').result.card).toBe(`K${proposals()[0]!.number}`);
  });

  test('from a folder no canvas has goes to failed, with the canvases and their folders to ask about', async () => {
    put('lost.json', { title: 'Something', folder: '/somewhere/else' });
    put('none.json', { title: 'Something' });
    put('past.json', { title: 'Something', folder: main, startAt: '2001-01-01T00:00:00Z' });
    put('bad.json', { text: 'no title' });
    await inbox().look();
    expect(proposals()).toEqual([]);
    const lost = read('failed', 'lost.json');
    expect(lost.result).toEqual({ error: 'the folder /somewhere/else belongs to no canvas', canvases: [{ name: canvas.board.canvas.name, folders: [main] }] });
    expect(read('failed', 'none.json').result.error).toBe('neither canvas nor folder is given');
    expect(read('failed', 'past.json').result.error).toStartWith('startAt has passed');
    expect(read('failed', 'bad.json').result.error).toStartWith('not a card: title:');
    // written again with the canvas named, the same file goes through
    put('lost.json', { title: 'Something', folder: '/somewhere/else', canvas: canvas.id });
    await inbox().look();
    expect(proposals().map((p) => p.title)).toEqual(['Something']);
    expect(read('done', 'lost.json').result.card).toBeDefined();
  });

  test('half written, it waits for the next look; never whole, it fails', async () => {
    put('half.json', '{"title": "Half');
    await inbox().look();
    expect(existsSync(join(inboxOf(), 'half.json'))).toBe(true);
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(inboxOf(), 'half.json'), old, old);
    await inbox().look();
    expect(read('failed', 'half.json').result.error).toStartWith('not JSON');
    // a file still being written under another name is not looked at
    put('next.json.tmp', '{"title": "Next"');
    await inbox().look();
    expect(existsSync(join(inboxOf(), 'next.json.tmp'))).toBe(true);
  });

  test('one that was being checked when Obeya stopped is taken at the next start', async () => {
    mkdirSync(join(inboxOf(), 'checking'), { recursive: true });
    writeFileSync(join(inboxOf(), 'checking', 'again.json'), JSON.stringify({ title: 'Again', folder: main }));
    await inbox().look();
    expect(proposals().map((p) => p.title)).toEqual(['Again']);
    expect(existsSync(join(inboxOf(), 'checking', 'again.json'))).toBe(false);
  });
});

describe('a file about a card there already', () => {
  test('makes none: what it adds goes to that card, under the agent and its folder', async () => {
    const there = canvas.board.create({ title: 'The tax notice for 2025', body: 'Check it.', x: 0, y: 0 });
    put('dup.json', { title: 'Tax notice', text: 'The deadline is 31 March.', folder: main, from: 'Codex' });
    const looked = inbox().look();
    await tick();
    const check = runtime.last;
    expect(check.spec).toMatchObject({ readOnly: true, role: 'chores' });
    expect(check.inbox[0]).toContain('It comes from an agent outside Obeya: Codex in ~/main.');
    check.call('verdict', { result: 'duplicate', card: `K${item(there.id).number}`, why: 'Both are about the tax notice.', addendum: 'The deadline is 31 March.' });
    await looked;

    expect(proposals()).toEqual([]);
    expect(item(there.id).addenda).toEqual([{ id: expect.any(String), from: { id: 'outside:Codex in ~/main', title: 'Codex in ~/main' }, title: 'Tax notice', text: 'The deadline is 31 March.', outside: true, at: expect.any(String) }]);
    expect(read('done', 'dup.json').result).toMatchObject({ card: `K${item(there.id).number}`, duplicate: { title: 'The tax notice for 2025', state: 'planned, not started', why: 'Both are about the tax notice.' } });

    // the agent's user says it is something else after all: it becomes a card, and the addendum goes again
    put('dup2.json', { title: 'Tax notice', text: 'The deadline is 31 March.', folder: main, from: 'Codex', distinct: { card: `K${item(there.id).number}`, why: 'This one is about the deadline.' } });
    await inbox().look();
    expect(proposals()[0]).toMatchObject({ title: 'Tax notice', overlaps: { card: { id: there.id }, why: 'This one is about the deadline.', objected: true } });
    expect(item(there.id).addenda).toBeUndefined();
  });
});
