// Contact details for the few public APIs whose rules ask automated clients to
// identify themselves with a way to reach the operator (Wikimedia, the
// National Weather Service). The address comes only from the CONTACT_EMAIL
// environment variable, set by the owner in Vercel; it is never written into
// the code, and it is sent only to those services.

/** A User-Agent that names the tool and, when the owner has set one, how to reach them. */
export function contactUserAgent(env: Record<string, string | undefined> = process.env): string {
  const contact = env.CONTACT_EMAIL?.trim();
  return contact
    ? `PredictPaperScout/0.1 (personal research tool, read-only; contact: ${contact})`
    : "PredictPaperScout/0.1 (personal research tool, read-only)";
}
