import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Talker } from './answerer';
import { CloudAnswerer, RateBudget, testConverseCloud } from './converse-cloud';
import { FallbackAnswerer } from './answerer';
import { converseCloudFrom, converseCloudInUse, converseCloudView, readVoiceFile, VOICE_FILE, writeVoiceFile } from './voice-cloud';
import { VoiceSetup } from './voice-setup';

/** Builds a streaming SSE Response emitting OpenAI-compatible chat completion chunks. */
function sseResponse(chunks: Record<string, unknown>[], status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(c)}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

test('CloudAnswerer streams delta.content, ignores reasoning deltas, keeps history, and sets reasoning_effort for Cerebras/Groq', async () => {
  const bodies: Record<string, unknown>[] = [];
  const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return sseResponse([
      { choices: [{ delta: { reasoning: 'thinking...' } }] },
      { choices: [{ delta: { reasoning_content: 'more thinking' } }] },
      { choices: [{ delta: { content: '@say ' } }] },
      { choices: [{ delta: { content: 'Zwei Karten warten.' } }] },
    ]);
  }) as unknown as typeof fetch;

  const ans = new CloudAnswerer({ preset: 'cerebras', baseUrl: 'https://api.cerebras.ai/v1', model: 'gpt-oss-120b', key: 'sk-test' }, 'You are Obeya.', fetcher);
  let out = '';
  const fail = await ans.ask({}, () => 'Welche Karten warten?', (d) => (out += d));
  expect(fail).toBeUndefined();
  expect(out).toBe('@say Zwei Karten warten.');
  expect(bodies[0]).toMatchObject({ model: 'gpt-oss-120b', stream: true, reasoning_effort: 'low' });
  expect(ans.read).toBeGreaterThan(20);

  // second turn carries previous user+assistant messages
  out = '';
  await ans.ask({}, () => 'Und sonst?', (d) => (out += d));
  expect((bodies[1]!.messages as { role: string }[]).map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'user']);

  // Qwen does not think at all (low still thinks before its first word); on Groq nothing is left to separate
  await new CloudAnswerer({ preset: 'cerebras', baseUrl: 'https://api.cerebras.ai/v1', model: 'qwen-3.8-27b', key: 'sk-test' }, 'Sys', fetcher).ask({}, () => 'Hi');
  expect(bodies[2]).toMatchObject({ model: 'qwen-3.8-27b', reasoning_effort: 'none' });
  await new CloudAnswerer({ preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'qwen/qwen3-32b', key: 'gsk-test' }, 'Sys', fetcher).ask({}, () => 'Hi');
  expect(bodies[3]).toMatchObject({ reasoning_effort: 'none' });
  expect(bodies[3]!.reasoning_format).toBeUndefined();
  await new CloudAnswerer({ preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b', key: 'gsk-test' }, 'Sys', fetcher).ask({}, () => 'Hi');
  expect(bodies[4]).toMatchObject({ reasoning_effort: 'low', reasoning_format: 'parsed' });
});

test('CloudAnswerer omits reasoning_effort for arbitrary OpenAI-compatible endpoints and aborts cleanly on interrupt', async () => {
  let sentBody: Record<string, unknown> | undefined;
  let aborted = false;
  const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
    sentBody = JSON.parse(String(init?.body));
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new DOMException('Aborted', 'AbortError'));
      });
    });
  }) as unknown as typeof fetch;

  const ans = new CloudAnswerer({ preset: 'openai', baseUrl: 'https://example.test/v1', model: 'gpt-4o-mini', key: 'sk-x' }, 'Sys', fetcher);
  const turn = {};
  const p = ans.ask(turn, () => 'Hello?');
  await Bun.sleep(10);
  ans.interrupt(turn);
  expect(await p).toBeUndefined();
  expect(aborted).toBe(true);
  expect(sentBody?.reasoning_effort).toBeUndefined();
  expect(ans.read).toBe(0);
});

test('RateBudget counts down what Cerebras says is left in each window, and fills up again once the window the first request opened has passed', () => {
  let now = 0;
  const b = new RateBudget(() => now);
  expect(b.room(1000)).toBe(Infinity);
  b.sending(1000);
  now = 300;
  b.read(
    new Headers({
      'x-ratelimit-limit-requests-minute': '5',
      'x-ratelimit-remaining-requests-minute': '4',
      'x-ratelimit-limit-requests-hour': '150',
      'x-ratelimit-remaining-requests-hour': '149',
      'x-ratelimit-remaining-tokens-minute': '29000',
    }),
  );
  expect(b.room(1000)).toBe(4);
  // broken off before its answer came: it counts all the same
  now = 400;
  b.sending(1000);
  b.sending(1000);
  expect(b.room(1000)).toBe(2);
  // the tokens a minute are the tighter limit for big requests
  expect(b.room(10_000)).toBe(2);
  expect(b.room(14_000)).toBe(1);
  // a minute after the first, which opened the window: all five again, though the two after it went out less than a minute ago
  expect(b.wait(1000)).toBe(0);
  now = 60_350;
  expect(b.room(1000)).toBe(5);
  // the next window opens with the next request, and lasts a minute from it
  b.sending(1000);
  now = 100_000;
  b.sending(1000);
  expect(b.room(1000)).toBe(3);
  now = 120_400;
  expect(b.room(1000)).toBe(5);
});

test('RateBudget knows when Cerebras lets it send again: at the end of the window, or as long as a refusal says', () => {
  let now = 0;
  const b = new RateBudget(() => now);
  const headers = (left: number) => new Headers({ 'x-ratelimit-limit-requests-minute': '5', 'x-ratelimit-remaining-requests-minute': String(left) });
  for (const [i, t] of [0, 10_000, 10_500, 11_000, 11_500].entries()) {
    now = t;
    const at = b.sending(1000);
    now = t + 200;
    b.read(headers(4 - i), at);
  }
  expect(b.room(1000)).toBe(0);
  // the window opened with the first request
  expect(b.wait(1000)).toBe(60_000 - now);
  // a refusal does not count, and its retry-after holds even where the window would have passed
  now = 20_000;
  const refused = b.sending(1000);
  b.refused(refused, 50_000);
  expect(b.wait(1000)).toBe(50_000);
  now = 60_000;
  expect(b.room(1000)).toBe(0);
  now = 70_000;
  expect(b.room(1000)).toBe(5);
});

test('RateBudget ends Cerebras\'s token window with its request window, and leaves a request no window takes to the service', () => {
  let now = 0;
  const b = new RateBudget(() => now);
  let at = b.sending(5000);
  b.read(new Headers({ 'x-ratelimit-limit-requests-minute': '5', 'x-ratelimit-remaining-requests-minute': '4', 'x-ratelimit-remaining-tokens-minute': '5000' }), at);
  now = 50_000;
  at = b.sending(5000);
  b.read(new Headers({ 'x-ratelimit-limit-requests-minute': '5', 'x-ratelimit-remaining-requests-minute': '3', 'x-ratelimit-limit-tokens-minute': '10000', 'x-ratelimit-remaining-tokens-minute': '0' }), at);
  expect(b.room(1000)).toBe(0);
  // the window the first request opened ends at 60 s, for the tokens too
  expect(b.wait(1000)).toBe(10_000);
  // larger than the window takes: not a day's wait
  expect(b.wait(20_000)).toBe(0);
});

test('RateBudget reads Groq\'s requests a day and tokens a minute, each until the time it is said to fill up again', () => {
  let now = 0;
  const b = new RateBudget(() => now);
  b.sending(3000);
  b.read(
    new Headers({
      'x-ratelimit-limit-requests': '100',
      'x-ratelimit-remaining-requests': '3',
      'x-ratelimit-reset-requests': '14m24s',
      'x-ratelimit-limit-tokens': '8000',
      'x-ratelimit-remaining-tokens': '5000',
      'x-ratelimit-reset-tokens': '22.5s',
    }),
  );
  expect(b.room(2000)).toBe(2);
  expect(b.room(500)).toBe(3);
  // the tokens are all there again once Groq said they would be, the requests later
  now = 23_000;
  expect(b.room(2000)).toBe(3);
  now = 15 * 60_000;
  expect(b.room(2000)).toBe(4);
});

test('CloudAnswerer knows its room from the headers of its last answer, a refusal included', async () => {
  let status = 200;
  let left = 3;
  const fetcher = (async () => {
    const res = status === 200 ? sseResponse([{ choices: [{ delta: { content: '@say Hi.' } }] }]) : new Response('{"message":"Requests per minute limit exceeded"}', { status });
    res.headers.set('x-ratelimit-limit-requests-minute', '5');
    res.headers.set('x-ratelimit-remaining-requests-minute', String(left));
    return res;
  }) as unknown as typeof fetch;
  const ans = new CloudAnswerer({ preset: 'cerebras', baseUrl: 'https://api.cerebras.ai/v1', model: 'gpt-oss-120b', key: 'sk-room' }, 'Sys', fetcher, new RateBudget());
  expect(ans.room()).toBe(Infinity);
  await ans.ask({}, () => 'Hello?');
  expect(ans.room()).toBe(3);
  status = 429;
  left = 0;
  expect(await ans.ask({}, () => 'And?')).toMatchObject({ status: 429 });
  expect(ans.room()).toBe(0);
});

test('FallbackAnswerer falls back seamlessly to Haiku on 429 rate limit, and goes back to the cloud after the cooldown, seeded', async () => {
  let cloudCalls = 0;
  let cloudStatus = 429;
  const cloudBodies: string[] = [];
  const fetcher = (async (_url: string, init: RequestInit) => {
    cloudCalls++;
    cloudBodies.push(String(init.body));
    if (cloudStatus !== 200) return new Response(JSON.stringify({ error: { message: 'rate limit exceeded' } }), { status: cloudStatus });
    return sseResponse([{ choices: [{ delta: { content: '@say From cloud.' } }] }]);
  }) as unknown as typeof fetch;

  const haikuInbox: string[] = [];
  let haikuCreated = 0;
  const makeFallback = (): Talker => {
    haikuCreated++;
    return {
      read: 0,
      label: 'Haiku',
      async ask(_by, text, delta) {
        const m = text();
        if (m) haikuInbox.push(m);
        delta?.('@say From Haiku.');
        return undefined;
      },
      interrupt() {},
      close() {},
    };
  };

  let clock = 1000;
  // a new one each time it is tried again, as the canvas makes them
  const primary = () => new CloudAnswerer({ preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-120b', key: 'gsk-x' }, 'Sys', fetcher);
  const fb = new FallbackAnswerer([{ label: 'Groq', make: primary }, { label: 'Haiku', make: makeFallback }], () => '[The cards now:\nK1 "Export"]\n', () => clock, { rateLimit: 5000 });

  let out = '';
  expect(await fb.ask({}, () => 'Status?', (d) => (out += d))).toBeUndefined();
  expect(out).toBe('@say From Haiku.');
  expect(fb.label).toBe('Haiku');
  expect(cloudCalls).toBe(1);
  expect(haikuCreated).toBe(1);
  // nothing was answered before: the message itself is all there is to know
  expect(haikuInbox[0]).toBe('Status?');

  // during cooldown: goes straight to Haiku without hitting rate-limited cloud again, and does not re-seed
  clock += 2000;
  out = '';
  expect(await fb.ask({}, () => 'More?', (d) => (out += d))).toBeUndefined();
  expect(cloudCalls).toBe(1);
  expect(haikuInbox[1]).toBe('More?');

  // after cooldown: retries cloud and switches back once healthy
  clock += 5000;
  cloudStatus = 200;
  out = '';
  expect(await fb.ask({}, () => 'Back?', (d) => (out += d))).toBeUndefined();
  expect(out).toBe('@say From cloud.');
  expect(fb.label).toBe('Groq');
  expect(cloudCalls).toBe(2);
  // the service it went back to did not hear what Haiku answered: it heard the cards first
  expect(cloudBodies.at(-1)).toContain('[The cards now:');
});

test('FallbackAnswerer leaves the cloud model alone only as long as its rate limit says, and tells who answers and why', async () => {
  let clock = 0;
  let left = 5;
  let refuse: string | undefined;
  let calls = 0;
  const fetcher = (async () => {
    calls++;
    if (refuse !== undefined) return new Response('{"message":"Requests per minute limit exceeded"}', { status: 429, headers: { 'retry-after': refuse } });
    const res = sseResponse([{ choices: [{ delta: { content: '@say From Cerebras.' } }] }]);
    res.headers.set('x-ratelimit-limit-requests-minute', '5');
    res.headers.set('x-ratelimit-remaining-requests-minute', String(--left));
    return res;
  }) as unknown as typeof fetch;
  const budget = new RateBudget(() => clock);
  const cerebras = { preset: 'cerebras' as const, baseUrl: 'https://api.cerebras.ai/v1', model: 'gpt-oss-120b', key: 'csk-x' };
  const haiku = (): Talker => ({
    read: 0,
    label: 'Haiku',
    async ask(_by, text, delta) {
      text();
      delta?.('@say From Haiku.');
      return undefined;
    },
    interrupt() {},
    close() {},
  });
  const fb = new FallbackAnswerer(
    [
      { label: 'Cerebras', by: { model: 'gpt-oss-120b', via: 'Cerebras' }, make: () => new CloudAnswerer(cerebras, 'Sys', fetcher, budget) },
      { label: 'Haiku', by: { model: 'Claude Haiku 5.5' }, make: haiku },
    ],
    () => '',
    () => clock,
  );
  const ask = async () => {
    let out = '';
    expect(await fb.ask({}, () => 'Status?', (d) => (out += d))).toBeUndefined();
    return out;
  };

  // five a minute, the first at 0 s
  for (let i = 0; i < 5; i++) {
    clock = i * 2000;
    expect(await ask()).toBe('@say From Cerebras.');
  }
  expect(fb.by()).toEqual({ model: 'gpt-oss-120b', via: 'Cerebras' });
  expect(fb.room()).toBe(Infinity);
  // the sixth goes straight to Haiku, without a request that would be refused
  clock = 20_000;
  expect(await ask()).toBe('@say From Haiku.');
  expect(calls).toBe(5);
  expect(fb.by()).toEqual({ model: 'Claude Haiku 5.5', standsIn: { for: 'Cerebras', why: 'rate', back: 40_000 } });
  // back on Cerebras the moment the window has passed
  clock = 60_000;
  left = 5;
  expect(await ask()).toBe('@say From Cerebras.');
  expect(calls).toBe(6);

  // refused all the same (the key is used elsewhere too): as long as retry-after says, not a minute
  clock = 61_000;
  refuse = '7';
  expect(await ask()).toBe('@say From Haiku.');
  expect(fb.by()?.standsIn).toEqual({ for: 'Cerebras', why: 'rate', back: 7000 });
  clock = 67_000;
  expect(await ask()).toBe('@say From Haiku.');
  expect(calls).toBe(7);
  clock = 68_000;
  refuse = undefined;
  expect(await ask()).toBe('@say From Cerebras.');
  expect(calls).toBe(8);
});

test('FallbackAnswerer asks a new cloud answerer nothing while the shared limit is used up, and a retry-after of 0 holds it back no longer', async () => {
  let clock = 0;
  let calls = 0;
  let status = 429;
  const fetcher = (async () => {
    calls++;
    if (status === 429) return new Response('{}', { status, headers: { 'retry-after': '0' } });
    return sseResponse([{ choices: [{ delta: { content: '@say From Cerebras.' } }] }]);
  }) as unknown as typeof fetch;
  const haiku = (): Talker => ({ read: 0, label: 'Haiku', async ask(_by, text, delta) { text(); delta?.('@say From Haiku.'); return undefined; }, interrupt() {}, close() {} });
  const cerebras = { preset: 'cerebras' as const, baseUrl: 'https://api.cerebras.ai/v1', model: 'gpt-oss-120b', key: 'csk-y' };
  const budget = new RateBudget(() => clock);
  const chain = () =>
    new FallbackAnswerer([{ label: 'Cerebras', wait: () => budget.wait(1000), make: () => new CloudAnswerer(cerebras, 'Sys', fetcher, budget) }, { label: 'Haiku', make: haiku }], () => '', () => clock);
  // refused with retry-after 0: tried again with the next message, not a minute later
  const fb = chain();
  expect(await fb.ask({}, () => 'One?')).toBeUndefined();
  expect(calls).toBe(1);
  status = 200;
  clock = 1000;
  let out = '';
  await fb.ask({}, () => 'Two?', (d) => (out += d));
  expect(out).toBe('@say From Cerebras.');
  expect(calls).toBe(2);
  // an hour's refusal holds for the next conversation's answerer too, before it sent anything
  budget.refused(-1, 3_600_000);
  const next = chain();
  out = '';
  await next.ask({}, () => 'Three?', (d) => (out += d));
  expect(out).toBe('@say From Haiku.');
  expect(calls).toBe(2);
  expect(next.by()?.standsIn).toEqual({ for: 'Cerebras', why: 'rate', back: 3_600_000 });
});

test('VoiceSetup tests, saves, reuses Groq key, and switches back from a fast cloud answerer', async () => {
  const home = mkdtempSync(join(tmpdir(), 'obeya-converse-cloud-'));
  try {
    // pre-existing Groq cloud voice-in key can be reused for Groq conversation mode
    writeVoiceFile(home, {
      use: 'local',
      cloud: { preset: 'groq', baseUrl: 'https://api.groq.com/openai/v1', model: 'whisper-large-v3-turbo', key: 'gsk-shared' },
    });
    const fetcher = (async () => sseResponse([{ choices: [{ delta: { content: '@none' } }] }])) as unknown as typeof fetch;
    const setup = new VoiceSetup({
      home,
      local: { backend: 'parakeet', prepare: async () => {}, transcribe: async () => ({ text: '', doubtful: false }) },
      env: { PATH: join(home, 'none') },
      fetcher,
    });

    const initial = await setup.view();
    expect(initial.groqKey).toBe(true);
    expect(initial.converse).toBeUndefined();

    // Groq reuses the stored Groq voice-in key without retyping it
    const afterGroq = await setup.useConverseCloud({ preset: 'groq' });
    expect(afterGroq.converse).toMatchObject({ preset: 'groq', model: 'openai/gpt-oss-120b', key: true, used: true });
    expect(converseCloudInUse(home)?.key).toBe('gsk-shared');
    if (process.platform !== 'win32') expect(statSync(join(home, VOICE_FILE)).mode & 0o777).toBe(0o600);

    // Cerebras requires its own key (never sends Groq key to Cerebras)
    expect(() => converseCloudFrom({ preset: 'cerebras' }, readVoiceFile(home).converse, readVoiceFile(home).cloud)).toThrow('API key');
    const afterCerebras = await setup.useConverseCloud({ preset: 'cerebras', key: 'csk-123' });
    expect(afterCerebras.converse).toMatchObject({ preset: 'cerebras', model: 'qwen-3.8-27b', key: true, used: true });
    // never exposes the raw key in the view
    expect(JSON.stringify(afterCerebras)).not.toContain('csk-123');
    expect(converseCloudView(home)?.used).toBe(true);

    // switching back to Claude keeps the saved service for later
    const back = await setup.useConverseClaude();
    expect(back.converse).toMatchObject({ preset: 'cerebras', key: true, used: false });
    expect(converseCloudInUse(home)).toBeNull();

    // testConverseCloud rejects HTTP errors cleanly and redacts any echoed key
    const badFetch = (async () => new Response(JSON.stringify({ error: { message: 'Invalid API key secret-xyz' } }), { status: 401 })) as unknown as typeof fetch;
    await expect(testConverseCloud({ preset: 'cerebras', baseUrl: 'https://api.cerebras.ai/v1', model: 'gpt-oss-120b', key: 'secret-xyz' }, badFetch)).rejects.toThrow('401: Invalid API key [redacted]');
    // redirects are refused so Bearer keys cannot be forwarded elsewhere
    const redirFetch = (async () => new Response(null, { status: 302, headers: { location: 'https://evil.test' } })) as unknown as typeof fetch;
    await expect(testConverseCloud({ preset: 'cerebras', baseUrl: 'https://api.cerebras.ai/v1', model: 'gpt-oss-120b', key: 'secret-xyz' }, redirFetch)).rejects.toThrow('302: redirects are not followed');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('A Cerebras setting saved with the former default gpt-oss-120b answers through qwen-3.8-27b; a model the owner named stays', () => {
  const home = mkdtempSync(join(tmpdir(), 'obeya-converse-default-'));
  try {
    const cerebras = { preset: 'cerebras' as const, baseUrl: 'https://api.cerebras.ai/v1', key: 'csk-1' };
    writeVoiceFile(home, { converseUse: 'cloud', converse: { ...cerebras, model: 'gpt-oss-120b', tested: { seconds: 0.37 } } });
    expect(converseCloudInUse(home)).toEqual({ ...cerebras, model: 'qwen-3.8-27b' });
    // the time measured was gpt-oss-120b's, not the model that answers now
    expect(converseCloudView(home)?.tested).toBeUndefined();

    writeVoiceFile(home, { converseUse: 'cloud', converse: { ...cerebras, model: 'llama-4-scout' } });
    expect(converseCloudInUse(home)?.model).toBe('llama-4-scout');
    // the same model on Groq or an endpoint of the owner's own is theirs, too
    writeVoiceFile(home, { converseUse: 'cloud', converse: { preset: 'openai', baseUrl: 'https://example.test/v1', key: 'k', model: 'gpt-oss-120b' } });
    expect(converseCloudInUse(home)?.model).toBe('gpt-oss-120b');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
