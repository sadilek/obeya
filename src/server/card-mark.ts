// The mark of a card on what runs for it: an environment variable that every agent session of the
// card and every app command Obeya runs for it starts with. All they start inherits it, also a
// server they detach, which no chain of parents leads back to the card once its starter has ended.
// As a workspace goes back to the pool, what carries its card's mark there ends (`endProcessesIn`).

export const CARD_VAR = 'OBEYA_CARD';

export const cardEnv = (cardId: string): Record<string, string> => ({ [CARD_VAR]: cardId });
