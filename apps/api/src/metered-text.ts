import type { AgentModel } from "./agent.js";

/** Text a hosted model wrote for one pay-per-token request. */
export interface MeteredText {
  words: string[];
  model: string;
}

/** Hosted model answers per day for the public token streams; beyond it the labelled built-in text is used. */
export const METERED_TEXT_PER_DAY = 200;
const MIN_WORDS = 5;

const SYSTEM_PROMPT = [
  "You answer questions about Parsec, a Stellar smart account for AI agents. Facts you may use:",
  "guardians sign with post-quantum ML-DSA keys; the contract holds dollar limits per payment and per day, priced by three oracles of which two have to agree;",
  "agents may only pay addresses on an allowlist; funds split 70 percent cold, 20 percent tax reserve, 10 percent agent balance;",
  "one signature freezes the whole fleet of 101 wallets; everything runs on Stellar Testnet.",
  "For other topics answer briefly and normally. Write plain sentences without lists or markdown. Do not invent facts about Parsec.",
].join(" ");

/**
 * Lets a language model write the text of a pay-per-token stream. Returns null when no model is
 * configured, the daily budget is used up, or the model fails, so the caller can fall back.
 */
export function createMeteredWriter(getModel: () => AgentModel | null, opts: { perDay?: number; now?: () => number } = {}) {
  const perDay = opts.perDay ?? METERED_TEXT_PER_DAY;
  const now = opts.now ?? Date.now;
  const calls: number[] = [];
  return async function write(prompt: string, maxWords: number, { fill = false } = {}): Promise<MeteredText | null> {
    const model = getModel();
    if (!model) return null;
    while (calls.length > 0 && now() - calls[0]! > 86_400_000) calls.shift();
    if (calls.length >= perDay) return null;
    calls.push(now());
    // `fill`: the reader already paid for `maxWords`, so the text is written longer and cut there.
    const length = fill ? `Write a detailed answer of three paragraphs, at least ${maxWords * 3} words.` : `Use at most ${maxWords} words and finish your last sentence.`;
    try {
      const res = await model.complete(
        [
          { role: "system", content: `${SYSTEM_PROMPT} ${length}` },
          { role: "user", content: prompt },
        ],
        false
      );
      const words = res.content.split(/\s+/).filter(Boolean).slice(0, maxWords);
      return words.length >= MIN_WORDS ? { words, model: res.model } : null;
    } catch (err) {
      console.warn(`[parsec-api] metered text fell back to the fixed text: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };
}
