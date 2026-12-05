// Shared timing constants for the live runner (src/runner.mjs) and the simulator's runner port (sim/bot.mjs).
// Keep both in sync by importing from here — never hardcode these elsewhere.

/** Auction decision loop period while no round is close to its deadline. */
export const AUCTION_POLL_MS = 20;
/** Fine-grained period used when any open round is within FINE_WINDOW_MS of its deadline (snipe precision). */
export const FINE_POLL_MS = 4;
export const FINE_WINDOW_MS = 1500;
