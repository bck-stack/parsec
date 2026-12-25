/**
 * The first page with the title, text and picture that a chat or a mail shows
 * when someone pastes a link. The secret of a stop card is behind the `#` of its
 * address, so it never reaches this server.
 */
const PLAIN = {
  title: "Parsec: fool the agent, steal its key, the money stays",
  text: "The spending limit and the stop button for AI agents on Stellar. Both sit in the account itself, and one quantum-safe signature stops every wallet you own. Try both attacks on the page. Stellar Testnet.",
};

/** What a link to this page is about, from its address alone. */
export function linkCard(query: Record<string, unknown>): { title: string; text: string } {
  if (query.stop) return { title: "This card stops an owner's AI agents", text: "Open it to stop every wallet that listens to the card. It can only stop payments, never make one. Stellar Testnet." };
  if (query.view === "found") return { title: "Found the key of an AI agent? Hand it in.", text: "The key stops working for good, and the reward its owner set aside goes to you. Stellar Testnet, test money only." };
  if (query.view === "check") return { title: "Check Parsec's records against Stellar", text: "Your own browser asks Stellar's public servers about every recorded transaction." };
  if (query.view === "protect") return { title: "Your agent already has an account? Keep it.", text: "Dollar limits and a stop card for a smart account built with OpenZeppelin's library. The money stays where it is. Try it on Stellar Testnet." };
  return PLAIN;
}

const attr = (s: string): string => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function pageFor(html: string, origin: string, query: Record<string, unknown>): string {
  const { title, text } = linkCard(query);
  const tags = [
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="Parsec" />`,
    `<meta property="og:title" content="${attr(title)}" />`,
    `<meta property="og:description" content="${attr(text)}" />`,
    `<meta property="og:image" content="${attr(origin)}/og.png" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
  ].join("\n    ");
  return html
    .replace(/<title>[^<]*<\/title>/, () => `<title>${attr(title)}</title>`)
    .replace(/<meta name="description"[^>]*>/, () => `<meta name="description" content="${attr(text)}" />`)
    .replace("</head>", () => `  ${tags}\n  </head>`);
}
