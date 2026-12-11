// The copy of an HTML artifact on a shared page (a site's page, a ZIP). There the artifact runs in
// a sandboxed frame whose origin is `null`, so what it loads in CORS mode (a module script, a
// `fetch()` of a file beside it, a font) needs the site to answer with `Access-Control-Allow-Origin`,
// and from a ZIP opened from disk none of them loads at all. Behind a login (Cloudflare Access, say)
// no request of the frame for a file beside it gets through: the browser sends them as cross-site,
// without the login's cookie (Firefox never, Chrome where the cookie is not `SameSite=None`), and
// the login answers with its own page, an image as much as a module script. Inside Obeya the files
// are served under a keyed address instead (`keyed` in serve-files.ts); a static site cannot do that. So
// the copy's pages load no file beside them: their module scripts are bundled into the page, the
// files they name (an image, a stylesheet with what it loads in turn, a classic script, a font,
// media) go in as `data:` URLs, and the files their scripts may fetch go into the page, answered by
// `fetch` and `XMLHttpRequest` without asking the site. Only the frame's own navigation (a link to
// another page or to an image) still asks the site, and that one carries the cookie. Nor does the
// copy load anything from elsewhere or send anything there: it starts with the policy of a shared
// artifact (`sealed` in src/core/frame.ts).
//
// On a site each file has an address of its own, outside that frame, where a script in it would run
// in the site's origin: with the rights of every page there, and behind a login with the viewer's.
// Whether a host's `sandbox` header stops that is the host's affair (GitHub Pages sends none,
// Cloudflare Pages none where the address is written `…/%61rtifact/`), so nothing depends on it: the
// copy's pages run in a sandbox alone (`sandboxedOnly`), and the files a browser might show as a
// page otherwise (an SVG) do not go on the site, but into a ZIP beside the artifact (`withheld`).
//
// What goes into the copy comes from the artifact's directory only: a file there that is a link to
// elsewhere, or a module import that leads out of it, would publish a file of this machine.

import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { inScript, jsonInScript, sandboxedOnly, sealed, withHeightReport } from '../core/frame';
import { demoFile } from './demo-files';
import { esc } from './demo-page';
import { DATA_BUDGET, dataUrl, type Inlining, inside, withStyleData } from './css-references';
import { zip } from './zip';

/** What a page names in its markup or its styles, which the copy inlines there, so it stays out of the table of files to fetch. */
const LOADED = /\.(?:[cm]?js|css|woff2?|ttf|otf|eot|png|jpe?g|gif|webp|avif|bmp|ico|mp4|webm|mov|m4v|mp3|wav|ogg|oga|m4a|flac)$/i;

/** A file of the artifact's directory, read where its real path lies inside it, else null. */
function read(dir: string, f: string): Buffer | null {
  const path = demoFile(dir, f);
  return path ? readFileSync(path) : null;
}

/** An artifact's page, which the copy makes run in a sandbox alone. */
export const isPageFile = (f: string) => /\.html?$/i.test(f);

/** Types no browser runs on their own, and that every host names: media, fonts, scripts and styles (which a page must load), data, text. */
const INERT = /\.(?:m?js|css|json|txt|csv|png|jpe?g|gif|webp|avif|bmp|ico|mp4|m4v|mov|webm|ogv|mp3|m4a|wav|ogg|oga|flac|aac|woff2?|ttf|otf|eot|pdf|zip)$/i;
/**
 * Types no browser runs either, but that a host may not know. Sent without one, Safari takes any file
 * for HTML, wherever in it the first tag stands (with `X-Content-Type-Options: nosniff` even a text).
 */
const UNNAMED = /\.(?:c[jt]s|mts|[jt]sx|ts|sql|ya?ml|toml|log|diff|patch|map|md|tsv|vtt|srt|apng|wasm|glb)$/i;
/** A type a browser or a server runs, anywhere in a file's name: a host may go by it where it does not know the last one (Apache takes `a.html.toml` for HTML). */
const ACTIVE = /\.(?:[xs]?html?|xht|svgz?|xml|xslt?|xul|rdf|rss|atom|mml|mathml|wml|smil?|mht|mhtml|php\d?|phps|pht|phtml?|phar|[sf]?cgi|stm|pl|py|rb|sh|as[phm]x?|asmx|cfml?|jspx?)(?:\.|$)/i;

/** How much of a file a browser or a host reads to guess the type of one it has none for (1445 bytes, WHATWG MIME Sniffing). */
const SNIFFED = 1500;

/**
 * The files of an artifact's directory that stay off a site, where a browser may show them as a page
 * of the site's origin, or a host run them: all but the artifact's pages that are of no inert type
 * (an SVG, XML), name an active one before it, or could be called HTML by their content (they start
 * with a tag, or hold one and are of a type a host may not know).
 */
export async function withheld(dir: string, files: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const f of files) if (!isPageFile(f) && (ACTIVE.test(basename(f)) || !(INERT.test(f) ? !(await startsWithTag(join(dir, f))) : UNNAMED.test(f) && !(await holdsTag(join(dir, f)))))) out.push(f);
  return out;
}

/** Whether a file starts with a tag, after the bytes a browser looks past: white space, byte order marks, control characters. */
const startsWithTag = async (path: string) => /^(?:\xef\xbb\xbf|\xff\xfe|\xfe\xff|[\x00-\x20])*</.test(Buffer.from(await Bun.file(path).slice(0, SNIFFED).arrayBuffer()).toString('latin1'));

/** Whether a file holds a tag anywhere (in UTF-16 too). */
const holdsTag = async (path: string) => /<\0?[a-z!?/]/i.test(Buffer.from(await Bun.file(path).arrayBuffer()).toString('latin1'));

/** The withheld files of an artifact's directory as a ZIP to save, dated `at` (now without it); null without any. */
export function withheldZip(dir: string, held: string[], at?: Date): Uint8Array<ArrayBuffer> | null {
  const entries = held.flatMap((name) => {
    const data = read(dir, name);
    return data ? [{ name, data: new Uint8Array(data) }] : [];
  });
  return entries.length ? zip(entries, at) : null;
}

/** An artifact's copy on a site, besides the files' address. */
export interface OnSite {
  /** The address of the page that shows the artifact in its frame, for one opened at its own. */
  page: string;
  /** The address search engines are to list its `index.html` under (a listed site's `…/artifact/`, which its host also answers `…/artifact/index.html` at). */
  canonical?: string;
  /** Its files that stay off the site (`withheld`): a link to one goes to the file inside the page. */
  held?: string[];
}

/** An artifact's page on a site; `canonical` for its `index.html`, in place of one the page names itself. */
export const sitePage = (html: string, own: string, page: string, canonical?: string) =>
  canonical
    ? sandboxedOnly(html.replace(/<link\b[^>]*\brel\s*=\s*["']?canonical\b[^>]*>/gi, ''), own, page, `<link rel="canonical" href="${esc(canonical)}">`)
    : sandboxedOnly(html, own, page);

/**
 * The artifact's files whose copy differs from the artifact's own: its `index.html` (with the height
 * report, see `withHeightReport`, and the policy that lets it load its own files alone, those at
 * `own`) and its other pages (with that policy too: the artifact may open one in its frame), each
 * with the files it names inside it. `site`: on a site its pages run in a sandbox alone, and its
 * `index.html` names the address it is to be listed under, in place of one the artifact names itself.
 */
export async function artifactCopy(dir: string, files: string[], own: string, site?: OnSite): Promise<Map<string, string>> {
  const copy = new Map<string, string>();
  const canonical = site?.canonical;
  const held = new Set(site?.held);
  for (const f of files) if (f !== 'index.html' && isPageFile(f)) {
    const data = read(dir, f);
    if (!data) continue;
    const page = withData(data.toString('utf8'), dir, dirname(f), held);
    copy.set(f, site ? sitePage(page, own, site.page) : sealed(page, own));
  }
  const embedded = files.filter((f) => f !== 'index.html' && (!LOADED.test(f) || held.has(f)));
  const index = read(dir, 'index.html');
  if (!index) throw new Error(`${join(dir, 'index.html')} is no file of the artifact`);
  let html = withData(await withModules(index.toString('utf8'), dir), dir, '.', held);
  if (embedded.length) html = withFiles(html, dir, embedded);
  html = withHeightReport(html);
  copy.set('index.html', site ? sitePage(html, own, site.page, canonical) : sealed(html, own));
  return copy;
}

/**
 * A `srcset`'s candidates with their files of the directory as `data:` URLs, read as browsers read
 * it: a candidate's URL runs to the next white space (a `data:` URL's comma included), its
 * descriptors to the next comma.
 */
function srcsetData(srcset: string, at: Inlining, from: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < srcset.length) {
    while (i < srcset.length && /[\s,]/.test(srcset[i]!)) i++;
    if (i >= srcset.length) break;
    const start = i;
    while (i < srcset.length && !/\s/.test(srcset[i]!)) i++;
    let ref = srcset.slice(start, i);
    let size = '';
    if (ref.endsWith(',')) ref = ref.replace(/,+$/, '');
    else {
      const end = srcset.indexOf(',', i);
      size = srcset.slice(i, end < 0 ? srcset.length : end).trim();
      i = end < 0 ? srcset.length : end + 1;
    }
    out.push([dataUrl(at, from, ref) ?? ref, size].filter(Boolean).join(' '));
  }
  return out.join(', ');
}

/** What a page names as a file to load, by element and attribute (a module script's comes bundled, see `withModules`). */
const NAMED: [string, string][] = [
  ['img', 'src'],
  ['img', 'srcset'],
  ['source', 'src'],
  ['source', 'srcset'],
  ['video', 'src'],
  ['video', 'poster'],
  ['audio', 'src'],
  ['track', 'src'],
  ['input', 'src'],
  ['embed', 'src'],
  ['object', 'data'],
  ['image', 'href'],
  ['image', 'xlink:href'],
  ['script', 'src'],
  ['link', 'href'],
];

/** `<link rel>` values that load the file they name. */
const LINKED = /^(?:stylesheet|icon|apple-touch-icon|preload|prefetch)$/i;

/**
 * A page with the files of the directory it names as `data:` URLs: in its markup (an image, a
 * classic script, a stylesheet, media), in its styles (a `<style>`, a `style` attribute) and in its
 * scripts' text where it reads as a CSS `url()`. `from` is where the page sits; a `<base>` of the
 * page moves it, and one that leads out of the directory or to another server leaves the page as
 * it is. A link to a file of `held`, and a frame showing one, has it as a `data:` URL too.
 */
export function withData(html: string, dir: string, from: string, held = new Set<string>()): string {
  const base = /<base\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(html);
  if (base) {
    const folder = (base[1] ?? base[2] ?? base[3] ?? '').replace(/[^/]*$/, '');
    if (folder) {
      const file = inside(dir, from, `${folder}x`);
      if (file === null) return html;
      from = dirname(file);
    }
  }
  const at: Inlining = { dir, read: (path) => read(dir, path), left: DATA_BUDGET };
  const rewriter = new HTMLRewriter();
  for (const [element, attribute] of NAMED)
    rewriter.on(`${element}[${attribute.replace(':', '\\:')}]`, {
      element(el) {
        if (element === 'script' && el.getAttribute('type')?.trim().toLowerCase() === 'module') return;
        if (element === 'link' && !(el.getAttribute('rel') ?? '').split(/\s+/).some((rel) => LINKED.test(rel))) return;
        const value = el.getAttribute(attribute)!;
        const url = attribute === 'srcset' ? srcsetData(value, at, from) : dataUrl(at, from, value);
        if (url && url !== value) el.setAttribute(attribute, url);
      },
    });
  for (const [element, attribute] of [['a', 'href'], ['iframe', 'src']] as const)
    rewriter.on(`${element}[${attribute}]`, {
      element(el) {
        const value = el.getAttribute(attribute)!;
        const url = held.has(inside(dir, from, value) ?? '') ? dataUrl(at, from, value) : null;
        if (url) el.setAttribute(attribute, url);
      },
    });
  return rewriter.transform(withStyleData(html, at, from));
}


/**
 * The page with each module script that loads files of the directory bundled into it: one with a
 * `src` there, an inline one that imports a file there. Imports from elsewhere (a CDN, a package
 * an import map names) stay imports. A script that does not bundle stays as it is.
 */
async function withModules(html: string, dir: string): Promise<string> {
  const scripts: { src: string | null; text: string }[] = [];
  let current: { src: string | null; text: string } | null = null;
  new HTMLRewriter()
    .on('script', {
      element(el) {
        current = null;
        if (el.getAttribute('type')?.trim().toLowerCase() !== 'module') return;
        current = { src: el.getAttribute('src'), text: '' };
        scripts.push(current);
      },
      text(chunk) {
        if (current && current.src === null) current.text += chunk.text;
      },
    })
    .transform(html);
  const bundles = await Promise.all(
    scripts.map(async (s, i) => {
      if (s.src !== null) {
        const path = inside(dir, '.', s.src);
        return path ? bundle(dir, join(dir, path)) : null;
      }
      if (!/(?:\bfrom|\bimport)\s*\(?\s*['"]\.{1,2}\//.test(s.text)) return null;
      const entry = join(dir, `.obeya-module-${i}.js`);
      return bundle(dir, entry, { [entry]: s.text });
    }),
  );
  if (bundles.every((b) => b === null)) return html;
  let i = 0;
  return new HTMLRewriter()
    .on('script', {
      element(el) {
        if (el.getAttribute('type')?.trim().toLowerCase() !== 'module') return;
        const code = bundles[i++];
        if (code === null || code === undefined) return;
        el.removeAttribute('src');
        el.setInnerContent(inScript(code), { html: true });
      },
    })
    .transform(html);
}

/**
 * The bundle of a module script, built as Bun builds it for a browser; none where it took in a
 * module whose real path lies outside the artifact's directory (a path out of it, a link, a path a
 * `tsconfig.json` maps a package to). Bun reads those while it builds, but nothing of it leaves.
 */
async function bundle(dir: string, entry: string, files?: Record<string, string>): Promise<string | null> {
  try {
    const r = await Bun.build({
      entrypoints: [entry],
      ...(files ? { files } : {}),
      root: dir,
      target: 'browser',
      format: 'esm',
      packages: 'external',
      external: ['http://*', 'https://*'],
      // a macro (`import … with { type: 'macro' }`) would run code of the artifact here, at the build
      macros: false,
      metafile: true,
      throw: false,
    } as Bun.BuildConfig);
    // a module that loads a stylesheet or splits into chunks needs files the copy does not have
    if (!r.success || r.outputs.length !== 1 || !r.metafile) return null;
    // the modules it read, relative to the working directory; on Windows one on another drive as `../C:/…`
    const root = realpathSync(dir) + sep;
    for (const input of Object.keys(r.metafile.inputs)) {
      // (elsewhere `C:` is a folder like any other, and the module read is the one its path names)
      const path = resolve((process.platform === 'win32' && /^(?:\.\.[\\/])+([A-Za-z]:[\\/].*)$/.exec(input)?.[1]) || input);
      if (files && path === resolve(entry)) continue;
      if (!realpathSync(path).startsWith(root)) return null;
    }
    // the comments naming each module's path, which would tell where the artifact lay on this machine
    const slashes = (path: string) => path.split('\\').join('/');
    const inputs = new Set(Object.keys(r.metafile.inputs).map((input) => `// ${slashes(input)}`));
    return (await r.outputs[0]!.text())
      .split('\n')
      .filter((line) => !inputs.has(slashes(line)))
      .join('\n');
  } catch {
    return null;
  }
}

/**
 * The page with the files its scripts may fetch inside it, as the first script of its head: GET
 * requests through `fetch` and `XMLHttpRequest` for a file of the directory are answered from there.
 */
function withFiles(html: string, dir: string, files: string[]): string {
  const table = Object.fromEntries(
    files.flatMap((f) => {
      const data = read(dir, f);
      return data ? [[f, [Bun.file(f).type, data.toString('base64')]]] : [];
    }),
  );
  const script = `<script>(() => {
  const files = ${jsonInScript(table)};
  const base = new URL('.', location.href);
  const file = (url, method) => {
    if (String(method || 'GET').toUpperCase() !== 'GET') return null;
    let u;
    try { u = new URL(url, document.baseURI); } catch { return null; }
    if (u.origin !== base.origin || !u.pathname.startsWith(base.pathname)) return null;
    let f;
    try { f = files[decodeURIComponent(u.pathname.slice(base.pathname.length))]; } catch { return null; }
    return f && { type: f[0], blob: new Blob([Uint8Array.from(atob(f[1]), (c) => c.charCodeAt(0))], { type: f[0] }) };
  };
  const fetch0 = window.fetch;
  window.fetch = function (input, init) {
    const req = input instanceof Request ? input : null;
    const f = file(req ? req.url : input, (init && init.method) || (req && req.method));
    return f ? Promise.resolve(new Response(f.blob, { headers: { 'content-type': f.type } })) : fetch0.apply(this, arguments);
  };
  const open0 = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    const f = file(url, method);
    return open0.call(this, method, f ? URL.createObjectURL(f.blob) : url, ...rest);
  };
})();</script>`;
  const head = /<head\b[^>]*>/i.exec(html) ?? /<html\b[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  return head ? html.slice(0, head.index + head[0].length) + script + html.slice(head.index + head[0].length) : script + html;
}
