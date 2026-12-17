import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { converseStatus, isConfirmStatus, isDimmedConverse, STRIP_LINGER_MS, stripLinger } from './converse';
import { FRESH, type Line, type View } from './conversing';
import { setLanguage, t } from './strings';

const view = (patch: Partial<View> = {}): View => ({ ...FRESH, phase: 'open', ...patch });
const line = (turn: number, who: 'you' | 'obeya', text: string, to?: string | null): Line => ({ turn, who, text: [text], ...(to !== undefined ? { to } : {}) });

describe('stripLinger', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('stays hidden when idle, loading, or ended', () => {
    let shown = false;
    const l = stripLinger((s) => (shown = s));
    l.update(null);
    expect(shown).toBe(false);
    l.update(FRESH);
    expect(shown).toBe(false);
    l.update(view({ phase: 'open', lines: [] }));
    expect(shown).toBe(false);
    l.update(view({ phase: 'open', lines: [line(1, 'obeya', 'Hi')], over: { why: 'noMic' } }));
    expect(shown).toBe(false);
  });

  test('shows during an exchange and lingers after speaking ends, then hides', () => {
    let shown = false;
    const l = stripLinger((s) => (shown = s));
    const exchange = [line(1, 'you', 'How far is Export?', 'Export'), line(1, 'obeya', 'Ready for review.')];
    l.update(view({ phase: 'thinking', lines: exchange.slice(0, 1) }));
    expect(shown).toBe(true);
    l.update(view({ phase: 'speaking', lines: exchange }));
    expect(shown).toBe(true);
    // returns to open: stays visible for STRIP_LINGER_MS
    l.update(view({ phase: 'open', lines: [...exchange] }));
    expect(shown).toBe(true);
    jest.advanceTimersByTime(STRIP_LINGER_MS - 1);
    expect(shown).toBe(true);
    jest.advanceTimersByTime(1);
    expect(shown).toBe(false);
  });

  test('does not bring stale lines back up when speaking again after linger expired', () => {
    let shown = false;
    const l = stripLinger((s) => (shown = s));
    const oldLines = [line(1, 'obeya', 'Earlier reply.')];
    l.update(view({ phase: 'speaking', lines: oldLines }));
    l.update(view({ phase: 'open', lines: oldLines }));
    jest.advanceTimersByTime(STRIP_LINGER_MS);
    expect(shown).toBe(false);
    // owner begins speaking again: old lines stay hidden until the new utterance is transcribed
    l.update(view({ phase: 'hearing', lines: oldLines }));
    expect(shown).toBe(false);
    // new utterance arrives
    l.update(view({ phase: 'thinking', lines: [line(2, 'you', 'New question')] }));
    expect(shown).toBe(true);
  });

  test('restarts linger when fresh lines arrive in open, and clears immediately when turned off or emptied', () => {
    let shown = false;
    const l = stripLinger((s) => (shown = s));
    const first = [line(1, 'you', 'First')];
    l.update(view({ phase: 'open', lines: first }));
    expect(shown).toBe(true);
    jest.advanceTimersByTime(STRIP_LINGER_MS - 1000);
    // routing update arrives while lingering: full linger starts anew
    l.update(view({ phase: 'open', lines: [line(1, 'you', 'First', 'Export')] }));
    jest.advanceTimersByTime(STRIP_LINGER_MS - 1);
    expect(shown).toBe(true);
    jest.advanceTimersByTime(1);
    expect(shown).toBe(false);
    // cleared immediately when turned off or when words were not for Obeya
    l.update(view({ phase: 'thinking', lines: [line(2, 'you', 'Wait')] }));
    expect(shown).toBe(true);
    l.update(view({ phase: 'open', lines: [] }));
    expect(shown).toBe(false);
    l.update(view({ phase: 'speaking', lines: [line(3, 'obeya', 'Done.')] }));
    expect(shown).toBe(true);
    l.update(null);
    expect(shown).toBe(false);
  });

  test('pauses linger on a cut-in and resumes after a misfire', () => {
    let shown = false;
    const l = stripLinger((s) => (shown = s));
    const lines = [line(1, 'obeya', 'Hello.')];
    l.update(view({ phase: 'speaking', lines }));
    l.update(view({ phase: 'open', lines }));
    jest.advanceTimersByTime(STRIP_LINGER_MS - 500);
    // cut-in pauses the timer
    l.update(view({ phase: 'hearing', lines }));
    jest.advanceTimersByTime(STRIP_LINGER_MS * 2);
    expect(shown).toBe(true);
    // misfire returns to open: lingers again, then hides
    l.update(view({ phase: 'open', lines }));
    jest.advanceTimersByTime(STRIP_LINGER_MS);
    expect(shown).toBe(false);
  });

  test('does not re-show stale lines when a confirmation question lapses', () => {
    let shown = false;
    const l = stripLinger((s) => (shown = s));
    const lines = [line(1, 'obeya', 'Approve Export?')];
    l.update(view({ phase: 'speaking', lines, question: 'Approve Export?' }));
    l.update(view({ phase: 'open', lines, question: 'Approve Export?' }));
    jest.advanceTimersByTime(STRIP_LINGER_MS);
    expect(shown).toBe(false);
    // question lapses 45s later with lines unchanged
    l.update(view({ phase: 'open', lines, question: null }));
    expect(shown).toBe(false);
  });
});

describe('converse status and visual flags', () => {
  afterEach(() => setLanguage('de', []));

  test('status text, confirm accent and dimmed flag follow phase and held state', () => {
    setLanguage('en', []);
    expect(converseStatus(FRESH)).toBe(t.converse.loading);
    expect(isDimmedConverse(FRESH)).toBe(true);
    expect(converseStatus({ ...FRESH, installing: 790 })).toBe(t.converse.installing(790));

    const asleep = view({ phase: 'asleep' });
    expect(converseStatus(asleep)).toBe(t.converse.asleep);
    expect(isDimmedConverse(asleep)).toBe(true);

    const held = view({ held: 'video', question: 'Approve?' });
    expect(converseStatus(held)).toBe(t.converse.held.video);
    expect(isDimmedConverse(held)).toBe(true);
    expect(isConfirmStatus(held)).toBe(false);

    const confirmSpeaking = view({ phase: 'speaking', question: 'Approve?' });
    expect(converseStatus(confirmSpeaking)).toBe(t.converse.openSpeaking);
    expect(isConfirmStatus(confirmSpeaking)).toBe(false);

    const confirmWaiting = view({ phase: 'open', question: 'Approve?' });
    expect(converseStatus(confirmWaiting)).toBe(t.converse.confirm);
    expect(isConfirmStatus(confirmWaiting)).toBe(true);
    expect(isDimmedConverse(confirmWaiting)).toBe(false);

    const hearing = view({ phase: 'hearing', question: 'Approve?' });
    expect(converseStatus(hearing)).toBe(t.converse.hearing);
    expect(isConfirmStatus(hearing)).toBe(false);
  });

  test('desktop tooltip, discoverability hint and help entry exist in both languages', () => {
    for (const lang of ['de', 'en'] as const) {
      setLanguage(lang, []);
      expect(t.voice.holdOrConverse.length).toBeGreaterThan(0);
      expect(t.converse.hint.length).toBeGreaterThan(0);
      const voiceSection = t.help.sections.at(-1)!;
      expect(voiceSection.rows.some((r) => r.text.toLowerCase().includes(lang === 'de' ? 'gesprächsmodus' : 'conversation mode'))).toBe(true);
    }
  });
});
