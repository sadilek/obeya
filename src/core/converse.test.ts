import { describe, expect, test } from 'bun:test';
import { brokenOff, firstClause, markupAt, ownVoice, routeOf, sentenceComplete, sentences, settledOn, startsOver, takesBack, yesOrNo } from './converse';

test('a reply says with its tag where the words go, once enough of it is there', () => {
  expect(routeOf('@s', false)).toBeNull();
  expect(routeOf('@say', false)).toBeNull();
  expect(routeOf('@say Two cards', false)).toEqual({ route: { to: 'say' }, rest: 'Two cards' });
  expect(routeOf('@say — Two cards', false)).toEqual({ route: { to: 'say' }, rest: 'Two cards' });
  expect(routeOf('@agent', true)).toEqual({ route: { to: 'agent' }, rest: '' });
  expect(routeOf('@ask Let me check the plan.', false)).toEqual({ route: { to: 'ask' }, rest: 'Let me check the plan.' });
  expect(routeOf('@ask', true)).toEqual({ route: { to: 'ask' }, rest: '' });
  expect(routeOf('@ask', false)).toBeNull();
  // a number may still go on
  expect(routeOf('@approve K1', false)).toBeNull();
  expect(routeOf('@approve K12\n', false)).toEqual({ route: { to: 'approve', card: 12 }, rest: '' });
  expect(routeOf('@stop 4', true)).toEqual({ route: { to: 'stop', card: 4 }, rest: '' });
  // what follows a card that opens is spoken; a look-up is answered only once its result is there
  expect(routeOf('@open K7 — Here it is.', false)).toEqual({ route: { to: 'open', card: 7 }, rest: 'Here it is.' });
  expect(routeOf('@read K7 and', true)).toEqual({ route: { to: 'read', card: 7 }, rest: '' });
  expect(routeOf('@usage', true)).toEqual({ route: { to: 'usage' }, rest: '' });
  expect(routeOf('@close Done.', false)).toEqual({ route: { to: 'close' }, rest: 'Done.' });
  // without one, or with one that does not exist, it is an answer
  expect(routeOf('Two cards', false)).toEqual({ route: { to: 'say' }, rest: 'Two cards' });
  expect(routeOf('@unknown Two cards', true)).toEqual({ route: { to: 'say' }, rest: 'Two cards' });
  expect(routeOf('  ', true)).toBeNull();
  // markup is no answer before it is whole
  expect(routeOf('<', false)).toBeNull();
});

test('a tag that passes words on names in brackets what of the field goes with them', () => {
  expect(routeOf('@agent [1]', true)).toEqual({ route: { to: 'agent', take: { shots: [1] } }, rest: '' });
  // the route is known once the brackets close
  expect(routeOf('@agent [1', false)).toBeNull();
  expect(routeOf('@obeya [2 text]', false)).toEqual({ route: { to: 'obeya', take: { shots: [2], text: true } }, rest: '' });
  expect(routeOf('@ask [screenshot 1, quote] Let me look at it.', false)).toEqual({ route: { to: 'ask', take: { shots: [1], quote: true } }, rest: 'Let me look at it.' });
  expect(routeOf('@agent [screenshots 1 and 2]', true)).toEqual({ route: { to: 'agent', take: { shots: [1, 2] } }, rest: '' });
  // brackets with other words are no choice: nothing of the field goes
  expect(routeOf('@ask [I see 2 errors in the text] Let me check.', true)).toEqual({ route: { to: 'ask' }, rest: '[I see 2 errors in the text] Let me check.' });
  expect(routeOf('@ask (1) Let me check.', true)).toEqual({ route: { to: 'ask' }, rest: '(1) Let me check.' });
  // nothing in them takes nothing; other tags take nothing
  expect(routeOf('@agent []', true)).toEqual({ route: { to: 'agent' }, rest: '' });
  expect(routeOf('@say [1] It shows the login.', true)).toEqual({ route: { to: 'say' }, rest: '[1] It shows the login.' });
});

test('a canvas to go to is named in brackets or quotes, and what follows is spoken', () => {
  expect(routeOf('@canvas [Irrigation Controller] Here it is.', false)).toEqual({ route: { to: 'canvas', canvas: 'Irrigation Controller' }, rest: 'Here it is.' });
  expect(routeOf('@canvas “Super 59” — Da ist sie.', false)).toEqual({ route: { to: 'canvas', canvas: 'Super 59' }, rest: 'Da ist sie.' });
  expect(routeOf('@canvas [Website]', true)).toEqual({ route: { to: 'canvas', canvas: 'Website' }, rest: '' });
  // the name may still go on
  expect(routeOf('@canvas [Irrig', false)).toBeNull();
  expect(routeOf('@canvas', false)).toBeNull();
  // without brackets, the whole line names it
  expect(routeOf('@canvas Website', true)).toEqual({ route: { to: 'canvas', canvas: 'Website' }, rest: '' });
});

test('markup is found where a reply turns into a tool call written as text', () => {
  expect(markupAt('<parameter name="tag">@say</parameter> </invoke> Error: invalid parameters')).toBe(0);
  expect(markupAt('@say Yes. <invoke name="say">')).toBe(10);
  expect(markupAt('@say <function_calls>')).toBe(5);
  expect(markupAt('<|channel|>final<|message|>@say Yes.')).toBe(0);
  expect(markupAt('@say <tool_call>{"name": "say"}</tool_call>')).toBe(5);
  // words with angle brackets are words
  expect(markupAt('@say Three is < four, and “<Button> shows” is done.')).toBe(-1);
  expect(markupAt('@say The parameters card is done.')).toBe(-1);
});

test('a sentence in which the answerer talks about its tags or instructions starts it over', () => {
  expect(startsOver('Wait, the tag must be only @say followed by spoken text.')).toBe(true);
  expect(startsOver('Details need the card’s text, so use @read K3.')).toBe(true);
  expect(startsOver('@read K3')).toBe(true);
  expect(startsOver('Correct response: the question asks what the agent works on.')).toBe(true);
  expect(startsOver('I used the wrong tag.')).toBe(true);
  expect(startsOver('Per my instructions, I only know the title.')).toBe(true);
  // an answer, a card's title with a tag in it, an address
  expect(startsOver('The release card waits for the tag to be pushed.')).toBe(false);
  expect(startsOver('“Mention @say in the docs” is done.')).toBe(false);
  expect(startsOver('Write to support@say.example, it says.')).toBe(false);
  expect(startsOver('The instructions in the plan are clear.')).toBe(false);
});

test('after starting over, the last tag that changes nothing is the one it settles on', () => {
  const aside = 'Wait, the tag must be only @say followed by spoken text. Correct response: details need the card’s text, so use @read K3.\n\n@read K3';
  expect(settledOn(aside)).toEqual({ to: 'read', card: 3 });
  expect(settledOn('I should have used @ask, not @say.')).toEqual({ to: 'ask' });
  expect(settledOn('Correction: @canvas [Shop] Here it is.')).toEqual({ to: 'canvas', canvas: 'Shop' });
  // what does something to a card, or passes the owner's words on, is not done on second thoughts
  expect(settledOn('Wait, this needs @approve K4.')).toBeUndefined();
  expect(settledOn('The right tag is @obeya.')).toBeUndefined();
  expect(settledOn('Wait, the tag must be only @say.')).toBeUndefined();
  // a canvas without brackets would take the rest of the line for its name
  expect(settledOn('Use @canvas Shop, then.')).toBeUndefined();
});

test('sentences end where one is said to end', () => {
  expect(sentences('It runs. And the ', false)).toEqual({ done: ['It runs.'], rest: 'And the ' });
  expect(sentences('Am 3. Mai, z. B. früh. Dann', false)).toEqual({ done: ['Am 3. Mai, z. B. früh.'], rest: 'Dann' });
  expect(sentences('Since 2026. Then', false).done).toEqual(['Since 2026.']);
  expect(sentences('“Export” is done!', true)).toEqual({ done: ['“Export” is done!'], rest: '' });
  expect(sentences('', true)).toEqual({ done: [], rest: '' });
  // none ends inside a card's title, nor before its quote is closed
  expect(sentences('Die Karte „Warum hängt der Build? Fix v2. Then ship“ läuft. Und', false)).toEqual({ done: ['Die Karte „Warum hängt der Build? Fix v2. Then ship“ läuft.'], rest: 'Und' });
  expect(sentences('Die Karte „Fix it. Then', false)).toEqual({ done: [], rest: 'Die Karte „Fix it. Then' });
  // a sentence quoted whole goes on into the next: what is read as one is never cut
  expect(sentences('Er sagt „Fertig.“ Dann geht es weiter.', true).done).toEqual(['Er sagt „Fertig.“ Dann geht es weiter.']);
});

describe('a yes or a no', () => {
  test.each(['Ja.', 'Ja, bitte', 'Yes!', 'Yeah, bitter', 'Okay, mach das', 'Go ahead', 'Sure', 'Yes, please do it', 'Okay then', 'Mach das'])('%p is a yes', (s) => expect(yesOrNo(s)).toBe(true));
  test.each(['Nein.', 'Nee, lieber nicht', 'No', 'Ja nicht!', 'Don’t', 'Stopp', 'Yes, no, wait'])('%p is a no', (s) => expect(yesOrNo(s)).toBe(false));
  test.each(['', 'Was hat sich geändert?', 'Januar', 'Ja also das mit dem Export ist mir noch unklar', 'Jahrelang schon', 'Ja, aber später', 'Please keep it.', 'Please undo that', 'Okay, what changed?', 'Ja, oder?', 'Yes, approve the other one', 'Bitte', 'Okay, lass mal', 'Ja?'])('%p is neither', (s) => expect(yesOrNo(s)).toBeNull());
});

test('naming the action agrees to it, and to no other', () => {
  expect(yesOrNo('Yes, stop it.', ['stop'])).toBe(true);
  expect(yesOrNo('Ja, stopp das', ['stop'])).toBe(true);
  expect(yesOrNo('Don’t stop it', ['stop'])).toBe(false);
  expect(yesOrNo('Yes, stop it.', ['approve'])).toBe(false);
  expect(yesOrNo('Ja, gib es frei.', ['approve'])).toBe(true);
  expect(yesOrNo('Delete it', ['approve'])).toBeNull();
  expect(yesOrNo('Delete it', ['delete'])).toBe(true);
  expect(yesOrNo('Delete it', ['delete', 'approve'])).toBeNull();
});

test('the plainest words take back what went out last', () => {
  for (const s of ['Nimm das zurück.', 'Nein, mach das bitte rückgängig', 'Undo', 'Undo that, please', 'Take it back']) expect(takesBack(s)).toBe(true);
  for (const s of ['Nimm das zurück in die Planung', 'Undo button missing', 'Zurück']) expect(takesBack(s)).toBe(false);
});

describe("Obeya's own voice out of the loudspeakers", () => {
  const saying = 'The export is waiting for you. It writes CSV files now.';
  test('is known by its words, also with one misheard or missing', () => {
    expect(ownVoice('export is waiting for you', saying)).toBe(true);
    expect(ownVoice('The expert is waiting for you, it writes', saying)).toBe(true);
  });
  test('is not what the owner says into it', () => {
    expect(ownVoice('Wait, does it write Excel too?', saying)).toBe(false);
    expect(ownVoice('stop the export', saying)).toBe(false);
    expect(ownVoice('', saying)).toBe(false);
    expect(ownVoice('Yes', 'Yes, it runs.')).toBe(false);
  });
});

describe('sentenceComplete', () => {
  test('recognises finished sentences and short explicit replies', () => {
    for (const s of ['Welche Karten warten auf mich?', 'Gib das Login frei.', 'What is running?', 'Yes', 'Ja.', 'Nein', 'Nimm das zurück', 'Undo that']) {
      expect(sentenceComplete(s)).toBe(true);
    }
  });

  test('waits on unfinished utterances, dangling connectors, and ellipses', () => {
    for (const s of ['', 'Welche Karten warten', 'Leg eine neue Aufgabe an für.', 'Starte die Karte und.', 'Create a task for.', 'Also...', 'Hmm…']) {
      expect(sentenceComplete(s)).toBe(false);
    }
  });
});

describe('brokenOff', () => {
  test('knows words no sentence ends on, with the full stop the speech recognition puts after a pause', () => {
    for (const s of ['Tell that new task that it shall analyze the', 'Tell that new task that it shall analyze the.', 'Create a card for the export and', 'Sag dem Agenten, dass', 'Das betrifft eine.', 'Use a', 'Leg sie an, aber', 'Ähm.']) {
      expect(brokenOff(s)).toBe(true);
    }
  });

  test('leaves what may be finished to the answerer', () => {
    for (const s of ['When the live mode is on.', 'Schalt es ein.', 'Take plan A.', 'Ist gut, oder?', 'And?', 'Und?', 'Create a task for', 'Yes, but.', '']) {
      expect(brokenOff(s)).toBe(false);
    }
  });
});

test("a long first sentence starts with its first clause, but not inside a card's title", () => {
  expect(firstClause('Ja, die Karte „Live mode: a spoken yes“ läuft gerade, ihr Agent')).toEqual({ head: 'Ja, die Karte „Live mode: a spoken yes“ läuft gerade,', next: 'Ja, die Karte „Live mode: a spoken yes“ läuft gerade, '.length });
  // its title not closed yet: nothing to say yet
  expect(firstClause('Ja, die Karte „Live mode: a spoken')).toBeUndefined();
  expect(firstClause('The export, as you asked, runs')).toEqual({ head: 'The export, as you asked,', next: 'The export, as you asked, '.length });
  expect(firstClause('Ja, gut.')).toBeUndefined();
});
