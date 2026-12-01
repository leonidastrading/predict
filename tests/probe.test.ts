import { describe, expect, it } from "vitest";
import { PROBE_TARGETS, classify, sideOf } from "@/jobs/probe";

describe("reading a host's answer", () => {
  it("puts each kind of answer in plain words", () => {
    expect(classify(200, "application/rss+xml", "<rss>")).toBe("answers");
    expect(classify(400, "application/json", '{"error_message":"Variable api_key is not set."}')).toBe("needs a key");
    expect(classify(401, "text/html", "<title>401 Authorization Required</title>")).toBe("needs a key");
    expect(classify(401, "text/html", "<title>marketwatch.com</title>")).toBe("refused by the site");
    expect(classify(403, "text/html", "Access Denied")).toBe("refused by the site");
    expect(classify(200, "text/html", "<title>Just a moment...</title>")).toBe("refused by the site");
    expect(classify(429, "text/html", "")).toBe("rate-limited");
    expect(classify(200, "application/json", '{"status":"REQUEST_NOT_PROCESSED","message":["daily threshold"]}')).toBe("rate-limited");
    expect(classify(200, "application/rss+xml", "The RSS channel you requested was deactivated by the administrator.")).toBe("gone");
    expect(classify(410, "text/html", "")).toBe("gone");
    expect(classify(403, "text/plain", "Permission Error: The API is only available to authenticated users.")).toBe("needs a key");
    expect(classify(403, "application/json", '{"error":{"code":"API_KEY_MISSING"}}')).toBe("needs a key");
    expect(classify(200, "text/html", "<title>Missing Key</title>")).toBe("needs a key");
    expect(classify(null, "", "aborted")).toBe("no answer");
  });

  it("says which side refuses", () => {
    expect(sideOf("answers", "refused by the site (HTTP 403)")).toMatch(/build container's side/);
    expect(sideOf("answers", "answers (HTTP 200, RSS)")).toBe("answers from both");
    expect(sideOf("refused by the site", "refused by the site (HTTP 403)")).toMatch(/site's side/);
  });

  it("asks every host with a plain URL and no key in it", () => {
    expect(PROBE_TARGETS.length).toBeGreaterThan(20);
    for (const t of PROBE_TARGETS) {
      expect(t.url).toMatch(/^https:\/\//);
      expect(t.url).not.toMatch(/api_key=|apikey|token=|registrationkey/i);
    }
  });
});
