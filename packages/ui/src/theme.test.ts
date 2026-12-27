// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./theme.css", import.meta.url), "utf8");

/** Custom properties declared inside the first block that follows `selector`. */
function block(selector: string): Map<string, string> {
  const at = css.indexOf(selector);
  expect(at, `${selector} is missing`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf("{", at + selector.length - 1);
  const close = css.indexOf("}", open);
  const vars = new Map<string, string>();
  for (const m of css.slice(open + 1, close).matchAll(/(--[\w-]+)\s*:\s*([^;]+)/g)) vars.set(m[1], m[2].trim());
  return vars;
}


function channel(hex: string): number {
  if (hex.length === 3) hex = [...hex].map((x) => x + x).join("");
  const x = parseInt(hex, 16) / 255;
  return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
}
function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    if (hex.length === 3) hex = [...hex].map((x) => x + x).join("");
    return 0.2126 * channel(hex.slice(0, 2)) + 0.7152 * channel(hex.slice(2, 4)) + 0.0722 * channel(hex.slice(4, 6));
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const light = block(":root{");
const literalColours = [...light].filter(([, v]) => /^#|^rgb|^hsl|^oklch/.test(v)).map(([k]) => k);

describe("theme tokens", () => {
  it("declares the tokens products rely on", () => {
    for (const k of ["--bg", "--surface", "--ink", "--muted", "--line", "--accent", "--ok", "--warn", "--down", "--radius", "--sans", "--mono"]) {
      expect(light.has(k), k).toBe(true);
    }
  });

  it.each([":root:not([data-theme=light]){", ":root[data-theme=dark]{"])("gives every literal colour a dark value in %s", (sel) => {
    const dark = block(sel);
    expect(literalColours.filter((k) => !dark.has(k))).toEqual([]);
  });


  it.each([":root{", ":root:not([data-theme=light]){"])("keeps small text readable in %s", (sel) => {
    const mode = block(sel);
    for (const bg of ["--bg", "--surface", "--surface-2"]) {
      expect(contrast(mode.get("--faint")!.slice(1), mode.get(bg)!.slice(1)), `--faint on ${bg}`).toBeGreaterThanOrEqual(4.5);
      expect(contrast(mode.get("--accent")!.slice(1), mode.get(bg)!.slice(1)), `--accent on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps the two dark blocks identical", () => {
    expect([...block(":root:not([data-theme=light]){")]).toEqual([...block(":root[data-theme=dark]{")]);
  });
});
