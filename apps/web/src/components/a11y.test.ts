import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = new URL("..", import.meta.url).pathname;
function sources(dir = root): string[] {
  return readdirSync(dir).flatMap((name) => {
    const at = join(dir, name);
    if (statSync(at).isDirectory()) return sources(at);
    return /\.(ts|tsx|astro)$/.test(name) ? [at] : [];
  });
}

describe("app accessibility regressions", () => {
  it("keeps native confirm and prompt out of the interface", () => {
    const hits = sources().flatMap((file) =>
      readFileSync(file, "utf8").split("\n").flatMap((line, n) => (/\b(?:window\.)?(?:confirm|prompt)\s*\(/.test(line) ? [`${file}:${n + 1}`] : [])));
    expect(hits).toEqual([]);
  });

  it("keeps switch rows on the shared control", () => {
    const hits = sources(join(root, "components")).flatMap((file) =>
      readFileSync(file, "utf8").split("\n").flatMap((line, n) => (/className=\{?["'`][^"'`]*\broute tog\b/.test(line) ? [`${file}:${n + 1}`] : [])));
    expect(hits).toEqual([]);
  });


  it("renders every confirmation dialog state", () => {
    for (const file of sources(join(root, "components"))) {
      const text = readFileSync(file, "utf8");
      const hooks = (text.match(/useConfirm\(\)/g) ?? []).length;
      expect((text.match(/\{confirmUi\}/g) ?? []).length, file).toBeGreaterThanOrEqual(hooks);
    }
  });

  it("keeps a skip link target on the shared layouts", () => {
    expect(readFileSync(join(root, "layouts/Base.astro"), "utf8")).toContain('class="skip" href="#main-content"');
    for (const layout of ["App.astro", "Doc.astro"]) expect(readFileSync(join(root, "layouts", layout), "utf8")).toContain('id="main-content"');
    expect(readFileSync(join(root, "../landing/index.html"), "utf8")).toContain('class="skip" href="#main-content"');
  });

  it("keeps public uptime bars summarized instead of exposing ninety stops", () => {
    const page = readFileSync(join(root, "pages/status/[slug].astro"), "utf8");
    expect(page).toContain('role="img" aria-label={barSummary(c, ss)}');
    expect(page).toContain('class="pub-day-open"');
    expect(page).not.toContain('role="button" tabindex="0" data-day');
  });

  it("keeps listbox options off native buttons", () => {
    const switcher = readFileSync(join(root, "components/ProjectSwitcher.tsx"), "utf8");
    expect(switcher).not.toMatch(/<button[^>]*role="option"/);
  });
});
