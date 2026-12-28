// @vitest-environment node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

// ".modal .card" also hits cards inside a dialog, which gave them the dialog's own width, padding and scrolling
it("styles only the dialog itself, not cards inside it", () => {
  const css = readFileSync(fileURLToPath(new URL("./base.css", import.meta.url)), "utf8");
  expect(css).toContain(".modal>.card");
  expect(css).not.toMatch(/\.modal\s+\.card/);
});
