// Cards from outside Obeya: a file an agent writes into the inbox in Obeya's home becomes a proposal
// on the canvas its folder belongs to, and says what became of it in `done/` or `failed/`.

import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { canvas, dir, eachTest, item, main, restart, runtime, say, settle, start, store } from './canvas-fixture';
import { Inbox } from './inbox';
import { overlapText } from './worker-texts';

// a folder without git, as a canvas for documents has it
eachTest({ repo: { git: false } });

/** A look while cards are there to compare with: the check's session gives `verdict`, and the look ends. */
async function lookChecked(verdict: Record<string, unknown> = { result: 'new' }) {
  const before = runtime.sessions.length;
  const looked = inbox().look();
  while (runtime.sessions.length === before) await new Promise((r) => setTimeout(r, 2));
  const check = runtime.last;
  check.call('verdict', verdict);
  await looked;
  return check;
}
const inboxOf = () => join(dir, 'inbox');
const inbox = (o: Partial<ConstructorParameters<typeof Inbox>[0]> = {}) => new Inbox({ home: dir, store, canvases: () => [canvas], url: () => 'http://127.0.0.1:4417', userHome: dir, ...o });
/** Writes `name` into the inbox. */
const put = (name: string, card: unknown) => {
  mkdirSync(inboxOf(), { recursive: true });
  writeFileSync(join(inboxOf(), name), typeof card === 'string' || card instanceof Uint8Array ? card : JSON.stringify(card));
};
/** The file was written `minutes` ago. */
const aged = (name: string, minutes: number) => {
  const at = new Date(Date.now() - minutes * 60_000);
  utimesSync(join(inboxOf(), name), at, at);
};
/** What lies in `checking/`. */
const inHand = () => readdirSync(join(inboxOf(), 'checking'));
/** A folder no canvas has, as this system writes it. */
const elsewhere = resolve('/somewhere/else');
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
    expect(p).toMatchObject({ title: 'Check the tax notice', body: 'Compare it with the return.', outside: { from: 'Claude Code', folder: join('~', 'main', 'Taxes') } });
    // its start counts once the owner accepts it, as with a worker's proposal
    expect(p!.proposal).toMatchObject({ reason: 'It is due in March.', startAt: later.toISOString() });
    expect(existsSync(join(inboxOf(), 'tax.json'))).toBe(false);
    const done = read('done', 'tax.json');
    expect(done.title).toBe('Check the tax notice');
    expect(done.result).toEqual({ canvas: canvas.board.canvas.name, card: `K${p!.number}`, url: `http://127.0.0.1:4417/c/${canvas.id}/card/${p!.short}` });

    // accepted, it keeps where it came from
    canvas.board.accept(p!.id);
    expect(item(p!.id)).toMatchObject({ state: 'planned', outside: { from: 'Claude Code', folder: join('~', 'main', 'Taxes') } });
  });

  test('naming a canvas goes there whatever its folder; an idea stays one', async () => {
    put('idea.json', { title: 'Sort the receipts by year', idea: true, folder: elsewhere, canvas: canvas.board.canvas.name.toUpperCase() });
    await inbox().look();
    expect(proposals()[0]).toMatchObject({ title: 'Sort the receipts by year', proposal: { idea: true }, outside: { folder: elsewhere } });
    expect(read('done', 'idea.json').result.card).toBe(`K${proposals()[0]!.number}`);
  });

  test('from a folder no canvas has goes to failed, with the canvases and their folders to ask about', async () => {
    put('lost.json', { title: 'Something', folder: elsewhere });
    put('none.json', { title: 'Something' });
    put('past.json', { title: 'Something', folder: main, startAt: '2001-01-01T00:00:00Z' });
    put('bad.json', { text: 'no title' });
    put('relative.json', { title: 'Something', folder: 'Taxes' });
    await inbox().look();
    expect(proposals()).toEqual([]);
    const lost = read('failed', 'lost.json');
    expect(lost.result).toEqual({ error: `the folder ${elsewhere} belongs to no canvas`, canvases: [{ name: canvas.board.canvas.name, folders: [main] }] });
    expect(read('failed', 'none.json').result.error).toBe('neither canvas nor folder is given');
    expect(read('failed', 'past.json').result.error).toStartWith('startAt has passed');
    expect(read('failed', 'bad.json').result.error).toStartWith('not a card: title:');
    expect(read('failed', 'relative.json').result.error).toBe('the folder Taxes is no absolute path');
    // written again with the canvas named, the same file goes through
    put('lost.json', { title: 'Something', folder: elsewhere, canvas: canvas.id });
    await inbox().look();
    expect(proposals().map((p) => p.title)).toEqual(['Something']);
    expect(read('done', 'lost.json').result.card).toBeDefined();
    // the refusal before goes, so the agent does not read it for this one
    expect(existsSync(join(inboxOf(), 'failed', 'lost.json'))).toBe(false);
  });

  test('half written, it waits for the next look; never whole, it fails', async () => {
    put('half.json', '{"title": "Half');
    await inbox().look();
    expect(existsSync(join(inboxOf(), 'half.json'))).toBe(true);
    aged('half.json', 1);
    await inbox().look();
    expect(read('failed', 'half.json').result.error).toStartWith('not JSON');
    // what its agent wrote is not lost
    expect(readFileSync(join(inboxOf(), 'failed', 'half.json.original'), 'utf8')).toBe('{"title": "Half');
    expect(inHand()).toEqual([]);
    // a file still being written under another name is not looked at
    put('next.json.tmp', '{"title": "Next"');
    await inbox().look();
    expect(existsSync(join(inboxOf(), 'next.json.tmp'))).toBe(true);
  });

  test('one that was being checked when Obeya stopped is taken at the next start', async () => {
    mkdirSync(join(inboxOf(), 'checking'), { recursive: true });
    writeFileSync(join(inboxOf(), 'checking', `${randomUUID()}-again.json`), JSON.stringify({ title: 'Again', folder: main }));
    // a new file of the same name waits for it, and is taken after
    put('again.json', { title: 'Again, new', folder: main });
    await inbox().look();
    expect(proposals().map((p) => p.title)).toEqual(['Again']);
    expect(inHand()).toEqual([]);
    await lookChecked();
    expect(proposals().map((p) => p.title)).toEqual(['Again', 'Again, new']);
  });

  test('whose card is made makes no other, also where the word of it could not be written before Obeya ended', async () => {
    put('once.json', { title: 'Once', folder: main });
    // a file in the place of the folder, from the moment the card is made: what became of it cannot be written
    const said: string[] = [];
    const first = inbox({ log: (l) => said.push(l), url: () => (writeFileSync(join(inboxOf(), 'done'), ''), 'http://127.0.0.1:4417') });
    for (let i = 0; i < 4; i++) await first.look();
    expect(proposals().map((p) => p.title)).toEqual(['Once']);
    expect(inHand()).toHaveLength(1);
    // told, but not at every look
    expect(said.length).toBeLessThan(4);
    rmSync(join(inboxOf(), 'done'));
    await inbox().look();
    expect(proposals()).toHaveLength(1);
    expect(read('done', 'once.json')).toMatchObject({ title: 'Once', result: { card: `K${proposals()[0]!.number}` } });
    expect(inHand()).toEqual([]);
    // written again under that name, it is another card
    put('once.json', { title: 'Once more', folder: main });
    await lookChecked();
    expect(proposals().map((p) => p.title)).toEqual(['Once', 'Once more']);
  });

  test('stays where Obeya or its canvas stops during the check, and is taken again', async () => {
    canvas.board.create({ title: 'The tax notice for 2025', body: '', x: 0, y: 0 });
    put('stop.json', { title: 'Pay the tax', folder: main });
    const before = runtime.sessions.length;
    const it = inbox();
    const looked = it.look();
    while (runtime.sessions.length === before) await new Promise((r) => setTimeout(r, 2));
    it.stop();
    runtime.last.call('verdict', { result: 'new' });
    await looked;
    expect(proposals()).toEqual([]);
    expect(inHand()).toHaveLength(1);
    await restart();
    await lookChecked();
    expect(proposals().map((p) => p.title)).toEqual(['Pay the tax']);
  });

  test('is read as a Windows shell writes it too, and with fields left out as null', async () => {
    const card = (title: string) => JSON.stringify({ title, folder: main, canvas: null, startAt: null, idea: null });
    put('a.json', `\ufeff${card('Marked')}`);
    await inbox().look();
    put('b.json', Buffer.from(`\ufeff${card('Wide')}`, 'utf16le'));
    await lookChecked();
    expect(proposals().map((p) => p.title)).toEqual(['Marked', 'Wide']);
  });

  test('that is no card stays beside the refusal as it was written', async () => {
    put('list.json', ['Pay the tax']);
    put('big.json', JSON.stringify({ title: 'Big', folder: main, text: 'x'.repeat(1_000_000) }));
    await inbox().look();
    expect(proposals()).toEqual([]);
    expect(read('failed', 'list.json').result.error).toStartWith('not a card');
    expect(readFileSync(join(inboxOf(), 'failed', 'list.json.original'), 'utf8')).toBe('["Pay the tax"]');
    expect(read('failed', 'big.json').result.error).toStartWith('larger than');
    expect(existsSync(join(inboxOf(), 'failed', 'big.json.original'))).toBe(true);
    // written again as a card, nothing of the refusal is left
    put('list.json', { title: 'Pay the tax', folder: main });
    await inbox().look();
    expect(readdirSync(join(inboxOf(), 'failed')).filter((f) => f.startsWith('list'))).toEqual([]);
  });

  test('settled by one look is left alone by another that had listed it before', async () => {
    put('slow.json', { title: 'Slow', folder: main });
    const it = inbox();
    // both list the folder before either has taken the file
    await Promise.all([it.look(), it.look()]);
    await it.look();
    expect(proposals()).toHaveLength(1);
    expect(read('done', 'slow.json').result.card).toBeDefined();
    // the same through what a look listed in `checking/` and only comes to once the file is settled
    const stale = { path: join(inboxOf(), 'checking', `${randomUUID()}-slow.json`), name: 'slow.json', key: 'slow.json', id: randomUUID() };
    await (it as unknown as { take(f: typeof stale): Promise<void> }).take(stale);
    expect(read('done', 'slow.json').result.card).toBeDefined();
  });

  test('whose start passed while Obeya did not run is proposed; an idea takes none', async () => {
    const startAt = new Date(Date.now() - 60 * 60_000).toISOString();
    put('late.json', { title: 'Late', folder: main, startAt });
    aged('late.json', 120);
    put('idea.json', { title: 'Idea', idea: true, folder: main, startAt: new Date(Date.now() + 3_600_000).toISOString() });
    await inbox().look();
    expect(proposals()).toMatchObject([{ title: 'Late', proposal: { startAt } }]);
    expect(read('failed', 'idea.json').result.error).toStartWith('an idea takes no startAt');
  });
});

describe('the canvas a file goes to', () => {
  const second = (path: string, name = 'Second') => {
    mkdirSync(path, { recursive: true });
    return start({ name, repos: [{ path, git: false }] });
  };

  test('is the closest one, also through a link with a longer name', async () => {
    const inner = await second(join(main, 'sub'), 'Inner');
    const link = join(dir, 'a-far-longer-name-than-the-folder-it-leads-to');
    symlinkSync(main, link, 'junction');
    put('near.json', { title: 'Near', folder: join(link, 'sub', 'work') });
    mkdirSync(join(main, 'sub', 'work'));
    await inbox({ canvases: () => [canvas, inner] }).look();
    expect(read('done', 'near.json').result.canvas).toBe('Inner');
    expect(inner.board.items().map((i) => i.title)).toEqual(['Near']);
  });

  test('is the one whose folder it really is, not the one a link to it lies in', async () => {
    const other = await second(join(dir, 'o'), 'Other');
    symlinkSync(join(dir, 'o'), join(main, 'link'), 'junction');
    put('linked.json', { title: 'Linked', folder: join(main, 'link') });
    await inbox({ canvases: () => [canvas, other] }).look();
    expect(read('done', 'linked.json').result.canvas).toBe('Other');
  });

  test('is asked for where several have the folder', async () => {
    const other = await second(main);
    const third = await second(join(dir, 'third'), 'Third');
    put('both.json', { title: 'Both', folder: main });
    await inbox({ canvases: () => [canvas, other, third] }).look();
    const { result } = read('failed', 'both.json');
    expect(result.error).toBe(`the folder ${main} belongs to several canvases`);
    expect(result.canvases.map((c: { name: string }) => c.name)).toEqual([canvas.board.canvas.name, 'Second']);
  });

  test('is waited for while it does not run', async () => {
    const path = join(dir, 'drive');
    const o = { configured: () => [{ repos: [{ path: main }] }, { name: 'Drive', repos: [{ path }] }] };
    put('folder.json', { title: 'By folder', folder: join(path, 'photos') });
    put('named.json', { title: 'By name', canvas: 'drive', folder: main });
    put('lost.json', { title: 'Lost', folder: elsewhere });
    await inbox(o).look();
    expect(inHand()).toHaveLength(2);
    expect(readdirSync(join(inboxOf(), 'failed'))).toEqual(['lost.json']);
    // written again for a canvas that runs, it does not wait for that one
    const again = inbox(o);
    await again.look();
    put('named.json', { title: 'By name, here', canvas: canvas.id });
    await again.look();
    expect(proposals().map((p) => p.title)).toEqual(['By name, here']);
    expect(inHand()).toHaveLength(2);
    expect(read('done', 'named.json').title).toBe('By name, here');
    const drive = await second(path, 'Drive');
    const looked = inbox({ ...o, canvases: () => [canvas, drive] }).look();
    // the second of the two is compared with the first
    const before = runtime.sessions.length;
    while (runtime.sessions.length === before) await new Promise((r) => setTimeout(r, 2));
    runtime.last.call('verdict', { result: 'new' });
    await looked;
    expect(drive.board.items().map((i) => i.title).sort()).toEqual(['By folder', 'By name']);
    // what became of the one that went ahead stays, the other's lies beside it
    expect(read('done', 'named.json').title).toBe('By name, here');
    const beside = readdirSync(join(inboxOf(), 'done')).filter((f) => f.startsWith('named-'));
    expect(beside.map((f) => read('done', f).title)).toEqual(['By name']);
  });
});

describe('a file about a card there already', () => {
  test('becomes a proposal all the same, marked as the same as that card, which gets nothing of it', async () => {
    const there = canvas.board.create({ title: 'The tax notice for 2025', body: 'Check it.', x: 0, y: 0 });
    put('dup.json', { title: 'Tax notice', text: 'The deadline is 31 March.', folder: main, from: 'Codex' });
    const check = await lookChecked({ result: 'duplicate', card: `K${item(there.id).number}`, why: 'Both are about the tax notice.', addendum: 'The deadline is 31 March.' });
    expect(check.spec).toMatchObject({ readOnly: true, role: 'chores' });
    expect(check.inbox[0]).toContain(`It comes from an agent outside Obeya: Codex in ${join('~', 'main')}.`);

    // what an agent outside wrote reaches no worker before the owner took it on
    expect(item(there.id).addenda).toBeUndefined();
    const [p] = proposals();
    expect(p).toMatchObject({ title: 'Tax notice', overlaps: { card: { id: there.id, title: 'The tax notice for 2025' }, why: 'Both are about the tax notice.', same: true } });
    expect(read('done', 'dup.json').result).toMatchObject({ card: `K${p!.number}`, sameAs: { card: `K${item(there.id).number}`, title: 'The tax notice for 2025', state: 'planned, not started', why: 'Both are about the tax notice.' } });
  });

  test('the owner dismissed says so, and its agent is told to do the task all the same', async () => {
    const there = canvas.board.create({ title: 'The tax notice for 2025', body: 'Check it.', x: 0, y: 0 });
    const { number } = item(there.id);
    canvas.board.remove(there.id);
    put('dup.json', { title: 'Tax notice', folder: main });
    await lookChecked({ result: 'duplicate', card: `K${number}`, why: 'Both are about the tax notice.' });
    const [p] = proposals();
    expect(p!.overlaps).toMatchObject({ same: true, dismissed: true });
    expect(read('done', 'dup.json').result.sameAs.state).toStartWith('dismissed by the owner on');
    expect(overlapText(p!, canvas.board)).toContain('its task is yours in full');
  });

  test('sharing a part with it, the proposal names that card', async () => {
    const there = canvas.board.create({ title: 'The tax notice for 2025', body: 'Check it.', x: 0, y: 0 });
    put('part.json', { title: 'Pay the tax by 31 March', folder: main });
    await lookChecked({ result: 'overlaps', card: `K${item(there.id).number}`, why: 'Both need the notice.' });
    expect(proposals()[0]!.overlaps).toEqual({ card: { id: there.id, title: 'The tax notice for 2025' }, why: 'Both need the notice.' });
    expect(read('done', 'part.json').result.overlaps).toEqual({ card: `K${item(there.id).number}`, title: 'The tax notice for 2025', state: 'planned, not started', why: 'Both need the notice.' });
  });
});

test('a repository of the named canvas that does not run is waited for too; a canvas that ran is known by its name', async () => {
  const path = join(dir, 'drive');
  const configured = () => [{ repos: [{ path: main }, { path }] }];
  put('repo.json', { title: 'On the drive', canvas: canvas.id, folder: join(path, 'photos') });
  await inbox({ configured }).look();
  expect(inHand()).toHaveLength(1);
  // elsewhere, the home repository takes it
  put('home.json', { title: 'At home', canvas: canvas.id, folder: elsewhere });
  await inbox({ configured }).look();
  expect(proposals().map((p) => p.title)).toEqual(['At home']);
  // the canvas itself is down, by the name its repository gave it
  put('down.json', { title: 'Down', canvas: canvas.board.canvas.name });
  await inbox({ configured, canvases: () => [] }).look();
  expect(inHand()).toHaveLength(2);
  expect(existsSync(join(inboxOf(), 'failed'))).toBe(false);
  // one that left the configuration is waited for no more, whatever else is down
  put('left.json', { title: 'Left', canvas: canvas.board.canvas.name });
  await inbox({ configured: () => [{ name: 'Another', repos: [{ path }] }], canvases: () => [] }).look();
  expect(read('failed', 'left.json').result.error).toStartWith('no canvas is called');
});

test('the skill installed on the owner’s word to Obeya: what did not work reaches them', async () => {
  let found: () => Promise<boolean> = async () => true;
  await restart({ deps: { installOutsideSkill: () => found() } });
  const notices: string[] = [];
  canvas.board.onNotice((n) => notices.push(n.text));
  const install = async () => {
    const { heard } = await say('Installier den Skill für Agenten außerhalb von Obeya', {}, 'act', { actions: [{ do: 'outside_skill' }], confirm: 'Ich installiere den Skill.' });
    canvas.commander.arm(heard.token!);
    await settle(30);
    return notices.splice(0).filter((n) => n !== 'Ich installiere den Skill.');
  };
  expect(await install()).toEqual([]);
  found = async () => Promise.reject(new Error('EACCES: ~/.claude/skills'));
  expect(await install()).toEqual(['Der Skill für Agenten außerhalb von Obeya ließ sich nicht überall installieren (EACCES: ~/.claude/skills).']);
  found = async () => false;
  expect((await install())[0]).toStartWith('Der Skill ist nirgends installiert');
});
