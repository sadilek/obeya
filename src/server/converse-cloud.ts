// Fast cloud answerer for the conversation mode: speaks the OpenAI-compatible `/chat/completions`
// streaming API (Cerebras, Groq, or any compatible endpoint) for low latency across macOS, Windows
// and Linux. On rate limits (429) or failures the harnesses' small models answer in its place
// (`FallbackAnswerer`, answerer.ts).

import { CONVERSE_MODELS } from '../core/types';
import { messageOf } from '../core/text';
import type { Talker, Unanswered } from './answerer';
import { type CloudConverse, CloudError, converseServiceName } from './voice-cloud';

/** How long a fast cloud answerer request may wait before falling back to Haiku. */
export const CLOUD_CONVERSE_TIMEOUT_MS = 12_000;

interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}


const WINDOW_MS = { minute: 60_000, hour: 3_600_000, day: 86_400_000 } as const;
type Window = keyof typeof WINDOW_MS;
type Measure = 'requests' | 'tokens';

/** What a service said of one of its limits: how many it allows in the window, how many were left once the request sent at `sent` was counted (read at `at`), when it fills up again. */
interface Reading {
  measure: Measure;
  ms: number;
  limit?: number;
  remaining?: number;
  at: number;
  sent: number;
  resetAt?: number;
}

/** A duration as Groq writes it ("2m59.56s", "7.66s", "120ms"), in ms. */
function duration(s: string): number | undefined {
  let ms = 0;
  let any = false;
  for (const [, n, unit] of s.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    any = true;
    ms += Number(n) * (unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : unit === 's' ? 1000 : 1);
  }
  return any ? ms : undefined;
}

/** How long `retry-after` says to wait (seconds, or an HTTP date), in ms. */
export function retryAfter(headers: Headers, now = Date.now()): number | undefined {
  const v = headers.get('retry-after')?.trim();
  if (!v) return undefined;
  if (/^\d+(\.\d+)?$/.test(v)) return Number(v) * 1000;
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

/**
 * What a cloud service still lets the conversation mode send, as its rate-limit headers last said,
 * less what went out since, and when it lets it send again once it does not: Cerebras names each
 * window (`x-ratelimit-remaining-requests-minute`, `-hour`, `-day`, the same for tokens) without
 * saying when it ends, and answers a refusal with `retry-after` alone; Groq counts requests per day
 * and tokens per minute without naming the window, and says when each fills up again
 * (`x-ratelimit-reset-requests`). Cerebras's window begins with the first request after the last
 * one ended (measured 2026-12-18: five requests from 11:56:26 on, the sixth refused with
 * `retry-after: 50` at 11:56:36, and at 11:57:28 four were left again), so where nothing says when
 * a window ends, it ends a window's length after the request that opened it, and where that is not
 * known either, a window's length after the reading. Requests count where they were broken off,
 * too; refused ones do not.
 */
export class RateBudget {
  private readings = new Map<string, Reading>();
  private sent: { at: number; tokens: number }[] = [];
  /** Refused until then (`retry-after`). */
  private closedUntil = 0;

  constructor(private now: () => number = Date.now) {}

  /** A request of about `tokens` tokens goes out; returns when, to name it by. */
  sending(tokens: number): number {
    const now = this.now();
    this.sent = [...this.sent.filter((s) => now - s.at < WINDOW_MS.day), { at: now, tokens }];
    return now;
  }

  /** The request sent at `at` was refused: it did not count, and nothing is sent for `wait` ms. */
  refused(at: number, wait?: number) {
    const i = this.sent.findLastIndex((s) => s.at === at);
    if (i >= 0) this.sent.splice(i, 1);
    if (wait !== undefined) this.closedUntil = Math.max(this.closedUntil, this.now() + wait);
  }

  /** The headers of the answer to the request sent at `sent`, a refusal included. */
  read(headers: Headers, sent = this.now()) {
    const at = this.now();
    const reading = (measure: Measure, window: Window) => {
      const key = `${measure}-${window}`;
      const r = this.readings.get(key);
      if (r?.at === at) return r;
      const fresh: Reading = { measure, ms: WINDOW_MS[window], at, sent };
      this.readings.set(key, fresh);
      return fresh;
    };
    for (const [name, value] of headers) {
      const m = /^x-ratelimit-(limit|remaining|reset)-(requests|tokens)(?:-(minute|hour|day))?$/.exec(name.toLowerCase());
      if (!m) continue;
      const [, kind, measure, named] = m as unknown as [string, 'limit' | 'remaining' | 'reset', Measure, Window | undefined];
      // without a name: Groq's, requests a day and tokens a minute
      const r = reading(measure, named ?? (measure === 'requests' ? 'day' : 'minute'));
      if (kind === 'reset') {
        const ms = duration(value) ?? (Number.isFinite(Number(value)) ? Number(value) * 1000 : undefined);
        if (ms !== undefined) r.resetAt = at + ms;
      } else {
        const n = Number(value);
        if (Number.isFinite(n)) r[kind] = n;
      }
    }
  }

  /**
   * When the window `r` read in ends: as the service said, else a window's length after the request
   * that opened it (for tokens, the one that opened the requests' window of the same length), else
   * after the reading.
   */
  private end(r: Reading): number {
    if (r.resetAt !== undefined) return r.resetAt;
    if (r.measure === 'tokens') {
      const requests = [...this.readings.values()].find((q) => q.measure === 'requests' && q.ms === r.ms && q.at === r.at && q.resetAt === undefined);
      if (requests) return this.end(requests);
    } else if (r.limit !== undefined && r.remaining !== undefined) {
      // the requests counted in it, if they were all ours: the last so many up to the one read
      const counted = r.limit - r.remaining;
      const ours = this.sent.filter((s) => s.at <= r.sent && s.at > r.sent - r.ms);
      const opener = counted >= 1 && ours.length >= counted ? ours[ours.length - counted] : undefined;
      if (opener) return opener.at + r.ms;
    }
    return r.at + r.ms;
  }

  /** How many may go out at `t`, by `r`, each of `tokens`; `Infinity` where it tells none. */
  private left(r: Reading, t: number, tokens: number): number {
    const cost = (s: { tokens: number }) => (r.measure === 'requests' ? 1 : s.tokens);
    const used = (from: number, exclusive = false) => this.sent.filter((s) => (exclusive ? s.at > from : s.at >= from) && s.at <= t).reduce((n, s) => n + cost(s), 0);
    const end = this.end(r);
    let left = Infinity;
    if (t < end) {
      // what was left then, less what went out since
      if (r.remaining !== undefined) left = r.remaining - used(r.sent, true);
      else if (r.limit !== undefined) left = r.limit - used(t - r.ms, true);
    } else if (r.limit !== undefined) {
      // the windows after it: each opened by the first request after the last one ended
      let from = end;
      for (;;) {
        const opener = this.sent.find((s) => s.at >= from && s.at <= t);
        if (!opener) break;
        if (opener.at + r.ms > t) {
          left = r.limit - used(opener.at);
          break;
        }
        from = opener.at + r.ms;
      }
      if (left === Infinity) left = r.limit;
    }
    return r.measure === 'requests' ? left : left / Math.max(1, tokens);
  }

  private roomAt(t: number, tokens: number): number {
    if (t < this.closedUntil) return 0;
    let room = Infinity;
    for (const r of this.readings.values()) room = Math.min(room, this.left(r, t, tokens));
    return Math.max(0, Math.floor(room));
  }

  /** How many requests of about `tokens` tokens may go out now before a limit; `Infinity` where the service told none. */
  room(tokens: number): number {
    return this.roomAt(this.now(), tokens);
  }

  /** How long until a request of about `tokens` tokens may go out (ms): 0 where it may now. */
  wait(tokens: number): number {
    const now = this.now();
    if (this.roomAt(now, tokens) > 0) return 0;
    // room comes back only where a window ends, or the refusal does
    const ends = [this.closedUntil, ...[...this.readings.values()].flatMap((r) => [this.end(r), ...this.sent.map((s) => s.at + r.ms)])];
    const times = [...new Set(ends.filter((t) => t > now))].sort((a, b) => a - b);
    // where by these counts it never fits (a request larger than a window takes), the service decides
    const free = times.find((t) => this.roomAt(t, tokens) > 0);
    return free === undefined ? 0 : free - now;
  }
}

const budgets = new Map<string, RateBudget>();
/** The budget of a service's model on one key, shared by the conversations and the answerers that follow each other. */
export function budgetOf(c: CloudConverse): RateBudget {
  const key = `${c.baseUrl} ${c.model} ${c.key}`;
  let b = budgets.get(key);
  if (!b) budgets.set(key, (b = new RateBudget()));
  return b;
}

/** How long until the service lets a new answerer on `c` send its first message (ms): 0 where it may now. */
export function cloudWait(c: CloudConverse): number {
  return budgetOf(c).wait(MAX_TOKENS + NEXT_MESSAGE / 4);
}

/** About how many tokens a request with `messages` takes (Cerebras holds back the most it may write, too). */
const tokensOf = (messages: ChatMessage[], maxTokens: number) => Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4) + maxTokens;
const MAX_TOKENS = 256;
/** What the next message adds, about: the owner's words and what came with them. */
const NEXT_MESSAGE = 1500;

/**
 * How long a reasoning model thinks before it answers, where the service takes `reasoning_effort`:
 * Qwen not at all (`low` still thought ~40 tokens before its first word, and a short test reply
 * could run out of tokens before it said anything), gpt-oss as little as it can (it knows no `none`).
 */
function effortOf(model: string): 'none' | 'low' | undefined {
  if (/qwen/i.test(model)) return 'none';
  if (/gpt-oss/i.test(model)) return 'low';
  return undefined;
}

/** Builds the `/chat/completions` request body; keeps known reasoning models from thinking long. */
function payload(c: CloudConverse, messages: ChatMessage[], maxTokens = MAX_TOKENS): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: c.model,
    messages,
    stream: true,
    temperature: 0.2,
    max_tokens: maxTokens,
  };
  const effort = 'reasoning' in CONVERSE_MODELS[c.preset] ? effortOf(c.model) : undefined;
  if (effort) {
    body.reasoning_effort = effort;
    // Groq separates what the model thought from what it says; thinking none, there is nothing to separate
    if (c.preset === 'groq' && effort !== 'none') body.reasoning_format = 'parsed';
  }
  return body;
}

/** Parses an error body returned by an OpenAI-compatible API, redacting the API key if echoed back. */
function apiError(status: number, body: string, key = ''): string {
  let parsed: { error?: unknown; message?: unknown; detail?: unknown } = {};
  try {
    parsed = JSON.parse(body);
  } catch {}
  const err = parsed.error as { message?: unknown } | string | undefined;
  let said = typeof err === 'string' ? err : typeof err?.message === 'string' ? err.message : typeof parsed.message === 'string' ? parsed.message : typeof parsed.detail === 'string' ? parsed.detail : body.slice(0, 200);
  if (key) said = said.replaceAll(key, '[redacted]');
  return `${status}${said ? `: ${said}` : ''}`;
}

/**
 * Streams a `/chat/completions` response, calling `onDelta` for each text token (`delta.content`;
 * reasoning fields are ignored). Also handles a non-streaming JSON response gracefully.
 */
async function streamChat(res: Response, onDelta: (text: string) => void, key = ''): Promise<string> {
  const type = res.headers.get('content-type') ?? '';
  if (type.includes('application/json') || !res.body) {
    const json = (await res.json()) as { error?: { message?: unknown } | string; choices?: { message?: { content?: unknown } }[] };
    if (json.error) throw new Error(apiError(res.status, JSON.stringify(json), key));
    const text = typeof json.choices?.[0]?.message?.content === 'string' ? json.choices[0].message.content : '';
    if (text) onDelta(text);
    return text;
  }
  let full = '';
  let buf = '';
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') return full;
        let chunk: { error?: { message?: unknown } | string; choices?: { delta?: { content?: unknown } }[] };
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
        }
        if (chunk.error) throw new Error(apiError(res.status, data, key));
        const piece = chunk.choices?.[0]?.delta?.content;
        if (typeof piece === 'string' && piece) {
          full += piece;
          onDelta(piece);
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
  return full;
}

/**
 * Tests a fast cloud answerer with a minimal streaming prompt and returns how long it took to its
 * first token (seconds). Throws `CloudError` when unreachable, rejected, or empty.
 */
export async function testConverseCloud(c: CloudConverse, fetcher: typeof fetch = fetch): Promise<{ seconds: number; text: string }> {
  const name = converseServiceName(c);
  const started = performance.now();
  let firstAt: number | undefined;
  let res: Response;
  try {
    res = await fetcher(`${c.baseUrl}/chat/completions`, {
      method: 'POST',
      redirect: 'manual',
      headers: { authorization: `Bearer ${c.key}`, 'content-type': 'application/json' },
      body: JSON.stringify(
        payload(
          c,
          [
            { role: 'system', content: 'Reply with "@none" and nothing else.' },
            { role: 'user', content: 'Ping.' },
          ],
          32,
        ),
      ),
      signal: AbortSignal.timeout(CLOUD_CONVERSE_TIMEOUT_MS),
    });
  } catch (e) {
    const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
    throw new CloudError(name, timeout ? `no answer within ${CLOUD_CONVERSE_TIMEOUT_MS / 1000} s` : messageOf(e).replaceAll(c.key, '[redacted]'));
  }
  if (res.status >= 300 && res.status < 400) throw new CloudError(name, `${res.status}: redirects are not followed`);
  if (!res.ok) throw new CloudError(name, apiError(res.status, await res.text(), c.key));
  let text: string;
  try {
    text = await streamChat(res, () => {
      firstAt ??= performance.now();
    }, c.key);
  } catch (e) {
    throw new CloudError(name, messageOf(e).replaceAll(c.key, '[redacted]'));
  }
  if (!text.trim()) throw new CloudError(name, 'the answer held no text');
  const elapsed = (firstAt ?? performance.now()) - started;
  return { seconds: Math.round(elapsed / 10) / 100, text: text.trim() };
}

/**
 * Streaming OpenAI-compatible answerer for the conversation mode: keeps the conversation history
 * in memory and streams deltas straight from `/chat/completions`.
 */
export class CloudAnswerer implements Talker {
  readonly label: string;
  private messages: ChatMessage[];
  private last: Promise<unknown> = Promise.resolve();
  private active: { by: object; abort: AbortController } | undefined;
  private closed = false;
  read = 0;

  constructor(
    private config: CloudConverse,
    system: string,
    private fetcher: typeof fetch = fetch,
    private budget: RateBudget = budgetOf(config),
  ) {
    this.label = converseServiceName(config);
    this.messages = [{ role: 'system', content: system }];
  }

  ask(by: object, text: () => string | undefined, delta: (text: string) => void = () => {}): Promise<Unanswered | undefined> {
    const run = this.last.then(async (): Promise<Unanswered | undefined> => {
      if (this.closed) return undefined;
      const message = text();
      if (message === undefined) return undefined;
      const abort = new AbortController();
      this.active = { by, abort };
      const timeout = AbortSignal.timeout(CLOUD_CONVERSE_TIMEOUT_MS);
      const signal = AbortSignal.any([abort.signal, timeout]);
      const sent: ChatMessage[] = [...this.messages, { role: 'user', content: message }];
      const at = this.budget.sending(tokensOf(sent, MAX_TOKENS));
      try {
        const res = await this.fetcher(`${this.config.baseUrl}/chat/completions`, {
          method: 'POST',
          redirect: 'manual',
          headers: { authorization: `Bearer ${this.config.key}`, 'content-type': 'application/json' },
          body: JSON.stringify(payload(this.config, sent)),
          signal,
        });
        this.budget.read(res.headers, at);
        if (res.status >= 300 && res.status < 400) return { error: `${this.label}: ${res.status}: redirects are not followed`, status: res.status };
        if (!res.ok) {
          const err = apiError(res.status, await res.text().catch(() => ''), this.config.key);
          if (res.status !== 429) return { error: `${this.label}: ${err}`, status: res.status };
          const said = retryAfter(res.headers);
          this.budget.refused(at, said);
          // how long until the service lets it ask again, where it said so or its counts tell
          const wait = this.wait();
          return { error: `${this.label}: ${err}`, status: res.status, ...(wait > 0 || said !== undefined ? { wait } : {}) };
        }
        const reply = await streamChat(
          res,
          (d) => {
            if (!abort.signal.aborted && !this.closed) delta(d);
          },
          this.config.key,
        );
        if (abort.signal.aborted || this.closed) return undefined;
        if (!reply.trim()) return { error: `${this.label}: empty reply` };
        this.messages.push({ role: 'user', content: message }, { role: 'assistant', content: reply });
        this.read += message.length + reply.length;
        return undefined;
      } catch (e) {
        if (abort.signal.aborted || this.closed) return undefined;
        const timedOut = timeout.aborted;
        return { error: `${this.label}: ${timedOut ? `no answer within ${CLOUD_CONVERSE_TIMEOUT_MS / 1000} s` : messageOf(e).replaceAll(this.config.key, '[redacted]')}` };
      } finally {
        if (this.active?.by === by) this.active = undefined;
      }
    });
    this.last = run;
    return run;
  }

  /** How many more messages it may send now before the service's rate limit, as far as the service told. */
  room(): number {
    return this.budget.room(this.nextTokens());
  }

  /** How long until it may send the next message (ms), as far as the service told: 0 where it may now. */
  wait(): number {
    return this.budget.wait(this.nextTokens());
  }

  private nextTokens() {
    return tokensOf(this.messages, MAX_TOKENS) + NEXT_MESSAGE / 4;
  }

  interrupt(by: object) {
    if (this.active?.by === by) this.active.abort.abort();
  }

  close() {
    this.closed = true;
    this.active?.abort.abort();
    this.active = undefined;
  }
}
