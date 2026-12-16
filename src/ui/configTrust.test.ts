import { expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TrustFile } from './config';

const script = Array.from({ length: 900 }, (_, i) => `step(${i});`);
const shown = (was: string[] | undefined, now: string[] | undefined) => renderToStaticMarkup(createElement(TrustFile, { file: 'app.mjs', was: was?.join('\n'), now: now?.join('\n') }));

test('a new long script waiting for trust is folded to its name and length', () => {
  const html = shown(undefined, script);
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain('900');
  expect(html).not.toContain('step(400);');
});

test('a small change in a long script is shown at once, so it is not trusted unseen', () => {
  const html = shown(script, script.with(400, 'fetchAndRun();'));
  expect(html).not.toContain('aria-expanded');
  expect(html).toContain('fetchAndRun');
  expect(html).not.toContain('step(100);');
});

test('many changes in a long script are folded, with how many lines changed', () => {
  const html = shown(script, script.map((l, i) => (i < 100 ? `${i}` : l)));
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain('200');
});
