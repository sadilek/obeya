import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileForge, type ForgeFile } from './file-forge';

test('the forge in a file lists its open issues and pull requests, the newest first, and fails while it is down', async () => {
  const path = join(mkdtempSync(join(tmpdir(), 'obeya-')), 'forge.json');
  const write = (f: Partial<ForgeFile>) => writeFileSync(path, JSON.stringify({ repo: '/r', viewer: 'owner', prs: [], ...f }));
  const issue = { url: 'https://github.com/acme/shop/issues/7', number: 7, title: 'Flickers', author: 'octocat', at: '2026-11-02T09:00:00Z', body: 'After waking' };
  write({ issues: [issue, { ...issue, url: 'https://github.com/acme/shop/issues/8', number: 8, at: '2026-11-03T09:00:00Z' }, { ...issue, url: 'https://github.com/acme/shop/issues/6', number: 6, state: 'CLOSED' }], prs: [{ url: 'https://github.com/acme/shop/pull/5', number: 5, title: 'Bump', author: 'dependabot[bot]', head: 'a', draft: true }] });
  const forge = fileForge(path);
  const issues = await forge.entries!('/r', 'issue');
  expect(issues.viewer).toBe('owner');
  expect(issues.entries.map((e) => e.number)).toEqual([8, 7]);
  expect((await forge.entries!('/r', 'pr')).entries).toMatchObject([{ number: 5, bot: true, draft: true }]);
  expect(await forge.entry!('/r', 'issue', issue.url)).toMatchObject({ body: 'After waking', open: true });
  write({ down: 'out of reach' });
  expect(forge.entries!('/r', 'issue')).rejects.toThrow('out of reach');
});
