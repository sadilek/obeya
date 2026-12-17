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

/** A failure with its HTTP status, so that `FallbackAnswerer` knows how long to leave the service alone. */
type CloudFailure = Unanswered & { status?: number };

const WINDOW_MS = { minute: 60_000, hour: 3_600_000, day: 86_400_000 } as const;
type Window = keyof typeof WINDOW_MS;
type Measure = 'requests' | 'tokens';

/** What a service said of one of its limits, at `at`: how many it allows in the window, how many are left, when it fills up again. */
interface Reading {
  measure: Measure;
  ms: number;
  limit?: number;
  remaining?: number;
  at: number;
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

/**
 * What a cloud service still lets the conversation mode send, as its rate-limit headers last said,
 * less what went out since: Cerebras names each window (`x-ratelimit-remaining-requests-minute`,
 * `-hour`, `-day`, the same for tokens); Groq counts requests per day and tokens per minute without
 * naming the window, and says when each fills up again (`x-ratelimit-reset-requests`). Requests
 * count where they were broken off, too.
 */
export class RateBudget {
  private readings = new Map<string, Reading>();
  private sent: { at: number; tokens: number }[] = [];

  constructor(private now: () => number = Date.now) {}

  /** A request of about `tokens` tokens goes out. */
  sending(tokens: number) {
    const now = this.now();
    this.sent = [...this.sent.filter((s) => now - s.at < WINDOW_MS.day), { at: now, tokens }];
  }

  /** The headers of an answer, a refusal included. */
  read(headers: Headers) {
    const at = this.now();
    const reading = (measure: Measure, window: Window) => {
      const key = `${measure}-${window}`;
      const r = this.readings.get(key);
      if (r?.at === at) return r;
      const fresh: Reading = { measure, ms: WINDOW_MS[window], at };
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

  /** How many requests of about `tokens` tokens may go out now before a limit; `Infinity` where the service told none. */
  room(tokens: number): number {
    const now = this.now();
    let room = Infinity;
    for (const r of this.readings.values()) {
      const cost = (s: { tokens: number }) => (r.measure === 'requests' ? 1 : s.tokens);
      const used = (since: number) => this.sent.filter((s) => s.at > since).reduce((n, s) => n + cost(s), 0);
      let left = Infinity;
      // what was left then, less what went out since, until the window has passed
      if (r.remaining !== undefined && now < (r.resetAt ?? r.at + r.ms)) left = r.remaining - used(r.at);
      if (r.limit !== undefined) left = Math.min(left, r.limit - used(now - r.ms));
      room = Math.min(room, r.measure === 'requests' ? left : left / Math.max(1, tokens));
    }
    return Math.max(0, Math.floor(room));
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

/** About how many tokens a request with `messages` takes (Cerebras holds back the most it may write, too). */
const tokensOf = (messages: ChatMessage[], maxTokens: number) => Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4) + maxTokens;
const MAX_TOKENS = 256;
/** What the next message adds, about: the owner's words and what came with them. */
const NEXT_MESSAGE = 1500;

/** Builds the `/chat/completions` request body; disables deep thinking on known reasoning models. */
function payload(c: CloudConverse, messages: ChatMessage[], maxTokens = MAX_TOKENS): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: c.model,
    messages,
    stream: true,
    temperature: 0.2,
    max_tokens: maxTokens,
  };
  const preset = CONVERSE_MODELS[c.preset];
  if ('reasoningEffort' in preset && /gpt-oss|qwen/i.test(c.model)) {
    body.reasoning_effort = preset.reasoningEffort;
    if (c.preset === 'groq') body.reasoning_format = 'parsed';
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

  ask(by: object, text: () => string | undefined, delta: (text: string) => void = () => {}): Promise<CloudFailure | undefined> {
    const run = this.last.then(async (): Promise<CloudFailure | undefined> => {
      if (this.closed) return undefined;
      const message = text();
      if (message === undefined) return undefined;
      const abort = new AbortController();
      this.active = { by, abort };
      const timeout = AbortSignal.timeout(CLOUD_CONVERSE_TIMEOUT_MS);
      const signal = AbortSignal.any([abort.signal, timeout]);
      const sent: ChatMessage[] = [...this.messages, { role: 'user', content: message }];
      this.budget.sending(tokensOf(sent, MAX_TOKENS));
      try {
        const res = await this.fetcher(`${this.config.baseUrl}/chat/completions`, {
          method: 'POST',
          redirect: 'manual',
          headers: { authorization: `Bearer ${this.config.key}`, 'content-type': 'application/json' },
          body: JSON.stringify(payload(this.config, sent)),
          signal,
        });
        this.budget.read(res.headers);
        if (res.status >= 300 && res.status < 400) return { error: `${this.label}: ${res.status}: redirects are not followed`, status: res.status };
        if (!res.ok) {
          const err = apiError(res.status, await res.text().catch(() => ''), this.config.key);
          return { error: `${this.label}: ${err}`, status: res.status };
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
    return this.budget.room(tokensOf(this.messages, MAX_TOKENS) + NEXT_MESSAGE / 4);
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
