import type { AggregatedProjectTelemetryDto } from '../lib/api-client.js';

export interface MetricChartProps {
  readonly title: string;
  readonly unit: string;
  readonly history: readonly AggregatedProjectTelemetryDto[];
  readonly v1Selector: (point: AggregatedProjectTelemetryDto) => number;
  readonly v2Selector: (point: AggregatedProjectTelemetryDto) => number | null;
  readonly v2SecondarySelector?: (point: AggregatedProjectTelemetryDto) => number | null;
  readonly v1Label?: string;
  readonly v2Label?: string;
  readonly v2SecondaryLabel?: string;
  readonly thresholdValue?: number;
  readonly thresholdLabel?: string;
  readonly v2Color?: string;
}

const CHART_WIDTH = 600;
const CHART_HEIGHT = 180;
const PAD_LEFT = 46;
const PAD_RIGHT = 12;
const PAD_TOP = 14;
const PAD_BOTTOM = 18;

function formatValue(value: number, unit: string): string {
  const rounded = value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
  return unit === '' ? String(rounded) : `${String(rounded)}${unit}`;
}

function buildPolylinePoints(values: readonly (number | null)[], maxVal: number): string {
  const plotW = CHART_WIDTH - PAD_LEFT - PAD_RIGHT;
  const plotH = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;
  const stepX = values.length > 1 ? plotW / (values.length - 1) : plotW;

  const coords: string[] = [];
  values.forEach((val, idx) => {
    if (val === null || !Number.isFinite(val)) {
      return;
    }
    const clamped = Math.max(0, val);
    const x = values.length === 1 ? PAD_LEFT + plotW / 2 : PAD_LEFT + idx * stepX;
    const y = PAD_TOP + plotH - (clamped / maxVal) * plotH;
    coords.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  });
  return coords.join(' ');
}

export function MetricChart({
  title,
  unit,
  history,
  v1Selector,
  v2Selector,
  v2SecondarySelector,
  v1Label = 'v1 Stable',
  v2Label = 'v2 Canary',
  v2SecondaryLabel,
  thresholdValue,
  thresholdLabel,
  v2Color = '#22d3ee',
}: MetricChartProps) {
  const v1Values = history.map(v1Selector);
  const v2Values = history.map(v2Selector);
  const v2SecValues = v2SecondarySelector !== undefined ? history.map(v2SecondarySelector) : [];

  const allNumeric: number[] = [];
  for (const v of v1Values) {
    if (Number.isFinite(v)) {
      allNumeric.push(v);
    }
  }
  for (const v of v2Values) {
    if (v !== null && Number.isFinite(v)) {
      allNumeric.push(v);
    }
  }
  for (const v of v2SecValues) {
    if (v !== null && Number.isFinite(v)) {
      allNumeric.push(v);
    }
  }
  if (thresholdValue !== undefined && Number.isFinite(thresholdValue)) {
    allNumeric.push(thresholdValue);
  }

  const rawMax = allNumeric.length > 0 ? Math.max(...allNumeric) : 1;
  const maxVal = rawMax <= 0 ? 1 : rawMax * 1.15;

  const latestV1 = v1Values.length > 0 ? (v1Values[v1Values.length - 1] ?? 0) : 0;
  const latestV2 = v2Values.length > 0 ? (v2Values[v2Values.length - 1] ?? null) : null;

  const plotH = CHART_HEIGHT - PAD_TOP - PAD_BOTTOM;
  const plotW = CHART_WIDTH - PAD_LEFT - PAD_RIGHT;
  const gridLevels = [0, 0.5, 1];
  const thresholdY =
    thresholdValue !== undefined && Number.isFinite(thresholdValue)
      ? PAD_TOP + plotH - (Math.max(0, thresholdValue) / maxVal) * plotH
      : null;

  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-200">{title}</h3>
        <div className="telemetry-badge flex items-center gap-3 text-[11px]">
          <span className="inline-flex items-center gap-1.5 text-emerald-300">
            <span className="h-2 w-2 rounded-full bg-emerald-400" />
            {v1Label}: <strong>{formatValue(latestV1, unit)}</strong>
          </span>
          <span className="inline-flex items-center gap-1.5 text-cyan-300">
            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: v2Color }} />
            {v2Label}: <strong>{latestV2 !== null ? formatValue(latestV2, unit) : '—'}</strong>
          </span>
          {v2SecondaryLabel !== undefined && (
            <span className="inline-flex items-center gap-1 text-amber-300">
              <span className="h-0.5 w-3 bg-amber-400" />
              {v2SecondaryLabel}
            </span>
          )}
        </div>
      </div>

      {history.length === 0 ? (
        <div className="flex h-44 items-center justify-center rounded-lg border border-dashed border-slate-800 bg-slate-950/60 text-xs text-slate-500">
          Waiting for live telemetry snapshots...
        </div>
      ) : (
        <svg
          role="img"
          aria-label={`${title} chart`}
          viewBox={`0 0 ${String(CHART_WIDTH)} ${String(CHART_HEIGHT)}`}
          className="h-44 w-full overflow-visible rounded-lg bg-slate-950/60"
        >
          {gridLevels.map((level) => {
            const y = PAD_TOP + plotH - level * plotH;
            const labelVal = level * maxVal;
            return (
              <g key={String(level)}>
                <line
                  x1={PAD_LEFT}
                  x2={PAD_LEFT + plotW}
                  y1={y}
                  y2={y}
                  stroke="#1e293b"
                  strokeWidth={1}
                />
                <text
                  x={PAD_LEFT - 6}
                  y={y + 3}
                  textAnchor="end"
                  fill="#64748b"
                  fontSize="10"
                  fontFamily="ui-monospace, monospace"
                >
                  {formatValue(labelVal, unit)}
                </text>
              </g>
            );
          })}

          {thresholdY !== null && (
            <g>
              <line
                x1={PAD_LEFT}
                x2={PAD_LEFT + plotW}
                y1={thresholdY}
                y2={thresholdY}
                stroke="#f43f5e"
                strokeWidth={1.2}
                strokeDasharray="5 4"
              />
              {thresholdLabel !== undefined && (
                <text
                  x={PAD_LEFT + plotW - 2}
                  y={Math.max(11, thresholdY - 4)}
                  textAnchor="end"
                  fill="#fb7185"
                  fontSize="9.5"
                  fontFamily="ui-monospace, monospace"
                >
                  {thresholdLabel}
                </text>
              )}
            </g>
          )}

          <polyline
            fill="none"
            stroke="#10b981"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
            points={buildPolylinePoints(v1Values, maxVal)}
          />

          <polyline
            fill="none"
            stroke={v2Color}
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
            points={buildPolylinePoints(v2Values, maxVal)}
          />

          {v2SecondarySelector !== undefined && (
            <polyline
              fill="none"
              stroke="#f59e0b"
              strokeWidth={1.5}
              strokeDasharray="4 3"
              strokeLinejoin="round"
              strokeLinecap="round"
              points={buildPolylinePoints(v2SecValues, maxVal)}
            />
          )}
        </svg>
      )}
    </div>
  );
}
