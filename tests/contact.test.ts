import { describe, expect, it } from "vitest";
import { contactUserAgent } from "@/lib/contact";

describe("contact for services that ask for one", () => {
  it("adds the owner's contact only when CONTACT_EMAIL is set", () => {
    expect(contactUserAgent({})).toBe("PredictPaperScout/0.1 (personal research tool, read-only)");
    expect(contactUserAgent({ CONTACT_EMAIL: " owner@example.com " })).toBe(
      "PredictPaperScout/0.1 (personal research tool, read-only; contact: owner@example.com)",
    );
  });
});
