/**
 * Charts per UI/UX 5 (charts): single series in slot 1, 2 px lines with a 12% area wash, thin
 * columns with 4 px rounded tops, hairline horizontal grid, tabular ticks, a crosshair tooltip,
 * and a table view of the same data. Values are counts and quantities, never money in floats:
 * money charts take the formatted labels with them.
 */
import { useEffect, useId, useRef, useState } from 'react';

export interface Point {
  /** Axis label, e.g. "12 Dec" or "14:00". */
  label: string;
  value: number;
  /** Shown in the tooltip and the table; defaults to the grouped value. */
  display?: string;
}

/** Drawn at the card's own pixel width, so ticks stay 12 px whatever the layout. */
const FALLBACK_W = 720;
const H = 200;
/** Horizontal padding of .chart-wrap (2 × --ml-space-4). */
const WRAP_PAD = 32;

function useWidth() {
  const ref = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(FALLBACK_W);
  useEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry !== undefined)
        setWidth(Math.max(240, Math.floor(entry.contentRect.width) - WRAP_PAD));
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, []);
  return [ref, width] as const;
}
const PAD = { top: 12, right: 12, bottom: 24, left: 52 };

function niceMax(max: number): number {
  if (max <= 0) return 1;
  const exponent = 10 ** Math.floor(Math.log10(max));
  const steps = [1, 2, 2.5, 5, 10];
  const step = steps.find((s) => s * exponent >= max) ?? 10;
  return step * exponent;
}

function compact(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n * 100) / 100);
}

const shown = (p: Point) => p.display ?? p.value.toLocaleString('en-IE');

function DataTable({ points, unit }: { points: readonly Point[]; unit: string }) {
  return (
    <table className="lines compact-table">
      <thead>
        <tr>
          <th>When</th>
          <th className="num">{unit}</th>
        </tr>
      </thead>
      <tbody>
        {points.map((p) => (
          <tr key={p.label}>
            <td>{p.label}</td>
            <td className="num">{shown(p)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Summary text for screen readers: total and the largest point. */
function summary(points: readonly Point[], unit: string): string {
  if (points.length === 0) return `No ${unit} in this range.`;
  const top = points.reduce((a, b) => (b.value > a.value ? b : a));
  return `${String(points.length)} points; highest ${shown(top)} ${unit} at ${top.label}.`;
}

export function TimeChart({
  title,
  unit,
  points,
  kind = 'line',
}: {
  title: string;
  unit: string;
  points: readonly Point[];
  kind?: 'line' | 'columns';
}) {
  const [table, setTable] = useState(false);
  const [hover, setHover] = useState<number | null>(null);
  const id = useId();
  const [card, W] = useWidth();
  const max = niceMax(Math.max(0, ...points.map((p) => p.value)));
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const step = points.length > 1 ? innerW / (points.length - 1) : innerW;
  const slot = innerW / Math.max(points.length, 1);
  const x = (i: number) => (kind === 'line' ? PAD.left + i * step : PAD.left + i * slot + slot / 2);
  const y = (v: number) => PAD.top + innerH - (v / max) * innerH;
  const line = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`)
    .join('');
  const area = `${line}L${x(points.length - 1).toFixed(1)},${String(PAD.top + innerH)}L${x(0).toFixed(1)},${String(PAD.top + innerH)}Z`;
  // Room for the longest label at 12 px (about 6.5 px a character) and a gap. On a line the first
  // label grows inwards from the edge while the second is centred, so they need half a label more.
  const longest = Math.max(0, ...points.map((p) => p.label.length)) * 6.5;
  const labelW = Math.max(72, longest * (kind === 'line' ? 1.5 : 1) + 12);
  const labelEvery = Math.max(
    1,
    Math.ceil(points.length / Math.max(2, Math.floor(innerW / labelW))),
  );
  const hovered = hover === null ? undefined : points[hover];
  const barW = Math.max(2, Math.min(24, slot - 2));
  // A line's first and last points sit on the plot edges: their labels grow inwards.
  const anchor = (i: number) =>
    kind === 'columns' ? 'middle' : i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle';

  return (
    <section ref={card} className="card chart-card" aria-labelledby={`${id}-t`}>
      <div className="card-head">
        <h3 id={`${id}-t`}>{title}</h3>
        <button
          type="button"
          className="link-btn"
          onClick={() => {
            setTable(!table);
          }}
        >
          {table ? 'Chart' : 'Table'}
        </button>
      </div>
      <p className="sr-only">{summary(points, unit)}</p>
      {table ? (
        <DataTable points={points} unit={unit} />
      ) : (
        <div className="chart-wrap">
          <svg
            className="chart"
            viewBox={`0 0 ${String(W)} ${String(H)}`}
            width={W}
            height={H}
            role="img"
            aria-label={`${title}. ${summary(points, unit)}`}
            onMouseLeave={() => {
              setHover(null);
            }}
          >
            {[0, 0.5, 1].map((f) => (
              <g key={f}>
                <line
                  className={f === 0 ? 'axis' : 'grid'}
                  x1={PAD.left}
                  x2={W - PAD.right}
                  y1={y(max * f)}
                  y2={y(max * f)}
                />
                <text className="tick" x={PAD.left - 8} y={y(max * f) + 4} textAnchor="end">
                  {compact(max * f)}
                </text>
              </g>
            ))}
            {points.map((p, i) =>
              i % labelEvery === 0 ? (
                <text key={p.label} className="tick" x={x(i)} y={H - 6} textAnchor={anchor(i)}>
                  {p.label}
                </text>
              ) : null,
            )}
            {kind === 'line' ? (
              <>
                <path className="area" d={area} />
                <path className="series" d={line} />
              </>
            ) : (
              points.map((p, i) => {
                const h = PAD.top + innerH - y(p.value);
                const r = Math.min(4, h / 2, barW / 2);
                const left = x(i) - barW / 2;
                const top = y(p.value);
                return h <= 0 ? null : (
                  <path
                    key={p.label}
                    className="bar"
                    d={`M${left.toFixed(1)},${String(PAD.top + innerH)}V${(top + r).toFixed(1)}Q${left.toFixed(1)},${top.toFixed(1)} ${(left + r).toFixed(1)},${top.toFixed(1)}H${(left + barW - r).toFixed(1)}Q${(left + barW).toFixed(1)},${top.toFixed(1)} ${(left + barW).toFixed(1)},${(top + r).toFixed(1)}V${String(PAD.top + innerH)}Z`}
                  />
                );
              })
            )}
            {hover === null ? null : (
              <line
                className="crosshair"
                x1={x(hover)}
                x2={x(hover)}
                y1={PAD.top}
                y2={PAD.top + innerH}
              />
            )}
            {points.map((p, i) => (
              <rect
                key={p.label}
                className="hit"
                x={x(i) - slot / 2}
                y={PAD.top}
                width={slot}
                height={innerH}
                onMouseEnter={() => {
                  setHover(i);
                }}
              />
            ))}
          </svg>
          {hovered === undefined ? null : (
            <div className="tooltip" role="status">
              <b>{hovered.label}</b> {shown(hovered)} {unit}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** Ranked horizontal bars in one hue, values right-aligned (nominal categories, UI/UX 4 S1). */
export function RankedBars({
  title,
  rows,
  empty,
  loading = false,
}: {
  title: string;
  rows: readonly { label: string; value: number; display: string }[];
  empty: string;
  loading?: boolean;
}) {
  const max = Math.max(0, ...rows.map((r) => r.value));
  return (
    <section className="card chart-card">
      <div className="card-head">
        <h3>{title}</h3>
      </div>
      {loading ? (
        <p className="pad" aria-busy="true">
          <span className="skeleton" />
        </p>
      ) : rows.length === 0 ? (
        <p className="meta pad">{empty}</p>
      ) : (
        <table className="ranked">
          <tbody>
            {rows.map((r) => (
              <tr key={r.label}>
                <th scope="row">{r.label}</th>
                <td className="ranked-track">
                  <span
                    className="ranked-fill"
                    style={{ width: `${String(max === 0 ? 0 : (r.value / max) * 100)}%` }}
                  />
                </td>
                <td className="num">{r.display}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
