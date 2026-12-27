// Errands: something small the owner wants done at once, which the agent that looks things up does
// without a card. What is an errand and what a task is the Coordinator's to say (commands.live.test.ts).

import { beforeEach, describe, expect, test } from 'bun:test';
import type { Notice } from '../core/types';
import { answersDir } from './answers';
import { board, canvas, dir, eachTest, main, restart, runtime, say, settle } from './canvas-fixture';
import { until } from './testing';

eachTest({ files: { 'docs/plan/shop.md': '# Shop\n\n## Workstreams\n\n- [ ] **W1:** Cart.\n' }, repo: { git: false }, deps: () => ({ limitMargin: 10 }) });

let notices: Notice[];
const listen = () => board().onNotice((n) => notices.push(n));
beforeEach(() => {
  notices = [];
  listen();
});

const push = { do: 'errand', title: 'Push main', text: 'Push the commits on main that GitHub does not have yet.' };
const agent = () => runtime.withTool('answer_owner').at(-1)!;
const latest = () => board().snapshot().talk.at(-1)!;
/** The owner's words become the errand `action`, whose undo window passed; its agent has begun, in the session `session`. */
async function sent(words: string, action: Record<string, unknown> = push, session?: string) {
  const before = runtime.withTool('answer_owner').length;
  const { heard, brief } = await say(words, {}, 'act', { actions: [action], confirm: 'I am pushing main.' });
  const { id } = latest();
  canvas.commander.arm(heard.token!);
  await until(() => runtime.withTool('answer_owner').length > before);
  if (session) agent().emit({ type: 'session', id: session });
  return { id, brief, a: agent() };
}
const answered = async (a: ReturnType<typeof agent>, args: Record<string, unknown>) => {
  const r = a.call('answer_owner', args);
  a.emit({ type: 'idle' });
  await settle();
  return r;
};

describe('an errand', () => {
  test('waits for "Undo", then an agent does it in the checkout, and its answer says it is done', async () => {
    const { heard } = await say('okay, push', {}, 'act', { actions: [push], confirm: 'I am pushing main.' });
    // confirmed like any command; nothing runs yet
    expect(heard.confirm).toBe('I am pushing main.');
    expect(heard.token).toBeString();
    expect(runtime.withTool('answer_owner')).toHaveLength(0);
    expect(latest()).toMatchObject({ said: 'okay, push', reply: 'I am pushing main.' });
    expect(latest().question).toBeUndefined();
    canvas.commander.arm(heard.token!);
    await until(() => runtime.withTool('answer_owner').length === 1);
    const a = agent();
    expect(a.spec.cwd).toBe(main);
    expect(a.spec.readOnly).toBeUndefined();
    expect(a.inbox[0]).toContain('The owner said: "okay, push"');
    expect(a.inbox[0]).toContain('What to do, as Obeya understood it: Push the commits on main that GitHub does not have yet.');
    expect(a.inbox[0]).toContain(`the owner's checkout of which is ${main}`);
    expect(a.spec.system).toContain('It changes no file in a repository and makes no commit there');
    expect(latest()).toMatchObject({ question: 'Push main', errand: { task: push.text } });
    // how it ended belongs to the answer
    expect(a.call('answer_owner', { text: 'One commit is on GitHub.' })).toContain('say in outcome how it ended');
    expect(await answered(a, { text: 'One commit is on GitHub.', outcome: 'done' })).toContain('Delivered');
    expect(latest()).toMatchObject({ answer: 'One commit is on GitHub.', errand: { outcome: { done: true } }, unread: true });
    expect(notices.at(-1)).toMatchObject({ text: 'One commit is on GitHub.' });
    // no card came of it
    expect(board().items().filter((i) => i.kind !== 'project' && i.source !== 'plan')).toEqual([]);
    const next = await say('thanks', {}, 'reply', { confirm: 'You are welcome.' });
    expect(next.brief).toContain('to the errand “Push main”, which is done, came in and was shown to them');
  });

  test('taken back, it never happens', async () => {
    const { heard } = await say('push', {}, 'act', { actions: [push], confirm: 'I am pushing main.' });
    canvas.commander.arm(heard.token!, 20);
    expect(canvas.commander.undo(heard.token!)).toBe(true);
    await settle(40);
    expect(runtime.withTool('answer_owner')).toHaveLength(0);
    expect(latest()).toMatchObject({ undone: true });
  });

  test('needs its title and text, one to an act, and a known answer to follow up on', async () => {
    const act = async (...actions: Record<string, unknown>[]) => (await say('push', {}, 'act', { actions, confirm: 'x' })).result;
    expect(await act({ do: 'errand', title: 'Push main' })).toContain('the text (what to do, in full) is missing');
    expect(await act({ do: 'errand', text: 'Push.' })).toContain('the title (a few words on what is done) is missing');
    expect(await act(push, push)).toContain('one errand in an act');
    expect(await act({ ...push, follows: 'A99' })).toContain('unknown answer A99');
    expect(await act({ ...push, card: 'K99' })).toContain('no card K99');
    expect(await act({ do: 'as_task', follows: 'A99' })).toContain('unknown answer A99');
  });

  test('larger than thought, its answer says what was not done, and "Start as task" makes it a task with the conversation', async () => {
    const { id, a } = await sent('push');
    await answered(a, { text: 'GitHub has three commits that are missing here. Nothing was pushed.', outcome: 'not_done', label: 'Not pushed.' });
    expect(latest().errand!.outcome).toEqual({ done: false, label: 'Not pushed' });
    const card = canvas.threadAsTask(id);
    expect(card).toMatchObject({ kind: 'task', title: 'Push main' });
    // a second click finds the task it became
    expect(canvas.threadAsTask(id).id).toBe(card.id);
    await until(() => runtime.withTool('ready_for_review').length === 1);
    const task = runtime.withTool('ready_for_review')[0]!.inbox[0]!;
    expect(task).toContain(`This card was something small the owner asked Obeya to do at once, without a task, then made a task: ${push.text}`);
    expect(task).toContain('It was not done, or only in part');
    expect(task).toContain('The owner: "push"');
    expect(task).toContain('Obeya: GitHub has three commits that are missing here. Nothing was pushed.');
    expect(latest().movedTo).toBe(card.id);
  });

  test('"make it a task" in the owner\'s words does the same', async () => {
    const { id, a } = await sent('push');
    await answered(a, { text: 'GitHub has other commits.', outcome: 'not_done', label: 'Not pushed' });
    const { heard, brief } = await say('make it a task', {}, 'act', { actions: [{ do: 'as_task', follows: `A${id}` }], confirm: 'It is a task now.' });
    expect(brief).toContain('to the errand “Push main”, which was not done, or not all of it (Not pushed),');
    canvas.commander.arm(heard.token!);
    await until(() => board().items().some((i) => i.title === 'Push main'));
    await until(() => !!latest().created);
    expect(latest().created).toMatchObject([{ title: 'Push main' }]);
    expect((await say('a task, please', {}, 'act', { actions: [{ do: 'as_task', follows: `A${id}` }], confirm: 'x' })).result).toContain('"Push main" already');
  });

  test('one that ends without saying so counts as not done, and so does one that fails', async () => {
    const { a } = await sent('push');
    a.emit({ type: 'text', text: 'Pushed, I think.' });
    a.emit({ type: 'idle' });
    await settle();
    expect(latest()).toMatchObject({ answer: 'Pushed, I think.', errand: { outcome: { done: false } } });
    const { a: b } = await sent('push again');
    b.emit({ type: 'error', message: 'boom' });
    await settle();
    // not begun a second time
    expect(agent()).toBe(b);
    expect(latest()).toMatchObject({ answer: board().t.answer.errandFailed('boom'), errand: { outcome: { done: false } } });
  });

  test('following up on an answer, the agent that found it does it, with all it knows', async () => {
    await say('which issues are fixed?', {}, 'look_up', { question: 'Which open issues are fixed?', confirm: 'Let me look.' });
    const { id } = latest();
    agent().emit({ type: 'session', id: 'look-1' });
    await answered(agent(), { text: '#12 and #14.' });
    const { a } = await sent('close them', { do: 'errand', title: 'Close issues 12 and 14', text: 'Close issues #12 and #14.', follows: `A${id}` });
    expect(a.spec.resume).toBe('look-1');
    expect(a.inbox[0]).toContain('The owner follows up on your answer. They said: "close them"');
    expect(a.inbox[0]).toContain('This is an errand, as your instructions describe them. What to do, as Obeya understood it: Close issues #12 and #14.');
    await answered(a, { text: 'Both are closed.', outcome: 'done' });
    expect(latest()).toMatchObject({ thread: id, follows: id, answer: 'Both are closed.', errand: { outcome: { done: true } } });
  });

  test('a restart in the middle has its agent look at what happened already before it goes on, in its session', async () => {
    const { id } = await sent('push', push, 'errand-1');
    await restart();
    await until(() => agent().spec.resume === 'errand-1');
    const b = agent();
    expect(b.inbox[0]).toContain('Obeya restarted while you did this errand');
    expect(b.inbox[0]).toContain(push.text);
    expect(b.inbox[0]).toContain('look at how things stand first, then do only what remains, so nothing happens twice');
    // its session is gone: a fresh agent hears so too
    b.emit({ type: 'error', message: 'No conversation found' });
    await until(() => agent() !== b);
    expect(agent().spec.resume).toBeUndefined();
    expect(agent().inbox[0]).toContain('so nothing happens twice');
    await answered(agent(), { text: 'It was on GitHub already.', outcome: 'done' });
    expect(board().sheet.exchange(id)).toMatchObject({ answer: 'It was on GitHub already.', errand: { outcome: { done: true } } });
  });

  test('stopped and let go on, it does only what remains', async () => {
    const { id, a } = await sent('push', push, 'errand-1');
    canvas.answers.stop(id);
    expect(a.closed).toBe(true);
    await settle();
    expect(latest()).toMatchObject({ stopped: true });
    canvas.answers.goOnWith(id);
    await until(() => agent() !== a);
    expect(agent().spec.resume).toBe('errand-1');
    expect(agent().inbox[0]).toContain('The owner stopped you while you did this errand');
    expect(agent().inbox[0]).toContain('so nothing happens twice');
  });

  test('words added while it runs go into it, and the answer under them tells how it ended', async () => {
    const { id, a } = await sent('push');
    await say('the tags too', {}, 'look_up', { question: 'Push main and its tags', follows: `A${id}`, confirm: 'The tags too.' });
    expect(agent()).toBe(a);
    const step = a.spec.ownersWords!();
    expect(step?.text).toContain('the tags too');
    a.emit({ type: 'text', text: 'With the tags.' });
    await answered(a, { text: 'Both are on GitHub.', outcome: 'done' });
    expect(latest()).toMatchObject({ said: 'the tags too', answer: 'Both are on GitHub.', errand: { task: push.text, outcome: { done: true } } });
  });

  test('a step to take once it is done brings the Coordinator back with how it ended', async () => {
    const { a } = await sent('create a repository "notes" and a canvas for it', { do: 'errand', title: 'Create notes', text: 'Create ~/dev/notes.', then: 'Add a canvas for ~/dev/notes.' });
    await answered(a, { text: '~/dev/notes is there.', outcome: 'done' });
    const c = runtime.withTool('look_up').at(-1)!;
    await until(() => c.inbox.at(-1)!.includes('The errand is done.'));
    expect(c.inbox.at(-1)).toContain('to then: Add a canvas for ~/dev/notes.');
  });

  test('on a thread that is a Question card, its agent there does it, and both places say how it ended', async () => {
    await say('which issues are fixed?', {}, 'look_up', { question: 'Which open issues are fixed?', confirm: 'Let me look.' });
    const { id } = latest();
    await answered(agent(), { text: '#12.' });
    const card = canvas.answers.toCard(id);
    const { a } = await sent('close it', { do: 'errand', title: 'Close issue 12', text: 'Close issue #12.', follows: `A${id}` });
    expect(a.inbox[0]).toContain('What to do, as Obeya understood it: Close issue #12.');
    await answered(a, { text: 'Closed.', outcome: 'done' });
    expect(board().events(card.id).at(-1)).toMatchObject({ text: 'Closed.', answer: { outcome: { done: true } } });
    expect(board().sheet.latest().at(-1)).toMatchObject({ answer: 'Closed.', errand: { outcome: { done: true } } });
    // asked of the card's agent directly, aloud: it asks for a yes before what is hard to take back
    canvas.tell(card.id, 'And push main.', [], true, undefined, undefined, true);
    await until(() => agent() !== a);
    expect(agent().inbox[0]).toContain('And push main.');
    expect(agent().inbox[0]).toContain('ask for their yes');
    await answered(agent(), { text: 'Shall I push main?' });
    expect(board().events(card.id).at(-1)!.answer!.outcome).toBeUndefined();
    canvas.tell(card.id, 'Yes.', [], false);
    await until(() => agent().inbox[0]!.includes('Yes.'));
    expect(agent().inbox[0]).not.toContain('ask for their yes');
  });

  test('words said aloud need a yes for it, unless it is easy to undo', async () => {
    const heard = async (action: Record<string, unknown>) => (await say('push', {}, 'act', { actions: [action], confirm: 'I am pushing.' }, { input: { aloud: true } })).heard;
    expect(canvas.commander.grave((await heard(push)).token!)).toMatchObject([{ do: 'errand', title: 'Push main' }]);
    expect(canvas.commander.grave((await heard({ do: 'errand', title: 'Create a folder', text: 'Create ~/notes.', easy_to_undo: true })).token!)).toEqual([]);
    // passed on as a question, nothing is done
    const { result } = await say('push?', {}, 'act', { actions: [push], confirm: 'x' }, { input: { aloud: true, question: true } });
    expect(result).toContain('Nothing recorded');
  });

  test('its files go into the output directory of its thread', async () => {
    const { id, a } = await sent('push');
    expect(a.spec.dirs).toEqual([answersDir(dir, canvas.id, id)]);
  });
});
