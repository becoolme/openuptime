import { hostPort } from "../../api/src/netguard";

/**
 * The probe operator's local allowlist. When PROBE_ALLOWED_TARGETS is set, a claimed job is only run if its target
 * matches one of the entries; everything else is refused before any connection is attempted. Entries are comma-separated
 * hostnames, exact IPs, IPv4 CIDRs, optionally with `:port`; `*.example.com` matches subdomains. This is a restriction
 * on top of the deployment's private-target policy, never a way to relax it.
 */
export type TargetRule =
  | { kind: "host"; host: string; wildcard?: boolean; port?: number }
  | { kind: "cidr"; base: number; bits: number; port?: number };

export type TargetPolicy = {
  restricted: boolean;
  rules: TargetRule[];
  invalid: string[];
  allows(type: string, target: string): boolean;
  /** For redirect and dial guards: a bare host check (port given where the request knows it). */
  allowsHostPort(host: string, port?: number): boolean;
};

const V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function ipv4(s: string): number | null {
  const m = V4.exec(s);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((n) => n > 255)) return null;
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

const normaliseHost = (h: string) => h.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");

function parseRule(raw: string): TargetRule | null {
  let text = raw.trim().toLowerCase();
  if (!text) return null;
  // An origin is accepted as a convenience; a path is not part of a target rule.
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(text)) {
    try {
      const u = new URL(text);
      if (u.pathname !== "/" && u.pathname !== "") return null;
      if (u.username || u.password) return null;
      const h = u.hostname.replace(/^\[|\]$/g, "");
      text = (h.includes(":") ? `[${h}]` : h) + (u.port ? `:${u.port}` : "");
    } catch { return null; }
  }
  let port: number | undefined;
  let hostPart = text;
  if (text.startsWith("[")) {
    const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(text);
    if (!m) return null;
    hostPart = m[1];
    if (m[2]) port = Number(m[2]);
  } else {
    const colons = [...text].filter((ch) => ch === ":").length;
    if (colons === 1) {
      const m = /^([^:]+):(\d+)$/.exec(text);
      if (!m) return null;
      hostPart = m[1];
      port = Number(m[2]);
    }
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) return null;
  if (hostPart.includes("/")) {
    const [addr, bitsText] = hostPart.split("/");
    const base = ipv4(addr);
    const bits = Number(bitsText);
    if (base === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return null;
    return { kind: "cidr", base, bits, ...(port !== undefined ? { port } : {}) };
  }
  const host = normaliseHost(hostPart);
  if (!host || /[\s/@]/.test(host)) return null;
  // a dotted numeric host that is not a real IPv4 address is a typo, not a hostname
  if (/^[0-9.]+$/.test(host) && ipv4(host) === null) return null;
  if (host.startsWith("*.") && host.length > 2) return { kind: "host", host: host.slice(2), wildcard: true, ...(port !== undefined ? { port } : {}) };
  return { kind: "host", host, ...(port !== undefined ? { port } : {}) };
}

function targetHostPort(type: string, target: string): { host: string; port: number } | null {
  try {
    if (type === "http" || type === "websocket" || type === "mcp") {
      const u = new URL(target);
      const defaultPort = u.protocol === "https:" || u.protocol === "wss:" ? 443 : 80;
      return { host: normaliseHost(u.hostname), port: u.port ? Number(u.port) : defaultPort };
    }
    const hp = hostPort(target, 1);
    return hp ? { host: normaliseHost(hp.hostname), port: hp.port } : null;
  } catch {
    return null;
  }
}

const matchesHost = (rule: TargetRule, host: string): boolean => {
  if (rule.kind === "cidr") {
    const ip = ipv4(host);
    if (ip === null) return false;
    const mask = rule.bits === 0 ? 0 : (0xffffffff << (32 - rule.bits)) >>> 0;
    return (ip & mask) >>> 0 === (rule.base & mask) >>> 0;
  }
  if (rule.wildcard) return host.endsWith(`.${rule.host}`);
  return host === rule.host;
};

export function parseTargetPolicy(raw: string | undefined): TargetPolicy {
  const trimmed = raw?.trim() ?? "";
  const allowsHostPort = (rules: TargetRule[]) => (host: string, port?: number) => {
    const h = normaliseHost(host);
    return rules.some((rule) => matchesHost(rule, h) && (rule.port === undefined || port === undefined || rule.port === port));
  };
  if (!trimmed) return { restricted: false, rules: [], invalid: [], allows: () => true, allowsHostPort: () => true };
  const rules: TargetRule[] = [];
  const invalid: string[] = [];
  for (const part of trimmed.split(",")) {
    if (!part.trim()) continue;
    const rule = parseRule(part);
    if (rule) rules.push(rule);
    else invalid.push(part.trim().slice(0, 120));
  }
  const hostAllowed = allowsHostPort(rules);
  return {
    restricted: true, rules, invalid,
    allows(type, target) {
      const hp = targetHostPort(type, target);
      if (!hp) return false;
      return hostAllowed(hp.host, hp.port);
    },
    allowsHostPort: hostAllowed,
  };
}
