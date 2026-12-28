import { afterEach, describe, expect, it, vi } from "vitest";
import { copyText } from "./copy";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@openuptime/ui/toast", () => ({ toast }));
afterEach(() => { vi.unstubAllGlobals(); toast.mockReset(); });

describe("copyText", () => {
  it("reports success without a message of its own", async () => {
    vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
    expect(await copyText("x")).toBe(true);
    expect(toast).not.toHaveBeenCalled();
  });

  it("says so when the page has no clipboard access", async () => {
    vi.stubGlobal("navigator", {});
    expect(await copyText("x")).toBe(false);
    expect(toast).toHaveBeenCalledWith(expect.any(String), "err");
  });
});
