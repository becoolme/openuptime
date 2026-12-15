import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import AuthForm, { captchaSatisfied, passwordMinLength } from "./AuthForm";

// TopBar reads browser-only state; the loading-state markup under test does not depend on it.
vi.mock("./TopBar", () => ({ default: () => null }));

describe("authentication form requirements", () => {
  it("only applies the eight-character password minimum to sign-up", () => {
    expect(passwordMinLength(true)).toBeUndefined();
    expect(passwordMinLength(false)).toBe(8);
  });

  it("requires a verification token only when a site key is configured", () => {
    expect(captchaSatisfied(null, "")).toBe(true);
    expect(captchaSatisfied("site-key", "")).toBe(false);
    expect(captchaSatisfied("site-key", "token")).toBe(true);
  });

  it("does not flash the form before the authentication options answer", () => {
    const html = renderToStaticMarkup(createElement(AuthForm, { mode: "signup" }));
    expect(html).toContain('role="status"');
    expect(html).not.toContain("<form");
    expect(html).not.toContain('type="password"');
  });
});
