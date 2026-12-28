/** The file of `files` the request names (`<base><name>`), as one that never changes under its address, or 404. */
export function serveEmbedded(req: Request, base: string, files: Record<string, string>): Response {
  const at = new URL(req.url).pathname;
  const name = at.startsWith(base) ? at.slice(base.length) : '';
  const path = Object.hasOwn(files, name) ? files[name] : undefined;
  if (!path) return new Response('not found', { status: 404 });
  const type = name.endsWith('.wasm') ? 'application/wasm' : /\.m?js$/.test(name) ? 'text/javascript; charset=utf-8' : 'application/octet-stream';
  return new Response(Bun.file(path), { headers: { 'content-type': type, 'cache-control': 'max-age=31536000, immutable' } });
}
