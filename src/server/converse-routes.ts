// The routing eval of the conversation mode: utterances, each with the routes its answerer may give
// them (the tag its reply starts with). `converse-routes.test.ts` runs them through a conversation
// with the fake answerer, so that each route does what it should with these words;
// `scripts/converse-routes.ts` asks the real answerers (the fast cloud model and Claude Haiku, which
// takes over on its rate limit), so that both route them the same way, and measures how fast.

import type { Route } from '../core/converse';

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
}


export const ROUTE_CASES: RouteCase[] = [
  // what the list says outright
  { said: 'Which cards are waiting for me?', routes: ['say'] },
  { said: 'What is on the canvas right now?', routes: ['say'] },
  { said: 'Hello, how are you doing?', routes: ['say'] },
  { said: 'How fast is this now?', routes: ['speed'], why: 'the measured times, which it asks for' },
  { said: 'Do you have the capability to delegate questions to a bigger model?', routes: ['say'], why: 'what it is, which its prompt says' },
  { said: 'Which model are you running on?', routes: ['say'] },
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
  { said: 'How much of my weekly usage is left?', routes: ['usage'] },
  // the open card's agent
  { said: 'Use semicolons instead of commas.', routes: ['agent'], open: 'export' },
  { said: 'Why did you stream the rows instead of loading them?', routes: ['agent', 'ask'], open: 'export', why: '“you” is the agent' },
  // nobody's
  { said: 'Honey, can you bring the kids’ shoes down?', routes: ['none'] },
];
