import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assetName, type Pinned } from '../../scripts/model-copy';
import { removeDir } from '../../src/server/testing';

// pinned_models.py with a model of two small files, the real huggingface_hub against a Hugging Face
// of the test's own, and a copy beside it
const REVISION = '0123456789abcdef0123456789abcdef01234567';
const CONTENT: Record<string, string> = { 'config.json': '{"model_type":"small"}', 'int8/encoder.onnx': 'weights '.repeat(50_000) };
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
const MODEL: Pinned = {
  name: 'Small Model',
  repo: 'somebody/small-model',
  revision: REVISION,
  files: Object.entries(CONTENT).map(([path, text]) => ({ path, size: text.length, sha256: sha256(text) })),
  license: 'CC-BY-4.0',
  credits: [],
};
const FILE = MODEL.files[1]!;
const ASSETS = MODEL.files.map((f) => assetName(MODEL, f.path));

type Answer = (path: string, req: Request) => Response | Promise<Response>;
/** Hugging Face as it is; GitHub's release assets, which take a download up where it broke off. */
const delivers: Answer = (path) => new Response(CONTENT[path], { headers: { etag: `"${sha256(CONTENT[path]!)}"`, 'x-repo-commit': REVISION, 'content-length': String(CONTENT[path]!.length) } });
const copies: Answer = (path, req) => {
  const from = Number(/bytes=(\d+)-/.exec(req.headers.get('range') ?? '')?.[1] ?? 0);
  return new Response(CONTENT[path]!.slice(from), { status: from ? 206 : 200 });
};
const gone: Answer = () => new Response('', { status: 404, headers: { 'x-error-code': 'RevisionNotFound' } });

let dir: string;
let servers: { stop(force?: boolean): unknown }[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'obeya-pinned-'));
  servers = [];
  // answers at once, so that a Hugging Face that does not answer costs the test a second
  writeFileSync(join(dir, 'pinned_models.py'), readFileSync(join(import.meta.dirname, 'pinned_models.py'), 'utf8').replace('ANSWER_SECONDS = 10', 'ANSWER_SECONDS = 1'));
  writeFileSync(join(dir, 'pinned_models.json'), JSON.stringify({ copy: 'http://127.0.0.1:9', models: { small: MODEL } }));
});
afterEach(async () => {
  for (const s of servers) s.stop(true);
  await removeDir(dir);
});

/** A server and the paths of the model's files asked of it, with the Range where one was sent. */
function serve(answer: Answer, name: (url: URL) => string | undefined) {
  const asked: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    idleTimeout: 0,
    fetch: (req) => {
      const path = name(new URL(req.url));
      if (!path) return new Response('', { status: 400 });
      const range = req.headers.get('range');
      asked.push(`${req.method} ${path}${range ? ` ${range}` : ''}`);
      return answer(path, req);
    },
  });
  servers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, asked };
}
const huggingFace = (answer: Answer) => serve(answer, (url) => Object.keys(CONTENT).find((p) => url.pathname === `/${MODEL.repo}/resolve/${REVISION}/${p}`));
const obeyasCopy = (answer: Answer) => serve(answer, (url) => MODEL.files.find((f) => url.pathname === `/${assetName(MODEL, f.path)}`)?.path);

const PYTHON = ['uv', 'run', '--quiet', '--no-project', '--python', '3.12', '--with', 'huggingface_hub', 'python'];
async function python(args: string[], hf: string, copy: string) {
  const p = Bun.spawn([...PYTHON, ...args], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, HF_HUB_CACHE: join(dir, 'hub'), HF_ENDPOINT: hf, HF_HUB_OFFLINE: '0', OBEYA_MODEL_COPY: copy, HF_HUB_DISABLE_TELEMETRY: '1' } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out: out.trim(), err, code };
}
const fetchModel = (hf: string, copy: string) => python([join(dir, 'pinned_models.py'), 'small'], hf, copy);
const repo = () => join(dir, 'hub', `models--${MODEL.repo.replace('/', '--')}`);
const inCache = (path: string) => join(repo(), 'snapshots', REVISION, path);
const whole = () => Object.entries(CONTENT).every(([path, text]) => existsSync(inCache(path)) && readFileSync(inCache(path), 'utf8') === text);
const parts = () => (existsSync(join(repo(), 'blobs')) ? readdirSync(join(repo(), 'blobs')).filter((f) => f.endsWith('.incomplete')) : []);

const withUv = test.skipIf(!Bun.which('uv'));

withUv('while Hugging Face delivers, the copy is not asked', async () => {
  const [hf, copy] = [huggingFace(delivers), obeyasCopy(copies)];
  expect(await fetchModel(hf.url, copy.url)).toMatchObject({ code: 0 });
  expect(whole()).toBe(true);
  expect(copy.asked).toEqual([]);
}, 60_000);

withUv('a revision gone from Hugging Face comes from the copy, to the same place, and is not fetched again', async () => {
  const [hf, copy] = [huggingFace(gone), obeyasCopy(copies)];
  const first = await fetchModel(hf.url, copy.url);
  expect(first).toMatchObject({ code: 0 });
  expect(first.err).toContain("Small Model: not from Hugging Face (HTTP 404), so from Obeya's copy");
  expect(whole()).toBe(true);
  expect(parts()).toEqual([]);
  // asked once: what else is missing comes from the copy as well
  expect(hf.asked).toEqual(['HEAD config.json']);
  expect(copy.asked).toEqual(['GET config.json', 'GET int8/encoder.onnx']);
  // there for the next start, and for whatever looks through Hugging Face's own library (kokoro.py)
  expect(await fetchModel(hf.url, copy.url)).toMatchObject({ code: 0 });
  const look = `from huggingface_hub import hf_hub_download; print(open(hf_hub_download(${JSON.stringify(MODEL.repo)}, "config.json", revision="${REVISION}", local_files_only=True)).read())`;
  expect((await python(['-c', look], hf.url, copy.url)).out).toBe(CONTENT['config.json']!);
  expect([hf.asked.length, copy.asked.length]).toEqual([1, 2]);
}, 60_000);

withUv('a Hugging Face that does not answer is given up on after ANSWER_SECONDS, not after the minutes its library tries for', async () => {
  const [hf, copy] = [huggingFace(() => new Promise<Response>(() => {})), obeyasCopy(copies)];
  expect(await fetchModel(hf.url, copy.url)).toMatchObject({ code: 0 });
  expect(whole()).toBe(true);
  expect(hf.asked).toEqual(['HEAD config.json']);
}, 60_000);

withUv('a download from the copy that breaks off goes on where it was', async () => {
  const half = FILE.size / 2;
  let broke = false;
  const copy = obeyasCopy((path, req) => {
    if (path !== FILE.path || broke) return copies(path, req);
    broke = true;
    return new Response(CONTENT[path]!.slice(0, half));
  });
  expect(await fetchModel('http://127.0.0.1:9', copy.url)).toMatchObject({ code: 0 });
  expect(whole()).toBe(true);
  expect(copy.asked).toEqual(['GET config.json', `GET ${FILE.path}`, `GET ${FILE.path} bytes=${half}-`]);
}, 60_000);

withUv('a file of the copy with the wrong content is never put in place, and the next try starts it afresh', async () => {
  const wrong = obeyasCopy((path, req) => (path === FILE.path ? new Response('x'.repeat(FILE.size)) : copies(path, req)));
  const refused = await fetchModel('http://127.0.0.1:9', wrong.url);
  expect(refused.code).toBe(1);
  expect(refused.err.trim().split('\n').at(-1)).toContain("nor from Obeya's copy on GitHub (encoder.onnx is not the file it should be)");
  expect(existsSync(inCache(FILE.path))).toBe(false);
  expect(parts()).toEqual([]);
  const copy = obeyasCopy(copies);
  expect(await fetchModel('http://127.0.0.1:9', copy.url)).toMatchObject({ code: 0 });
  expect(copy.asked).toEqual([`GET ${FILE.path}`]);
  expect(whole()).toBe(true);
}, 60_000);

withUv('with both sources gone, the last line says so and why', async () => {
  const [hf, copy] = [huggingFace(gone), obeyasCopy(() => new Response('', { status: 404 }))];
  const { code, err } = await fetchModel(hf.url, copy.url);
  expect(code).toBe(1);
  expect(err.trim().split('\n').at(-1)).toBe("Small Model could not be downloaded, neither from Hugging Face (HTTP 404) nor from Obeya's copy on GitHub (HTTP 404)");
  expect(existsSync(inCache('config.json'))).toBe(false);
}, 60_000);

test('every pinned file has its own name in the copy, one GitHub keeps as it is', async () => {
  const { MODELS } = await import('../../scripts/model-copy');
  const names = MODELS.flatMap((m) => m.files.map((f) => assetName(m, f.path)));
  expect(new Set([...names, ...ASSETS]).size).toBe(names.length + ASSETS.length);
  for (const name of names) expect(name).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
  for (const m of MODELS) expect(m.revision).toMatch(/^[0-9a-f]{40}$/);
});
