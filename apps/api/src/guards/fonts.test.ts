import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { ROOT, read, walk } from "./helpers";

/** Fonts are served from our own origin: no page may reach Google Fonts, and only its own script's slices. */

const GOOGLE_FONTS = /fonts\.googleapis\.com|fonts\.gstatic\.com/;
const TEXT = /\.(html|astro|tsx?|css|mjs|js)$/;
const CJK_BY_LANG: Record<string, string | undefined> = {
  en: undefined,
  es: undefined,
  "zh-CN": "sc",
  "zh-TW": "tc",
  ja: "jp",
  ko: "kr",
};

describe("self-hosted fonts", () => {
  // the landing pages in public/ are generated (and gitignored): build them from the template so a clean checkout
  // checks the real output, not whatever an earlier build left behind
  beforeAll(() => {
    execFileSync(process.execPath, [join(ROOT, "apps/web/scripts/gen-landing.mjs")], { env: { ...process.env, SITE_ORIGIN: "" } });
  });

  it("has no Google Fonts references in the web app", () => {
    const files = walk("apps/web", (f) => TEXT.test(f));
    expect(files.length).toBeGreaterThan(20);
    const offenders = files.filter((f) => GOOGLE_FONTS.test(read(f)));
    expect(offenders).toEqual([]);
  });

  it("keeps the status page CSP to same-origin fonts", () => {
    const status = read("apps/web/src/pages/status/[slug].astro");
    expect(status).toMatch(/font-src 'self' data:/);
    expect(status).not.toMatch(GOOGLE_FONTS);
  });

  it("serves every font file the stylesheets reference", () => {
    const css = walk("apps/web/public/fonts", (f) => f.endsWith(".css"));
    expect(css.length).toBe(5);
    const all = css.map(read).join("\n");
    for (const family of ["Geist", "Geist Mono", "Instrument Serif", "Noto Sans SC", "Noto Sans TC", "Noto Sans JP", "Noto Sans KR"]) {
      expect(all, family).toContain(`font-family: '${family}'`);
    }
    for (const file of css) {
      const src = read(file);
      expect(src.match(/@font-face/g)?.length, file).toBeGreaterThan(0);
      expect(src.match(/font-display: swap/g)?.length, file).toBe(src.match(/@font-face/g)?.length);
      for (const m of src.matchAll(/url\(\.\/(files\/[^)]+)\)/g)) {
        expect(existsSync(join(ROOT, "apps/web/public/fonts", m[1])), `${file} -> ${m[1]}`).toBe(true);
      }
    }
  });

  it("gives each static landing page only the CJK font of its own language", () => {
    const pages = walk("apps/web/public", (f) => f.endsWith(".html") && !f.includes("/fonts/"));
    expect(pages.length).toBeGreaterThanOrEqual(4);
    for (const file of pages) {
      const html = read(file);
      const lang = html.match(/<html lang="([^"]+)"/)?.[1] ?? "";
      expect(html, file).toContain('href="/fonts/fonts.css"');
      const linked = [...html.matchAll(/\/fonts\/(noto-sans-[a-z]+\.css)/g)].map((m) => m[1]);
      const want = CJK_BY_LANG[lang];
      expect(linked, `${file} (${lang})`).toEqual(want ? [`noto-sans-${want}.css`] : []);
    }
  });

  it("preloads only the Latin Geist files, never a CJK subset", () => {
    const pages = walk("apps/web/public", (f) => f.endsWith(".html") && !f.includes("/fonts/"));
    for (const file of pages) {
      const html = read(file);
      expect(html, file).toContain('rel="preload" href="/fonts/files/geist-latin-wght-normal.woff2"');
      expect(html, file).not.toMatch(/<link[^>]+rel="preload"[^>]+noto-sans/);
    }
    const base = read("apps/web/src/layouts/Base.astro");
    expect(base).toContain('/fonts/files/geist-latin-wght-normal.woff2');
    expect(base).not.toMatch(/rel="preload"[^>]+noto-sans/);
  });

  it("ships the font licenses with the font files", () => {
    for (const file of [
      "Geist-OFL.txt",
      "Geist-Mono-OFL.txt",
      "Instrument-Serif-OFL.txt",
      "Noto-Sans-SC-OFL.txt",
      "Noto-Sans-TC-OFL.txt",
      "Noto-Sans-JP-OFL.txt",
      "Noto-Sans-KR-OFL.txt",
    ]) {
      expect(existsSync(join(ROOT, "apps/web/public/fonts/licenses", file)), file).toBe(true);
    }
  });
});
