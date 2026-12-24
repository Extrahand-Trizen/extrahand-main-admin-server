export function mongoFailureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const prefix = 'MongoDB connection failed.';
  const check = 'Check the backend’s outbound public IP against the MongoDB Atlas IP Access List.';

  // Mongoose's generic Atlas connectivity hint also mentions the whitelist.
  if (/could not connect to any servers in your MongoDB Atlas cluster/i.test(message)) {
    return `${prefix} Atlas unreachable. IP restriction possible but unconfirmed. ${check} Also check DNS, firewall and cluster availability.`;
  }
  if (/\b(?:client |source )?ip(?: address)?(?: [\d.:]+)? (?:is |was )?(?:blocked|denied|not allowed|not (?:on |in )?(?:the )?(?:whitelist|allowlist|ip access list))/i.test(message)) {
    return `${prefix} Database reported an IP restriction. ${check}`;
  }
  return prefix;
}
