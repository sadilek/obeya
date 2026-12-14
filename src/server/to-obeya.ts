// `to_obeya`: what the owner says or types on a card an agent listens on goes straight to that
// agent, and the agent passes on what asks Obeya for something rather than itself. One tool for
// workers (prototypes included) and exploration agents; the Coordinator reads the request with the
// owner's own words, as a command, and its confirmation or reply is the tool's result. That reply
// stands in the card's conversation as the answer to the owner's words: the agent adds only what it
// leaves open for its own work, so the owner does not get the same answer twice.

import { z } from 'zod';
import type { AgentTool } from './runtime';
import { messageOf } from '../core/text';

/** Passes `request` on from the agent's card; settles with what the Coordinator did or replied, or with `NOTHING_PASSED` and why. */
export type Forward = (request: string) => Promise<string>;

/** How a forward that passed nothing on begins (the owner said nothing on the card, say). */
export const NOTHING_PASSED = 'Nothing passed on:';

/** What the agent's instructions say about it, in one paragraph. */
export const TO_OBEYA =
  "The owner's words on your card come to you, typed or spoken. Some ask Obeya rather than you: approve your work, stop you, start a card, a follow-up card, a rule to remember, grouping cards, an action on another card, a question about the canvas or another card, a wish or a bug for Obeya's makers. Pass those on with to_obeya: Obeya does them as the owner meant (a follow-up it creates and starts, where propose_card would only propose one), with a confirmation the owner can take back.";

/** What the agent hears after Obeya's reply: that reply answers the owner, so the agent adds only what is its own. */
export const ANSWERED =
  "The owner sees this in the card's conversation as the answer to their words. Tell them only what it leaves open for your own work; if nothing, end your turn.";

/**
 * `passed`: told with Obeya's reply once the request went through, so the agent's card counts the
 * owner's words as answered by it.
 */
export function toObeyaTool(forward: Forward, passed?: (reply: string) => void): AgentTool {
  return {
    name: 'to_obeya',
    description:
      "Pass on to Obeya what the owner's words to you ask of Obeya rather than you (approve, stop, start, a follow-up or new card, remember a rule, grouping cards, an action on another card, a question about the canvas or another card, a wish or a bug for Obeya's makers). request: what they ask, in a sentence; Obeya reads it beside their own words. The result is what Obeya did or answered, which the owner sees as the answer to their words; actions wait a few seconds for the owner's Undo.",
    schema: { request: z.string() },
    run: async ({ request }) => {
      const r = String(request).trim();
      if (!r) return 'Nothing passed on: the request is empty.';
      let reply: string;
      try {
        reply = await forward(r);
      } catch (e) {
        return `Obeya could not take it: ${messageOf(e)}`;
      }
      if (reply.startsWith(NOTHING_PASSED)) return reply;
      passed?.(reply);
      return `Obeya: ${reply}\n\n${ANSWERED}`;
    },
  };
}
