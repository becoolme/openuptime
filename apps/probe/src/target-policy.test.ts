import { describe, expect, it } from "vitest";
import { parseTargetPolicy } from "./target-policy";

describe("outbound probe local target policy", () => {
  it("is unrestricted when unset or blank", () => {
    for (const raw of [undefined, "", "   "]) {
      const p = parseTargetPolicy(raw);
      expect(p.restricted).toBe(false);
      expect(p.allows("http", "https://anything.example.com/")).toBe(true);
      expect(p.allows("tcp", "10.0.0.5:22")).toBe(true);
    }
  });

  it("matches exact hosts, ports, wildcards and IPv4 CIDRs", () => {
    const p = parseTargetPolicy("internal.example.com, 127.0.0.1:8080, *.corp.example, 10.0.0.0/8, 192.168.1.5");
    expect(p.invalid).toEqual([]);
    expect(p.restricted).toBe(true);
    expect(p.allows("http", "http://internal.example.com/health")).toBe(true);
    expect(p.allows("http", "http://sub.internal.example.com/health")).toBe(false);
    expect(p.allows("http", "http://127.0.0.1:8080/")).toBe(true);
    expect(p.allows("http", "http://127.0.0.1:8081/")).toBe(false);
    expect(p.allows("tcp", "127.0.0.1:8080")).toBe(true);
    expect(p.allows("http", "https://api.corp.example/")).toBe(true);
    expect(p.allows("http", "https://corp.example/")).toBe(false);
    expect(p.allows("tcp", "10.20.30.40:5432")).toBe(true);
    expect(p.allows("tcp", "11.0.0.1:5432")).toBe(false);
    expect(p.allows("tcp", "192.168.1.5:22")).toBe(true);
    expect(p.allows("http", "http://example.org/")).toBe(false);
  });

  it("supports origins and bracketed IPv6 and rejects malformed entries", () => {
    const p = parseTargetPolicy("https://good.example, http://[::1]:9000, not a host, 999.1.1.1, 10.0.0.0/99, host:notaport");
    expect(p.rules).toHaveLength(2);
    expect(p.invalid).toHaveLength(4);
    expect(p.allows("http", "https://good.example/path")).toBe(true);
    expect(p.allows("http", "https://other.example/")).toBe(false);
    expect(p.allows("tcp", "[::1]:9000")).toBe(true);
  });

  it("denies every target when only invalid entries are given", () => {
    const p = parseTargetPolicy("not a host");
    expect(p.restricted).toBe(true);
    expect(p.rules).toEqual([]);
    expect(p.allows("http", "https://example.com/")).toBe(false);
  });
});
