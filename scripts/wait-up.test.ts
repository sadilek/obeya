import { afterAll, beforeEach, expect, test } from 'bun:test';
import { waitUp } from './wait-up';

// a server that answers 503 to the next `busy` requests, like one whose port is open before it is ready
let busy = Infinity;
let asked = 0;
const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => (asked++, new Response(null, { status: busy-- > 0 ? 503 : 200 })) });
const url = `http://127.0.0.1:${server.port}/`;
afterAll(() => server.stop(true));
beforeEach(() => {
  busy = Infinity;
  asked = 0;
});

test('waits while the process lives until the server answers', async () => {
  let slow = 0;
  // ready only a few requests after it said once that the start takes long
  const onSlow = () => void (slow++, (busy = 3));
  expect(await waitUp(url, { exited: () => null, limit: 60_000, slowAfter: 20, onSlow, every: 5 })).toEqual({ up: true });
  expect(busy).toBe(-1);
  expect(slow).toBe(1);
});

test('gives up at once when the process exits', async () => {
  expect(await waitUp(url, { exited: () => 3, limit: 60_000 })).toMatchObject({ up: false, exit: 3 });
  expect(asked).toBe(1);
});

test('gives up after the limit and says how long it waited', async () => {
  const r = await waitUp(url, { exited: () => null, limit: 50, every: 5 });
  expect(r).toMatchObject({ up: false, exit: null });
  expect(r.up || r.waited).toBeGreaterThanOrEqual(50);
});
