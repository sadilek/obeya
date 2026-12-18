import { expect, test } from 'bun:test';
import { describeShot } from './shot-description';
import { FakeRuntime, until } from './testing';

test('a screenshot is described once, by Claude Haiku with the image and no tools', async () => {
  const runtime = new FakeRuntime();
  const file = `/tmp/shot-${crypto.randomUUID()}.png`;
  const first = describeShot(runtime, file);
  await until(() => runtime.sessions.length);
  const s = runtime.last;
  expect(s.spec).toMatchObject({ harness: 'claude', model: 'claude-haiku-5-5', tools: [], talker: true });
  expect(s.images[0]).toEqual([file]);
  s.emit({ type: 'delta', text: 'The login page ' });
  s.emit({ type: 'delta', text: 'with the error “Session expired”.' });
  s.emit({ type: 'idle' });
  expect(await first).toBe('The login page with the error “Session expired”.');
  // asked again, it is not described anew
  expect(await describeShot(runtime, file)).toBe('The login page with the error “Session expired”.');
  expect(runtime.sessions).toHaveLength(1);
});

test('where no description comes, it is not known, and may be asked for again', async () => {
  const runtime = new FakeRuntime();
  const file = `/tmp/shot-${crypto.randomUUID()}.png`;
  const failed = describeShot(runtime, file);
  await until(() => runtime.sessions.length);
  runtime.last.emit({ type: 'error', message: 'not logged in' });
  expect(await failed).toBeNull();
  // too slow counts the same
  expect(await describeShot(runtime, file, 20)).toBeNull();
  expect(runtime.sessions).toHaveLength(2);
});
