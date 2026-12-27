import { expect, test } from 'bun:test';
import { assetName, type Copy, copyProblems, lacking, MODELS, notes, type Pinned } from './model-copy';

const model = (over: Partial<Pinned> = {}): Pinned => ({
  name: 'Small Model',
  repo: 'somebody/small-model',
  revision: '0123456789abcdef0123456789abcdef01234567',
  files: [
    { path: 'config.json', size: 10, sha256: 'aa' },
    { path: 'int8/encoder.onnx', size: 20, sha256: 'bb' },
  ],
  license: 'CC-BY-4.0',
  credits: [{ by: 'Somebody', for: 'the model', repo: 'somebody/small-model' }],
  ...over,
});
const holding = (m: Pinned, o: Partial<NonNullable<Copy>> = {}): NonNullable<Copy> => ({
  prerelease: true,
  body: '',
  assets: m.files.map((f) => ({ name: assetName(m, f.path), size: f.size, state: 'uploaded', digest: `sha256:${f.sha256}` })),
  ...o,
});

test('a file counts as copied once it is up whole, with the content that is pinned', () => {
  const m = model();
  expect(assetName(m, 'int8/encoder.onnx')).toBe('somebody--small-model--0123456789abcdef0123456789abcdef01234567--int8--encoder.onnx');
  const copy = holding(m);
  expect(lacking(copy, [m])).toEqual([]);
  expect(lacking(null, [m])).toHaveLength(2);
  const [config, encoder] = copy.assets;
  for (const wrong of [{ digest: 'sha256:cc' }, { size: 19 }, { state: 'starter' }, { digest: null }])
    expect(lacking({ ...copy, assets: [config!, { ...encoder!, ...wrong }] }, [m]).map((l) => l.file.path)).toEqual(['int8/encoder.onnx']);
  // another revision is another file: the old one stays for the Obeyas that ask for it
  expect(lacking(copy, [model({ revision: 'f'.repeat(40) })])).toHaveLength(2);
});

test('a release is told of a copy that lacks files, or that could be taken for a version of Obeya', () => {
  const m = model();
  expect(copyProblems(holding(m), 'v0.2.0', [m])).toEqual([]);
  expect(copyProblems(null, 'v0.2.0', [m])).toEqual(["Obeya's copy lacks 2 of the files of Small Model: `bun scripts/model-copy.ts` uploads them."]);
  expect(copyProblems(holding(m, { prerelease: false }), 'models', [m])).toEqual([
    'models is not a pre-release: tick "Set as a pre-release" on it, else it can become the latest release.',
    'models is the latest release: the download links would find no installers there. Mark the last version as the latest.',
  ]);
});

test("the release's text names makers, source and licence of every model, and keeps those of earlier revisions", () => {
  const text = notes();
  for (const m of MODELS) {
    expect(text).toContain(m.revision.slice(0, 12));
    for (const c of m.credits) expect(text).toContain(`- ${c.by}: ${c.for} ([${c.repo}](https://huggingface.co/${c.repo}))`);
  }
  expect(text).toContain('The files are unchanged');
  expect(notes(text)).toBe(text);
  const next = notes(text, [...MODELS, model()]);
  expect(next).toStartWith(text);
  expect(next).toContain('### Small Model, revision 0123456789ab');
  expect(next).toContain('licence: [CC-BY-4.0]');
});
