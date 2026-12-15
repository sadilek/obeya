// What Tailscale's CLI would answer, for tests (`tailscaleHere` and `fakeTailscale` in testing.ts): in
// a module of its own, which the stand-in program loads outside a test run.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A call of the CLI with `args` (`input` on its stdin): `status --json` answers `<dir>/status.json`
 * (as `tailscaleStatus` writes it), `serve status --json`, `serve --bg --https=<port> <target>` and
 * `serve set-raw` (the config on stdin) read and change `<dir>/serve.json`. While `<dir>/fail`
 * exists, `serve` fails with its text on stderr. Each call is appended to `<dir>/calls`.
 */
export function answerTailscale(dir: string, args: string[], input = ''): { code: number; stdout: string; stderr: string } {
  const at = (file: string) => join(dir, file);
  const said = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  appendFileSync(at('calls'), `${args.join(' ')}\n`);
  const status = readFileSync(at('status.json'), 'utf8');
  const config = existsSync(at('serve.json')) ? JSON.parse(readFileSync(at('serve.json'), 'utf8')) : {};
  if (args[0] === 'status') return said(status);
  if (args[0] !== 'serve') return said();
  if (args[1] === 'status') return said(JSON.stringify(config));
  if (existsSync(at('fail'))) return { code: 1, stdout: '', stderr: readFileSync(at('fail'), 'utf8') };
  if (args[1] === 'set-raw') {
    writeFileSync(at('serve.json'), input);
    return said();
  }
  const port = args.find((a) => a.startsWith('--https='))!.slice('--https='.length);
  const name = JSON.parse(status).Self.DNSName.replace(/\.$/, '');
  config.TCP = { ...config.TCP, [port]: { HTTPS: true } };
  config.Web = { ...config.Web, [`${name}:${port}`]: { Handlers: { '/': { Proxy: args.at(-1) } } } };
  writeFileSync(at('serve.json'), JSON.stringify(config));
  return said();
}
