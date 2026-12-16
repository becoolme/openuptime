import { describe, expect, it } from "vitest";
import { errorMessage } from "./errors";

describe("API error messages", () => {
  it("prefers the translation for a known error code over the server's English message", () => {
    expect(errorMessage({ code: "monitor_limit", message: "monitor limit reached" })).toBe("You have reached your plan's active monitor limit. Pause a monitor or upgrade your plan.");
    expect(errorMessage({ code: "INVALID_EMAIL_OR_PASSWORD", message: "invalid credentials" })).toBe("Invalid email or password.");
  });

  it("explains a network failure without exposing the browser's English TypeError", () => {
    expect(errorMessage(new TypeError("Failed to fetch"))).toBe("Could not reach the server. Check your connection and try again.");
  });

  it("keeps an unknown server's words and falls back when there are none", () => {
    expect(errorMessage({ code: "unknown_code", message: "A specific server message." })).toBe("A specific server message.");
    expect(errorMessage(null)).toBe("Something went wrong");
  });
});
