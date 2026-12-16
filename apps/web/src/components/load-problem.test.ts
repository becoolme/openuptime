import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiError } from "../lib/api";
import LoadProblem, { loadProblemKind } from "./LoadProblem";

describe("load problem states", () => {
  it("distinguishes a missing detail from another load failure", () => {
    expect(loadProblemKind(new ApiError("missing", 404, null))).toBe("not-found");
    expect(loadProblemKind(new ApiError("broken", 500, null))).toBe("error");
    expect(loadProblemKind(new Error("network"))).toBe("error");
  });

  it("announces the failure and offers a way back and a retry", () => {
    const html = renderToStaticMarkup(createElement(LoadProblem, {
      back: { href: "/app", label: "← Monitors" },
      title: "Could not load this monitor",
      message: "Check your connection and try again.",
      onRetry() {},
    }));
    expect(html).toContain('href="/app"');
    expect(html).toContain('role="alert"');
    expect(html).toContain("Check your connection and try again.");
    expect(html).toContain("Try again");
  });
});
