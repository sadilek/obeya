// The conversation mode (prototype) to try by hand, over real loudspeakers: stages a scratch Obeya
// with a few cards and real agents, and opens it in Chrome or in the Mac app's window.
//
//   bun scripts/try-conversation.ts chrome
//   bun scripts/try-conversation.ts app      builds the app's shell first (a few minutes the first time)
//   bun scripts/try-conversation.ts log      the measured turns of the last one
//
// Nothing of it touches the Obeya on port 4417. It ends by itself after 30 minutes without use.

import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const HOME_OF = join(tmpdir(), 'obeya-try-conversation.json');
const where = process.argv[2];
if (where === 'log') {
  const { dir } = JSON.parse(readFileSync(HOME_OF, 'utf8')) as { dir: string };
  for (const line of readFileSync(join(dir, 'home', 'conversation.jsonl'), 'utf8').trim().split('\n')) {
    const t = JSON.parse(line) as Record<string, unknown>;
    console.log(`${String(t.firstSound ?? '–').padStart(6)} ms  ${t.interrupted ? 'cut off  ' : '         '}${t.speaker === 'owner' ? 'you' : 'Obeya'}: ${t.transcript}\n${' '.repeat(20)}→ ${t.to}: ${t.reply}`);
  }
  process.exit();
}
if (where !== 'chrome' && where !== 'app') {
  console.error('usage: bun scripts/try-conversation.ts <chrome|app|log>');
  process.exit(1);
}
const stage = join(mkdtempSync(join(tmpdir(), 'obeya-try-')), 'stage.json');
writeFileSync(
  stage,
  JSON.stringify({
    name: 'Shop',
    language: 'de',
    conversation: 'de',
    files: { 'README.md': '# Shop\n\nEin kleiner Laden für Gartengeräte. Die Seiten für Kunden liegen in `docs/`.\n', 'docs/versand.md': '# Versand\n\nWir versenden innerhalb von zwei Werktagen.\n', '.obeya/settings.json': '{ "land": "main" }\n' },
    cards: [
      { key: 'R', title: 'Rückgabe', body: 'Schreib docs/rueckgabe.md: die Seite über Rückgaben, die Kunden lesen. Die Frist ist 14 Tage, den Rückversand zahlen wir. Nimm den Ton aus docs/versand.md. Sonst ändert sich nichts.', x: 60, y: 120 },
      { key: 'L', title: 'Login', body: 'Anmelden mit E-Mail und Passwort.', x: 440, y: 120, state: 'waiting', need: 'question', question: { text: 'Wie lang muss ein Passwort mindestens sein?', options: ['8 Zeichen', '12 Zeichen'] }, createdAgo: '1h' },
      { key: 'P', title: 'Rechnung als PDF', body: 'Zu jeder Bestellung eine Rechnung drucken.', x: 820, y: 120, createdAgo: '2h' },
    ],
  }),
);
const staging = Bun.spawnSync(['bun', join(ROOT, 'scripts/scratch-obeya.ts'), stage, '--real-workers'], { cwd: ROOT, stderr: 'inherit' });
const staged = JSON.parse(staging.stdout.toString().trim().split('\n').at(-1)!) as { url: string; port: number; dir: string };
writeFileSync(HOME_OF, JSON.stringify(staged));
console.log(`Obeya to try it on runs on port ${staged.port}; end it with: bun scripts/scratch-obeya.ts --stop ${staged.port}`);
const argv = where === 'chrome' ? ['open', '-a', 'Google Chrome', staged.url] : ['bun', join(ROOT, 'scripts/app.ts')];
const run = Bun.spawn(argv, { cwd: ROOT, stdio: ['inherit', 'inherit', 'inherit'], env: { ...process.env, OBEYA_HOME: join(staged.dir, 'home') } });
process.exit(await run.exited);
