import { describe, expect, it } from "vitest";
import { timeZones, validTimeZone } from "./timezone";

describe("time zone validation", () => {
  it("accepts UTC and IANA region names", () => {
    expect(validTimeZone("UTC")).toBe(true);
    expect(validTimeZone("America/Toronto")).toBe(true);
    expect(validTimeZone(" America/Toronto ")).toBe(true);
  });

  it("rejects bare and unknown names before the API does", () => {
    expect(validTimeZone("Toronto")).toBe(false);
    expect(validTimeZone("Not/AZone")).toBe(false);
    expect(validTimeZone("")).toBe(false);
  });

  it("always offers UTC in the suggestions", () => {
    expect(timeZones()).toContain("UTC");
  });
});
