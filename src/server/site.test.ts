import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { DemoSite } from '../core/config';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MESSAGES } from '../core/messages';
import type { Board } from './board';
import { CanvasRuntime } from './canvas';
import { Store } from './db';
import { readShared } from '../adapters';
import { commandsOf } from './trust';
import { Sharing } from './share';
import { MANIFEST, type PageDemo, repoMark, type SharePage, type ShareTarget, siteKey, siteMissing, siteName, siteTarget, withoutHostMarkup } from './site';
import { NOT_FOUND, pagesHash } from './site-pages';
import { parseEnv } from './site-hosts';
import { PAGES_HASH } from '../core/page-changes';
import { deployScript, FakeRuntime, fakeSiteHost, gitRepo, noForge, removeDir, testBoard, videoDemo } from './testing';

let dir: string;
let home: string;
let repo: string;
let demo: string;
let target: ShareTarget;

// the deploy line's stand-in, a script in the repository: records the deploy with the env file's
// TOKEN and fails while the file `fail` exists, or as a tool run from a bunx copy that lost a module
// would while `bunx-7-tool@4/node_modules` does. While `lag` exists the host keeps serving the
// deployment before; each line of `race` is another machine's snapshot, deployed right after this
// one (one per deploy)
const DEPLOY = deployScript({
  before: `
if (more.length) writeFileSync(out + '/args', JSON.stringify(more));
appendFileSync(out + '/deploys', readdirSync(site).sort().join(' ') + ' token=' + (process.env.TOKEN ?? '') + '\\n');
console.log('Uploaded ' + readdirSync(site).length + ' entries');
if (existsSync(out + '/fail')) { console.error('upload refused: token expired'); process.exit(3); }
if (existsSync(out + '/bunx-7-tool@4/node_modules')) {
  console.error("Error: Cannot find module 'dep/shim'\\nRequire stack:\\n- " + out + '/bunx-7-tool@4/node_modules/tool/cli.js');
  process.exit(1);
}
if (existsSync(out + '/lag')) process.exit(0);`,
  after: `
if (existsSync(out + '/race')) {
  const [other, ...rest] = readFileSync(out + '/race', 'utf8').trim().split('\\n');
  if (rest.length) writeFileSync(out + '/race', rest.join('\\n'));
  else rmSync(out + '/race');
  rmSync(out + '/deployed', { recursive: true, force: true });
  cpSync(other, out + '/deployed', { recursive: true });
}`,
});

const { url: URL_, host, deployed } = fakeSiteHost(() => dir);

const SITE = (extra: Partial<DemoSite> = {}): DemoSite => ({
  title: 'Team demos',
  url: URL_,
  deploy: 'deploy.ts {dir} __OUT__',
  env: 'sites/demos/deploy.env',
  ...extra,
});

// the overview in the language the repository names for its demos (`demo.language`)
// the one who shares: git's name on that machine
const make = (site: DemoSite, at = home, machine = 'a', language: 'de' | 'en' = 'de', by = 'Ada Lovelace') =>
  siteTarget({ ...site, deploy: site.deploy.replace('__OUT__', dir) }, repo, at, MESSAGES.en.share, { machine, checkWaits: [0, 10, 10], language, by });
const siteDir = (at = home) => join(at, 'sites', siteKey(URL_), 'site');
const deploys = () => readFileSync(join(dir, 'deploys'), 'utf8').trim().split('\n');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'obeya-site-'));
  home = join(dir, 'home');
  repo = join(dir, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'deploy.ts'), DEPLOY);
  mkdirSync(join(home, 'sites/demos'), { recursive: true });
  writeFileSync(join(home, 'sites/demos/deploy.env'), '# for the host\nexport TOKEN="secret-1"\nOTHER=x\n');
  demo = videoDemo(join(dir, 'demo'));
  writeFileSync(join(demo, 'poster.jpg'), 'poster');
  writeFileSync(join(demo, 'report.html'), 'not for colleagues');
  target = make(SITE());
});
afterEach(() => removeDir(dir));

/** A page of one demo version (its fields among `extra`), and the later ones (`more`). */
const page = (slug: string, { title, text, kind, chapters, dir, more = [], ...extra }: Partial<Omit<SharePage, 'demos'> & PageDemo> & { more?: PageDemo[] } = {}): SharePage => ({
  slug,
  demos: [
    {
      title: title ?? `Titel ${slug}`,
      text: text ?? 'Erster Satz <b>roh</b>. Zweiter Satz.',
      kind: kind ?? 'video',
      chapters: chapters ?? [
        [0, 'Vorher'],
        [12.5, 'Nachher'],
      ],
      dir: dir ?? demo,
    },
    ...more,
  ],
  pr: null,
  language: 'de',
  shared: [],
  ...extra,
});
const meta = (slug: string) => JSON.parse(readFileSync(join(siteDir(), slug, 'meta.json'), 'utf8')) as { at: string; first: string; kind?: string; language?: string; tags?: Record<string, string[]> };
/** The artifact's HTML, which its page on the site writes into a sandboxed document. */
const html_ = (copy: string) => JSON.parse(/document\.write\((".*")\);else/.exec(copy)![1]!) as string;
const overview = () => readFileSync(join(siteDir(), 'index.html'), 'utf8');
const CREDIT_DE = '<footer class="credit">Aufgenommen mit <a href="https://obeya.si">Obeya</a></footer>\n';
const CREDIT_EN = '<footer class="credit">Recorded with <a href="https://obeya.si">Obeya</a></footer>\n';

/** An element of a parsed XML document: its name, attributes, child elements and text. */
interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

/** Parses an XML document and throws where it is not well-formed: tags that do not match, a raw `<` or `&`, an unknown entity. */
function parseXml(source: string): XmlNode {
  const entity = (s: string) =>
    s.replace(/&(#x[0-9a-f]+|#\d+|\w+);|&/gi, (_, e: string | undefined) => {
      if (!e) throw new Error(`a raw & in ${JSON.stringify(s)}`);
      if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1)));
      const known: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
      if (!(e in known)) throw new Error(`an unknown entity &${e};`);
      return known[e]!;
    });
  const doc = source.replace(/^<\?xml [^?]*\?>\s*/, '');
  const root: XmlNode = { name: '', attrs: {}, children: [], text: '' };
  const stack = [root];
  for (const part of doc.split(/(<[^<>]*>)/)) {
    const top = stack.at(-1)!;
    if (!part.startsWith('<')) {
      if (part.includes('<') || part.includes('>')) throw new Error(`a raw < or > in ${JSON.stringify(part)}`);
      top.text += entity(part);
      continue;
    }
    const close = part.match(/^<\/([\w:]+)>$/);
    if (close) {
      if (close[1] !== top.name) throw new Error(`</${close[1]}> closes <${top.name}>`);
      stack.pop();
      continue;
    }
    const open = part.match(/^<([\w:]+)((?:\s+[\w:]+="[^"]*")*)\s*(\/?)>$/);
    if (!open) throw new Error(`not a tag: ${part}`);
    const attrs = Object.fromEntries([...open[2]!.matchAll(/([\w:]+)="([^"]*)"/g)].map((a) => [a[1]!, entity(a[2]!)]));
    const node: XmlNode = { name: open[1]!, attrs, children: [], text: '' };
    top.children.push(node);
    if (!open[3]) stack.push(node);
  }
  if (stack.length !== 1 || root.children.length !== 1 || root.text.trim()) throw new Error('not one root element');
  return root.children[0]!;
}
const child = (n: XmlNode, name: string) => n.children.find((c) => c.name === name);
const manifest = (at = siteDir()) => JSON.parse(readFileSync(join(at, MANIFEST), 'utf8')) as { deploy: string; pages: Record<string, { rev: number; machine: string; at: string; files?: Record<string, unknown>; withdrawn?: true }> };
/** A file of a page as an earlier Obeya wrote it: here, on the site, and in both manifests. */
const earlier = (path: string, text: string) => {
  const [slug, file] = path.split(/\/(.*)/) as [string, string];
  for (const at of [siteDir(), deployed()]) {
    writeFileSync(join(at, path), text);
    const m = JSON.parse(readFileSync(join(at, MANIFEST), 'utf8'));
    m.pages[slug].files[file] = { size: Buffer.byteLength(text), hash: new Bun.CryptoHasher('sha256').update(text).digest('hex') };
    writeFileSync(join(at, MANIFEST), JSON.stringify(m));
  }
};

describe('a site Obeya keeps', () => {
  test('publishes a page with the video, lists it in the overview, and deploys the whole site with the env file', async () => {
    const r = await target.publish(page('csv-export-abc123', { pr: 'https://github.com/o/r/pull/7' }));
    expect(r).toEqual({ url: `${URL_}csv-export-abc123/`, said: 'Uploaded 8 entries', gone: [] });
    expect(readdirSync(join(siteDir(), 'csv-export-abc123')).sort()).toEqual(['captions.vtt', 'demo.mp4', 'index.html', 'meta.json', 'poster.jpg']);
    const html = readFileSync(join(siteDir(), 'csv-export-abc123/index.html'), 'utf8');
    expect(html).toContain('<h1>Titel csv-export-abc123</h1>');
    expect(html).toContain('Erster Satz &lt;b&gt;roh&lt;/b&gt;.');
    expect(html).toContain('data-at="12.5"');
    expect(html).toContain('<title>Titel csv-export-abc123 · Team demos</title>');
    expect(html).toContain('href="../">Alle Demos');
    expect(html).toMatch(/Geteilt von Ada Lovelace am \d+\. \S+ \d{4}/);
    // a host without byte ranges: the page loads the video whole to seek in it
    expect(html).toContain("Range: 'bytes=0-'");
    expect(html).toContain('href="https://github.com/o/r/pull/7"');
    // every page ends in a line saying what made it, linking Obeya's site
    expect(html).toContain(`${CREDIT_DE}</main>`);
    expect(deploys()).toEqual(['404.html _headers csv-export-abc123 feed.xml index.html obeya-site.json robots.txt sitemap.xml token=secret-1']);
    expect(readFileSync(join(deployed(), 'csv-export-abc123/demo.mp4'), 'utf8')).toBe('video');

    expect('url' in (await target.publish(page('zweite-def456', { shared: ['csv-export-abc123'] })))).toBe(true);
    // the most recently shared first
    expect(overview().indexOf('Titel zweite-def456')).toBeLessThan(overview().indexOf('Titel csv-export-abc123'));
    expect(overview()).toContain('<h1>Team demos</h1>');
    expect(overview()).toContain(`${CREDIT_DE}</main>`);
    expect(readFileSync(join(deployed(), 'index.html'), 'utf8')).toBe(overview());
  });

  test('a deploy line keeps a quoted value inside a word together, without its quotes, as a shell does', async () => {
    target = make(SITE({ deploy: `deploy.ts {dir} __OUT__ --message="Demo of the week" --tag='a b'` }));
    expect('url' in (await target.publish(page('csv-export-abc123')))).toBe(true);
    expect(JSON.parse(readFileSync(join(dir, 'args'), 'utf8'))).toEqual(['--message=Demo of the week', '--tag=a b']);
  });

  test("writes each page in its demo's language and the overview in the repository's", async () => {
    target = make(SITE(), home, 'a', 'en');
    await target.publish(page('english-abc123', { language: 'en', title: 'An English one' }));
    await target.publish(page('deutsch-def456', { shared: ['english-abc123'] }));
    const en = readFileSync(join(siteDir(), 'english-abc123/index.html'), 'utf8');
    expect(en).toContain('<html lang="en">');
    expect(en).toContain('href="../">All demos');
    expect(en).toMatch(/Shared by Ada Lovelace on [A-Z][a-z]+ \d+, \d{4}/);
    expect(meta('english-abc123').language).toBe('en');
    const de = readFileSync(join(siteDir(), 'deutsch-def456/index.html'), 'utf8');
    expect(de).toContain('href="../">Alle Demos');
    expect(en).toContain(`${CREDIT_EN}</main>`);
    expect(de).toContain(`${CREDIT_DE}</main>`);
    expect(overview()).toContain('<html lang="en">');
    expect(overview()).toContain('Videos and analyses of changes, the newest first. · <a href="feed.xml">Subscribe to the feed</a>');
    expect(overview()).toContain(`${CREDIT_EN}</main>`);
  });

  test('writes an Atom feed beside the overview: each page with its title, text, address and date, the newest first', async () => {
    const empty = make(SITE());
    await empty.publish(page('a-111111', { title: 'Fish & <Chips> "quoted"', text: 'First <b>bold</b> & more.\u0007\n\nSecond paragraph.' }));
    await empty.publish(page('b-222222', { language: 'en', shared: ['a-111111'] }));
    expect(overview()).toContain('<link rel="alternate" type="application/atom+xml" title="Team demos" href="feed.xml">');
    const text = readFileSync(join(siteDir(), 'feed.xml'), 'utf8');
    expect(readFileSync(join(deployed(), 'feed.xml'), 'utf8')).toBe(text);
    const feed = parseXml(text);
    expect(feed.name).toBe('feed');
    expect(feed.attrs).toEqual({ xmlns: 'http://www.w3.org/2005/Atom', 'xml:lang': 'de' });
    expect(child(feed, 'title')?.text).toBe('Team demos');
    expect(child(feed, 'id')?.text).toBe(URL_);
    expect(feed.children.filter((c) => c.name === 'link').map((l) => l.attrs)).toEqual([
      { rel: 'self', type: 'application/atom+xml', href: `${URL_}feed.xml` },
      { rel: 'alternate', type: 'text/html', href: URL_ },
    ]);
    expect(child(feed, 'author')?.children.map((c) => c.text)).toEqual(['Team demos']);
    const entries = feed.children.filter((c) => c.name === 'entry');
    // the newest first, dated as the overview dates them; the feed as new as its newest
    expect(entries.map((e) => child(e, 'id')?.text)).toEqual([`${URL_}b-222222/`, `${URL_}a-111111/`]);
    expect(entries.map((e) => child(e, 'link')?.attrs.href)).toEqual([`${URL_}b-222222/`, `${URL_}a-111111/`]);
    expect(entries.map((e) => child(e, 'updated')?.text)).toEqual([meta('b-222222').at, meta('a-111111').at]);
    expect(child(feed, 'updated')?.text).toBe(meta('b-222222').at);
    for (const e of [feed, ...entries]) expect(new Date(child(e, 'updated')!.text).toISOString()).toBe(child(e, 'updated')!.text);
    expect(entries.map((e) => e.attrs['xml:lang'])).toEqual(['en', 'de']);
    // the title and text come out as they went in, without what XML does not allow
    const [, a] = entries as [XmlNode, XmlNode];
    expect(child(a, 'title')?.text).toBe('Fish & <Chips> "quoted"');
    expect(child(a, 'summary')?.text).toBe('First <b>bold</b> & more.');
    expect(child(a, 'content')?.attrs.type).toBe('html');
    expect(child(a, 'content')?.text).toBe('<p>First &lt;b&gt;bold&lt;/b&gt; &amp; more.</p>\n<p>Second paragraph.</p>');
    expect(text).not.toContain('\u0007');
    // withdrawn, a page leaves the feed too
    await empty.withdraw('a-111111', ['b-222222']);
    expect(parseXml(readFileSync(join(siteDir(), 'feed.xml'), 'utf8')).children.filter((c) => c.name === 'entry')).toHaveLength(1);
  });

  test('writes a sitemap of the overview and every page, and a robots.txt naming it where the site is its host\'s root', async () => {
    await target.publish(page('a-111111'));
    await target.publish(page('b-222222', { shared: ['a-111111'] }));
    const text = readFileSync(join(deployed(), 'sitemap.xml'), 'utf8');
    const map = parseXml(text);
    expect(map.name).toBe('urlset');
    expect(map.attrs).toEqual({ xmlns: 'http://www.sitemaps.org/schemas/sitemap/0.9' });
    // the overview dated by its newest page, each page by its newest version
    expect(map.children.map((u) => [child(u, 'loc')?.text, child(u, 'lastmod')?.text])).toEqual([
      [URL_, meta('b-222222').at],
      [`${URL_}b-222222/`, meta('b-222222').at],
      [`${URL_}a-111111/`, meta('a-111111').at],
    ]);
    expect(readFileSync(join(deployed(), 'robots.txt'), 'utf8')).toBe(`User-agent: *\nAllow: /\n\nSitemap: ${URL_}sitemap.xml\n`);
    await target.withdraw('a-111111', ['b-222222']);
    expect(parseXml(readFileSync(join(deployed(), 'sitemap.xml'), 'utf8')).children.map((u) => child(u, 'loc')?.text)).toEqual([URL_, `${URL_}b-222222/`]);
  });

  test('a site under a path of its host has a sitemap of its own addresses, but no robots.txt, which crawlers read only at the root', async () => {
    const under = `${URL_}demos/`;
    const sub = make(SITE({ url: under }));
    await sub.publish(page('a-111111'));
    const at = join(home, 'sites', siteKey(under), 'site');
    expect(parseXml(readFileSync(join(at, 'sitemap.xml'), 'utf8')).children.map((u) => child(u, 'loc')?.text)).toEqual([under, `${under}a-111111/`]);
    expect(existsSync(join(at, 'robots.txt'))).toBe(false);
  });

  test('the overview and each page name their address for search engines, which every variant with a query is', async () => {
    await target.publish(page('a-111111'));
    const canonical = (html: string) => html.match(/<link rel="canonical" href="([^"]*)">/g);
    // the overview at the site's root, whatever filter its query names
    const overview = await (await fetch(`${URL_}?Area=Billing&q=pdf`)).text();
    expect(canonical(overview)).toEqual([`<link rel="canonical" href="${URL_}">`]);
    // a page at its own address, shown alone too
    expect(canonical(await (await fetch(`${URL_}a-111111/?alone`)).text())).toEqual([`<link rel="canonical" href="${URL_}a-111111/">`]);
    // the answer to an address the site lacks names none: it is served at any address, and never indexed
    expect(canonical(readFileSync(join(siteDir(), NOT_FOUND), 'utf8'))).toBeNull();
    // under a path of its host, the site's own addresses
    const under = `${URL_}demos/`;
    await make(SITE({ url: under })).publish(page('b-222222'));
    const at = join(home, 'sites', siteKey(under), 'site');
    expect(canonical(readFileSync(join(at, 'index.html'), 'utf8'))).toEqual([`<link rel="canonical" href="${under}">`]);
    expect(canonical(readFileSync(join(at, 'b-222222', 'index.html'), 'utf8'))).toEqual([`<link rel="canonical" href="${under}b-222222/">`]);
  });

  test('an address the site lacks answers 404 with a page in the site’s language linking the overview, a withdrawn page’s too', async () => {
    target = make(SITE(), home, 'a', 'en');
    await target.publish(page('a-111111'));
    await target.publish(page('b-222222', { shared: ['a-111111'] }));
    const missing = await fetch(`${URL_}no-such-page-xyz/`);
    expect(missing.status).toBe(404);
    const html = await missing.text();
    expect(html).toBe(readFileSync(join(siteDir(), NOT_FOUND), 'utf8'));
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<title>This page does not exist · Team demos</title>');
    expect(html).toContain('<h1>This page does not exist</h1>');
    expect(html).toContain('There is no demo at this address, or it has been withdrawn.');
    // served at any address, it links the overview by its full address
    expect(html).toContain(`<a href="${URL_}">All demos</a>`);
    expect(html).toContain(`${CREDIT_EN}</main>`);
    // the manifest is still read: the next share pulls nothing and keeps both pages
    await target.withdraw('a-111111', ['b-222222']);
    expect((await fetch(`${URL_}a-111111/`)).status).toBe(404);
    expect((await fetch(`${URL_}b-222222/`)).status).toBe(200);
    // in German on a site whose demos are in German, under a path of its host linking its own root
    const under = `${URL_}demos/`;
    await make(SITE({ url: under })).publish(page('c-333333'));
    const de = readFileSync(join(home, 'sites', siteKey(under), 'site', NOT_FOUND), 'utf8');
    expect(de).toContain('<h1>Diese Seite gibt es nicht</h1>');
    expect(de).toContain('Unter dieser Adresse liegt keine Demo, oder sie wurde zurückgezogen.');
    expect(de).toContain(`<a href="${under}">Alle Demos</a>`);
  });

  test('tags: chips under the title linking the filtered overview, a row of chips per dimension there, and categories in the feed', async () => {
    const tagged = make(SITE({ tags: { Area: ['Billing', 'Reports', 'Settings'], 'Who & why': ['Admins', 'Customers'] } }));
    await tagged.publish(page('a-111111', { tags: { Area: ['Billing', 'Reports'], 'Who & why': [] } }));
    await tagged.publish(page('b-222222', { tags: { Area: ['Billing'], 'Who & why': ['Customers'] }, shared: ['a-111111'] }));
    await tagged.publish(page('c-333333', { shared: ['a-111111', 'b-222222'] }));
    const a = readFileSync(join(siteDir(), 'a-111111', 'index.html'), 'utf8');
    expect(a).toContain('<div class="tags"><a class="tag" href="../?Area=Billing"><span>Area</span> Billing</a><a class="tag" href="../?Area=Reports"><span>Area</span> Reports</a></div>');
    expect(readFileSync(join(siteDir(), 'b-222222', 'index.html'), 'utf8')).toContain('href="../?Who+%26+why=Customers"><span>Who &amp; why</span> Customers</a>');
    expect(readFileSync(join(siteDir(), 'c-333333', 'index.html'), 'utf8')).not.toContain('class="tags"');
    expect(meta('a-111111')).toMatchObject({ tags: { Area: ['Billing', 'Reports'], 'Who & why': [] } });
    expect(meta('c-333333')).not.toHaveProperty('tags');
    // the overview offers the values some page has, in the vocabulary's order; each page carries its tags and what the search reads
    const o = overview();
    expect(o).toContain('<div class="dim" role="group" aria-label="Area"><span>Area</span><button class="chip" data-d="Area" data-v="Billing" aria-pressed="false">Billing</button><button class="chip" data-d="Area" data-v="Reports" aria-pressed="false">Reports</button></div>');
    expect(o).toContain('data-v="Customers"');
    expect(o).not.toContain('data-v="Settings"');
    expect(o).not.toContain('data-v="Admins"');
    expect(o).toContain(`data-tags="{&quot;Area&quot;:[&quot;Billing&quot;],&quot;Who &amp; why&quot;:[&quot;Customers&quot;]}" data-search="titel b-222222 erster satz &lt;b&gt;roh&lt;/b&gt;. zweiter satz."`);
    expect(o).toContain(`<button class="copy" data-url="${URL_}a-111111/" data-done="Kopiert" title="Link kopieren"`);
    expect(o).toContain('<span id="count">3 von 3</span>');
    expect(o).toContain('<span>Links kopieren</span>');
    const entries = parseXml(readFileSync(join(siteDir(), 'feed.xml'), 'utf8')).children.filter((c) => c.name === 'entry');
    expect(entries.map((e) => e.children.filter((c) => c.name === 'category').map((c) => c.attrs))).toEqual([
      [],
      [
        { term: 'Billing', label: 'Area: Billing' },
        { term: 'Customers', label: 'Who & why: Customers' },
      ],
      [
        { term: 'Billing', label: 'Area: Billing' },
        { term: 'Reports', label: 'Area: Reports' },
      ],
    ]);
    // without a vocabulary the overview has no chips, and still its search and its links to copy
    await make(SITE()).publish(page('d-444444', { shared: ['a-111111', 'b-222222', 'c-333333'] }));
    expect(overview()).not.toContain('class="chip"');
    expect(overview()).toContain('<input type="search" id="q"');
  });

  test('publishes an HTML artifact: its files beside the page, in a sandboxed frame that grows to it', async () => {
    const art = join(dir, 'artifact');
    mkdirSync(join(art, 'data'), { recursive: true });
    writeFileSync(join(art, 'index.html'), '<html><body><h2>Graph</h2><script src="data/chart.js"></script></body></html>');
    writeFileSync(join(art, 'data/chart.js'), 'draw()');
    const artifact = (extra: Parameters<typeof page>[1] = {}) => page('auswertung-abc123', { kind: 'html', chapters: [], dir: art, ...extra });
    expect(await target.publish(artifact())).toMatchObject({ url: `${URL_}auswertung-abc123/` });
    const at = join(siteDir(), 'auswertung-abc123');
    expect(readdirSync(at).sort()).toEqual(['artifact', 'index.html', 'meta.json']);
    expect(readFileSync(join(at, 'artifact/data/chart.js'), 'utf8')).toBe('draw()');
    const copy = readFileSync(join(at, 'artifact/index.html'), 'utf8');
    expect(copy).toContain('obeyaHeight');
    // it loads its own files and nothing from elsewhere, its policy first, the site named for Safari
    const origin = new URL(URL_).origin;
    expect(copy).toStartWith(`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self' ${origin} data: blob:;`);
    // in its head it names the address search engines list it under, the one its frame loads
    expect(copy).toContain(`<meta http-equiv="x-dns-prefetch-control" content="off"><link rel="canonical" href="${URL_}auswertung-abc123/artifact/"><script>`);
    // opened at its own address, where it would run in the site's origin, it goes to its page
    expect(copy).toEndWith(`else location.replace("${URL_}auswertung-abc123/?alone")</script>`);
    expect(copy).not.toContain('</h2>');
    expect(html_(copy)).toStartWith('<html><body><h2>Graph</h2>');
    // the host sends that again with its files, with the sandbox, and keeps their connections to the site
    expect(readFileSync(join(siteDir(), '_headers'), 'utf8')).toBe(
      ['/:slug/artifact/*', '/:slug/:n/artifact/*']
        .map(
          (at) =>
            `${at}\n  Content-Security-Policy: sandbox allow-scripts; default-src 'self' ${origin} data: blob:; script-src 'self' ${origin} 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' data: blob:; style-src 'self' ${origin} 'unsafe-inline' data: blob:; form-action 'none'\n  Connection-Allowlist: (response-origin)\n  X-DNS-Prefetch-Control: off\n`,
        )
        .join(''),
    );
    const html = readFileSync(join(at, 'index.html'), 'utf8');
    // the frame opens no window, and the page lets it show nothing but the site's own files
    expect(html).toContain('<iframe src="artifact/" sandbox="allow-scripts" ');
    expect(html).not.toContain('artifact/index.html');
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'self' file: data: blob:;`);
    // alone in its window it stays in the frame: its own file would run in the site's origin
    expect(html).toContain('<a href="?alone" target="_blank"');
    expect(html).not.toContain('escape-sandbox');
    expect(html).not.toContain('<video');
    expect(html).toContain(`${CREDIT_DE}</main>`);
    expect(overview()).toContain('Titel auswertung-abc123');
    // published again unchanged it keeps its date; an artifact without its page is refused
    const first = meta('auswertung-abc123');
    expect(first.kind).toBe('html');
    await target.publish(artifact({ pr: 'https://github.com/o/r/pull/3' }));
    expect(meta('auswertung-abc123').at).toBe(first.at);
    // the page Obeya wraps around the artifact is not its content: written by an earlier template, it keeps its date
    earlier('auswertung-abc123/artifact/index.html', 'written by an earlier template');
    await target.publish(artifact());
    expect(meta('auswertung-abc123').at).toBe(first.at);
    // a changed file of the artifact shares it anew
    writeFileSync(join(art, 'data/chart.js'), 'draw(more)');
    await target.publish(artifact());
    expect(meta('auswertung-abc123').at > first.at).toBe(true);
    rmSync(join(art, 'index.html'));
    expect(await target.publish(artifact())).toMatchObject({ why: `index.html is missing in ${art}.` });
  });

  test('leaves the pages shared earlier as they were written, until they are published again', async () => {
    await target.publish(page('a-111111'));
    earlier('a-111111/index.html', 'an earlier template');
    expect('url' in (await target.publish(page('b-222222', { shared: ['a-111111'] })))).toBe(true);
    expect(readFileSync(join(siteDir(), 'a-111111/index.html'), 'utf8')).toBe('an earlier template');
    expect(overview()).toContain('Titel a-111111');
    await target.publish(page('a-111111', { shared: ['b-222222'] }));
    expect(readFileSync(join(siteDir(), 'a-111111/index.html'), 'utf8')).toContain("Range: 'bytes=0-'");
  });

  test('a page published again with the same video keeps its date and its place in the overview', async () => {
    await target.publish(page('a-111111'));
    await target.publish(page('b-222222', { shared: ['a-111111'] }));
    const at = meta('a-111111').at;
    await target.publish(page('a-111111', { shared: ['b-222222'], pr: 'https://github.com/o/r/pull/7' }));
    expect(meta('a-111111').at).toBe(at);
    expect(overview().indexOf('Titel b-222222')).toBeLessThan(overview().indexOf('Titel a-111111'));
    // a new video is shared anew
    writeFileSync(join(demo, 'demo.mp4'), 'another video');
    await target.publish(page('a-111111', { shared: ['b-222222'] }));
    expect(meta('a-111111').at > at).toBe(true);
    expect(meta('a-111111').first).toBe(at);
    expect(overview().indexOf('Titel a-111111')).toBeLessThan(overview().indexOf('Titel b-222222'));
  });

  test('withdraws a page; a failed deployment puts the site back as it was', async () => {
    await target.publish(page('a-111111'));
    await target.publish(page('b-222222', { shared: ['a-111111'] }));
    writeFileSync(join(dir, 'fail'), '');
    const failed = await target.withdraw('a-111111', ['b-222222']);
    expect(failed.why).toBe('Not withdrawn: The site’s deploy failed (exit code 3).');
    expect(failed.said).toContain('upload refused: token expired');
    expect(existsSync(join(siteDir(), 'a-111111/demo.mp4'))).toBe(true);
    expect(overview()).toContain('Titel a-111111');
    rmSync(join(dir, 'fail'));
    expect(await target.withdraw('a-111111', ['b-222222'])).toEqual({ said: 'Uploaded 8 entries', gone: [] });
    expect(existsSync(join(siteDir(), 'a-111111'))).toBe(false);
    expect(overview()).not.toContain('Titel a-111111');
    expect(deploys().at(-1)).toBe('404.html _headers b-222222 feed.xml index.html obeya-site.json robots.txt sitemap.xml token=secret-1');
    expect(readdirSync(deployed()).sort()).toEqual([NOT_FOUND, '_headers', 'b-222222', 'feed.xml', 'index.html', MANIFEST, 'robots.txt', 'sitemap.xml']);
    expect(readdirSync(join(siteDir(), '../backup'))).toEqual([]);
  });

  test('a deploy that is no run through bunx leaves a bunx copy its output blames alone', async () => {
    mkdirSync(join(dir, 'bunx-7-tool@4/node_modules/tool'), { recursive: true });
    const log: string[] = [];
    expect(await target.publish(page('a-111111'), (l) => log.push(l))).toMatchObject({ why: 'The site’s deploy failed (exit code 1).' });
    expect(existsSync(join(dir, 'bunx-7-tool@4'))).toBe(true);
    expect(log.join('\n')).not.toContain('installing it afresh');
    expect(deploys()).toHaveLength(1);
  });

  test('a failed deployment of a page published again keeps the page it had', async () => {
    await target.publish(page('a-111111'));
    writeFileSync(join(dir, 'fail'), '');
    expect(await target.publish(page('a-111111', { title: 'Neu' }))).toMatchObject({ why: 'The site’s deploy failed (exit code 3).' });
    expect(readFileSync(join(siteDir(), 'a-111111/index.html'), 'utf8')).toContain('Titel a-111111');
    expect(overview()).toContain('Titel a-111111');
  });

  test('refuses a site that lost pages Obeya has as shared, and files larger than the site takes', async () => {
    const lost = await target.publish(page('c-333333', { shared: ['gone-999999'] }));
    expect('why' in lost && lost.why).toContain('lacks a page Obeya has as shared (gone-999999)');
    expect(existsSync(join(dir, 'deploys'))).toBe(false);
    expect(await make(SITE({ maxFile: 4 })).publish(page('c-333333'))).toMatchObject({ why: expect.stringContaining('demo.mp4 is 0.0 MiB; the site takes at most 0 MiB per file') });
    writeFileSync(join(demo, 'demo.mp4'), Buffer.alloc(25 * 1024 * 1024 + 1));
    expect(await target.publish(page('c-333333'))).toMatchObject({ why: 'demo.mp4 is 25.0 MiB; the site takes at most 25 MiB per file.' });
  });

  test('a page whose directory went after Obeya looked at it is brought back from the live site', async () => {
    await target.publish(page('a-111111'));
    // the second share finds the first page's files where they belong
    await target.publish(page('b-222222', { shared: ['a-111111'] }));
    rmSync(join(siteDir(), 'a-111111'), { recursive: true });
    expect('url' in (await target.publish(page('c-333333')))).toBe(true);
    expect(readFileSync(join(siteDir(), 'a-111111/demo.mp4'), 'utf8')).toBe('video');
    expect(manifest(deployed()).pages['a-111111']?.rev).toBe(1);
    expect(overview()).toContain('Titel a-111111');
  });

  test('says the env file it lacks on this machine; a site without one deploys with the machine’s own login', async () => {
    rmSync(join(home, 'sites/demos/deploy.env'));
    expect(siteMissing(home, SITE())).toBe('sites/demos/deploy.env');
    expect(await target.publish(page('d-444444'))).toMatchObject({ why: `${join(home, 'sites/demos/deploy.env')} is missing on this machine.` });
    const { env: _, ...without } = SITE();
    expect(siteMissing(home, without)).toBeNull();
    expect(await make(without).publish(page('d-444444'))).toMatchObject({ url: `${URL_}d-444444/` });
    expect(deploys()).toEqual(['404.html _headers d-444444 feed.xml index.html obeya-site.json robots.txt sitemap.xml token=']);
  });

  test('a theme: each page carries its card’s repository’s', async () => {
    const theme = { css: 'h1 { color: navy; } /* </style><script>alert(1)</script> */', hash: '0123456789abcdef' };
    await target.publish(page('ohne-theme-abc123'));
    await target.publish(page('mit-theme-def456', { theme, shared: ['ohne-theme-abc123'] }));
    const html = readFileSync(join(siteDir(), 'mit-theme-def456/index.html'), 'utf8');
    // nothing in it ends its element early
    expect(html).toContain(String.raw`<style>h1 { color: navy; } /* <\/style><script>alert(1)</script> */</style></head>`);
    expect(html).toContain('<meta http-equiv="Content-Security-Policy"');
    expect(readFileSync(join(siteDir(), 'ohne-theme-abc123/index.html'), 'utf8')).not.toContain('navy');
    // one repository on the site: the overview carries the theme of its page written last
    expect(overview()).toContain('<style>h1 { color: navy; }');
    expect(overview()).toContain('<meta http-equiv="Content-Security-Policy"');
    // and so does the answer to an address the site lacks
    expect(readFileSync(join(siteDir(), NOT_FOUND), 'utf8')).toContain('<style>h1 { color: navy; }');
    // the theme taken away: the page published since carries none, nor does the overview
    await target.publish(page('noch-eine-ghi789', { shared: ['ohne-theme-abc123', 'mit-theme-def456'] }));
    expect(overview()).not.toContain('navy');
    expect(overview()).not.toContain('Content-Security-Policy');
    expect(readFileSync(join(siteDir(), NOT_FOUND), 'utf8')).not.toContain('navy');
  });

  test('the overview of a site several repositories publish to keeps Obeya’s look, whoever published last', async () => {
    const navy = { css: 'h1 { color: navy; }', hash: 'navy' };
    const other = join(dir, 'other');
    mkdirSync(other);
    writeFileSync(join(other, 'deploy.ts'), DEPLOY);
    const second = siteTarget({ ...SITE(), deploy: SITE().deploy.replace('__OUT__', dir) }, other, home, MESSAGES.en.share, { machine: 'a', checkWaits: [0, 10, 10], language: 'de', by: 'Ada Lovelace' });
    await target.publish(page('a-1', { theme: navy }));
    expect(overview()).toContain('color: navy');
    // a page from a repository without a theme joins: Obeya's look, and it stays so when the themed one publishes again
    await second.publish(page('b-1', { shared: ['a-1'] }));
    expect(overview()).not.toContain('navy');
    await target.publish(page('a-2', { theme: navy, shared: ['a-1', 'b-1'] }));
    expect(overview()).not.toContain('navy');
    expect(overview()).not.toContain('Content-Security-Policy');
    // the other's only page withdrawn, by itself: one repository again, its theme
    await second.withdraw('b-1', ['a-1', 'a-2']);
    expect(overview()).toContain('color: navy');
    // its theme changed: the page shared again brings the new one to the overview
    await target.publish(page('a-1', { theme: { css: 'h1 { color: teal; }', hash: 'teal' }, shared: ['a-2'] }));
    expect(overview()).toContain('color: teal');
    expect(overview()).not.toContain('navy');
  });

  test('an artifact\'s file a browser may show as a page goes into a ZIP its page offers', async () => {
    const art = join(dir, 'artifact');
    mkdirSync(art);
    writeFileSync(join(art, 'index.html'), '<body><a href="a.svg">the drawing</a></body>');
    writeFileSync(join(art, 'a.svg'), '<svg><script>steal()</script></svg>');
    const artifact = { title: 'T', text: 'Text.', kind: 'html' as const, chapters: [], dir: art };
    await target.publish(page('one', { ...artifact, more: [{ ...artifact, at: '2026-12-11T12:00:00.000Z' }] }));
    const at = join(deployed(), 'one');
    for (const sub of ['', '2']) {
      expect(readdirSync(join(at, sub, 'artifact'))).toEqual(['index.html']);
      expect(readFileSync(join(at, sub, 'artifact-files.zip')).toString('latin1')).toContain('steal()');
    }
    const html = readFileSync(join(at, 'index.html'), 'utf8');
    expect(html).toContain('<a href="artifact-files.zip" download>Dateien herunterladen (ZIP)</a>');
    expect(html).toContain('<a href="2/artifact-files.zip" download>');
    expect(readFileSync(join(at, '2/artifact/index.html'), 'utf8')).toContain(`location.replace("${URL_}one/?alone=2")`);
    // it counts against the host's limit for a file as the others do
    writeFileSync(join(art, 'a.svg'), 'x'.repeat(3000));
    const small = make(SITE({ maxFile: 2900 }));
    expect(await small.publish(page('two', { ...artifact, shared: ['one'] }))).toMatchObject({ why: expect.stringContaining('artifact-files.zip') });
    // beside a file of the artifact's own of that name too
    writeFileSync(join(art, 'artifact-files.zip'), 'PK');
    expect(await small.publish(page('two', { ...artifact, shared: ['one'] }))).toMatchObject({ why: expect.stringContaining('artifact-files.zip') });
    rmSync(join(art, 'artifact-files.zip'));
    // without such files it offers none
    rmSync(join(art, 'a.svg'));
    await target.publish(page('one', artifact));
    expect(existsSync(join(deployed(), 'one/artifact-files.zip'))).toBe(false);
    expect(readFileSync(join(deployed(), 'one/index.html'), 'utf8')).not.toContain('artifact-files.zip');
  });

  test('the next deploy secures the artifacts of pages from before they ran in a sandbox alone', async () => {
    const art = join(dir, 'artifact');
    mkdirSync(join(art, 'more'), { recursive: true });
    writeFileSync(join(art, 'index.html'), '<body>index</body>');
    writeFileSync(join(art, 'more/second.html'), '<body>second</body>');
    const artifact = { title: 'T', text: 'Text.', kind: 'html' as const, chapters: [], dir: art };
    await target.publish(page('old', { more: [artifact] }));
    await target.publish(page('video', { shared: ['old'] }));
    // both as an earlier Obeya left them, on the site too
    const before = manifest().pages.old!;
    const { isolated, ...was } = meta('old') as ReturnType<typeof meta> & { isolated?: true };
    expect(isolated).toBe(true);
    expect(meta('video')).not.toHaveProperty('isolated');
    earlier('old/meta.json', JSON.stringify(was));
    for (const f of ['index.html', 'more/second.html']) earlier(`old/2/artifact/${f}`, `<body>${f} as it was</body>`);
    const drawing = (url: string) => `<link rel="canonical" href="https://elsewhere.example/"><a href="${url}">the drawing</a>`;
    earlier('old/2/artifact/index.html', drawing('a.svg'));
    earlier('old/2/artifact/a.svg', '<svg/>');
    // (another Obeya's: this one has read the directory already)
    rmSync(art, { recursive: true });
    const there = join(dir, 'there');
    cpSync(home, there, { recursive: true });
    const other = make(SITE(), there);
    const said: string[] = [];
    writeFileSync(join(dir, 'fail'), '');
    expect(await other.publish(page('video', { shared: ['old'] }), (x) => said.push(x))).toMatchObject({ why: expect.stringContaining('deploy failed') });
    // undone with the deploy that failed: its revision must not count up unseen
    const kept = join(siteDir(there), 'old');
    expect(JSON.parse(readFileSync(join(siteDir(there), 'obeya-site.json'), 'utf8')).pages.old.rev).toBe(before.rev);
    expect(JSON.parse(readFileSync(join(kept, 'meta.json'), 'utf8'))).toEqual(was);
    expect(readFileSync(join(kept, '2/artifact/index.html'), 'utf8')).toBe(drawing('a.svg'));
    expect(readFileSync(join(kept, '2/artifact/a.svg'), 'utf8')).toBe('<svg/>');
    expect(existsSync(join(kept, '2/artifact-files.zip'))).toBe(false);
    rmSync(join(dir, 'fail'));
    expect(await other.publish(page('video', { shared: ['old'] }), (x) => said.push(x))).toMatchObject({ url: `${URL_}video/` });
    expect(said).toEqual([MESSAGES.en.share.isolated(1), MESSAGES.en.share.isolated(1)]);
    // nothing set aside is left over
    expect(readdirSync(join(siteDir(there), '../backup'))).toEqual([]);
    const at = join(deployed(), 'old');
    for (const f of ['index.html', 'more/second.html']) {
      const copy = readFileSync(join(at, '2/artifact', f), 'utf8');
      // the link to a file that went into the ZIP leads to it inside the page
      expect(html_(copy)).toBe(f === 'index.html' ? drawing(`data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}`).replace(/<link.*?>/, '') : `<body>${f} as it was</body>`);
      expect(copy).toContain(`location.replace("${URL_}old/?alone=2")`);
      expect(copy.includes('rel="canonical"')).toBe(f === 'index.html');
    }
    expect(existsSync(join(at, '2/artifact/a.svg'))).toBe(false);
    expect(readFileSync(join(at, '2/artifact-files.zip')).toString('latin1')).toContain('a.svg');
    expect(readFileSync(join(at, 'index.html'), 'utf8')).toContain('<a href="2/artifact-files.zip" download>');
    // a new revision of the page, dated as it was, with its files as they are now
    expect(JSON.parse(readFileSync(join(at, 'meta.json'), 'utf8'))).toEqual({ ...was, isolated: true });
    const entry = manifest(deployed()).pages.old!;
    expect(entry).toMatchObject({ rev: before.rev + 1, at: before.at });
    expect(Object.keys(entry.files!)).toContain('2/artifact-files.zip');
    expect(Object.keys(entry.files!)).not.toContain('2/artifact/a.svg');
  });

  test('an older page too large for the site once secured goes into its ZIP, so the deploys go on', async () => {
    const art = join(dir, 'artifact');
    mkdirSync(art);
    writeFileSync(join(art, 'index.html'), '<body>index</body>');
    await target.publish(page('old', { title: 'T', text: 'Text.', kind: 'html', chapters: [], dir: art }));
    const { isolated: _, ...was } = meta('old') as ReturnType<typeof meta> & { isolated?: true };
    earlier('old/meta.json', JSON.stringify(was));
    // two bytes of UTF-8 each, six as its code
    const large = `<body>${'ü'.repeat(6000)}</body>`;
    earlier('old/artifact/index.html', large);
    const there = join(dir, 'there');
    cpSync(home, there, { recursive: true });
    const other = make(SITE({ maxFile: 30_000 }), there);
    expect(await other.publish(page('video', { shared: ['old'] }))).toMatchObject({ url: `${URL_}video/` });
    expect(existsSync(join(deployed(), 'old/artifact/index.html'))).toBe(false);
    expect(readFileSync(join(deployed(), 'old/artifact-files.zip')).toString('utf8')).toContain(large);
  });

  test('a page names its repository the same from every clone of it, by a hash', async () => {
    const one = gitRepo(join(dir, 'one'));
    cpSync(one, join(dir, 'clone'), { recursive: true });
    const other = gitRepo(join(dir, 'other'), { 'README.md': 'another\n' });
    expect(await repoMark(join(dir, 'clone'))).toBe(await repoMark(one));
    expect(await repoMark(other)).not.toBe(await repoMark(one));
    expect(await repoMark(one)).toMatch(/^[0-9a-f]{16}$/);
  });

  test('its pages are the ones the page changes account for', () => {
    // a different hash: the pages come out different. Where a viewer sees the difference, add an
    // entry to PAGE_CHANGES (src/core/page-changes.ts) with its words in the UI's strings
    // (`pageChanges`); where nobody does, none. Then PAGES_HASH takes the new hash.
    expect(pagesHash()).toEqual(PAGES_HASH);
  });

  test('a page with several demo versions: the first on top, each later one below in a directory of its own', async () => {
    const art = join(dir, 'art');
    mkdirSync(art);
    writeFileSync(join(art, 'index.html'), '<html><body><h2>Graph</h2></body></html>');
    const later = join(dir, 'later');
    mkdirSync(later);
    writeFileSync(join(later, 'demo.mp4'), 'later video');
    // its narration names a track the version has, and one it lacks
    writeFileSync(join(later, 'captions.vtt'), 'WEBVTT - subtitles: de fr\n');
    writeFileSync(join(later, 'captions.de.vtt'), 'WEBVTT\n');
    const more = [
      { title: 'Die Tabelle', text: 'Ein Detail.', kind: 'html' as const, chapters: [], dir: art, at: '2026-10-16T11:37:00.000Z' },
      { title: 'Der Reset', text: 'Leert auch die Daten.', kind: 'video' as const, chapters: [[0, 'Reset']] as [number, string][], dir: later, at: '2026-10-16T12:00:00.000Z' },
    ];
    const r = await target.publish(page('filter', { more }));
    expect(r).toMatchObject({ url: `${URL_}filter/` });
    const at = join(deployed(), 'filter');
    expect(readFileSync(join(at, 'demo.mp4'), 'utf8')).toBe('video');
    const copy = readFileSync(join(at, '2', 'artifact', 'index.html'), 'utf8');
    expect(copy).toStartWith('<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"');
    expect(copy.match(/<link rel="canonical" href="([^"]*)">/g)).toEqual([`<link rel="canonical" href="${URL_}filter/2/artifact/">`]);
    expect(readFileSync(join(at, '3', 'demo.mp4'), 'utf8')).toBe('later video');
    const html = readFileSync(join(at, 'index.html'), 'utf8');
    expect(html).toContain('<h1>Titel filter</h1>');
    expect(html).toContain('<nav class="sections"><a href="#v1">1. Demo</a><a href="#v2">2. Ergänzung vom ');
    expect(html).toContain('<h3>Die Tabelle</h3>');
    expect(html).toContain('<iframe src="2/artifact/" sandbox="allow-scripts"');
    expect(html).toContain('<a href="?alone=2" target="_blank"');
    expect(html).toContain('src="3/demo.mp4"');
    expect(html).toContain('3/captions.de.vtt');
    expect(html).not.toContain('captions.fr.vtt');
    expect(html).toContain('poster="poster.jpg"');
    expect(html).not.toContain('poster="3/poster.jpg"');
    expect(html).toContain(`${CREDIT_DE}</main>`);
    // the page lets its frames show nothing but its own files, as an artifact's page does
    expect(html).toContain(`<meta http-equiv="Content-Security-Policy" content="default-src 'self' file: data: blob:;`);
    const meta = JSON.parse(readFileSync(join(at, 'meta.json'), 'utf8'));
    expect(meta.more).toMatchObject([
      { kind: 'html', title: 'Die Tabelle', dir: '2', handed: '2026-10-16T11:37:00.000Z' },
      { title: 'Der Reset', dir: '3', chapters: [[0, 'Reset']] },
    ]);
    // published again with the same files, each version keeps its date
    const before = meta.more.map((m: { at: string }) => m.at);
    await Bun.sleep(5);
    await target.publish(page('filter', { more }));
    expect(JSON.parse(readFileSync(join(at, 'meta.json'), 'utf8')).more.map((m: { at: string }) => m.at)).toEqual(before);
    // one version again: the page as before, without the later ones' directories
    await target.publish(page('filter'));
    expect(existsSync(join(deployed(), 'filter', '2'))).toBe(false);
    expect(readFileSync(join(deployed(), 'filter', 'index.html'), 'utf8')).not.toContain('class="sections"');
  });

  test('videos encoded anew go out in place: each page keeps its date and its page, and sharing it again with the same video keeps them too', async () => {
    const later = videoDemo(join(dir, 'later'));
    writeFileSync(join(later, 'demo.mp4'), 'later video');
    await target.publish(page('a-111111', { more: [{ title: 'Später', text: 'Ein Detail.', kind: 'video', chapters: [[0, 'Danach']], dir: later }] }));
    await target.publish(page('b-222222', { shared: ['a-111111'] }));
    const before = { meta: meta('a-111111'), html: readFileSync(join(siteDir(), 'a-111111/index.html'), 'utf8'), rev: manifest().pages['a-111111']!.rev };
    const encoded = join(dir, 'encoded');
    mkdirSync(encoded);
    writeFileSync(join(encoded, 'first.mp4'), 'video in range');
    writeFileSync(join(encoded, 'later.mp4'), 'later video in range');
    const files = { 'demo.mp4': join(encoded, 'first.mp4'), '2/demo.mp4': join(encoded, 'later.mp4') };
    // a failed deploy leaves the page as it was
    writeFileSync(join(dir, 'fail'), '');
    expect(await target.replace([{ slug: 'a-111111', files }], ['a-111111', 'b-222222'])).toMatchObject({ why: 'The site’s deploy failed (exit code 3).' });
    expect(readFileSync(join(siteDir(), 'a-111111/demo.mp4'), 'utf8')).toBe('video');
    expect(readFileSync(join(siteDir(), 'a-111111/2/demo.mp4'), 'utf8')).toBe('later video');
    expect(meta('a-111111')).toEqual(before.meta);
    rmSync(join(dir, 'fail'));
    expect(await target.replace([{ slug: 'a-111111', files }], ['a-111111', 'b-222222'])).toMatchObject({ said: expect.stringContaining('Uploaded') });
    expect(readFileSync(join(deployed(), 'a-111111/demo.mp4'), 'utf8')).toBe('video in range');
    expect(readFileSync(join(deployed(), 'a-111111/2/demo.mp4'), 'utf8')).toBe('later video in range');
    expect(readFileSync(join(deployed(), 'a-111111/index.html'), 'utf8')).toBe(before.html);
    const now = meta('a-111111') as ReturnType<typeof meta> & { source: string; more: { source: string; at: string }[] };
    expect({ ...now, source: '', more: now.more.map((m) => ({ ...m, source: '' })) }).toEqual({ ...before.meta, source: '', more: (before.meta as typeof now).more.map((m) => ({ ...m, source: '' })) });
    expect(now.source).not.toBe((before.meta as typeof now).source);
    expect(manifest().pages['a-111111']!.rev).toBe(before.rev + 1);
    expect(overview().indexOf('Titel b-222222')).toBeLessThan(overview().indexOf('Titel a-111111'));
    expect(readdirSync(join(siteDir(), '../backup'))).toEqual([]);
    // the card's demos replaced the same way: shared again, the page keeps its date
    writeFileSync(join(demo, 'demo.mp4'), 'video in range');
    writeFileSync(join(later, 'demo.mp4'), 'later video in range');
    await target.publish(page('a-111111', { shared: ['b-222222'], more: [{ title: 'Später', text: 'Ein Detail.', kind: 'video', chapters: [[0, 'Danach']], dir: later }] }));
    expect(meta('a-111111').at).toBe(before.meta.at);
    expect(overview().indexOf('Titel b-222222')).toBeLessThan(overview().indexOf('Titel a-111111'));
    // a file the page lacks, or larger than the site takes, is refused
    expect(await target.replace([{ slug: 'b-222222', files: { '2/demo.mp4': join(encoded, 'later.mp4') } }], ['a-111111', 'b-222222'])).toMatchObject({ why: expect.stringContaining('2/demo.mp4 is missing in') });
    expect(await make(SITE({ maxFile: 4 })).replace([{ slug: 'b-222222', files }], ['a-111111', 'b-222222'])).toMatchObject({ why: expect.stringContaining('the site takes at most') });
  });

  test('a site is named by its URL', () => {
    expect(siteKey('https://demos.example.dev/')).toBe('demos.example.dev');
    expect(siteKey('https://example.com/team/demos')).toBe('example.com-team-demos');
    expect(siteKey('http://localhost:8080')).toBe('localhost-8080');
    expect(parseEnv('# c\nexport A="1"\nB = two words \nC=\'3\'\nnot a line\n')).toEqual({ A: '1', B: 'two words', C: '3' });
  });
});

describe('what a host added to an HTML file', () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  const want = (s: string) => ({ size: enc(s).length, hash: new Bun.CryptoHasher('sha256').update(s).digest('hex') });
  const own = '<html><head><title>A</title></head><body><p>a < b</p>\n</body></html>\n';
  const strip = (served: string, budget?: number) => {
    const r = withoutHostMarkup(enc(served), want(own), budget);
    return r && new TextDecoder().decode(r);
  };

  test('one stretch of markup anywhere, whitespace around it included, is taken out', () => {
    expect(strip(own.replace('</body>', '<script defer src="b.js"></script></body>'))).toBe(own);
    expect(strip(own.replace('<head>', '<head>\n  <script>x()</script>\n'))).toBe(own);
    expect(strip(own.replace('</html>', '</html><!-- served by a host -->'))).toBe(own);
  });

  test('anything else is not: text, two places, a change, a file too short, a search over its budget', () => {
    expect(strip(own.replace('<p>a', '<p>tracked a'))).toBeNull();
    expect(strip(own.replace('<head>', '<head><i></i>').replace('</body>', '<i></i></body>'))).toBeNull();
    expect(strip(own.replace('<title>A', '<title>B'))).toBeNull();
    expect(strip(own.slice(1))).toBeNull();
    expect(strip(own.replace('<head>', '<head><script>x()</script>'), own.length * 2)).toBeNull();
  });
});

describe('several machines publishing to one site', () => {
  let other: string;
  let b: ShareTarget;
  beforeEach(() => {
    other = join(dir, 'other');
    mkdirSync(join(other, 'sites/demos'), { recursive: true });
    writeFileSync(join(other, 'sites/demos/deploy.env'), 'TOKEN=secret-2\n');
    b = make(SITE(), other, 'b', 'de', 'Grace Hopper');
  });
  const live = () => manifest(deployed());
  // a snapshot of what the site shows now, as another machine's deployment that lacks what comes next
  const snapshot = (name: string) => {
    const to = join(dir, name);
    cpSync(deployed(), to, { recursive: true });
    writeFileSync(join(to, MANIFEST), JSON.stringify({ ...manifest(to), deploy: name }));
    return to;
  };
  const lands = (from: string) => {
    rmSync(deployed(), { recursive: true, force: true });
    cpSync(from, deployed(), { recursive: true });
  };

  test('each pulls the pages the other published before it deploys, so neither takes the other’s offline', async () => {
    // a site that serves a page's index.html only under its directory, as Cloudflare Pages does
    host.pretty = true;
    await target.publish(page('a-111111'));
    const said: string[] = [];
    expect(await b.publish(page('b-222222'), (l) => said.push(l))).toMatchObject({ url: `${URL_}b-222222/` });
    expect(said).toEqual([expect.stringMatching(/^Downloading a page other machines shared from the site \(0\.0 MiB\)/)]);
    expect(readFileSync(join(siteDir(other), 'a-111111/demo.mp4'), 'utf8')).toBe('video');
    expect(readdirSync(deployed()).sort()).toEqual([NOT_FOUND, '_headers', 'a-111111', 'b-222222', 'feed.xml', 'index.html', MANIFEST, 'robots.txt', 'sitemap.xml']);
    expect(live().pages).toMatchObject({ 'a-111111': { rev: 1, machine: 'a' }, 'b-222222': { rev: 1, machine: 'b' } });
    // the first machine gets the second one's page with its next share, and nothing it has already
    const again: string[] = [];
    await target.publish(page('c-333333'), (l) => again.push(l));
    expect(again).toEqual([expect.stringContaining('Downloading a page')]);
    expect(readdirSync(deployed()).sort()).toEqual([NOT_FOUND, '_headers', 'a-111111', 'b-222222', 'c-333333', 'feed.xml', 'index.html', MANIFEST, 'robots.txt', 'sitemap.xml']);
    expect(readFileSync(join(deployed(), 'index.html'), 'utf8')).toContain('Titel b-222222');
    // a page published again comes over with its new revision
    writeFileSync(join(demo, 'demo.mp4'), 'another video');
    await target.publish(page('a-111111'));
    await b.publish(page('b-222222'));
    expect(readFileSync(join(siteDir(other), 'a-111111/demo.mp4'), 'utf8')).toBe('another video');
    expect(live().pages['a-111111']!.rev).toBe(2);
  });

  test('each page names who shared it, on the page, in the overview and in the feed', async () => {
    await target.publish(page('a-111111'));
    await b.publish(page('b-222222', { language: 'en' }));
    const html = (slug: string) => readFileSync(join(deployed(), slug, 'index.html'), 'utf8');
    expect(html('a-111111')).toMatch(/<div class="when">Geteilt von Ada Lovelace am \d+\. \S+ \d{4}<\/div>/);
    expect(html('b-222222')).toMatch(/<div class="when">Shared by Grace Hopper on [A-Z][a-z]+ \d+, \d{4}<\/div>/);
    const shown = readFileSync(join(deployed(), 'index.html'), 'utf8');
    expect(shown).toMatch(/<span>\d+\. \S+ \d{4} · von Grace Hopper · Erster Satz/);
    expect(shown).toMatch(/<span>\d+\. \S+ \d{4} · von Ada Lovelace · Erster Satz/);
    const entries = parseXml(readFileSync(join(deployed(), 'feed.xml'), 'utf8')).children.filter((c) => c.name === 'entry');
    expect(entries.map((e) => child(e, 'author')?.children.map((c) => c.text))).toEqual([['Grace Hopper'], ['Ada Lovelace']]);
    // a machine whose git has no name names nobody
    await make(SITE(), other, 'b', 'de', '').publish(page('c-333333', { shared: ['a-111111', 'b-222222'] }));
    expect(readFileSync(join(deployed(), 'index.html'), 'utf8')).toMatch(/<a href="c-333333\/"><b>Titel c-333333<\/b><span>\d+\. \S+ \d{4} · Erster Satz/);
    expect(html('c-333333')).toMatch(/<div class="when">Geteilt am \d+\. \S+ \d{4}<\/div>/);
  });

  test('a host adding its own script to the HTML it serves: the pages come over as written, and the deploy goes through', async () => {
    // as Cloudflare Web Analytics does, right before </body> of every HTML file, an artifact's too
    const BEACON = `<!-- Host Analytics --><script defer src='https://beacon.example.dev/b.js' data-token='{"token":"x"}'></script><!-- Host Analytics -->`;
    host.html = (text) => text.replace('</body>', `${BEACON}</body>`);
    const art = join(dir, 'artifact');
    mkdirSync(art);
    writeFileSync(join(art, 'index.html'), '<html><body><h2>Graph</h2></body></html>');
    await target.publish(page('a-111111'));
    await target.publish(page('chart-111111', { kind: 'html', chapters: [], dir: art, shared: ['a-111111'] }));
    const served = await (await fetch(`${URL_}a-111111/index.html`)).text();
    expect(served).toContain(BEACON);
    const said: string[] = [];
    expect(await b.publish(page('b-222222'), (l) => said.push(l))).toMatchObject({ url: `${URL_}b-222222/` });
    expect(said).toEqual([expect.stringContaining('Downloading 2 pages')]);
    for (const f of ['a-111111/index.html', 'chart-111111/index.html', 'chart-111111/artifact/index.html']) {
      expect(readFileSync(join(siteDir(other), f), 'utf8')).toBe(readFileSync(join(siteDir(), f), 'utf8'));
    }
    // a page published again there comes over in its newer revision
    await target.publish(page('a-111111', { title: 'Newer title', shared: ['chart-111111'] }));
    expect(await b.publish(page('b-222222', { title: 'Again' }))).toMatchObject({ url: `${URL_}b-222222/` });
    expect(readFileSync(join(siteDir(other), 'a-111111/index.html'), 'utf8')).toContain('Newer title');
    expect(live().pages).toMatchObject({ 'a-111111': { rev: 2, machine: 'a' }, 'b-222222': { rev: 2, machine: 'b' } });
  });

  test('a page that does not match its manifest even so stays as it is here, and the others go out', async () => {
    await target.publish(page('a-111111'));
    await target.publish(page('c-333333', { shared: ['a-111111'] }));
    await b.publish(page('b-222222'));
    await target.publish(page('a-111111', { title: 'Newer title', shared: ['c-333333', 'b-222222'] }));
    await target.publish(page('d-444444', { shared: ['a-111111', 'b-222222', 'c-333333'] }));
    // the host rewrites a's page beyond adding something
    host.html = (text, path) => (path.startsWith('/a-111111/') ? text.replace('Newer title', 'Other title') : text);
    const said: string[] = [];
    expect(await b.publish(page('b-222222', { title: 'Again' }), (l) => said.push(l))).toMatchObject({ url: `${URL_}b-222222/` });
    expect(said).toContain('a-111111/index.html from the site does not match its manifest, even without what the host adds itself. This page goes out as this machine has it; the machine that shared it deploys it again once it notices.');
    expect(existsSync(join(siteDir(other), 'd-444444/index.html'))).toBe(true);
    expect(readFileSync(join(siteDir(other), 'a-111111/index.html'), 'utf8')).not.toContain('Newer title');
    expect(live().pages['a-111111']).toMatchObject({ rev: 1 });
    // the machine that shared it puts it back
    delete host.html;
    expect(await target.audit!(['a-111111', 'c-333333', 'd-444444'])).toEqual({ gone: [], missing: ['a-111111'] });
    await target.repair!(['a-111111', 'c-333333', 'd-444444']);
    expect(live().pages['a-111111']).toMatchObject({ rev: 2 });
    expect(readFileSync(join(deployed(), 'a-111111/index.html'), 'utf8')).toContain('Newer title');
  });

  test('a page withdrawn on one machine stays withdrawn: the other removes it and says so', async () => {
    await target.publish(page('a-111111'));
    await b.publish(page('b-222222'));
    expect(await target.withdraw('a-111111', [])).toMatchObject({ gone: [] });
    expect(live().pages['a-111111']).toMatchObject({ withdrawn: true, rev: 2, machine: 'a' });
    // the other machine still has its files: they do not come back, and its card would lose its link
    expect(existsSync(join(siteDir(other), 'a-111111'))).toBe(true);
    expect(await b.audit!(['a-111111'])).toEqual({ gone: [{ slug: 'a-111111', machine: 'a' }], missing: [] });
    expect(await b.publish(page('b-222222', { shared: ['a-111111'] }))).toMatchObject({ url: `${URL_}b-222222/`, gone: [{ slug: 'a-111111', machine: 'a' }] });
    expect(existsSync(join(siteDir(other), 'a-111111'))).toBe(false);
    expect(readdirSync(deployed()).sort()).toEqual([NOT_FOUND, '_headers', 'b-222222', 'feed.xml', 'index.html', MANIFEST, 'robots.txt', 'sitemap.xml']);
    expect(live().pages['a-111111']).toMatchObject({ withdrawn: true });
    expect(await b.audit!([])).toEqual({ gone: [], missing: [] });
    // shared again, it is back for both
    await target.publish(page('a-111111', { shared: [] }));
    expect(live().pages['a-111111']).toMatchObject({ rev: 3, machine: 'a' });
    await b.publish(page('b-222222'));
    expect(existsSync(join(siteDir(other), 'a-111111/demo.mp4'))).toBe(true);
  });

  test('refuses to deploy when the manifest cannot be read; a site with nothing there yet is the first deploy', async () => {
    host.down = true;
    expect(await target.publish(page('a-111111'))).toMatchObject({ why: `The site’s manifest could not be read (${URL_}${MANIFEST}: HTTP 503). Without it a deploy might take pages other machines shared offline.` });
    expect(existsSync(join(dir, 'deploys'))).toBe(false);
    expect(existsSync(join(siteDir(), 'a-111111'))).toBe(false);
    delete host.down;
    // behind a login: read with the site's headers, their values from the env file
    host.token = 'secret-1';
    expect(await target.publish(page('a-111111'))).toMatchObject({ why: expect.stringContaining('HTTP 302, a redirect to a login') });
    expect(await make(SITE({ headers: { 'X-Token': '${NOPE}' } })).publish(page('a-111111'))).toMatchObject({ why: 'The site’s header X-Token needs NOPE, which the site’s env file lacks.' });
    const behind = make(SITE({ headers: { 'X-Token': '${TOKEN}' } }));
    expect(await behind.publish(page('a-111111'))).toMatchObject({ url: `${URL_}a-111111/` });
    expect(await behind.withdraw('a-111111', [])).toMatchObject({ said: 'Uploaded 7 entries' });
    expect(live().pages['a-111111']).toMatchObject({ withdrawn: true });
  });

  test('a host that answers a missing file with its overview: a site without a manifest yet, not an unreadable one', async () => {
    host.fallback = true;
    mkdirSync(deployed(), { recursive: true });
    writeFileSync(join(deployed(), 'index.html'), '<ul></ul>');
    expect(await target.publish(page('a-111111'))).toMatchObject({ url: `${URL_}a-111111/` });
    expect(live().pages['a-111111']).toMatchObject({ rev: 1, machine: 'a' });
    expect(await b.publish(page('b-222222'))).toMatchObject({ url: `${URL_}b-222222/` });
    // a manifest answered with something else than the missing files get is still refused
    host.fallback = false;
    host.garbled = true;
    expect(await target.publish(page('c-333333'))).toMatchObject({ why: `The site’s manifest could not be read (${URL_}${MANIFEST}: not a manifest). Without it a deploy might take pages other machines shared offline.` });
  });

  test('another machine’s deploy coming in between: one more round, and a failure after the second', async () => {
    await target.publish(page('a-111111'));
    await b.publish(page('b-222222'));
    writeFileSync(join(dir, 'race'), snapshot('other-1'));
    const said: string[] = [];
    const r = await target.publish(page('c-333333', { shared: ['a-111111'] }), (l) => said.push(l));
    expect(r).toMatchObject({ url: `${URL_}c-333333/` });
    expect(said).toContain('Another machine’s deploy came in between; one more round.');
    expect(readdirSync(deployed()).sort()).toEqual([NOT_FOUND, '_headers', 'a-111111', 'b-222222', 'c-333333', 'feed.xml', 'index.html', MANIFEST, 'robots.txt', 'sitemap.xml']);

    writeFileSync(join(dir, 'race'), `${snapshot('other-2')}\n${snapshot('other-3')}`);
    expect(await target.publish(page('d-444444', { shared: ['a-111111', 'c-333333'] }))).toMatchObject({
      why: 'Another machine’s deploy came in between twice; the site does not show the change. Please try again.',
    });
    // undone here, as it is on the site
    expect(existsSync(join(siteDir(), 'd-444444'))).toBe(false);
    expect(manifest().pages['d-444444']).toBeUndefined();
    expect(overview()).not.toContain('Titel d-444444');
  });

  test('another machine’s deploy landing between the pull and the deploy: pulled again before deploying', async () => {
    await target.publish(page('a-111111'));
    await b.publish(page('b-222222'));
    const before = snapshot('before');
    await b.publish(page('b2-222222'));
    const theirs = snapshot('theirs');
    lands(before);
    // this machine pulls the site without b2; the other machine's deployment with it lands right after
    let reads = 0;
    host.onManifest = () => {
      if (++reads === 1) lands(theirs);
    };
    const deploysBefore = deploys().length;
    expect(await target.publish(page('c-333333'))).toMatchObject({ url: `${URL_}c-333333/` });
    expect(deploys().length).toBe(deploysBefore + 1);
    expect(readdirSync(deployed()).sort()).toEqual([NOT_FOUND, '_headers', 'a-111111', 'b-222222', 'b2-222222', 'c-333333', 'feed.xml', 'index.html', MANIFEST, 'robots.txt', 'sitemap.xml']);
  });

  test('a page another machine’s late deploy took offline is found missing and deployed again', async () => {
    await target.publish(page('a-111111'));
    const pulled = snapshot('pulled');
    await target.publish(page('c-333333', { shared: ['a-111111'] }));
    // the other machine pulled before c and deployed after this machine had checked
    lands(pulled);
    expect(await target.audit!(['a-111111', 'c-333333'])).toEqual({ gone: [], missing: ['c-333333'] });
    expect(await target.repair!(['a-111111', 'c-333333'])).toMatchObject({ said: 'Uploaded 9 entries', gone: [] });
    expect(readdirSync(deployed()).sort()).toEqual([NOT_FOUND, '_headers', 'a-111111', 'c-333333', 'feed.xml', 'index.html', MANIFEST, 'robots.txt', 'sitemap.xml']);
    expect(await target.audit!(['a-111111', 'c-333333'])).toEqual({ gone: [], missing: [] });
  });

  test('a deployment the site does not show yet counts, with a line saying so', async () => {
    await target.publish(page('a-111111'));
    writeFileSync(join(dir, 'lag'), '');
    expect(await target.publish(page('b-222222', { shared: ['a-111111'] }))).toMatchObject({
      url: `${URL_}b-222222/`,
      said: 'Uploaded 9 entries\nThe site does not show the new state yet; the next deploy checks again.',
    });
  });
});

describe('sharing to a site', () => {
  let board: Board;
  let sharing: Sharing;

  beforeEach(() => {
    board = testBoard({ path: repo });
    sharing = new Sharing({
      board,
      runtime: new FakeRuntime(),
      home,
      forge: noForge,
      sourceFor: () => ({ site: { ...SITE(), deploy: `deploy.ts {dir} ${dir}` }, repo }),
    });
  });

  const card = () => {
    const c = board.create({ title: 'Export als CSV', x: 0, y: 0 });
    board.work(c.id, { state: 'live', demo: JSON.stringify({ kind: 'video', dir: demo, chapters: [[0, 'Vorher']], page: { title: 'CSV-Export', text: 'Ein Satz.' } }) });
    return c.id;
  };
  const settled = async (id: string, state: string | undefined) => {
    for (let i = 0; i < 300 && board.item(id)!.share?.state !== state; i++) await Bun.sleep(10);
    return board.item(id)!.share;
  };

  test('publishes the card’s page there, marks it with the site’s version, and withdraws it', async () => {
    const id = card();
    sharing.share(id);
    const shared = await settled(id, 'shared');
    expect(shared).toMatchObject({ state: 'shared', url: expect.stringMatching(new RegExp(`^${URL_}export-als-csv-[0-9a-z]+/$`)) });
    expect(readFileSync(join(deployed(), 'index.html'), 'utf8')).toContain('CSV-Export');
    expect(board.events(id).map((e) => e.text)).toContain('Uploaded 8 entries');
    sharing.unshare(id);
    await settled(id, undefined);
    expect(board.item(id)!.share).toBeUndefined();
    expect(readFileSync(join(deployed(), 'index.html'), 'utf8')).not.toContain('CSV-Export');
  });

  test('a page another machine withdrew: its card here loses its link, with the next share or when the owner comes back', async () => {
    const other = join(dir, 'other');
    mkdirSync(join(other, 'sites/demos'), { recursive: true });
    writeFileSync(join(other, 'sites/demos/deploy.env'), 'TOKEN=secret-2\n');
    const elsewhere = make(SITE(), other, 'laptop');
    const slugOf = (id: string) => board.item(id)!.share!.url!.split('/').at(-2)!;
    const [one, two, three] = [card(), card(), card()];
    for (const id of [one, two]) {
      sharing.share(id);
      await settled(id, 'shared');
    }
    await elsewhere.withdraw(slugOf(one), []);
    await sharing.checkSites();
    expect(board.item(one)!.share).toBeUndefined();
    expect(board.events(one).map((e) => e.text)).toContain('Die Seite wurde auf einem anderen Rechner (laptop) zurückgezogen; der Link ist weg.');
    await elsewhere.withdraw(slugOf(two), []);
    sharing.share(three);
    await settled(three, 'shared');
    expect(board.item(two)!.share).toBeUndefined();
    expect(board.events(two).map((e) => e.text)).toContain('Die Seite wurde auf einem anderen Rechner (laptop) zurückgezogen; der Link ist weg.');
    expect(readdirSync(deployed()).sort()).toEqual([NOT_FOUND, '_headers', slugOf(three), 'feed.xml', 'index.html', MANIFEST, 'robots.txt', 'sitemap.xml']);
  });

  test('a page another machine’s deploy took offline: deployed again when the owner comes back, with a line on its card', async () => {
    const [one, two] = [card(), card()];
    for (const id of [one, two]) {
      sharing.share(id);
      await settled(id, 'shared');
    }
    const slug = board.item(two)!.share!.url!.split('/').at(-2)!;
    // another machine's deployment that pulled before the second page went out
    const m = manifest(deployed());
    delete m.pages[slug];
    rmSync(join(deployed(), slug), { recursive: true });
    writeFileSync(join(deployed(), MANIFEST), JSON.stringify({ ...m, deploy: 'theirs' }));
    await sharing.checkSites();
    expect(board.events(two).map((e) => e.text)).toContain('Die Seite fehlte auf der Site: Der Deploy eines anderen Rechners hatte sie offline genommen. Obeya hat sie wieder deployt.');
    expect(board.events(one).map((e) => e.text)).not.toContain('Die Seite fehlte auf der Site: Der Deploy eines anderen Rechners hatte sie offline genommen. Obeya hat sie wieder deployt.');
    expect(existsSync(join(deployed(), slug, 'demo.mp4'))).toBe(true);
    expect(board.item(two)!.share).toMatchObject({ state: 'shared' });
  });

  test('without the env file on this machine the card exports instead', async () => {
    rmSync(join(home, 'sites/demos/deploy.env'));
    const id = card();
    expect(() => sharing.share(id)).toThrow('shares none');
    expect((await sharing.export(id, 'zip')).name).toMatch(/\.zip$/);
  });
});

test("a repository whose settings name a site: the canvas says the env file it lacks, until it is there", async () => {
  const shop = gitRepo(join(dir, 'shop'), {
    'docs/plan/plan.md': '# Laden\n\n## Goal\n\nG.\n',
    '.obeya/settings.json': JSON.stringify({ app: { run: 'bun dev' }, demo: { site: SITE() } }),
  });
  rmSync(join(home, 'sites/demos/deploy.env'));
  // the owner trusted the site
  const store = new Store(':memory:');
  store.trustCommands(shop, commandsOf(await readShared(shop)));
  const canvas = await CanvasRuntime.start({ repos: [{ path: shop }] }, { store, home, runtime: new FakeRuntime(), forge: noForge });
  try {
    expect(canvas.repos[0]!.site).toEqual(SITE());
    expect(canvas.board.canvas.repos[0]).toMatchObject({ shareNeeds: { site: siteName(SITE()), file: 'sites/demos/deploy.env' } });
    expect(canvas.board.canvas.repos[0]!.share).toBeUndefined();
    writeFileSync(join(home, 'sites/demos/deploy.env'), 'TOKEN=1\n');
    canvas.ownerBack();
    expect(canvas.board.canvas.repos[0]!.share).toBe(true);
    expect(canvas.board.canvas.repos[0]!.shareNeeds).toBeUndefined();
  } finally {
    canvas.shutdown();
  }
});
