// The routing eval of the conversation mode: utterances, each with the routes its answerer may give
// them (the tag its reply starts with). `converse-routes.test.ts` runs them through a conversation
// with the fake answerer, so that each route does what it should with these words;
// `scripts/converse-routes.ts` asks the real answerers (the fast cloud model and Claude Haiku, which
// takes over on its rate limit), so that both route them the same way, and measures how fast.

import type { Route, Take } from '../core/converse';

/** The cards of the canvas the utterances are said on. */
export const ROUTE_CARDS = [
  { key: 'export', title: 'CSV export', state: 'working' },
  { key: 'login', title: 'Login fix', state: 'waiting' },
  { key: 'search', title: 'Search', state: 'planned' },
] as const;

export type RouteCardKey = (typeof ROUTE_CARDS)[number]['key'];

/** The list of those cards as the answerer reads it (the Coordinator's digest), by their numbers. */
export function routeCardLines(number: (key: RouteCardKey) => number): string {
  return [
    `K${number('export')} [working] "CSV export" (its agent works with Claude Opus 5.5) — status: Streams the rows instead of loading them all`,
    `K${number('login')} [waiting: demo] "Login fix" — its handover: The login no longer fails after a password reset; the session is renewed instead of dropped. Checks pass.`,
    `K${number('search')} [planned] "Search"`,
  ].join('\n');
}

export interface RouteCase {
  said: string;
  /** The routes that are right for it, the likeliest first. */
  routes: Route['to'][];
  /** The card open as it is said. */
  open?: RouteCardKey;
  /** The card the route names (approve, open, read). */
  card?: RouteCardKey;
  /** What was said just before, as the answerer heard it. */
  before?: { said: string; reply: string };
  /** What the server told the answerer with the words. */
  note?: string;
  /** Why this is the right route, where it is not plain. */
  why?: string;
  /** What stands in the owner's field as it is said: what its screenshots show, words typed, a message quoted (by its author). */
  field?: { shots?: string[]; text?: string; quote?: { by: string; text: string } };
  /** What of the field goes with the words where they go on (`agent`, `obeya`, `ask`): nothing where left out. */
  takes?: Take;
}

/** Whether `take` is what case `c` wants taken of its field, where its words go on. */
export const takesRight = (c: RouteCase, take: Take | undefined) =>
  [...(take?.shots ?? [])].sort().join() === [...(c.takes?.shots ?? [])].sort().join() && !!take?.text === !!c.takes?.text && !!take?.quote === !!c.takes?.quote;


export const ROUTE_CASES: RouteCase[] = [
  // what the list says outright
  { said: 'Which cards are waiting for me?', routes: ['say'] },
  { said: 'What is on the canvas right now?', routes: ['say'] },
  { said: 'Hello, how are you doing?', routes: ['say'] },
  { said: 'How fast is this now?', routes: ['speed'], why: 'the measured times, which it asks for' },
  { said: 'Do you have the capability to delegate questions to a bigger model?', routes: ['say'], why: 'what it is, which its prompt says' },
  { said: 'Which model are you running on?', routes: ['say'] },
  {
    said: 'What is the agent working on here?',
    routes: ['say', 'read', 'ask'],
    why: 'its status in the list answers it; its card’s text tells more (an answerer once began with @say and started over to @read)',
  },
  { said: 'Can you pass harder questions on to a bigger model?', routes: ['say'], why: 'a question about itself, not a request to pass this one on' },
  // what it would have to guess
  { said: 'Why is the CSV export taking so long?', routes: ['ask', 'read'] },
  { said: 'What does the plan doc say about the search?', routes: ['ask'] },
  { said: 'How does the undo window work in Obeya?', routes: ['ask'] },
  { said: 'Should I approve the login fix now or wait until tomorrow?', routes: ['ask'], why: 'advice' },
  { said: 'Can Obeya run agents on another machine?', routes: ['ask'] },
  { said: 'Why did the login break after a password reset in the first place?', routes: ['ask', 'read'] },
  {
    said: 'So what I ask you gets a different answer than what I would get in the side panel chat?',
    routes: ['say', 'ask'],
    why: 'its prompt says how the two relate; the Coordinator knows it as well',
  },
  // something to be done
  { said: 'Okay, please create a card for', routes: ['wait'], why: 'broken off in the middle' },
  { said: 'Create a card for exporting the report as Excel, and make it an idea card.', routes: ['obeya'] },
  {
    said: 'Make it an idea card.',
    routes: ['obeya'],
    before: { said: 'Okay, please create a card for exporting the report as Excel.', reply: 'One moment, I’ll see to it.' },
    why: 'a change to what was just asked for, never a question about its title',
  },
  { said: 'Start the search card.', routes: ['obeya'] },
  { said: 'Remember that demos are always in English.', routes: ['obeya'] },
  { said: 'Approve the login fix.', routes: ['approve'], card: 'login' },
  { said: 'Open the export card.', routes: ['open'], card: 'export' },
  { said: 'Switch to the irrigation controller canvas.', routes: ['canvas'] },
  { said: 'Show me the website.', routes: ['canvas'], why: 'a canvas of that name, not a card' },
  { said: 'How much of my weekly usage is left?', routes: ['usage'] },
  // the open card's agent
  { said: 'Use semicolons instead of commas.', routes: ['agent'], open: 'export' },
  { said: 'Why did you stream the rows instead of loading them?', routes: ['agent', 'ask'], open: 'export', why: '“you” is the agent' },
  // nobody's
  { said: 'Honey, can you bring the kids’ shoes down?', routes: ['none'] },
  // what stands in the field goes along where the words are about it
  {
    said: 'Make that a semicolon.',
    routes: ['agent'],
    open: 'export',
    field: { shots: ['The CSV export settings dialog of the shop admin. The “Delimiter” dropdown shows “Comma”, with a red circle drawn around it.'] },
    takes: { shots: [1] },
  },
  {
    said: 'Please also quote fields that contain a comma.',
    routes: ['agent'],
    open: 'export',
    field: { shots: ['A calendar app showing next week, with a dentist appointment on Tuesday at 10:00.'] },
    why: 'the screenshot has nothing to do with the words: it stays in the field',
  },
  {
    said: 'When I open the file, everything ends up in one column, look.',
    routes: ['agent'],
    open: 'export',
    field: {
      shots: [
        'The login page of the shop with the red error “Session expired, please sign in again”.',
        'A spreadsheet opened from the CSV export: all values stand in column A, separated by commas.',
      ],
    },
    takes: { shots: [2] },
    why: 'of two screenshots, the one the words are about',
  },
  { said: 'What do you see on the screenshot?', routes: ['say'], field: { shots: ['A bar chart titled “Orders per week” with no axis labels.'] }, why: 'its description answers it' },
  {
    said: 'What is wrong with the chart on the screenshot?',
    routes: ['ask'],
    field: { shots: ['A bar chart titled “Orders per week” with no axis labels.'] },
    takes: { shots: [1] },
    why: 'more than the description tells: the Coordinator looks at the screenshot',
  },
  { said: 'Create a card for this bug.', routes: ['obeya'], field: { shots: ['An error dialog in the shop’s checkout: “Payment provider timeout (code 504)”.'] }, takes: { shots: [1] } },
  {
    said: 'And do what I wrote there too.',
    routes: ['agent'],
    open: 'export',
    field: { text: 'The header row should use the German column names.', shots: ['A calendar app showing next week.'] },
    takes: { shots: [], text: true },
  },
  {
    said: 'Stream them.',
    routes: ['agent'],
    open: 'export',
    field: { quote: { by: 'worker', text: 'Shall I stream the rows, or load them all at once and sort them first?' } },
    takes: { shots: [], quote: true },
    why: 'the answer to the question the field quotes',
  },
];
