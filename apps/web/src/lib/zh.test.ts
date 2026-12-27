import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { zh } from "./zh";

const src = readFileSync(new URL("./zh.ts", import.meta.url), "utf8");

/** Entry keys as written in the source: quoted or bare identifiers followed by `:` and a string value. */
function sourceKeys(): string[] {
  const keys: string[] = [];
  const re = /(?:^|[,{])\s*(?:"((?:[^"\\]|\\.)*)"|([A-Za-z_$][\w$]*))\s*:\s*"/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) keys.push(m[1] !== undefined ? JSON.parse(`"${m[1]}"`) : m[2]);
  return keys;
}
const placeholders = (s: string) => (s.match(/\{[A-Za-z0-9_]+\}/g) ?? []).sort();

describe("zh dictionary", () => {
  it("parses at least as many keys from source as the runtime object has", () => {
    expect(sourceKeys().length).toBeGreaterThanOrEqual(Object.keys(zh).length);
  });
  it("has no duplicate keys", () => {
    const seen = new Set<string>();
    const dups = sourceKeys().filter((k) => (seen.has(k) ? true : (seen.add(k), false)));
    expect(dups).toEqual([]);
  });
  it("has no empty keys or values", () => {
    for (const [k, v] of Object.entries(zh)) {
      expect(k.trim(), "empty key").not.toBe("");
      expect(v.trim(), `empty value for "${k}"`).not.toBe("");
    }
  });
  it("keeps {placeholders} identical between key and value", () => {
    for (const [k, v] of Object.entries(zh)) expect(placeholders(v), k).toEqual(placeholders(k));
  });
});

/** Every source file that can carry UI strings, tests and the dictionary itself aside. */
const srcDir = fileURLToPath(new URL("../", import.meta.url));
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|tsx|astro)$/.test(name) && !name.includes(".test.") && path !== join(srcDir, "lib/zh.ts")) out.push(path);
  }
  return out;
}
const unquote = (s: string) => {
  try {
    return JSON.parse(`"${s}"`);
  } catch {
    return s.replace(/\\'/g, "'");
  }
};
const linesOf = (text: string, index: number) => text.slice(0, index).split("\n").length;

describe("strings used in the app", () => {
  it("every t(\"…\") literal has a Chinese entry", () => {
    const missing: string[] = [];
    for (const file of sourceFiles(srcDir)) {
      const text = readFileSync(file, "utf8");
      const rel = file.slice(srcDir.length);
      for (const re of [/\bt\(\s*"((?:[^"\\]|\\.)*)"\s*\)/g, /\bt\(\s*'((?:[^'\\]|\\.)*)'\s*\)/g]) {
        for (const m of text.matchAll(re)) {
          const s = unquote(m[1]);
          if (!(s in zh)) missing.push(`${rel}:${linesOf(text, m.index)}: t("${s}")`);
        }
      }
    }
    expect(missing).toEqual([]);
  });
  it("no hardcoded aria-label or label strings in React components", () => {
    const bad: string[] = [];
    for (const file of sourceFiles(srcDir).filter((f) => f.endsWith(".tsx"))) {
      const text = readFileSync(file, "utf8");
      const rel = file.slice(srcDir.length);
      for (const m of text.matchAll(/\b(?:aria-label|label)="([^"]+)"/g)) bad.push(`${rel}:${linesOf(text, m.index)}: ${m[0]}`);
    }
    expect(bad).toEqual([]);
  });
  it("aria-label literals in .astro pages are translated or carry their Chinese form", () => {
    // layouts/App.astro is translated whole by lib/boot.ts, which runs translate() over every aria-label;
    // the static Doc pages cannot, so their labels carry data-aria-zh next to the English aria-label.
    const bad: string[] = [];
    for (const file of sourceFiles(srcDir).filter((f) => f.endsWith(".astro"))) {
      const text = readFileSync(file, "utf8");
      const rel = file.slice(srcDir.length);
      for (const m of text.matchAll(/aria-label="([^"]+)"/g)) {
        const label = m[1];
        const tag = text.slice(text.lastIndexOf("<", m.index), text.indexOf(">", m.index));
        if (tag.includes("data-aria-zh")) continue;
        if (rel === "layouts/App.astro" && label in zh) continue;
        bad.push(`${rel}:${linesOf(text, m.index)}: aria-label="${label}"`);
      }
    }
    expect(bad).toEqual([]);
  });
});
