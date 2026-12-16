import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../../public/embed.js", import.meta.url), "utf8");

/** Runs embed.js in a sandbox with a minimal fake DOM; the summary response is controlled by the test. */
function load(summary: unknown) {
  const anchor: { href?: string; style: Record<string, unknown> & { setProperty(k: string, v: string): void } } = {
    style: { setProperty() {} } as never,
  };
  const text = { textContent: "" };
  const shadow = {
    set innerHTML(_v: string) {},
    querySelector(sel: string) {
      return sel === "a" ? anchor : text;
    },
  };
  const host = { style: { display: "", setProperty() {} }, attachShadow: () => shadow };
  const script = {
    dataset: { slug: "demo" },
    src: "https://openuptime.example/embed.js",
    parentNode: { insertBefore() {} },
  };
  const sandbox = {
    document: {
      currentScript: script,
      documentElement: { lang: "en" },
      createElement: () => host,
      querySelector: () => null,
      body: { insertBefore() {}, firstChild: null },
    },
    window: { matchMedia: () => ({ matches: false }) },
    matchMedia: () => ({ matches: false }),
    fetch: async () => ({ ok: true, json: async () => summary }),
    setInterval: () => 0,
    URL,
    console,
  };
  runInNewContext(source, sandbox);
  return { anchor, text };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("status embed link hardening", () => {
  it("links the status page for a valid https URL", async () => {
    const { anchor } = load({ overall: "operational", url: "https://openuptime.example/status/demo", label: "All systems operational" });
    await flush();
    expect(anchor.href).toBe("https://openuptime.example/status/demo");
  });
  it("refuses a javascript: URL", async () => {
    const { anchor } = load({ overall: "outage", url: "javascript:alert(1)", label: "Major outage" });
    await flush();
    expect(anchor.href).toBeUndefined();
  });
  it("refuses a data: URL", async () => {
    const { anchor } = load({ overall: "outage", url: "data:text/html,<script>alert(1)</script>", label: "Major outage" });
    await flush();
    expect(anchor.href).toBeUndefined();
  });
  it("resolves a relative URL against the embed origin", async () => {
    const { anchor } = load({ overall: "degraded", url: "/status/demo", label: "Partial degradation" });
    await flush();
    expect(anchor.href).toBe("https://openuptime.example/status/demo");
  });
});
