import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { errorMessage } from "./errors";
import { zh } from "./zh";

describe("API error messages", () => {
  it("prefers the translation for a known error code over the server's English message", () => {
    expect(errorMessage({ code: "monitor_limit", message: "monitor limit reached" })).toBe("You have reached your plan's active monitor limit. Pause a monitor or upgrade your plan.");
    expect(errorMessage({ code: "INVALID_EMAIL_OR_PASSWORD", message: "invalid credentials" })).toBe("Invalid email or password.");
  });

  it("explains a network failure without exposing the browser's English TypeError", () => {
    expect(errorMessage(new TypeError("Failed to fetch"))).toBe("Could not reach the server. Check your connection and try again.");
    expect(errorMessage(new TypeError("NetworkError when attempting to fetch resource."))).toBe("Could not reach the server. Check your connection and try again.");
    expect(errorMessage(new TypeError("undefined is not an object"))).toBe("undefined is not an object");
    expect(errorMessage({ message: "Load failed" })).toBe("Could not reach the server. Check your connection and try again.");
    expect(errorMessage({ message: "TypeError: Failed to fetch" })).toBe("Could not reach the server. Check your connection and try again.");
  });

  it("translates workspace invitation and permission codes", () => {
    expect(errorMessage({ code: "USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION", message: "User is already invited" })).toBe("The email address has already been invited to the workspace.");
    expect(errorMessage({ code: "SESSION_NOT_FRESH", message: "Session is not fresh" })).toBe("Sign in again to continue.");
  });

  it("has a Chinese translation for every mapped error", () => {
    const src = readFileSync(new URL("./errors.ts", import.meta.url), "utf8");
    const mapped = src.slice(src.indexOf("const BY_CODE"), src.indexOf("};", src.indexOf("const BY_CODE")));
    const copy = [...mapped.matchAll(/:\s*"((?:[^"\\]|\\.)*)",/g)].map((m) => m[1]);
    expect(copy.length).toBeGreaterThan(0);
    expect(copy.filter((text) => !(text in zh))).toEqual([]);
  });

  it("keeps an unknown server's words and falls back when there are none", () => {
    expect(errorMessage({ code: "unknown_code", message: "A specific server message." })).toBe("A specific server message.");
    expect(errorMessage(null)).toBe("Something went wrong");
  });
});
