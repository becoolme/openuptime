import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loginRedirectPath, nextPath } from "./next-path";

describe("nextPath", () => {
  it("builds a sign-in redirect that round-trips an app template link", () => {
    const login = loginRedirectPath("/app", "?template=openai-compatible-models");
    expect(login).toBe("/login?next=%2Fapp%3Ftemplate%3Dopenai-compatible-models");
    expect(nextPath(login.slice("/login".length))).toBe("/app?template=openai-compatible-models");
  });
  it("is wired into the API client's unauthorized redirect", () => {
    const api = readFileSync(new URL("./api.ts", import.meta.url), "utf8");
    expect(api).toContain("go(loginRedirectPath(location.pathname, location.search))");
  });
  it("defaults to /app", () => {
    expect(nextPath("")).toBe("/app");
    expect(nextPath("?foo=1")).toBe("/app");
  });
  it("accepts same-site paths", () => {
    expect(nextPath("?next=/app/monitors/1")).toBe("/app/monitors/1");
    expect(nextPath("?next=%2Fapp%2Fteam")).toBe("/app/team");
  });
  it("rejects open redirects", () => {
    for (const n of ["//evil.com", "https://evil.com", "evil.com", "/\\evil.com", "%2F%2Fevil.com", "javascript:alert(1)"]) {
      expect(nextPath(`?next=${n}`)).toBe("/app");
    }
  });
});
