import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The landing template (landing/index.html) carries one dictionary per language in its inline script,
// and scripts/gen-landing.mjs builds each language's page from it: a key missing from a dictionary
// silently leaves that string in English on the page built for that language.
const html = readFileSync(new URL("../../landing/index.html", import.meta.url), "utf8");
const start = html.indexOf("var T={");
const end = html.indexOf("\n}};", start);
const T = (start >= 0 && end > start ? new Function(`${html.slice(start, end + 4)}; return T;`)() : {}) as Record<string, Record<string, string>>;
const locales = Object.keys(T);
const dataKeys = [...new Set([...html.matchAll(/data-i18n="([^"]+)"/g)].map((m) => m[1]))];

describe("landing page dictionaries", () => {
  it("has a dictionary per language", () => {
    expect(locales.length).toBeGreaterThanOrEqual(2);
    expect(locales).toContain("zh-CN");
    expect(locales).toContain("ja");
    expect(locales).toContain("es");
  });
  it("every language covers every data-i18n key and the title and description", () => {
    for (const loc of locales) {
      const dict = T[loc];
      for (const key of [...dataKeys, "title", "desc"]) expect(dict[key]?.trim(), `${loc}: ${key}`).toBeTruthy();
    }
  });
  it("all dictionaries have the same keys, with no empty values", () => {
    const [first, ...rest] = locales.map((loc) => Object.keys(T[loc]).sort().join("\n"));
    for (const keys of rest) expect(keys).toBe(first);
    for (const loc of locales) {
      for (const [key, value] of Object.entries(T[loc])) expect(value.trim(), `${loc}: ${key}`).not.toBe("");
    }
  });
});
