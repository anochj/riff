/** Words that mark a control as destructive or transactional (SPEC §5.7). Shared by the gate, the harness and the runtime. */
export const DESTRUCTIVE_WORDS = [
  "buy", "pay", "checkout", "check out", "order", "purchase", "send", "post", "publish", "delete", "remove",
  "unsubscribe", "cancel subscription", "transfer", "confirm", "submit", "place order", "sign out", "log out",
];

export const DESTRUCTIVE_RE = new RegExp(`\\b(${DESTRUCTIVE_WORDS.map((w) => w.replace(/\s+/g, "\\s+")).join("|")})\\b`, "i");
