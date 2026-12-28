import { useEffect, useRef, useState } from "react";
import { api, type MonitorMetric, type MonitorMetricHistory, type MonitorMetricPoint } from "../lib/api";
import { t } from "../lib/i18n";
import { pollWhileVisible } from "../lib/poll";
import { fmtDateTime, fmtTime } from "../lib/time";
import Segmented from "@openuptime/ui/segmented";

const RANGES: { value: 1 | 7 | 30; label: string }[] = [{ value: 1, label: "24h" }, { value: 7, label: "7d" }, { value: 30, label: "30d" }];
const COLORS = ["c1", "c2", "c3", "c4", "c5"];

const number = (value: number) => Number.isInteger(value) ? String(value) : String(Number(value.toFixed(4)));
const shown = (value: number, unit?: string) => `${number(value)}${unit ? (/^[%‰°]/.test(unit) ? unit : ` ${unit}`) : ""}`;

/** The ends of the scale are padded, so their exact digits mean nothing. */
const scale = (value: number) => Number(value.toPrecision(3));

/** Hours for a day or less; longer ranges need the date to mean anything. */
const axisTime = (time: number, span: number) => span > 86_400_000 ? new Date(time).toLocaleDateString([], { month: "short", day: "numeric" }) : fmtTime(time);

type RegionPoints = { region: string; points: MonitorMetricPoint[]; color: string };

function MetricChart({ metric, history, from, to, intervalSec, regionName }: { metric: MonitorMetric; history: MonitorMetricHistory; from: number; to: number; intervalSec: number; regionName: (id: string) => string }) {
  const W = 600, H = 150;
  const ref = useRef<SVGSVGElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const byRegion = new Map<string, MonitorMetricPoint[]>();
  for (const point of history.points) {
    const points = byRegion.get(point.region);
    if (points) points.push(point); else byRegion.set(point.region, [point]);
  }
  const series: RegionPoints[] = [...byRegion.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([region, points], i) => ({ region, points, color: COLORS[i % COLORS.length] }));
  const numbers = history.points.flatMap(point => {
    const value = point.values?.[metric.path];
    return typeof value === "number" && Number.isFinite(value) ? [value] : [];
  });
  const limits = [metric.above?.threshold, metric.below?.threshold].filter((value): value is number => typeof value === "number");
  const all = [...numbers, ...limits];
  let bottom = all.length ? Math.min(...all) : 0;
  let top = all.length ? Math.max(...all) : 1;
  if (top === bottom) { const pad = Math.abs(top) * 0.1 || 1; top += pad; bottom -= pad; }
  else { const pad = (top - bottom) * 0.08; top += pad; bottom -= pad; }
  const x = (time: number) => ((time - from) / Math.max(1, to - from)) * W;
  const y = (value: number) => H - ((Math.min(top, Math.max(bottom, value)) - bottom) / (top - bottom)) * (H - 4) - 2;
  // A reading with a gap on both sides has no line to be part of, so it is drawn as a dot.
  const path = (region: RegionPoints) => {
    let line = "", dots = "", alone = "";
    let previous = 0;
    for (const point of region.points) {
      const value = point.values?.[metric.path];
      const time = new Date(point.checkedAt).getTime();
      if (typeof value !== "number" || !Number.isFinite(value)) { previous = 0; dots += alone; alone = ""; continue; }
      const gap = !previous || time - previous > Math.max(1, intervalSec) * 2500;
      const spot = `${x(time).toFixed(1)},${y(value).toFixed(1)}`;
      line += `${gap ? "M" : "L"}${spot}`;
      if (gap) dots += alone;
      alone = gap ? `M${spot}L${spot}` : "";
      previous = time;
    }
    return { line, dots: dots + alone };
  };
  const times = [...new Set(history.points.map(point => new Date(point.checkedAt).getTime()))].sort((a, b) => a - b);
  const onMove = (event: React.MouseEvent) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box || !times.length) return;
    const at = from + ((event.clientX - box.left) / box.width) * (to - from);
    let best = 0;
    times.forEach((time, i) => { if (Math.abs(time - at) < Math.abs(times[best] - at)) best = i; });
    setHover(best);
  };
  const at = hover == null ? null : times[hover];
  const near = (region: RegionPoints) => at == null ? null : region.points.find(point => new Date(point.checkedAt).getTime() === at) ?? null;
  const latest = (region: RegionPoints) => region.points[region.points.length - 1];
  const reading = (region: RegionPoints) => {
    const point = at != null ? near(region) : latest(region);
    const value = point?.values?.[metric.path];
    return typeof value === "number" ? shown(value, metric.unit) : "—";
  };
  return (
    <div className="card cc srv-chart">
      <div className="srv-chart-h">
        <h4 style={{ textTransform: "none" }}>{metric.name}</h4>
        <div className="srv-legend">
          {series.map(region => <span key={region.region}><i className={region.color} />{regionName(region.region)} <b className="mono">{reading(region)}</b></span>)}
        </div>
      </div>
      {(metric.above || metric.below) && (
        <div className="srv-chart-notes">
          {metric.above && <span>{t("Warns at or above {threshold} ({n} in a row), recovers below it ({m} in a row)").replace("{threshold}", shown(metric.above.threshold, metric.unit)).replace("{n}", String(metric.above.consecutive)).replace("{m}", String(metric.above.recovery))}</span>}
          {metric.below && <span>{t("Warns at or below {threshold} ({n} in a row), recovers above it ({m} in a row)").replace("{threshold}", shown(metric.below.threshold, metric.unit)).replace("{n}", String(metric.below.consecutive)).replace("{m}", String(metric.below.recovery))}</span>}
        </div>
      )}
      {numbers.length === 0 ? <div className="srv-chart-empty faint">{t("No numeric readings in this range")}</div> : (
        <div className="srv-plot">
          <svg ref={ref} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label={metric.name}>
            {[0.25, 0.5, 0.75].map(f => <line key={f} x1={0} x2={W} y1={H * f} y2={H * f} className="grid" vectorEffect="non-scaling-stroke" />)}
            {metric.above && <line x1={0} x2={W} y1={y(metric.above.threshold)} y2={y(metric.above.threshold)} className="cursor" strokeDasharray="5 4" vectorEffect="non-scaling-stroke" />}
            {metric.below && <line x1={0} x2={W} y1={y(metric.below.threshold)} y2={y(metric.below.threshold)} className="cursor" strokeDasharray="5 4" vectorEffect="non-scaling-stroke" />}
            {series.map(region => {
              const { line, dots } = path(region);
              return (
                <g key={region.region}>
                  <path d={line} className={`ln ${region.color}`} vectorEffect="non-scaling-stroke" />
                  {dots && <path d={dots} className={`ln ${region.color}`} style={{ strokeWidth: 5, strokeLinecap: "round" }} vectorEffect="non-scaling-stroke" />}
                </g>
              );
            })}
            {at != null && <line x1={x(at)} x2={x(at)} y1={0} y2={H} className="cursor" vectorEffect="non-scaling-stroke" />}
          </svg>
          <span className="srv-top faint mono">{shown(scale(top), metric.unit)}</span>
          <span className="srv-bot faint mono">{shown(scale(bottom), metric.unit)}</span>
          {at != null && <span className="srv-at faint mono">{fmtDateTime(new Date(at).toISOString())}</span>}
        </div>
      )}
      <div className="ax"><span>{axisTime(from, to - from)}</span><span>{axisTime(to, to - from)}</span></div>
    </div>
  );
}

/** Per-region history of the numeric fields an HTTP monitor reads from its check response. */
export default function MonitorMetrics({ id, metrics, intervalSec, regionName }: { id: string; metrics: MonitorMetric[]; intervalSec: number; regionName: (id: string) => string }) {
  const [range, setRange] = useState<1 | 7 | 30>(1);
  // Kept with the monitor and range it was loaded for, so the old charts stay in place while another range loads.
  const [loaded, setLoaded] = useState<{ id: string; range: number; history: MonitorMetricHistory } | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let live = true;
    const load = () => api.metricHistory(id, range).then(value => { if (live) { setLoaded({ id, range, history: value }); setErr(""); } })
      .catch(error => { if (live) setErr((error as Error).message); });
    load();
    const stop = pollWhileVisible(load, 60_000);
    return () => { live = false; stop(); };
  }, [id, range]);
  if (!metrics.length) return null;
  const history = loaded?.id === id ? loaded.history : null;
  const to = Date.now();
  const start = to - (loaded?.range ?? range) * 86_400_000;
  // The API returns the newest readings when a range holds too many; the axis then starts at the first one it sent.
  const first = history?.truncated ? history.points[0]?.checkedAt : undefined;
  const from = first ? Math.max(start, new Date(first).getTime()) : start;
  return (
    <>
      <div className="tool" style={{ marginTop: 18 }}>
        <h3 style={{ margin: 0 }}>{t("Metric readings")}</h3>
        <Segmented label={t("Time range")} value={range} onChange={setRange} options={RANGES.map(item => ({ value: item.value, label: item.label }))} />
      </div>
      {err && <p className="err" role="alert">{err}</p>}
      {first && <p className="muted" style={{ marginBottom: 10 }}>{t("There are too many readings to show them all. Showing the ones since {time}.").replace("{time}", fmtDateTime(first))}</p>}
      {!history && !err && <p className="muted">{t("Loading…")}</p>}
      {history && <div className="srv-charts">
        {metrics.map(metric => <MetricChart key={metric.path} metric={metric} history={history} from={from} to={to} intervalSec={intervalSec} regionName={regionName} />)}
      </div>}
    </>
  );
}
