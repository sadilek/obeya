import { beforeEach, expect, test } from 'bun:test';
import { appended, cardDraft, dictate, pathWord, wordsOf, draftOf, draftsHome, dropDraft, giveBack, insert, insertFiles, insertPasted, keepDrafts, MIC_DRAFT, markupOf, moveFiles, moveImages, OBEYA_DRAFT, pastedIn, putBack, setMarkup, updateDraft, updateDraftAt, uploaded, withPasted, withoutPasted, withoutWords } from './draft';
import { api } from './api';
import { keep, type Kept, leaveSheet, takeKept, takeSheetLeft } from './keep';
import { hintField } from './pasteHint';
import { filesTo, textAsFile } from './shots';
import { memoryStorage } from './testing';
import { t } from './strings';

/** Where the drafts are written down, empty before each test. */
let s: Storage;
beforeEach(() => {
  s = memoryStorage();
  // another store in the same page: what a test before left in a field goes with its own
  keepDrafts(s, 'shop');
});

test("a card's draft outlives the page: written down per canvas as it changes, taken back by the next page", () => {
  s = memoryStorage();
  const picks = { of: '[{"text":"Farbe?"}]', picks: [['Blau']] };
  s.setItem('obeya-drafts-shop', JSON.stringify({ [cardDraft('c9')]: { text: 'vom letzten Mal', images: ['img1'] }, [cardDraft('c5')]: { text: '', images: [], picks } }));
  const markup = { original: 'img0', marks: [{ kind: 'frame', x: 1, y: 2, w: 30, h: 40 }] };
  s.setItem('obeya-markups-shop', JSON.stringify({ img1: markup }));
  keepDrafts(s, 'shop');
  expect(draftOf(cardDraft('c9'))).toMatchObject({ text: 'vom letzten Mal', images: ['img1'], uploading: 0, dictation: '' });
  // the marks on its screenshot come back too, apart from the original
  expect(markupOf('img1')).toEqual(markup as never);
  // the options picked come back too, also without words beside them
  expect(draftOf(cardDraft('c5')).picks).toEqual(picks);
  updateDraft(cardDraft('c5'), { picks: { of: picks.of, picks: [[]] } });

  updateDraft(cardDraft('c1'), { text: 'Bitte den Knopf blau' });
  updateDraft('field:x', { text: 'ein Feld für sich' });
  updateDraft(cardDraft('c2'), { text: '   ' });
  expect(JSON.parse(s.getItem('obeya-drafts-shop')!)).toEqual({
    [cardDraft('c9')]: { text: 'vom letzten Mal', images: ['img1'] },
    [cardDraft('c1')]: { text: 'Bitte den Knopf blau', images: [] },
  });

  // sent: the field is empty again, and nothing is kept
  updateDraft(cardDraft('c1'), { text: '' });
  dropDraft(cardDraft('c9'));
  expect(s.getItem('obeya-drafts-shop')).toBeNull();
});

test('the options picked for a card\'s questions are written down with its draft, and go once nothing is picked', () => {
  updateDraft(cardDraft('p1'), { picks: { of: 'q', picks: [['Ja'], []] } });
  expect(JSON.parse(s.getItem('obeya-drafts-shop')!)).toEqual({ [cardDraft('p1')]: { text: '', images: [], picks: { of: 'q', picks: [['Ja'], []] } } });
  updateDraft(cardDraft('p1'), { picks: undefined });
  expect(s.getItem('obeya-drafts-shop')).toBeNull();
});

test('the marks on a screenshot are kept beside its original by the marked image, and go when taken back', () => {
  const marks = [{ kind: 'pin' as const, x: 4, y: 5 }];
  setMarkup('marked1', { original: 'orig1', marks });
  expect(markupOf('marked1')).toEqual({ original: 'orig1', marks });
  expect(JSON.parse(s.getItem('obeya-markups-shop')!)).toEqual({ marked1: { original: 'orig1', marks } });
  setMarkup('marked1', null);
  expect(markupOf('marked1')).toBeUndefined();
  expect(s.getItem('obeya-markups-shop')).toBeNull();
});

test('words dictated into a field mark its draft as spoken, also once edited by hand, through a reload, until the field is empty', () => {
  const key = cardDraft('dictated');
  updateDraft(key, { text: 'Bitte' });
  expect(draftOf(key).dictated).toBeUndefined();
  dictate(key, 'auch als Excel');
  expect(draftOf(key)).toMatchObject({ text: 'Bitte auch als Excel', dictated: true });
  // edited and extended by hand: still spoken
  updateDraft(key, { text: 'Bitte auch als Excel und PDF.' });
  expect(draftOf(key).dictated).toBe(true);
  // written down with the text, so the next page has it too
  expect(JSON.parse(s.getItem('obeya-drafts-shop')!)[key]).toEqual({ text: 'Bitte auch als Excel und PDF.', images: [], dictated: true });
  // sent (or cleared by hand): what is typed next is typed
  updateDraft(key, { text: '' });
  expect(draftOf(key).dictated).toBeUndefined();
  updateDraft(key, { text: 'getippt' });
  expect(draftOf(key).dictated).toBeUndefined();
  // spoken words Obeya refused come back as spoken
  putBack(key, 'gesprochen', [], true);
  expect(draftOf(key)).toMatchObject({ text: 'gesprochen getippt', dictated: true });
  dropDraft(key);
});

test('words taken back go into an empty field with their screenshots; a field with newer words keeps those', () => {
  const key = cardDraft('back');
  giveBack(key, 'Bitte auch Excel.', ['shot.png']);
  expect(draftOf(key)).toMatchObject({ text: 'Bitte auch Excel.', images: ['shot.png'] });
  updateDraft(key, { text: 'Etwas anderes.', images: [] });
  giveBack(key, 'Und PDF.');
  expect(draftOf(key)).toMatchObject({ text: 'Etwas anderes.', images: [] });
  dropDraft(key);
});

test('words Obeya refused go back into the field before what was written there meanwhile, with their screenshots', () => {
  const key = cardDraft('refused');
  putBack(key, 'Bitte auch Excel.', ['a.png']);
  expect(draftOf(key)).toMatchObject({ text: 'Bitte auch Excel.', images: ['a.png'] });
  updateDraft(key, { text: 'Und PDF.', images: ['b.png'] });
  putBack(key, 'Zeile eins\nZeile zwei', ['c.png', 'b.png']);
  expect(draftOf(key)).toMatchObject({ text: 'Zeile eins\nZeile zwei\n\nUnd PDF.', images: ['c.png', 'b.png'] });
  dropDraft(key);
});

test('screenshots beyond what a message takes stay out of the draft, which says so at once', async () => {
  const key = cardDraft('many');
  const was = api.uploadImage;
  const bitmap = globalThis.createImageBitmap;
  let n = 0;
  api.uploadImage = async () => `${++n}.png`;
  // not an image the test's runtime reads: it goes up as it is
  globalThis.createImageBitmap = (() => Promise.reject(new Error('no bitmap'))) as typeof createImageBitmap;
  try {
    updateDraft(key, { images: ['a.png', 'b.png', 'c.png', 'd.png'] });
    const shots = Array.from({ length: 3 }, (_, i) => new File(['x'], `shot${i}.png`, { type: 'image/png' }));
    const arriving = filesTo(key, shots);
    expect(draftOf(key).error).toBe(t.shots.tooMany(1, 6));
    expect(await arriving).toBe(2);
    expect(draftOf(key).images).toEqual(['a.png', 'b.png', 'c.png', 'd.png', '1.png', '2.png']);
    expect(await filesTo(key, shots.slice(0, 2))).toBe(0);
    expect(draftOf(key).error).toBe(t.shots.tooMany(2, 6));
    expect(draftOf(key).images).toHaveLength(6);
  } finally {
    api.uploadImage = was;
    globalThis.createImageBitmap = bitmap;
    dropDraft(key);
  }
});

test("the screenshots beside the microphone go into Obeya's field after those it has, the field's words untouched", () => {
  updateDraft(MIC_DRAFT, { images: ['a.png', 'b.png'] });
  updateDraft(OBEYA_DRAFT, { text: 'Schau mal', images: ['b.png', 'c.png'] });
  moveImages(MIC_DRAFT, OBEYA_DRAFT);
  expect(draftOf(OBEYA_DRAFT)).toMatchObject({ text: 'Schau mal', images: ['b.png', 'c.png', 'a.png'] });
  expect(draftOf(MIC_DRAFT).images).toEqual([]);
  dropDraft(MIC_DRAFT);
  dropDraft(OBEYA_DRAFT);
});

test("a dropped file's path goes after the draft's words without a field on the page, parted by a space", () => {
  insert(MIC_DRAFT, '/o/files/a/Rechnung.pdf');
  expect(draftOf(MIC_DRAFT).text).toBe('/o/files/a/Rechnung.pdf');
  insert(MIC_DRAFT, '/o/files/b/log.txt');
  expect(draftOf(MIC_DRAFT).text).toBe('/o/files/a/Rechnung.pdf /o/files/b/log.txt');
  updateDraft(MIC_DRAFT, { text: '' });
  expect(appended('Schau hier: ', '/x.pdf')).toBe('Schau hier: /x.pdf');
  expect(appended('Schau hier:', '/x.pdf')).toBe('Schau hier: /x.pdf');
  expect(appended('', '/x.pdf')).toBe('/x.pdf');
});

test('a path with a space goes in quotes and stays one word', () => {
  expect(pathWord('/home/o/.obeya/files/a/x.pdf')).toBe('/home/o/.obeya/files/a/x.pdf');
  const spaced = pathWord('C:\\Users\\John Doe\\.obeya\\files\\a\\x.pdf');
  expect(spaced).toBe('"C:\\Users\\John Doe\\.obeya\\files\\a\\x.pdf"');
  expect(wordsOf(`/o/a.pdf ${spaced}`)).toEqual(['/o/a.pdf', spaced]);
});

test("the paths of dropped files go back beside the microphone when Obeya's field closes, the words around them stay", () => {
  const spaced = pathWord('/o/John Doe/Plan.pdf');
  // dropped on the microphone, then the sidebar opened
  updateDraft(MIC_DRAFT, { text: `/o/a/Rechnung.pdf ${spaced}` });
  updateDraft(OBEYA_DRAFT, { text: 'Schau mal' });
  insertFiles(OBEYA_DRAFT, wordsOf(draftOf(MIC_DRAFT).text));
  updateDraft(MIC_DRAFT, { text: '' });
  expect(draftOf(OBEYA_DRAFT).text).toBe(`Schau mal /o/a/Rechnung.pdf ${spaced}`);
  // the owner writes on and takes one path out by hand: it stays gone
  updateDraft(OBEYA_DRAFT, (d) => ({ text: `${d.text.replace('/o/a/Rechnung.pdf ', '')} und sag was dazu` }));
  // the written-down draft keeps only the path still in it, so it goes back after a reload too
  expect(JSON.parse(s.getItem('obeya-drafts-shop')!)[OBEYA_DRAFT].files).toEqual([spaced]);
  moveFiles(OBEYA_DRAFT, MIC_DRAFT);
  expect(draftOf(OBEYA_DRAFT)).toMatchObject({ text: 'Schau mal und sag was dazu', files: [] });
  expect(draftOf(MIC_DRAFT).text).toBe(spaced);
  dropDraft(MIC_DRAFT);
  dropDraft(OBEYA_DRAFT);
});

test('text pasted outside a field waits beside the microphone, each in a paragraph of its own, and goes into Obeya\'s field and back', () => {
  insertFiles(MIC_DRAFT, ['/o/a/Rechnung.pdf']);
  insertPasted(MIC_DRAFT, ['  Error: the build failed\nat step 3  ']);
  insertPasted(MIC_DRAFT, ['second one']);
  expect(draftOf(MIC_DRAFT).text).toBe('/o/a/Rechnung.pdf\n\nError: the build failed\nat step 3\n\nsecond one');
  expect(pastedIn(draftOf(MIC_DRAFT))).toEqual(['Error: the build failed\nat step 3', 'second one']);
  // kept across a reload, as what it is
  expect(JSON.parse(s.getItem('obeya-drafts-shop')!)[MIC_DRAFT].pasted).toEqual(['Error: the build failed\nat step 3', 'second one']);
  // what stays when the pasted ones are taken out is the path
  expect(wordsOf(withoutPasted(draftOf(MIC_DRAFT).text, pastedIn(draftOf(MIC_DRAFT))))).toEqual(['/o/a/Rechnung.pdf']);
  // the sidebar opens: they go after what stands in its field, and back when it closes, the owner's words staying
  updateDraft(OBEYA_DRAFT, { text: 'Was heißt das?' });
  insertPasted(OBEYA_DRAFT, pastedIn(draftOf(MIC_DRAFT)));
  updateDraft(MIC_DRAFT, { text: '', pasted: [] });
  expect(draftOf(OBEYA_DRAFT).text).toBe('Was heißt das?\n\nError: the build failed\nat step 3\n\nsecond one');
  moveFiles(OBEYA_DRAFT, MIC_DRAFT);
  expect(draftOf(OBEYA_DRAFT)).toMatchObject({ text: 'Was heißt das?', pasted: [] });
  expect(draftOf(MIC_DRAFT).text).toBe('Error: the build failed\nat step 3\n\nsecond one');
  expect(pastedIn(draftOf(MIC_DRAFT))).toEqual(['Error: the build failed\nat step 3', 'second one']);
  dropDraft(MIC_DRAFT);
  dropDraft(OBEYA_DRAFT);
});

test('a pasted text taken out of a text takes the space after it, or at the end the one before', () => {
  expect(withoutPasted('a b', ['a b'])).toBe('');
  expect(withoutPasted('Schau\n\na b\n\nund das', ['a b'])).toBe('Schau\n\nund das');
  expect(withoutPasted('Schau\n\na b', ['a b'])).toBe('Schau');
  expect(withoutPasted('a b\n\nSchau', ['a b'])).toBe('Schau');
});

test('a word taken out of a text takes the space after it, or at the end of a line the one before', () => {
  expect(withoutWords('/a.pdf', ['/a.pdf'])).toBe('');
  expect(withoutWords('Schau /a.pdf an', ['/a.pdf'])).toBe('Schau an');
  expect(withoutWords('Schau an /a.pdf', ['/a.pdf'])).toBe('Schau an');
  expect(withoutWords('Schau /a.pdf\nund das', ['/a.pdf'])).toBe('Schau\nund das');
  // only as a word of its own
  expect(withoutWords('/a.pdfx /a.pdf', ['/a.pdf'])).toBe('/a.pdfx');
});

test("another canvas in the same page brings its drafts in place of the ones before, which stay written down", () => {
  updateDraft(cardDraft('s1'), { text: 'auf dem Shop' });
  updateDraft(OBEYA_DRAFT, { text: 'an Obeya im Shop' });
  s.setItem('obeya-drafts-web', JSON.stringify({ [OBEYA_DRAFT]: { text: 'an Obeya auf der Website', images: [] } }));
  keepDrafts(s, 'web');
  expect(draftOf(OBEYA_DRAFT).text).toBe('an Obeya auf der Website');
  expect(draftOf(cardDraft('s1')).text).toBe('');
  // what the owner writes now goes to this canvas's drafts; the other canvas's stay as they were
  updateDraft(OBEYA_DRAFT, { text: 'neu auf der Website' });
  expect(JSON.parse(s.getItem('obeya-drafts-web')!)[OBEYA_DRAFT].text).toBe('neu auf der Website');
  expect(JSON.parse(s.getItem('obeya-drafts-shop')!)[OBEYA_DRAFT].text).toBe('an Obeya im Shop');
  // and back: the first canvas's drafts again
  keepDrafts(s, 'shop');
  expect(draftOf(OBEYA_DRAFT).text).toBe('an Obeya im Shop');
  expect(draftOf(cardDraft('s1')).text).toBe('auf dem Shop');
  dropDraft(OBEYA_DRAFT);
  dropDraft(cardDraft('s1'));
  expect(s.getItem('obeya-drafts-shop')).toBeNull();
});

test('a screenshot that arrives after a switch of canvas goes into the draft it was pasted into, not the one shown now', () => {
  updateDraft(OBEYA_DRAFT, { text: 'mit Bild' });
  const home = draftsHome();
  keepDrafts(s, 'web');
  updateDraftAt(home, OBEYA_DRAFT, (d) => ({ images: [...d.images, 'late'] }));
  expect(draftOf(OBEYA_DRAFT).images).toEqual([]);
  expect(JSON.parse(s.getItem('obeya-drafts-shop')!)[OBEYA_DRAFT]).toEqual({ text: 'mit Bild', images: ['late'] });
  keepDrafts(s, 'shop');
  expect(draftOf(OBEYA_DRAFT).images).toEqual(['late']);
  dropDraft(OBEYA_DRAFT);
  dropDraft(OBEYA_DRAFT);
  s.removeItem('obeya-drafts-web');
});

test('a file whose path is found once the page is back on its canvas goes into the draft shown, not into what was written down', async () => {
  updateDraft(OBEYA_DRAFT, { text: 'see' });
  let found = (_: string) => {};
  const was = api.findFile;
  api.findFile = () => new Promise((done) => (found = done));
  try {
    const arrived = filesTo(OBEYA_DRAFT, [new File(['x'], 'notes.txt')]);
    keepDrafts(s, 'web');
    keepDrafts(s, 'shop');
    found('/home/me/notes.txt');
    expect(await arrived).toBe(1);
    expect(draftOf(OBEYA_DRAFT).text).toBe('see /home/me/notes.txt');
  } finally {
    api.findFile = was;
    dropDraft(OBEYA_DRAFT);
    s.removeItem('obeya-drafts-web');
  }
});

test("a dropped file's path that is found after a switch of canvas goes into the draft it was dropped into, and its count with it", async () => {
  updateDraft(OBEYA_DRAFT, { text: 'see' });
  let found = (_: string) => {};
  const was = api.findFile;
  api.findFile = () => new Promise((done) => (found = done));
  try {
    const arrived = filesTo(OBEYA_DRAFT, [new File(['x'], 'notes.txt')]);
    expect(draftOf(OBEYA_DRAFT).uploading).toBe(1);
    keepDrafts(s, 'web');
    updateDraft(OBEYA_DRAFT, { text: 'on the website' });
    found('/home/me/notes.txt');
    expect(await arrived).toBe(1);
    expect(draftOf(OBEYA_DRAFT)).toMatchObject({ text: 'on the website', uploading: 0 });
    expect(JSON.parse(s.getItem('obeya-drafts-shop')!)[OBEYA_DRAFT]).toEqual({ text: 'see /home/me/notes.txt', images: [], files: ['/home/me/notes.txt'] });
    keepDrafts(s, 'shop');
    expect(draftOf(OBEYA_DRAFT)).toMatchObject({ text: 'see /home/me/notes.txt', uploading: 0 });
  } finally {
    api.findFile = was;
    dropDraft(OBEYA_DRAFT);
    s.removeItem('obeya-drafts-web');
  }
});

test('a text too long for a message goes in as a file; where the upload fails, as text, so nothing pasted is lost', async () => {
  const was = api.uploadFile;
  let fails = false;
  api.uploadFile = async (f) => {
    if (fails) throw new Error('offline');
    return `/home/me/.obeya/files/shop/0b8f3c1e-5d2a-4e7b-9c1d-2f3a4b5c6d7e/${f.name}`;
  };
  const key = cardDraft('long');
  const path = '/home/me/.obeya/files/shop/0b8f3c1e-5d2a-4e7b-9c1d-2f3a4b5c6d7e/pasted-text.txt';
  try {
    // pasted: its path goes in, noted as a paste's for the field to say why, also after a reload
    updateDraft(key, { text: 'the log:' });
    expect(await textAsFile(key, 'x'.repeat(30_000))).toBe(true);
    expect(draftOf(key)).toMatchObject({ text: `the log: ${path}`, pastedAsFile: path, uploading: 0 });
    expect(JSON.parse(s.getItem('obeya-drafts-shop')!)[key].pastedAsFile).toBe(path);
    // the upload fails: the text goes in as text after all, beside the refusal, before the draft stops counting it as uploading
    fails = true;
    updateDraft(key, { text: 'the log:', pastedAsFile: undefined });
    const pending = textAsFile(key, 'y'.repeat(30_000));
    await uploaded(key);
    expect(draftOf(key).text).toBe(`the log: ${'y'.repeat(30_000)}`);
    expect(await pending).toBe(false);
    expect(draftOf(key).error).not.toBe('');
    // moved into a file: its path takes the text's place, and no line about a paste
    fails = false;
    const text = draftOf(key).text;
    expect(await textAsFile(key, text, { name: 'message.txt', replaces: text })).toBe(true);
    expect(draftOf(key)).toMatchObject({ text: path.replace('pasted-text', 'message'), pastedAsFile: undefined });
  } finally {
    api.uploadFile = was;
    dropDraft(key);
  }
});

test('a text pasted outside a field counts with what the field holds, and goes in as a file at its end', async () => {
  const was = api.uploadFile;
  api.uploadFile = async (f) => `/home/me/.obeya/files/shop/0b8f3c1e-5d2a-4e7b-9c1d-2f3a4b5c6d7e/${f.name}`;
  try {
    updateDraft(OBEYA_DRAFT, { text: 'a'.repeat(15_000) });
    expect(withPasted(OBEYA_DRAFT, ` ${'b'.repeat(10_000)} `).length).toBe(25_002);
    // the cursor stood in the middle when the field lost it: the path still goes at the end, in a paragraph of its own
    updateDraft(OBEYA_DRAFT, { text: 'first half second half' });
    expect(await textAsFile(OBEYA_DRAFT, 'b'.repeat(25_000), { outside: true })).toBe(true);
    expect(draftOf(OBEYA_DRAFT).text).toBe('first half second half\n\n/home/me/.obeya/files/shop/0b8f3c1e-5d2a-4e7b-9c1d-2f3a4b5c6d7e/pasted-text.txt');
    // the path moves beside the microphone with the line that says why it stands there
    moveFiles(OBEYA_DRAFT, MIC_DRAFT);
    expect(draftOf(MIC_DRAFT).pastedAsFile).toContain('pasted-text.txt');
    expect(draftOf(OBEYA_DRAFT).pastedAsFile).toBeUndefined();
  } finally {
    api.uploadFile = was;
    dropDraft(OBEYA_DRAFT);
    dropDraft(MIC_DRAFT);
  }
});

test('a long paste whose upload fails after a switch of canvas goes as text into the draft it was pasted into', async () => {
  const was = api.uploadFile;
  let fail = (_: Error) => {};
  api.uploadFile = () => new Promise((_, no) => (fail = no));
  try {
    updateDraft(OBEYA_DRAFT, { text: 'see' });
    const pending = textAsFile(OBEYA_DRAFT, 'z'.repeat(25_000));
    keepDrafts(s, 'web');
    updateDraft(OBEYA_DRAFT, { text: 'on the website' });
    fail(new Error('offline'));
    expect(await pending).toBe(false);
    expect(draftOf(OBEYA_DRAFT).text).toBe('on the website');
    expect(JSON.parse(s.getItem('obeya-drafts-shop')!)[OBEYA_DRAFT].text).toBe(`see ${'z'.repeat(25_000)}`);
    keepDrafts(s, 'shop');
  } finally {
    api.uploadFile = was;
    dropDraft(OBEYA_DRAFT);
    s.removeItem('obeya-drafts-web');
  }
});

const kept = (at: number): Kept => ({ at, card: 'c1', sheet: 'coordinator', scroll: [['["panel"]', 400]], drafts: [], video: { time: 23.5, playing: false } });

test('what a reload kept comes back once, on its canvas; a page loaded long after starts afresh', () => {
  const s = memoryStorage();
  keep(s, 'obeya', kept(1000));
  expect(takeKept(s, 'shop', 2000)).toBeNull();
  expect(takeKept(s, 'obeya', 2000)).toEqual(kept(1000));
  expect(takeKept(s, 'obeya', 2000)).toBeNull();
  keep(s, 'obeya', kept(1000));
  expect(takeKept(s, 'obeya', 1000 + 10 * 60_000)).toBeNull();
});

test("Obeya's sheet left open over a draft opens again on its canvas, closed or empty it stays closed", () => {
  const s = memoryStorage();
  leaveSheet(s, 'obeya', true);
  expect(takeSheetLeft(s, 'shop')).toBe(false);
  expect(takeSheetLeft(s, 'obeya')).toBe(true);
  expect(takeSheetLeft(s, 'obeya')).toBe(false);
  leaveSheet(s, 'obeya', true);
  leaveSheet(s, 'obeya', false);
  expect(takeSheetLeft(s, 'obeya')).toBe(false);
});

test('the hint that screenshots may be pasted shows in the field it is due in, or while that is gone in the one that appeared last', () => {
  expect(hintField('card-a', ['mic', 'card-a', 'sidebar'])).toBe('card-a');
  expect(hintField('card-a', ['mic', 'sidebar'])).toBe('sidebar');
  // none is due, or no field takes screenshots
  expect(hintField(null, ['mic'])).toBeNull();
  expect(hintField('card-a', [])).toBeNull();
});
