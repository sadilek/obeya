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

/** Builds the `/chat/completions` request body; disables deep thinking on known reasoning models. */
function payload(c: CloudConverse, messages: ChatMessage[], maxTokens = 256): Record<string, unknown> {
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
      try {
        const res = await this.fetcher(`${this.config.baseUrl}/chat/completions`, {
          method: 'POST',
          redirect: 'manual',
          headers: { authorization: `Bearer ${this.config.key}`, 'content-type': 'application/json' },
          body: JSON.stringify(payload(this.config, sent)),
          signal,
        });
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

  interrupt(by: object) {
    if (this.active?.by === by) this.active.abort.abort();
  }

  close() {
    this.closed = true;
    this.active?.abort.abort();
    this.active = undefined;
  }
}
