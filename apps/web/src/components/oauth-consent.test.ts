import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import OAuthConsent from "./OAuthConsent";

Object.defineProperty(globalThis, "document", { value: { documentElement: { lang: "en", dataset: {} } }, configurable: true });
Object.defineProperty(globalThis, "matchMedia", { value: () => ({ matches: false }), configurable: true });

describe("OAuth workspace picker", () => {
  it("starts on selected projects, not every workspace", () => {
    const html = renderToStaticMarkup(createElement(OAuthConsent, { mode: "workspace" }));
    expect(html).toMatch(/class="consent-ws on"><input type="radio" name="acc" checked=""[^>]*><span class="consent-ws-n">Selected projects/);
    expect(html).toContain("All workspaces");
    expect(html).not.toMatch(/class="consent-ws on"><input type="radio" name="acc" checked=""[^>]*><span class="consent-ws-n">All workspaces/);
  });
});
