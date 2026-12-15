// A session's forwards on a real OpenSSH (design: Hosts): an sshd of the test's own on this machine,
// which is the host. The stand-in for `ssh` (`fakeSsh`) ties a forward's life to its command and so
// cannot show what OpenSSH's connection sharing does: a forward asked of a shared connection stays
// with it after its command ended. Skipped where this machine has no OpenSSH server that runs
// without root.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { accepts, freePort, registerHost, type SshHost } from './hosts';
import { removeDir, until } from './testing';

const SSHD = ['/usr/sbin/sshd', '/usr/local/sbin/sshd', '/opt/homebrew/sbin/sshd'].find((p) => existsSync(p));
const runs = process.platform !== 'win32' && !!SSHD && spawnSync('ssh', ['-V']).status === 0;

let dir: string;
/** This machine's ssh with the test's config in place of the owner's. */
let program: string;
let sshd: ChildProcess | undefined;
let host: SshHost | undefined;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  if (!runs) return;
  // the shared connection's socket lies in it, whose path has a limit of about 100 bytes: too short for the temporary directory's on a Mac
  dir = realpathSync(mkdtempSync('/tmp/obeya-openssh-'));
  mkdirSync(join(dir, 'there'));
  for (const key of ['host', 'client']) spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(dir, key)]);
  spawnSync('cp', [join(dir, 'client.pub'), join(dir, 'authorized_keys')]);
  const port = (await freePort(0))!;
  writeFileSync(
    join(dir, 'sshd_config'),
    [
      `Port ${port}`,
      'ListenAddress 127.0.0.1',
      `HostKey ${join(dir, 'host')}`,
      `AuthorizedKeysFile ${join(dir, 'authorized_keys')}`,
      `PidFile ${join(dir, 'sshd.pid')}`,
      'UsePAM no',
      'PasswordAuthentication no',
      'KbdInteractiveAuthentication no',
      'StrictModes no',
      'AllowTcpForwarding yes',
      // a home and a login shell of the test's own there: the owner's start-up files stay out of it
      `SetEnv HOME=${join(dir, 'there')} SHELL=/bin/sh`,
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'ssh_config'),
    [
      'Host box',
      '  HostName 127.0.0.1',
      `  Port ${port}`,
      `  IdentityFile ${join(dir, 'client')}`,
      '  IdentitiesOnly yes',
      '  StrictHostKeyChecking no',
      `  UserKnownHostsFile ${join(dir, 'known_hosts')}`,
      '',
    ].join('\n'),
  );
  program = join(dir, 'ssh');
  writeFileSync(program, `#!/bin/sh\nexec ssh -F ${JSON.stringify(join(dir, 'ssh_config'))} "$@"\n`, { mode: 0o755 });
  sshd = spawn(SSHD!, ['-D', '-f', join(dir, 'sshd_config'), '-E', join(dir, 'sshd.log')], { stdio: 'ignore' });
  const started = Date.now();
  while (!(await accepts(port)) && Date.now() - started < 5000 && sshd.exitCode === null) await Bun.sleep(50);
  if (spawnSync(program, ['-o', 'BatchMode=yes', 'box', 'true']).status !== 0) return;
  host = registerHost({ name: `openssh${port}`, ssh: 'box', home: join(dir, 'home'), program, patience: 5000, sockets: dir });
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('here') });
});

afterAll(async () => {
  if (!runs) return;
  void server?.stop(true);
  // the shared connection outlives the server it is to: it is told to end
  spawnSync(program, ['-o', `ControlPath=${join(dir, '%C')}`, '-O', 'exit', 'box'], { stdio: 'ignore' });
  if (sshd && sshd.exitCode === null && sshd.signalCode === null) {
    const ended = new Promise((r) => sshd!.once('exit', r));
    sshd.kill();
    await ended;
  }
  await removeDir(dir);
});

/** A session there that runs until its stdin closes, with `forwards`; settles with ssh's exit code. */
function session(forwards: string[]) {
  const p = host!.session({ forwards, login: false })({ command: 'sh', args: ['-c', 'cat >/dev/null'], env: {}, signal: new AbortController().signal });
  const exited = new Promise<number | null>((r) => p.on('exit', (code) => r(code)));
  return { p, exited };
}

describe.skipIf(!runs)('a session on a host over OpenSSH', () => {
  test("ends its forwards as it ends, so a later session there gets the same port", async () => {
    if (!host) return console.warn('no OpenSSH server would run here: skipped');
    // a command first, as in Obeya: the shared connection is there before any session
    expect((await host.run('true')).code).toBe(0);
    const there = (await freePort(0))!;
    const forward = `127.0.0.1:${there}:127.0.0.1:${server.port}`;

    const first = session([forward]);
    // without keep-alive: ssh ends only once the connections through its forwards have
    const answer = () => fetch(`http://127.0.0.1:${there}/`, { headers: { connection: 'close' } }).then((r) => r.text(), () => '');
    await until(async () => (await answer()) === 'here', 15_000);
    first.p.stdin.end();
    expect(await first.exited).toBe(0);
    // the port there is free again once the session ended, not held by the shared connection
    await until(async () => !(await accepts(there)), 5000);

    const second = session([forward]);
    await until(async () => await accepts(there), 15_000);
    second.p.stdin.end();
    expect(await second.exited).toBe(0);
  }, 40_000);
});
