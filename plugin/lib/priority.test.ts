import { describe, expect, test } from 'bun:test';
import { backgroundArgv, runBackgroundSync } from './priority.ts';

describe('backgroundArgv', () => {
  test('macOS clamps to utility QoS and adds nice only when below nice 5', () => {
    expect(backgroundArgv(['ffmpeg', '-i', 'a'], { platform: 'darwin', nice: '/usr/bin/nice', taskpolicy: '/usr/sbin/taskpolicy', current: 0 })).toEqual([
      '/usr/bin/nice',
      '-n',
      '5',
      '/usr/sbin/taskpolicy',
      '-c',
      'utility',
      'ffmpeg',
      '-i',
      'a',
    ]);
    // already at nice 5 (inside a worker): no redundant nice call
    expect(backgroundArgv(['ffmpeg', '-i', 'a'], { platform: 'darwin', nice: '/usr/bin/nice', taskpolicy: '/usr/sbin/taskpolicy', current: 5 })).toEqual([
      '/usr/sbin/taskpolicy',
      '-c',
      'utility',
      'ffmpeg',
      '-i',
      'a',
    ]);
    // already wrapped with taskpolicy: not wrapped twice
    expect(backgroundArgv(['/usr/sbin/taskpolicy', '-c', 'utility', 'ffmpeg'], { platform: 'darwin', nice: '/usr/bin/nice', taskpolicy: '/usr/sbin/taskpolicy', current: 5 })).toEqual([
      '/usr/sbin/taskpolicy',
      '-c',
      'utility',
      'ffmpeg',
    ]);
    // without taskpolicy: still lowers with nice
    expect(backgroundArgv(['ffmpeg'], { platform: 'darwin', nice: '/usr/bin/nice', taskpolicy: null, current: 0 })).toEqual(['/usr/bin/nice', '-n', '5', 'ffmpeg']);
  });

  test('Linux lowers to nice 10 when not already there', () => {
    expect(backgroundArgv(['ffmpeg'], { platform: 'linux', nice: '/usr/bin/nice', taskpolicy: null, current: 0 })).toEqual(['/usr/bin/nice', '-n', '10', 'ffmpeg']);
    expect(backgroundArgv(['ffmpeg'], { platform: 'linux', nice: '/usr/bin/nice', taskpolicy: null, current: 5 })).toEqual(['/usr/bin/nice', '-n', '5', 'ffmpeg']);
    expect(backgroundArgv(['ffmpeg'], { platform: 'linux', nice: '/usr/bin/nice', taskpolicy: null, current: 10 })).toEqual(['ffmpeg']);
  });

  test('Windows leaves argv unchanged', () => {
    expect(backgroundArgv(['ffmpeg', '-version'], { platform: 'win32', nice: null, taskpolicy: null, current: 0 })).toEqual(['ffmpeg', '-version']);
  });
});

test('runBackgroundSync runs a child cleanly and returns its output', () => {
  const r = runBackgroundSync(process.execPath, ['-e', 'console.log("ok")'], { encoding: 'utf8' });
  expect(r.status).toBe(0);
  expect(r.stdout.trim()).toBe('ok');
});
