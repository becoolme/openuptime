/** The parts of a server report a usage rule reads. Structural so this helper stays free of storage types. */
export interface UsageSnapshot {
  metrics: { cpu: number; memUsed: number };
  disks: { mount: string; used: number; total: number }[];
}

const percent = (used: number, total: number) => Math.min(100, Math.max(0, (used / total) * 100));

/**
 * The current percentage a rule reads, or null when that reading is unknown: memory without a known total, or a
 * disk mount that is missing from the report or has no known total. Unknown readings never clear a warning.
 */
export function serverUsageReading(metric: string, mount: string, snapshot: UsageSnapshot | null | undefined, memTotal: number): number | null {
  if (!snapshot) return null;
  if (metric === "cpu") return percent(snapshot.metrics.cpu, 100);
  if (metric === "memory") return memTotal > 0 ? percent(snapshot.metrics.memUsed, memTotal) : null;
  if (metric === "disk") {
    const matches = snapshot.disks.filter((d) => d.mount === mount && d.total > 0);
    return matches.length ? Math.max(...matches.map((d) => percent(d.used, d.total))) : null;
  }
  return null;
}
