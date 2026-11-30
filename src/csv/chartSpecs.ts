import type { DatasetProfile } from './profiler';

export type ChartType = 'bar' | 'line' | 'histogram';

export interface ChartDataPoint {
  label: string;
  value: number;
}

export interface DeterministicChartSpec {
  id: string;
  title: string;
  description: string;
  type: ChartType;
  xAxisLabel: string;
  yAxisLabel: string;
  data: ChartDataPoint[];
}

export function generateDefaultCharts(profile: DatasetProfile): DeterministicChartSpec[] {
  const charts: DeterministicChartSpec[] = [];

  const dateCols = profile.columns.filter((c) => c.type === 'date' && !c.isPiiSuspect);
  const numCols = profile.columns.filter((c) => c.type === 'number' && !c.isPiiSuspect);
  const catCols = profile.columns.filter(
    (c) =>
      (c.type === 'text' || c.type === 'boolean') &&
      !c.isPiiSuspect &&
      (c.topCategories?.length || 0) > 1 &&
      (c.totalCount === 0 || c.uniqueCount <= 30 || c.uniqueCount / c.totalCount < 0.5)
  );

  // 1. Time-Series Line Chart (if date column exists + numeric column exists)
  if (dateCols.length > 0 && numCols.length > 0) {
    const dateCol = dateCols[0];
    const numCol = numCols[0];

    const dataPoints: ChartDataPoint[] = profile.previewRows
      .filter((r) => r[dateCol.name] && !isNaN(Number(r[numCol.name])))
      .slice(0, 15)
      .map((r) => ({
        label: r[dateCol.name],
        value: Number(r[numCol.name]),
      }));

    if (dataPoints.length > 2) {
      charts.push({
        id: 'time-series-default',
        title: `${numCol.name} Over Time`,
        description: `Temporal progression of ${numCol.name} grouped by ${dateCol.name}.`,
        type: 'line',
        xAxisLabel: dateCol.name,
        yAxisLabel: numCol.name,
        data: dataPoints,
      });
    }
  }

  // 2. Categorical Distribution Bar Chart (category column + top values)
  if (catCols.length > 0) {
    const catCol = catCols[0];
    const top = catCol.topCategories || [];

    if (top.length > 1) {
      charts.push({
        id: 'category-bar-default',
        title: `Distribution of ${catCol.name}`,
        description: `Frequency counts for the top occurrences in ${catCol.name}.`,
        type: 'bar',
        xAxisLabel: catCol.name,
        yAxisLabel: 'Record Count',
        data: top.map((t) => ({
          label: t.value,
          value: t.count,
        })),
      });
    }
  }

  // 3. Numeric Histogram / Distribution (for primary numeric column)
  if (numCols.length > 0 && charts.length < 3) {
    const numCol = numCols[numCols.length - 1];
    const values = profile.previewRows
      .map((r) => Number(r[numCol.name]))
      .filter((n) => !isNaN(n));

    if (values.length > 3) {
      const min = Math.min(...values);
      const max = Math.max(...values);
      const bins = 5;
      const binWidth = (max - min) / bins || 1;

      const histogramBins: ChartDataPoint[] = [];
      for (let i = 0; i < bins; i++) {
        const bStart = Math.round(min + i * binWidth);
        const bEnd = Math.round(min + (i + 1) * binWidth);
        const count = values.filter((v) => (i === bins - 1 ? v >= bStart && v <= bEnd : v >= bStart && v < bEnd)).length;
        histogramBins.push({
          label: `${bStart}-${bEnd}`,
          value: count,
        });
      }

      charts.push({
        id: 'histogram-default',
        title: `${numCol.name} Distribution`,
        description: `Binned frequency spread for ${numCol.name}.`,
        type: 'histogram',
        xAxisLabel: 'Value Range',
        yAxisLabel: 'Frequency',
        data: histogramBins,
      });
    }
  }

  return charts;
}

/**
 * Deterministic fallback charts when AI chart suggestion is unconfigured or unavailable.
 * Computed strictly from local preview rows and column statistics without any AI call.
 */
export function buildDeterministicFallbackCharts(profile: DatasetProfile): DeterministicChartSpec[] {
  const defaults = generateDefaultCharts(profile);
  const numCol = profile.columns.find((c) => c.type === 'number' && !c.isPiiSuspect)?.name;
  const catCol = (
    profile.columns.find(
      (c) =>
        c.type === 'text' &&
        !c.isPiiSuspect &&
        (c.topCategories?.length || 0) > 1 &&
        (c.totalCount === 0 || c.uniqueCount <= 30 || c.uniqueCount / c.totalCount < 0.5)
    ) || profile.columns.find((c) => c.type === 'text' && !c.isPiiSuspect && (c.topCategories?.length || 0) > 1)
  )?.name;

  if (numCol && catCol) {
    const groups = new Map<string, number>();
    for (const r of profile.previewRows) {
      const cat = String(r[catCol] || 'Other').trim();
      const num = Number(r[numCol]);
      if (!isNaN(num)) {
        groups.set(cat, (groups.get(cat) || 0) + num);
      }
    }
    const barData = Array.from(groups.entries())
      .map(([label, value]) => ({ label, value: Math.round(value * 100) / 100 }))
      .slice(0, 10);

    if (barData.length > 1) {
      const result: DeterministicChartSpec[] = [
        {
          id: 'fallback-bar-dist',
          title: `${numCol} Distribution by ${catCol}`,
          description: `Local deterministic sum of ${numCol} grouped by ${catCol}.`,
          type: 'bar',
          xAxisLabel: catCol,
          yAxisLabel: numCol,
          data: barData,
        },
      ];

      // Add binned histogram of primary numeric column for distribution visibility
      const values = profile.previewRows
        .map((r) => Number(r[numCol]))
        .filter((n) => !isNaN(n));
      if (values.length > 2) {
        const min = Math.min(...values);
        const max = Math.max(...values);
        const bins = 5;
        const binWidth = (max - min) / bins || 1;
        const histData: ChartDataPoint[] = [];
        for (let i = 0; i < bins; i++) {
          const bStart = Math.round(min + i * binWidth);
          const bEnd = Math.round(min + (i + 1) * binWidth);
          const count = values.filter((v) =>
            i === bins - 1 ? v >= min + i * binWidth && v <= max : v >= min + i * binWidth && v < min + (i + 1) * binWidth
          ).length;
          histData.push({ label: bStart === bEnd ? `${bStart}` : `${bStart}-${bEnd}`, value: count });
        }
        result.push({
          id: 'fallback-hist-density',
          title: `${numCol} Frequency Density`,
          description: `Histogram distribution of observed values for ${numCol}.`,
          type: 'histogram',
          xAxisLabel: 'Range',
          yAxisLabel: 'Count',
          data: histData,
        });
      }

      for (const d of defaults) {
        if (result.length >= 4) break;
        if (d.type === 'line') result.push(d);
      }
      return result;
    }
  }

  return defaults;
}
