import { afterAll, beforeEach, expect, test } from 'bun:test';
import { api } from './api';
import { closeWish, keepWish, openWish, wishNow } from './wish';
import { memoryStorage } from './testing';

const KEY = 'obeya-wish-shop';
/** Where the drafts of wishes are written down, empty before each test. */
let store: Storage;

const page = globalThis as { window?: object };
const was = { window: page.window, writeWish: api.writeWish };
const calls: Parameters<typeof api.writeWish>[0][] = [];
const written = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  page.window ??= {};
  api.writeWish = async (w) => {
    calls.push(w);
    return { title: `Issue: ${w.said}`, body: `${w.said}\n\nObeya 0.4.0 · macOS · app` };
  };
  calls.length = 0;
  closeWish();
  store = memoryStorage();
  keepWish(store, 'shop');
  wishNow().issue = null;
});
// the files after this one in the same process find neither
afterAll(() => {
  api.writeWish = was.writeWish;
  if (!was.window) delete page.window;
});

const misaligned = { said: 'Die Zeile „Wunsch oder Fehler melden“ ist nicht horizontal ausgerichtet.' };

test('a draft with only a title gives way to the wish Obeya drafted, which is written from its words alone', async () => {
  // the draft the page kept, back after a reload
  store = memoryStorage();
  store.setItem(KEY, JSON.stringify({ title: 'Archive filter loses focus', body: '', images: [] }));
  keepWish(store, 'shop');
  openWish(misaligned);
  expect(wishNow().pending).toBeUndefined();
  await written();
  expect(calls).toEqual([{ said: misaligned.said, app: false }]);
  expect(wishNow().issue).toMatchObject({ title: `Issue: ${misaligned.said}`, from: misaligned });
  // its link opens that draft again as it stands, after a reload too
  closeWish();
  openWish(misaligned);
  expect(wishNow()).toMatchObject({ open: true, pending: undefined, writing: false });
  expect(calls).toHaveLength(1);
  expect(JSON.parse(store.getItem(KEY)!).from).toEqual(misaligned);
});

test('a draft with text or screenshots stays, and the new wish waits for the owner to decide', () => {
  for (const issue of [
    { title: 'Archive filter loses focus', body: 'Typing in the filter loses focus.\n\nObeya 0.4.0 · macOS · app' },
    { title: '', body: 'Obeya 0.4.0 · macOS · app', images: ['shot-1'] },
  ]) {
    wishNow().issue = { images: [], ...issue };
    openWish(misaligned);
    expect(wishNow()).toMatchObject({ open: true, pending: misaligned, issue });
    expect(calls).toHaveLength(0);
  }
});

test("another canvas in the same page brings its own draft of a wish, and closes the dialog", () => {
  openWish({ said: 'x' });
  closeWish();
  store.setItem('obeya-wish-web', JSON.stringify({ title: 'On the website', body: '', images: [] }));
  const shop = store.getItem(KEY);
  keepWish(store, 'web');
  expect(wishNow()).toMatchObject({ open: false, issue: { title: 'On the website' } });
  expect(store.getItem(KEY)).toBe(shop);
  keepWish(store, 'shop');
  expect(wishNow().issue?.title).toBe(shop ? JSON.parse(shop).title : undefined);
});

test('a wish still being written when the page switches canvas goes into the draft of the canvas it was asked on', async () => {
  let answer: (v: Awaited<ReturnType<typeof api.writeWish>>) => void = () => {};
  api.writeWish = () => new Promise((r) => (answer = r));
  openWish({ said: 'Late wish' });
  keepWish(store, 'web');
  answer({ title: 'Issue: Late wish', body: 'Late wish' });
  await written();
  expect(wishNow()).toMatchObject({ issue: null, writing: false });
  expect(store.getItem('obeya-wish-web')).toBeNull();
  expect(JSON.parse(store.getItem(KEY)!).title).toBe('Issue: Late wish');
  keepWish(store, 'shop');
  expect(wishNow().issue?.title).toBe('Issue: Late wish');
});
