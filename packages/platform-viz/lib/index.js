// src/errors.ts
var VizError = class extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.name = "VizError";
  }
  code;
};
function fail(code, detail) {
  throw new VizError(code, detail);
}

// src/spec.ts
import { createHash } from "node:crypto";

// src/catalog.ts
var CATALOG = [
  {
    type: "bar",
    group: "\u67F1\u7EBF",
    label: "\u7EB5\u6761",
    shape: "category",
    seriesType: "bar",
    presets: {
      stacked: { label: "\u5806\u53E0", series: { stack: "total" } }
    }
  },
  {
    type: "horizontalbar",
    group: "\u67F1\u7EBF",
    label: "\u6A2A\u6761",
    shape: "category",
    seriesType: "bar",
    presets: {
      stacked: { label: "\u5806\u53E0", series: { stack: "total" } }
    }
  },
  {
    type: "line",
    group: "\u67F1\u7EBF",
    label: "\u6298\u7EBF",
    shape: "category",
    seriesType: "line",
    presets: {
      smooth: { label: "\u5E73\u6ED1", series: { smooth: true } },
      step: { label: "\u9636\u68AF", series: { step: "middle" } },
      area: { label: "\u9762\u79EF", series: { areaStyle: { opacity: 0.35 } } },
      stacked: { label: "\u5806\u53E0", series: { stack: "total" } },
      stackedarea: { label: "\u5806\u53E0\u9762\u79EF", series: { stack: "total", areaStyle: { opacity: 0.35 } } }
    }
  },
  {
    type: "pie",
    group: "\u5360\u6BD4",
    label: "\u997C\u56FE",
    shape: "pie",
    seriesType: "pie",
    presets: {
      donut: { label: "\u73AF\u56FE", series: { radius: ["52%", "72%"] } },
      rose: { label: "\u5357\u4E01\u683C\u5C14\u73AB\u7470", series: { roseType: "radius" } }
    }
  },
  {
    type: "scatter",
    group: "\u6563\u70B9",
    label: "\u6563\u70B9",
    shape: "scatter",
    seriesType: "scatter"
  },
  {
    type: "effectscatter",
    group: "\u6563\u70B9",
    label: "\u6D9F\u6F2A\u6563\u70B9",
    shape: "scatter",
    seriesType: "effectScatter",
    presets: {
      ripple: { label: "\u6D9F\u6F2A", series: { showEffectOn: "render", rippleEffect: { scale: 3 } } }
    }
  },
  {
    type: "heatmap",
    group: "\u77E9\u9635",
    label: "\u70ED\u529B\u56FE",
    shape: "heatmap",
    seriesType: "heatmap"
  },
  {
    type: "boxplot",
    group: "\u5206\u5E03",
    label: "\u7BB1\u7EBF\u56FE",
    shape: "boxplot",
    seriesType: "boxplot"
  },
  {
    type: "sankey",
    group: "\u5173\u7CFB",
    label: "\u6851\u57FA\u56FE",
    shape: "graph",
    seriesType: "sankey"
  },
  {
    type: "graph",
    group: "\u5173\u7CFB",
    label: "\u5173\u7CFB\u56FE",
    shape: "graph",
    seriesType: "graph",
    presets: {
      force: { label: "\u529B\u5BFC\u5411", series: { layout: "force", roam: true } }
    }
  },
  {
    type: "radar",
    group: "\u5BF9\u6BD4",
    label: "\u96F7\u8FBE\u56FE",
    shape: "radar",
    seriesType: "radar"
  },
  {
    type: "funnel",
    group: "\u6D41\u7A0B",
    label: "\u6F0F\u6597\u56FE",
    shape: "funnel",
    seriesType: "funnel"
  },
  {
    type: "gauge",
    group: "\u6307\u6807",
    label: "\u4EEA\u8868\u76D8",
    shape: "gauge",
    seriesType: "gauge"
  },
  {
    type: "table",
    group: "\u8868\u683C",
    label: "\u8868\u683C",
    shape: "table",
    seriesType: ""
  },
  {
    type: "cards",
    group: "\u6307\u6807",
    label: "\u6307\u6807\u5361\u884C",
    shape: "cards",
    seriesType: ""
  }
];
var BY_TYPE = new Map(CATALOG.map((entry) => [entry.type, entry]));
function catalogOf(type) {
  const entry = BY_TYPE.get(type);
  if (!entry) throw new VizError("CHART_TYPE_UNKNOWN", type);
  return entry;
}
function presetOf(entry, preset) {
  if (!preset) return void 0;
  const found = entry.presets?.[preset];
  if (!found) throw new VizError("CHART_PRESET_UNKNOWN", `${entry.type}/${preset}`);
  return found;
}
function requiredSlots(entry) {
  switch (entry.shape) {
    case "category":
    case "pie":
    case "funnel":
    case "gauge":
    case "radar":
    case "cards":
      return ["category", "values"];
    case "heatmap":
      return ["category", "series", "values"];
    case "boxplot":
      return ["values"];
    case "scatter":
      return ["x", "y"];
    case "graph":
      return ["source", "target", "values"];
    case "table":
      return [];
  }
}
function usesSeries(entry) {
  return entry.shape !== "table" && entry.shape !== "cards";
}

// src/spec.ts
function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
}
function digestOf(value) {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}
function nonEmpty(value, code, field) {
  if (typeof value !== "string" || !value.trim()) fail(code, field);
  return value;
}
function validateDataset(dataset) {
  nonEmpty(dataset.id, "DATASET_INVALID", "id");
  nonEmpty(dataset.name, "DATASET_INVALID", "name");
  if (!Array.isArray(dataset.columns) || dataset.columns.length === 0) fail("DATASET_INVALID", "columns");
  const keys = /* @__PURE__ */ new Set();
  for (const column of dataset.columns) {
    nonEmpty(column.key, "DATASET_INVALID", "column.key");
    nonEmpty(column.label, "DATASET_INVALID", "column.label");
    if (keys.has(column.key)) fail("DATASET_COLUMN_DUPLICATE", column.key);
    keys.add(column.key);
    if (!["number", "text", "date"].includes(column.type)) fail("DATASET_COLUMN_TYPE_INVALID", column.key);
  }
  if (!Array.isArray(dataset.rows)) fail("DATASET_INVALID", "rows");
  for (const row of dataset.rows) {
    if (!Array.isArray(row) || row.length !== dataset.columns.length) {
      fail("DATASET_ROW_WIDTH_MISMATCH", String(dataset.columns.length));
    }
  }
  return dataset;
}
function datasetOf(bundle, datasetId) {
  const dataset = bundle.datasets.find((item) => item.id === datasetId);
  if (!dataset) fail("DATASET_NOT_FOUND", datasetId);
  return dataset;
}
function columnOf(dataset, key) {
  const column = dataset.columns.find((item) => item.key === key);
  if (!column) fail("COLUMN_NOT_FOUND", `${dataset.id}/${key}`);
  return column;
}
var NUMERIC_AGGREGATES = ["SUM", "AVG", "MIN", "MAX"];
function normalizeAggregate(value) {
  return String(value ?? "SUM").trim().toUpperCase();
}
function checkSlotColumn(dataset, key, field, numeric) {
  if (!key) return;
  const column = columnOf(dataset, key);
  if (numeric && column.type !== "number") {
    fail("SLOT_COLUMN_NOT_NUMBER", `${field}:${key}(${column.type})`);
  }
}
function validateSpec(spec, datasets) {
  nonEmpty(spec.id, "SPEC_INVALID", "id");
  nonEmpty(spec.title, "SPEC_INVALID", "title");
  if (spec.mode !== "data" && spec.mode !== "baked") fail("SPEC_MODE_REQUIRED", spec.id);
  const entry = catalogOf(spec.type);
  presetOf(entry, spec.preset);
  if (spec.mode === "baked") {
    if (!spec.option || typeof spec.option !== "object" || Array.isArray(spec.option)) {
      fail("SPEC_BAKED_OPTION_REQUIRED", spec.id);
    }
    return spec;
  }
  if (!spec.datasetId) fail("SPEC_DATASET_REQUIRED", spec.id);
  const dataset = datasets.find((item) => item.id === spec.datasetId);
  if (!dataset) fail("DATASET_NOT_FOUND", spec.datasetId);
  const slots = spec.slots;
  if (!slots) {
    if (entry.shape === "table") return spec;
    fail("SPEC_SLOTS_REQUIRED", spec.id);
  }
  const values = slots.values ?? [];
  for (const required of requiredSlots(entry)) {
    if (required === "values") {
      if (values.length === 0) fail("SLOT_VALUES_REQUIRED", spec.id);
    } else if (required === "category" && !slots.category) {
      fail("SLOT_CATEGORY_REQUIRED", spec.id);
    }
  }
  checkSlotColumn(dataset, slots.category, "category", false);
  checkSlotColumn(dataset, slots.series, "series", false);
  checkSlotColumn(dataset, slots.x, "x", true);
  checkSlotColumn(dataset, slots.y, "y", true);
  checkSlotColumn(dataset, slots.size, "size", true);
  checkSlotColumn(dataset, slots.source, "source", false);
  checkSlotColumn(dataset, slots.target, "target", false);
  for (const key of slots.detail ?? []) checkSlotColumn(dataset, key, "detail", false);
  for (const value of values) {
    const aggregate = normalizeAggregate(value.aggregate);
    if (!["SUM", "AVG", "COUNT", "MIN", "MAX"].includes(aggregate)) {
      fail("AGGREGATE_UNKNOWN", `${spec.id}/${value.column}/${aggregate}`);
    }
    checkSlotColumn(dataset, value.column, "values", NUMERIC_AGGREGATES.includes(aggregate));
  }
  switch (entry.shape) {
    case "heatmap":
      if (!slots.series) fail("SLOT_SERIES_REQUIRED", spec.id);
      if (values.length !== 1) fail("SLOT_VALUES_SINGLE", spec.id);
      break;
    case "boxplot":
      if (values.length < 5) fail("SLOT_VALUES_FIVE", spec.id);
      break;
    case "scatter":
      if (!slots.x || !slots.y) fail("SLOT_XY_REQUIRED", spec.id);
      break;
    case "graph":
      if (!slots.source || !slots.target) fail("SLOT_EDGE_REQUIRED", spec.id);
      if (values.length !== 1) fail("SLOT_VALUES_SINGLE", spec.id);
      break;
    case "table":
      break;
    case "cards":
      if (!slots.category) fail("SLOT_CATEGORY_REQUIRED", spec.id);
      if (values.length === 0) fail("SLOT_VALUES_REQUIRED", spec.id);
      break;
    default:
      if (usesSeries(entry) && values.length === 0) fail("SLOT_VALUES_REQUIRED", spec.id);
  }
  return spec;
}
function itemRect(item) {
  return { x: item.x, y: item.y, w: item.w, h: item.h };
}
function rectsOverlap(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}
function validateLayout(layout, specs) {
  const issues = [];
  if (!layout || typeof layout !== "object" || !Array.isArray(layout.items)) return [{ code: "LAYOUT_INVALID", i: "" }];
  if (typeof layout.pageId !== "string" || !layout.pageId.trim()) issues.push({ code: "LAYOUT_PAGE_ID_INVALID", i: "" });
  if (layout.items.some((item) => !item || item.kind !== "chart" && item.kind !== "divider")) return [...issues, { code: "LAYOUT_ITEM_KIND_INVALID", i: "" }];
  if (layout.columns !== 24) issues.push({ code: "LAYOUT_COLUMNS_INVALID", i: "" });
  if (layout.rowHeight !== 36) issues.push({ code: "LAYOUT_ROWHEIGHT_INVALID", i: "" });
  const ids = new Set(specs.map((spec) => spec.id));
  const seen = /* @__PURE__ */ new Set();
  for (const item of layout.items) {
    const i = typeof item.i === "string" ? item.i : "";
    if (!i.trim()) issues.push({ code: "LAYOUT_ITEM_KEY_INVALID", i });
    else if (seen.has(i)) issues.push({ code: "LAYOUT_ITEM_KEY_DUPLICATE", i });
    seen.add(i);
    for (const field of ["x", "y", "w", "h"]) {
      const value = item[field];
      if (!Number.isSafeInteger(value) || value < 0) issues.push({ code: "LAYOUT_ITEM_RECT_INVALID", i, detail: field });
    }
    if (item.w <= 0 || item.h <= 0) issues.push({ code: "LAYOUT_ITEM_RECT_INVALID", i, detail: "w/h" });
    if (item.x + item.w > layout.columns) issues.push({ code: "LAYOUT_ITEM_OUT_OF_GRID", i });
    if (item.kind === "chart" && !ids.has(item.specId)) issues.push({ code: "LAYOUT_ORPHAN_SPEC", i, detail: item.specId });
  }
  for (let a = 0; a < layout.items.length; a++) {
    for (let b = a + 1; b < layout.items.length; b++) {
      if (rectsOverlap(layout.items[a], layout.items[b])) {
        issues.push({ code: "LAYOUT_OVERLAP", i: layout.items[a].i, detail: layout.items[b].i });
      }
    }
  }
  return issues;
}
function validateBundle(bundle) {
  const datasetIds = /* @__PURE__ */ new Set();
  for (const dataset of bundle.datasets) {
    validateDataset(dataset);
    if (datasetIds.has(dataset.id)) fail("DATASET_ID_DUPLICATE", dataset.id);
    datasetIds.add(dataset.id);
  }
  const specIds = /* @__PURE__ */ new Set();
  for (const spec of bundle.specs) {
    validateSpec(spec, bundle.datasets);
    if (specIds.has(spec.id)) fail("SPEC_ID_DUPLICATE", spec.id);
    specIds.add(spec.id);
  }
  const issues = validateLayout(bundle.layout, bundle.specs);
  if (issues.length) throw new VizError("LAYOUT_INVALID", issues.map((issue) => `${issue.code}@${issue.i}`).join(","));
  return bundle;
}
function pageBundle(bundle) {
  if (!bundle || !Array.isArray(bundle.datasets) || !Array.isArray(bundle.specs) || !bundle.layout || !Array.isArray(bundle.layout.items)) {
    fail("BUNDLE_INVALID");
  }
  const specs = /* @__PURE__ */ new Map();
  const datasets = /* @__PURE__ */ new Map();
  const datasetIds = /* @__PURE__ */ new Set();
  const collectDataset = (id) => {
    if (!id || datasetIds.has(id)) return;
    const matches = bundle.datasets.filter((dataset) => dataset && dataset.id === id);
    if (matches.length !== 1) fail(matches.length ? "DATASET_ID_DUPLICATE" : "DATASET_NOT_FOUND", id);
    datasetIds.add(id);
    datasets.set(matches[0].id, matches[0]);
  };
  const collectSpec = (spec) => {
    if (specs.has(spec.id)) return;
    if (spec.mode !== "data" && spec.mode !== "baked") fail("SPEC_MODE_REQUIRED", spec.id);
    specs.set(spec.id, spec);
    if (spec.mode === "data") collectDataset(spec.datasetId);
    const refs = collectDatasetRefs(spec.option);
    for (const ref of refs) collectDataset(ref);
    const styleRefs = collectDatasetRefs(spec.style);
    for (const ref of styleRefs) collectDataset(ref);
  };
  for (const item of bundle.layout.items) {
    if (!item || item.kind !== "chart" && item.kind !== "divider") fail("LAYOUT_ITEM_KIND_INVALID");
    if (item.kind !== "chart") continue;
    const matches = bundle.specs.filter((spec) => spec && spec.id === item.specId);
    if (matches.length !== 1) fail(matches.length ? "SPEC_ID_DUPLICATE" : "SPEC_NOT_FOUND", item.specId);
    collectSpec(matches[0]);
  }
  return structuredClone({ layout: bundle.layout, specs: [...specs.values()], datasets: [...datasets.values()] });
}
function collectDatasetRefs(value, out = []) {
  if (!value || typeof value !== "object") return out;
  if (Array.isArray(value)) {
    for (const v of value) collectDatasetRefs(v, out);
    return out;
  }
  const obj = value;
  for (const [k, v] of Object.entries(obj)) {
    if (k === "datasetId" && typeof v === "string") out.push(v);
    else collectDatasetRefs(v, out);
  }
  return out;
}
function orderedItems(layout) {
  return [...layout.items].sort((a, b) => a.y - b.y || a.x - b.x || a.i.localeCompare(b.i));
}
function pageDigest(bundle) {
  return digestOf({
    datasets: bundle.datasets,
    specs: bundle.specs,
    layout: bundle.layout
  });
}

// src/style.ts
var DEFAULT_PALETTE = [
  "#409eff",
  "#67c23a",
  "#e6a23c",
  "#f56c6c",
  "#909399",
  "#5470c6",
  "#91cc75",
  "#fac858",
  "#ee6666",
  "#73c0de",
  "#3ba272",
  "#fc8452"
];
function asArray(value) {
  return Array.isArray(value) ? value : [];
}
function seriesOf(option) {
  return asArray(option.series);
}
function axisOf(option, key) {
  const value = option[key];
  if (Array.isArray(value)) return value[0] ?? void 0;
  return value && typeof value === "object" ? value : void 0;
}
function applyStyle(option, style, context) {
  if (!style) return;
  if (style.palette?.length) option.color = [...style.palette];
  else if (!option.color) option.color = [...DEFAULT_PALETTE];
  const legend = option.legend && typeof option.legend === "object" ? option.legend : {};
  if (style.legend === false) {
    legend.show = false;
    option.legend = legend;
  } else if (option.legend !== void 0 || style.legendWithValue || style.legendPosition) {
    if (style.legendPosition) {
      for (const key of ["top", "bottom", "left", "right"]) delete legend[key];
      legend[style.legendPosition] = 0;
    }
    if (style.legendWithValue) legend.formatter = { __fn: "legendWithValue" };
    option.legend = legend;
  }
  const series = seriesOf(option);
  if (style.stackAll) {
    if (["category"].includes(context.shape)) {
      for (const item of series) item.stack = "total";
    }
  }
  if (style.seriesColors?.length) {
    series.forEach((item, index) => {
      const color = style.seriesColors[index % style.seriesColors.length];
      item.itemStyle = { ...item.itemStyle, color };
      if (item.type === "line") item.lineStyle = { ...item.lineStyle, color };
    });
  }
  if (style.seriesDash?.length) {
    for (const index of style.seriesDash) {
      const item = series[index];
      if (!item) continue;
      item.lineStyle = { ...item.lineStyle, type: "dashed" };
    }
  }
  if (typeof style.seriesBarWidth === "number" || typeof style.seriesBarWidth === "string") {
    for (const item of series) if (item.type === "bar") item.barWidth = style.seriesBarWidth;
  }
  if (style.itemColors?.length && series.length === 1) {
    const item = series[0];
    if (item.type === "pie" || item.type === "funnel") {
      const data = asArray(item.data);
      item.data = data.map((entry, index) => ({
        ...entry,
        itemStyle: { ...entry.itemStyle, color: style.itemColors[index % style.itemColors.length] }
      }));
    } else if (Array.isArray(item.data)) {
      item.data = item.data.map(
        (value, index) => value && typeof value === "object" ? value : { value, itemStyle: { color: style.itemColors[index % style.itemColors.length] } }
      );
    }
  }
  if (style.valueLabels) {
    for (const item of series) {
      const position2 = context.horizontal ? "right" : "top";
      item.label = { show: true, position: position2, ...item.label };
    }
  }
  if (style.endLabels) {
    for (const item of series) {
      if (item.type !== "line") continue;
      item.label = { show: true, position: "right", formatter: "{c}", ...item.label };
      item.endLabel = { show: true, formatter: "{c}" };
    }
  }
  if (style.hideLabels) {
    for (const item of series) {
      item.label = { ...item.label, show: false };
    }
  }
  if (style.yAxisInverse) {
    const axis = axisOf(option, "yAxis");
    if (axis) axis.inverse = true;
  }
  if (context.shape === "pie" && (style.centerText || style.centerSubText || style.centerTop)) {
    const graphic = asArray(option.graphic);
    if (style.centerText) {
      graphic.push({
        type: "text",
        left: "center",
        top: style.centerTop ?? "42%",
        silent: true,
        style: { text: style.centerText, textAlign: "center", fontSize: 18, fontWeight: 600 }
      });
    }
    if (style.centerSubText) {
      graphic.push({
        type: "text",
        left: "center",
        top: style.centerTop ? `${Number.parseFloat(String(style.centerTop)) + 6}%` : "54%",
        silent: true,
        style: { text: style.centerSubText, textAlign: "center", fontSize: 11 }
      });
    }
    option.graphic = graphic;
  }
}

// src/option.ts
function cellIndex(dataset, key) {
  const index = dataset.columns.findIndex((column) => column.key === key);
  if (index < 0) fail("COLUMN_NOT_FOUND", `${dataset.id}/${key}`);
  return index;
}
function asNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
function asLabel(value) {
  return value === null || value === void 0 ? "" : String(value);
}
function aggregateCells(cells, aggregate) {
  if (aggregate === "COUNT") return cells.filter((cell) => cell !== null && cell !== "").length;
  const numbers = cells.map(asNumber).filter((value) => value !== null);
  if (numbers.length === 0) return null;
  switch (aggregate) {
    case "SUM":
      return numbers.reduce((sum, value) => sum + value, 0);
    case "AVG":
      return numbers.reduce((sum, value) => sum + value, 0) / numbers.length;
    case "MIN":
      return Math.min(...numbers);
    case "MAX":
      return Math.max(...numbers);
  }
}
function wideTable(dataset, spec) {
  const slots = spec.slots;
  const categoryIndex = cellIndex(dataset, slots.category);
  const definitions = (slots.values ?? []).map((value) => ({
    aggregate: normalizeAggregate(value.aggregate),
    index: cellIndex(dataset, value.column),
    name: value.label ?? columnOf(dataset, value.column).label
  }));
  const categories = [];
  const seen = /* @__PURE__ */ new Set();
  const buckets = /* @__PURE__ */ new Map();
  for (const row of dataset.rows) {
    const category = asLabel(row[categoryIndex]);
    if (!seen.has(category)) {
      seen.add(category);
      categories.push(category);
      buckets.set(category, definitions.map(() => []));
    }
    const bucket = buckets.get(category);
    definitions.forEach((definition, index) => {
      bucket[index].push(row[definition.index] ?? null);
    });
  }
  return {
    categories,
    series: definitions.map((definition, index) => ({
      name: definition.name,
      data: categories.map((category) => aggregateCells(buckets.get(category)[index], definition.aggregate))
    }))
  };
}
function longTable(dataset, spec) {
  const slots = spec.slots;
  const categoryIndex = cellIndex(dataset, slots.category);
  const seriesIndex = cellIndex(dataset, slots.series);
  const definition = slots.values[0];
  const valueIndex = cellIndex(dataset, definition.column);
  const aggregate = normalizeAggregate(definition.aggregate);
  const categories = [];
  const categorySeen = /* @__PURE__ */ new Set();
  const seriesNames = [];
  const seriesSeen = /* @__PURE__ */ new Set();
  const buckets = /* @__PURE__ */ new Map();
  for (const row of dataset.rows) {
    const category = asLabel(row[categoryIndex]);
    const name = asLabel(row[seriesIndex]);
    if (!categorySeen.has(category)) {
      categorySeen.add(category);
      categories.push(category);
    }
    if (!seriesSeen.has(name)) {
      seriesSeen.add(name);
      seriesNames.push(name);
    }
    const key = `${category}\0${name}`;
    const cells = buckets.get(key) ?? [];
    cells.push(row[valueIndex] ?? null);
    buckets.set(key, cells);
  }
  return {
    categories,
    series: seriesNames.map((name) => ({
      name,
      data: categories.map((category) => aggregateCells(buckets.get(`${category}\0${name}`) ?? [], aggregate))
    }))
  };
}
function categoryTable(dataset, spec) {
  return spec.slots.series ? longTable(dataset, spec) : wideTable(dataset, spec);
}
function axisBase(categories, horizontal) {
  return {
    tooltip: { trigger: "axis" },
    legend: { type: "scroll", bottom: 0 },
    grid: { left: 56, right: 32, top: 40, bottom: 56, containLabel: true },
    xAxis: horizontal ? { type: "value" } : { type: "category", data: categories },
    yAxis: horizontal ? { type: "category", data: categories } : { type: "value" }
  };
}
function categoryOption(entry, table, preset) {
  const horizontal = entry.type === "horizontalbar";
  return {
    animation: false,
    ...axisBase(table.categories, horizontal),
    series: table.series.map((series) => ({
      ...preset?.series ?? {},
      name: series.name,
      type: entry.seriesType,
      data: series.data
    }))
  };
}
function pieOption(entry, table, preset) {
  const series = table.series[0];
  return {
    animation: false,
    tooltip: { trigger: "item" },
    legend: { type: "scroll", bottom: 0 },
    series: [
      {
        name: series.name,
        type: "pie",
        radius: "65%",
        center: ["50%", "48%"],
        ...preset?.series ?? {},
        data: table.categories.map((name, index) => ({ name, value: series.data[index] }))
      }
    ]
  };
}
function scatterOption(entry, dataset, spec, preset) {
  const slots = spec.slots;
  const xIndex = cellIndex(dataset, slots.x);
  const yIndex = cellIndex(dataset, slots.y);
  const seriesIndex = slots.series ? cellIndex(dataset, slots.series) : null;
  const sizeIndex = slots.size ? cellIndex(dataset, slots.size) : null;
  const groups = /* @__PURE__ */ new Map();
  for (const row of dataset.rows) {
    const x = asNumber(row[xIndex]);
    const y = asNumber(row[yIndex]);
    if (x === null || y === null) continue;
    const name = seriesIndex === null ? "\u6570\u636E" : asLabel(row[seriesIndex]);
    const point = sizeIndex === null ? [x, y] : [x, y, asNumber(row[sizeIndex]) ?? 0];
    const points = groups.get(name) ?? [];
    points.push(point);
    groups.set(name, points);
  }
  return {
    animation: false,
    tooltip: { trigger: "item" },
    legend: { type: "scroll", bottom: 0 },
    grid: { left: 56, right: 32, top: 40, bottom: 56, containLabel: true },
    xAxis: { type: "value" },
    yAxis: { type: "value" },
    series: [...groups].map(([name, data]) => ({
      ...preset?.series ?? {},
      name,
      type: entry.seriesType,
      data
    }))
  };
}
function heatmapOption(entry, dataset, spec, preset) {
  const slots = spec.slots;
  const xIndex = cellIndex(dataset, slots.category);
  const yIndex = cellIndex(dataset, slots.series);
  const valueIndex = cellIndex(dataset, slots.values[0].column);
  const aggregate = normalizeAggregate(slots.values[0].aggregate);
  const xs = [];
  const xSeen = /* @__PURE__ */ new Set();
  const ys = [];
  const ySeen = /* @__PURE__ */ new Set();
  const buckets = /* @__PURE__ */ new Map();
  for (const row of dataset.rows) {
    const x = asLabel(row[xIndex]);
    const y = asLabel(row[yIndex]);
    if (!xSeen.has(x)) {
      xSeen.add(x);
      xs.push(x);
    }
    if (!ySeen.has(y)) {
      ySeen.add(y);
      ys.push(y);
    }
    const key = `${x}\0${y}`;
    const cells = buckets.get(key) ?? [];
    cells.push(row[valueIndex] ?? null);
    buckets.set(key, cells);
  }
  const data = [];
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  xs.forEach((x, xIndexValue) => {
    ys.forEach((y, yIndexValue) => {
      const value = aggregateCells(buckets.get(`${x}\0${y}`) ?? [], aggregate);
      if (value === null) return;
      min = Math.min(min, value);
      max = Math.max(max, value);
      data.push([xIndexValue, yIndexValue, value]);
    });
  });
  if (data.length === 0) {
    min = 0;
    max = 1;
  }
  return {
    animation: false,
    tooltip: { trigger: "item" },
    grid: { left: 96, right: 32, top: 32, bottom: 72 },
    xAxis: { type: "category", data: xs, splitArea: { show: true } },
    yAxis: { type: "category", data: ys, splitArea: { show: true } },
    visualMap: {
      min,
      max,
      calculable: true,
      orient: "horizontal",
      left: "center",
      bottom: 0,
      inRange: { color: ["#e8f3ff", "#409eff", "#1b4f8a"] }
    },
    series: [{ ...preset?.series ?? {}, type: "heatmap", data }]
  };
}
function boxplotOption(entry, dataset, spec, preset) {
  const slots = spec.slots;
  const categoryIndex = slots.category ? cellIndex(dataset, slots.category) : null;
  const valueIndexes = (slots.values ?? []).slice(0, 5).map((value) => cellIndex(dataset, value.column));
  const categories = [];
  const data = [];
  dataset.rows.forEach((row, rowIndex) => {
    const five = valueIndexes.map((index) => asNumber(row[index]));
    if (five.some((value) => value === null)) return;
    categories.push(categoryIndex === null ? String(rowIndex + 1) : asLabel(row[categoryIndex]));
    data.push(five);
  });
  return {
    animation: false,
    tooltip: { trigger: "item" },
    grid: { left: 56, right: 32, top: 40, bottom: 56, containLabel: true },
    xAxis: { type: "category", data: categories },
    yAxis: { type: "value" },
    series: [{ ...preset?.series ?? {}, type: "boxplot", data }]
  };
}
function graphOption(entry, dataset, spec, preset) {
  const slots = spec.slots;
  const sourceIndex = cellIndex(dataset, slots.source);
  const targetIndex = cellIndex(dataset, slots.target);
  const valueIndex = cellIndex(dataset, slots.values[0].column);
  const aggregate = normalizeAggregate(slots.values[0].aggregate);
  const nodes = [];
  const nodeSeen = /* @__PURE__ */ new Set();
  const buckets = /* @__PURE__ */ new Map();
  for (const row of dataset.rows) {
    const source = asLabel(row[sourceIndex]);
    const target = asLabel(row[targetIndex]);
    if (!source || !target) continue;
    for (const node of [source, target]) {
      if (!nodeSeen.has(node)) {
        nodeSeen.add(node);
        nodes.push(node);
      }
    }
    const key = `${source}\0${target}`;
    const cells = buckets.get(key) ?? [];
    cells.push(row[valueIndex] ?? null);
    buckets.set(key, cells);
  }
  const links = [...buckets].map(([key, cells]) => {
    const [source, target] = key.split("\0");
    return { source, target, value: aggregateCells(cells, aggregate) ?? 0 };
  });
  const common = {
    animation: false,
    tooltip: { trigger: "item" }
  };
  if (entry.seriesType === "sankey") {
    return {
      ...common,
      series: [{ ...preset?.series ?? {}, type: "sankey", data: nodes.map((name) => ({ name })), links, emphasis: { focus: "adjacency" } }]
    };
  }
  return {
    ...common,
    series: [
      {
        layout: "force",
        roam: true,
        ...preset?.series ?? {},
        type: "graph",
        data: nodes.map((name) => ({ name })),
        links
      }
    ]
  };
}
function radarOption(entry, table, preset) {
  const maxima = table.categories.map(
    (_, index) => Math.max(1, ...table.series.map((series) => series.data[index] ?? 0))
  );
  return {
    animation: false,
    tooltip: {},
    legend: { type: "scroll", bottom: 0 },
    radar: {
      indicator: table.categories.map((name, index) => ({ name, max: maxima[index] })),
      radius: "62%",
      center: ["50%", "52%"]
    },
    series: [
      {
        ...preset?.series ?? {},
        type: "radar",
        data: table.series.map((series) => ({ name: series.name, value: series.data.map((value) => value ?? 0) }))
      }
    ]
  };
}
function funnelOption(entry, table, preset) {
  const series = table.series[0];
  const items = table.categories.map((name, index) => ({ name, value: series.data[index] ?? 0 })).sort((a, b) => b.value - a.value);
  return {
    animation: false,
    tooltip: { trigger: "item" },
    legend: { type: "scroll", bottom: 0 },
    series: [{ ...preset?.series ?? {}, type: "funnel", left: "10%", right: "10%", top: 40, bottom: 48, data: items }]
  };
}
function gaugeOption(entry, table, preset) {
  const series = table.series[0];
  const total = series ? series.data.reduce((sum, value) => sum + (value ?? 0), 0) : 0;
  return {
    animation: false,
    series: [
      {
        ...preset?.series ?? {},
        type: "gauge",
        progress: { show: true },
        detail: { valueAnimation: false },
        data: [{ name: table.categories[0] ?? "", value: total }]
      }
    ]
  };
}
function tableResult(dataset, spec) {
  const keys = spec.slots?.detail?.length ? spec.slots.detail : dataset.columns.map((column) => column.key);
  const indexes = keys.map((key) => cellIndex(dataset, key));
  const columns = keys.map((key) => {
    const column = columnOf(dataset, key);
    return { key: column.key, label: column.label, type: column.type };
  });
  const rows = dataset.rows.map((row) => indexes.map((index) => row[index] ?? null));
  return {
    kind: "table",
    shape: "table",
    seriesCount: 0,
    points: rows.length,
    option: { table: { columns, rows } }
  };
}
function cardsResult(dataset, spec) {
  const slots = spec.slots;
  const titleIndex = cellIndex(dataset, slots.category);
  const mainIndex = cellIndex(dataset, slots.values[0].column);
  const targetIndex = slots.values?.[1] ? cellIndex(dataset, slots.values[1].column) : null;
  const badgeIndex = slots.detail?.[0] ? cellIndex(dataset, slots.detail[0]) : null;
  const subIndex = slots.detail?.[1] ? cellIndex(dataset, slots.detail[1]) : null;
  const items = dataset.rows.map((row) => ({
    title: asLabel(row[titleIndex]),
    main: row[mainIndex] ?? null,
    target: targetIndex === null ? null : row[targetIndex] ?? null,
    badge: badgeIndex === null ? null : row[badgeIndex] ?? null,
    sub: subIndex === null ? null : row[subIndex] ?? null
  }));
  return {
    kind: "cards",
    shape: "cards",
    seriesCount: 0,
    points: items.length,
    option: { cards: { items } }
  };
}
function countSeriesPoints(series) {
  if (Array.isArray(series.nodes) && Array.isArray(series.links)) {
    return series.nodes.length + series.links.length;
  }
  const data = series.data;
  if (Array.isArray(data)) {
    return data.filter((value) => {
      if (value === null || value === void 0) return false;
      if (Array.isArray(value)) return true;
      if (typeof value === "object") {
        const record = value;
        if ("value" in record && (record.value === null || record.value === void 0)) return false;
        return Object.keys(record).length > 0;
      }
      return true;
    }).length;
  }
  return data === void 0 ? 0 : 1;
}
function bakedResult(spec, entry) {
  const option = { animation: false, ...spec.option ?? {} };
  const series = Array.isArray(option.series) ? option.series : [];
  const points = series.length ? series.reduce((sum, item) => sum + countSeriesPoints(item), 0) : option.graphic || option.table || option.cards ? 1 : 0;
  return { kind: "chart", shape: entry.shape, option, seriesCount: series.length, points };
}
function buildDataResult(entry, dataset, spec, preset) {
  switch (entry.shape) {
    case "category": {
      const option = categoryOption(entry, categoryTable(dataset, spec), preset);
      return chartResult(option, entry.shape);
    }
    case "pie": {
      const option = pieOption(entry, categoryTable(dataset, spec), preset);
      return chartResult(option, entry.shape);
    }
    case "scatter": {
      const option = scatterOption(entry, dataset, spec, preset);
      return chartResult(option, entry.shape);
    }
    case "heatmap": {
      const option = heatmapOption(entry, dataset, spec, preset);
      return chartResult(option, entry.shape);
    }
    case "boxplot": {
      const option = boxplotOption(entry, dataset, spec, preset);
      return chartResult(option, entry.shape);
    }
    case "graph": {
      const option = graphOption(entry, dataset, spec, preset);
      return chartResult(option, entry.shape);
    }
    case "radar": {
      const option = radarOption(entry, categoryTable(dataset, spec), preset);
      return chartResult(option, entry.shape);
    }
    case "funnel": {
      const option = funnelOption(entry, categoryTable(dataset, spec), preset);
      return chartResult(option, entry.shape);
    }
    case "gauge": {
      const option = gaugeOption(entry, categoryTable(dataset, spec), preset);
      return chartResult(option, entry.shape);
    }
    case "table":
      return tableResult(dataset, spec);
    case "cards":
      return cardsResult(dataset, spec);
  }
}
function chartResult(option, shape) {
  const series = Array.isArray(option.series) ? option.series : [];
  const points = series.reduce((sum, item) => sum + countSeriesPoints(item), 0);
  return { kind: "chart", shape, option, seriesCount: series.length, points };
}
function buildOption(bundle, spec) {
  const entry = catalogOf(spec.type);
  const preset = presetOf(entry, spec.preset);
  validateSpec(spec, bundle.datasets);
  const result = spec.mode === "baked" ? bakedResult(spec, entry) : buildDataResult(entry, datasetOf(bundle, spec.datasetId), spec, preset);
  applyStyle(result.option, spec.style, {
    shape: entry.shape,
    horizontal: entry.type === "horizontalbar"
  });
  return result;
}

// src/plan.ts
function issueText(error) {
  if (error && typeof error === "object" && "code" in error) {
    const code = String(error.code);
    const message = error instanceof Error ? error.message : code;
    return message.startsWith(code) ? message : `${code}: ${message}`;
  }
  return error instanceof Error ? error.message : "UNKNOWN";
}
function planSpecs(bundle) {
  const results = [];
  const gaps = /* @__PURE__ */ new Set();
  for (const spec of bundle.specs) {
    const issues = [];
    let shape;
    let points;
    try {
      shape = catalogOf(spec.type).shape;
      validateSpec(spec, bundle.datasets);
      const built = buildOption(bundle, spec);
      points = built.points;
      if (points <= 0) issues.push("RENDER_WOULD_BE_BLANK");
    } catch (error) {
      const text2 = issueText(error);
      issues.push(text2);
      const code = text2.split(":")[0] ?? text2;
      gaps.add(code);
    }
    results.push({
      id: spec.id,
      title: spec.title,
      type: spec.type,
      preset: spec.preset,
      mode: spec.mode,
      shape,
      points,
      ok: issues.length === 0,
      issues
    });
  }
  return { ok: results.every((result) => result.ok), specs: results, gaps: [...gaps].sort() };
}
function planOne(spec, bundle) {
  return planSpecs({ ...bundle, specs: [spec] }).specs[0];
}

// src/render.ts
function specOf(bundle, specId) {
  const spec = bundle.specs.find((item) => item.id === specId);
  if (!spec) throw new VizError("SPEC_NOT_FOUND", specId);
  return spec;
}
function buildItem(bundle, item) {
  if (item.kind === "divider") {
    return {
      i: item.i,
      kind: "divider",
      title: item.title,
      x: item.x,
      y: item.y,
      w: item.w,
      h: item.h,
      points: 1,
      style: item.style
    };
  }
  const spec = specOf(bundle, item.specId);
  const built = buildOption(bundle, spec);
  return {
    i: item.i,
    kind: built.kind,
    specId: spec.id,
    title: spec.title,
    x: item.x,
    y: item.y,
    w: item.w,
    h: item.h,
    points: built.points,
    option: built.option
  };
}
function buildModel(bundle) {
  const items = orderedItems(bundle.layout).map((item) => buildItem(bundle, item));
  const bottom = items.reduce((max, item) => Math.max(max, item.y + item.h), 0);
  return {
    pageId: bundle.layout.pageId,
    title: bundle.layout.title ?? bundle.layout.pageId,
    columns: 24,
    rowHeight: 36,
    heightPx: bottom * 36,
    items,
    digest: pageDigest(bundle)
  };
}
function escapeHtml(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
function position(item) {
  const left = item.x / 24 * 100;
  const width = item.w / 24 * 100;
  return `left:${left}%;top:${item.y * 36}px;width:${width}%;height:${item.h * 36}px`;
}
function dividerHtml(item) {
  const style = item.style ?? {};
  const title = `color:${style.titleColor ?? "#24485a"};font-size:${style.titleSize ?? 14}px;font-weight:600`;
  const sub = `color:${style.subTitleColor ?? "#536d78"};font-size:${style.subTitleSize ?? 11}px`;
  const subtitle = style.subTitle ? `<span class="viz-divider-sub" style="${sub}">${escapeHtml(style.subTitle)}</span>` : "";
  const line = style.showLine === false ? "border-bottom:0" : "";
  const align = style.align ?? "left";
  return `<div class="viz-divider" style="${position(item)};${line};text-align:${align}">
  <span style="${title}">${escapeHtml(item.title)}</span>${subtitle}
</div>`;
}
function tableHtml(item) {
  const table = item.option?.table ?? {};
  const columns = table.columns ?? [];
  const rows = table.rows ?? [];
  const head = columns.map((column) => `<th>${escapeHtml(column.label)}</th>`).join("");
  const body = rows.map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell ?? "")}</td>`).join("")}</tr>`).join("");
  return `<div class="viz-card" style="${position(item)}" data-kind="table">
  <div class="viz-card-title">${escapeHtml(item.title)}</div>
  <div class="viz-card-body viz-table-wrap"><table class="viz-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>
</div>`;
}
function cardsHtml(item) {
  const cards = item.option?.cards ?? {};
  const cardsHtmlValue = (cards.items ?? []).map((card) => {
    const badge = card.badge ? `<span class="viz-badge">${escapeHtml(card.badge)}</span>` : "";
    const target = card.target === null || card.target === void 0 ? "" : ` / ${escapeHtml(card.target)}`;
    const sub = card.sub ? `<div class="viz-card-sub">${escapeHtml(card.sub)}</div>` : "";
    return `<div class="viz-kpi">${badge}<div class="viz-kpi-title">${escapeHtml(card.title)}</div>
  <div class="viz-kpi-value">${escapeHtml(card.main ?? "")}${target}</div>${sub}</div>`;
  }).join("");
  return `<div class="viz-card" style="${position(item)}" data-kind="cards">
  <div class="viz-card-title">${escapeHtml(item.title)}</div>
  <div class="viz-card-body viz-cards">${cardsHtmlValue}</div>
</div>`;
}
function chartHtml(item) {
  return `<div class="viz-card" style="${position(item)}" data-kind="chart">
  <div class="viz-card-title">${escapeHtml(item.title)}</div>
  <div class="viz-card-body" data-chart="${escapeHtml(item.i)}"></div>
</div>`;
}
var DEFAULT_ECHARTS_URL = "https://cdn.jsdelivr.net/npm/echarts@5.5.1/dist/echarts.min.js";
function renderHtml(model, options = {}) {
  const body = model.items.map((item) => {
    if (item.kind === "divider") return dividerHtml(item);
    if (item.kind === "table") return tableHtml(item);
    if (item.kind === "cards") return cardsHtml(item);
    return chartHtml(item);
  }).join("\n");
  const charts = model.items.filter((item) => item.kind === "chart").map((item) => ({ i: item.i, option: item.option }));
  const payload = JSON.stringify({ pageId: model.pageId, charts }).replaceAll("<", "\\u003c");
  const script = options.echartsScript ? `<script>${options.echartsScript.replaceAll("</script>", "<\\/script>")}</script>` : `<script src="${escapeHtml(options.echartsUrl ?? DEFAULT_ECHARTS_URL)}"></script>`;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(model.title)}</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; background: #f5f7f9; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; color: #1f2d33; }
  .viz-page { position: relative; margin: 0 auto; max-width: 1680px; min-height: ${model.heightPx}px; }
  .viz-card { position: absolute; box-sizing: border-box; background: #fff; border: 1px solid #e6ebee; border-radius: 8px; overflow: hidden; display: flex; flex-direction: column; }
  .viz-card-title { flex: 0 0 auto; padding: 8px 12px 0; font-size: 12px; font-weight: 600; color: #24485a; }
  .viz-card-body { flex: 1 1 auto; min-height: 0; padding: 4px 8px 8px; }
  .viz-divider { position: absolute; box-sizing: border-box; padding: 6px 4px; border-bottom: 1px solid #dfe6ea; display: flex; align-items: baseline; gap: 8px; }
  .viz-table-wrap { overflow: auto; }
  .viz-table { border-collapse: collapse; width: 100%; font-size: 12px; }
  .viz-table th { text-align: left; padding: 4px 8px; background: #f2f6f8; color: #43585f; font-weight: 600; position: sticky; top: 0; }
  .viz-table td { padding: 4px 8px; border-top: 1px solid #eef2f4; }
  .viz-cards { display: flex; gap: 12px; flex-wrap: wrap; align-content: flex-start; }
  .viz-kpi { flex: 1 1 160px; min-width: 140px; background: #fafcfd; border: 1px solid #eef2f4; border-radius: 6px; padding: 10px 12px; }
  .viz-kpi-title { font-size: 12px; color: #536d78; }
  .viz-kpi-value { font-size: 20px; font-weight: 600; color: #16323d; margin-top: 4px; }
  .viz-card-sub { font-size: 11px; color: #6b7f88; margin-top: 4px; }
  .viz-badge { float: right; font-size: 11px; padding: 1px 6px; border-radius: 999px; background: #e8f3ff; color: #2f6fae; }
</style>
</head>
<body>
<div class="viz-page" id="viz-page">
${body}
</div>
${script}
<script>
(function () {
  var MODEL = ${payload};
  function legendWithValue(option) {
    return function (name) {
      var series = option.series || [];
      var first = series[0];
      if (first && (first.type === 'pie' || first.type === 'funnel')) {
        var item = (first.data || []).filter(function (d) { return d && d.name === name; })[0];
        if (item) return name + '  ' + item.value;
      }
      var match = series.filter(function (s) { return s && s.name === name; })[0];
      if (match && Array.isArray(match.data)) {
        var nums = match.data.filter(function (v) { return typeof v === 'number'; });
        if (nums.length) return name + '  ' + nums[nums.length - 1];
      }
      return name;
    };
  }
  var FNS = { legendWithValue: legendWithValue };
  function revive(node, option) {
    if (Array.isArray(node)) return node.map(function (n) { return revive(n, option); });
    if (node && typeof node === 'object') {
      if (typeof node.__fn === 'string' && FNS[node.__fn]) return FNS[node.__fn](option);
      var out = {};
      for (var k in node) if (Object.prototype.hasOwnProperty.call(node, k)) out[k] = revive(node[k], option);
      return out;
    }
    return node;
  }
  var charts = [];
  MODEL.charts.forEach(function (entry) {
    var el = document.querySelector('[data-chart="' + entry.i.replace(/"/g, '\\\\"') + '"]');
    if (!el) return;
    var chart = echarts.init(el, null, { renderer: 'canvas' });
    chart.setOption(revive(entry.option, entry.option), true);
    charts.push(chart);
  });
  window.addEventListener('resize', function () { charts.forEach(function (c) { c.resize(); }); });
})();
</script>
</body>
</html>
`;
}
function datasetColumnLabel(bundle, datasetId, key) {
  return columnOf(datasetOf(bundle, datasetId), key).label;
}

// src/accept.ts
function issueText2(error) {
  if (error && typeof error === "object" && "code" in error) {
    const code = String(error.code);
    const message = error instanceof Error ? error.message : code;
    return message.startsWith(code) ? message : `${code}: ${message}`;
  }
  return error instanceof Error ? error.message : "UNKNOWN";
}
function overlapCount(items) {
  let count = 0;
  for (let a = 0; a < items.length; a++) {
    for (let b = a + 1; b < items.length; b++) {
      if (rectsOverlap(items[a], items[b])) count++;
    }
  }
  return count;
}
function acceptPage(bundle, pairs = []) {
  const items = orderedItems(bundle.layout);
  const specIds = new Set(bundle.specs.map((spec) => spec.id));
  const errors = [];
  const blankItems = [];
  let rendered = 0;
  let canvases = 0;
  let tables = 0;
  let cards = 0;
  let dividers = 0;
  let orphans = 0;
  for (const item of items) {
    if (item.kind === "divider") {
      dividers++;
      rendered++;
      continue;
    }
    if (!specIds.has(item.specId)) {
      orphans++;
      errors.push(`LAYOUT_ORPHAN_SPEC@${item.i}:${item.specId}`);
      continue;
    }
    let built;
    try {
      built = buildItem(bundle, item);
    } catch (error) {
      errors.push(`BUILD_FAILED@${item.i}:${issueText2(error)}`);
      continue;
    }
    rendered++;
    if (built.kind === "chart") canvases++;
    else if (built.kind === "table") tables++;
    else if (built.kind === "cards") cards++;
    if (built.points <= 0) blankItems.push(item.i);
  }
  const pendingPairs = pairs.filter((pair) => pair.verdict === "pending").length;
  const result = blankItems.length === 0 && errors.length === 0 && orphans === 0 && overlapCount(items) === 0 && rendered === items.length && pendingPairs === 0 ? "pass" : "fail";
  return {
    pageId: bundle.layout.pageId,
    level: "config",
    specDigest: pageDigest(bundle),
    structure: {
      items: items.length,
      rendered,
      blank: blankItems.length,
      canvases,
      tables,
      cards,
      dividers,
      overlaps: overlapCount(items),
      orphans,
      errors,
      blankItems
    },
    pairs,
    result,
    note: "\u914D\u7F6E\u7EA7\u9A8C\u6536\uFF1A\u53EA\u8BC1\u660E\u6BCF\u9879\u80FD\u7531\u914D\u7F6E\u4EA7\u51FA\u53EF\u6E32\u67D3\u6570\u636E\uFF1BDOM \u7A7A\u767D\u3001\u753B\u5E03\u6570\u91CF\u4E0E\u8BBE\u8BA1\u7A3F\u50CF\u7D20\u6BD4\u5BF9\u9700\u6D4F\u89C8\u5668\u6267\u884C\uFF0C\u53E6\u884C\u8BB0\u5F55\u3002"
  };
}

// src/design.ts
import { spawn } from "node:child_process";
var PROBE = `(function () {
  var ec = window.echarts;
  if (!ec || typeof ec.getInstanceByDom !== 'function') return [];
  var out = [];
  var seen = new Set();
  var index = 0;
  var nodes = document.querySelectorAll('div,canvas');
  for (var n = 0; n < nodes.length; n++) {
    var el = nodes[n];
    var inst = null;
    try { inst = ec.getInstanceByDom(el); } catch (e) { inst = null; }
    if (!inst || seen.has(inst)) continue;
    seen.add(inst);
    var raw = null;
    try { raw = inst.getOption(); } catch (e) { raw = null; }
    var labelTexts = [];
    if (raw) {
      (raw.series || []).forEach(function (s, si) {
        ['label', 'endLabel'].forEach(function (key) {
          var cfg = s && s[key];
          if (cfg && typeof cfg.formatter === 'function') {
            var texts = (s.data || []).map(function (d, i) {
              try {
                var value = d && typeof d === 'object' && d.value !== undefined ? d.value : d;
                if (s.stack) value = (raw.series || []).map(function (x) { var v = (x.data || [])[i]; return v && typeof v === 'object' && v.value !== undefined ? v.value : v; });
                return String(cfg.formatter({ value: value, name: (d && d.name) || '', dataIndex: i, seriesName: s.name || '', data: s.data }));
              } catch (e) { return ''; }
            });
            labelTexts.push({ series: si, key: key, texts: texts });
          }
        });
      });
    }
    var opt = null;
    try { opt = JSON.parse(JSON.stringify(raw)); } catch (e) { opt = null; }
    if (!opt) continue;
    var card = el.closest ? el.closest('[data-chart-card]') : null;
    var titleEl = card ? card.querySelector('.card-title') : null;
    out.push({
      order: index++,
      id: el.getAttribute('data-chart-id') || el.id || '',
      card: card ? (card.getAttribute('data-chart-card') || '') : '',
      title: titleEl ? String(titleEl.textContent || '').trim() : '',
      option: opt,
      labelTexts: labelTexts
    });
  }
  return out;
})()`;
var Cdp = class {
  constructor(socket) {
    this.socket = socket;
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data));
      if (typeof message.id === "number") {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        if (message.error) entry.reject(new VizError("DESIGN_CDP_ERROR", message.error.message ?? "unknown"));
        else entry.resolve(message.result);
        return;
      }
      if (message.method) {
        for (const handler of this.handlers.get(message.method) ?? []) handler(message.params);
      }
    });
  }
  socket;
  nextId = 1;
  pending = /* @__PURE__ */ new Map();
  handlers = /* @__PURE__ */ new Map();
  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve3, reject) => {
      this.pending.set(id, { resolve: resolve3, reject });
      this.socket.send(JSON.stringify(payload));
    });
  }
  on(method, handler) {
    const list = this.handlers.get(method) ?? [];
    list.push(handler);
    this.handlers.set(method, list);
  }
};
var delay = (ms) => new Promise((resolve3) => setTimeout(resolve3, ms));
async function launchBrowser(executablePath, timeoutMs, windowSize = { width: 1680, height: 2e3 }, signal) {
  if (signal?.aborted) throw new VizError("DESIGN_BROWSER_ABORTED");
  const proc = spawn(
    executablePath,
    [
      "--headless",
      "--disable-gpu",
      "--no-sandbox",
      "--hide-scrollbars",
      "--remote-debugging-port=0",
      `--window-size=${windowSize.width},${windowSize.height}`,
      "about:blank"
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  );
  const wsUrl = await new Promise((resolve3, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new VizError("DESIGN_BROWSER_TIMEOUT")), timeoutMs);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new VizError("DESIGN_BROWSER_ABORTED"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    proc.stderr?.on("data", (chunk) => {
      buffer += chunk.toString();
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buffer);
      if (match) {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        resolve3(match[1]);
      }
    });
    proc.on("error", (error) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(new VizError("DESIGN_BROWSER_FAILED", error.message));
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(new VizError("DESIGN_BROWSER_EXITED", String(code)));
    });
  });
  return { wsUrl, proc };
}
async function extractDesignCharts(options) {
  const timeoutMs = options.timeoutMs ?? 3e4;
  const settleMs = options.settleMs ?? 1200;
  const { wsUrl, proc } = await launchBrowser(options.executablePath, timeoutMs, options.windowSize, options.signal);
  const socket = new WebSocket(wsUrl);
  try {
    await new Promise((resolve3, reject) => {
      socket.addEventListener("open", () => resolve3(), { once: true });
      socket.addEventListener("error", () => reject(new VizError("DESIGN_CDP_CONNECT_FAILED")), { once: true });
    });
    const cdp = new Cdp(socket);
    const created = await cdp.send("Target.createTarget", { url: "about:blank" });
    const attached = await cdp.send("Target.attachToTarget", { targetId: created.targetId, flatten: true });
    const sessionId = attached.sessionId;
    await cdp.send("Page.enable", {}, sessionId);
    const navigate = async (target) => {
      const loaded = new Promise((resolve3) => cdp.on("Page.loadEventFired", () => resolve3()));
      await cdp.send("Page.navigate", { url: target }, sessionId);
      await Promise.race([loaded, delay(timeoutMs)]);
    };
    if (options.storage && Object.keys(options.storage).length) {
      await navigate(new URL(options.url).origin);
      const assignments = Object.entries(options.storage).map(([key, value2]) => `sessionStorage.setItem(${JSON.stringify(key)}, ${JSON.stringify(value2)});`).join("");
      await cdp.send("Runtime.evaluate", { expression: assignments, returnByValue: true }, sessionId);
      const fresh = new URL(options.url);
      fresh.searchParams.set("_r", String(Date.now()));
      await navigate(fresh.toString());
    } else {
      await navigate(options.url);
    }
    await delay(settleMs);
    const evaluated = await cdp.send(
      "Runtime.evaluate",
      { expression: PROBE, returnByValue: true, awaitPromise: true },
      sessionId
    );
    const value = evaluated.result?.value;
    if (!Array.isArray(value)) throw new VizError("DESIGN_EXTRACT_EMPTY");
    return value.filter((item) => !!item && typeof item === "object").map((item, index) => ({
      order: typeof item.order === "number" ? item.order : index,
      id: typeof item.id === "string" ? item.id : "",
      card: typeof item.card === "string" ? item.card : "",
      title: typeof item.title === "string" ? item.title : "",
      option: item.option ?? {},
      labelTexts: Array.isArray(item.labelTexts) ? item.labelTexts : []
    })).sort((a, b) => a.order - b.order);
  } finally {
    socket.close();
    if (options.signal?.aborted) {
      proc.kill("SIGKILL");
    } else {
      proc.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve3) => proc.once("exit", () => resolve3())),
        delay(2e3).then(() => {
          proc.kill("SIGKILL");
        })
      ]);
    }
  }
}
function seriesOf2(option) {
  return Array.isArray(option.series) ? option.series : [];
}
function categoryAxis(option) {
  for (const key of ["xAxis", "yAxis"]) {
    const raw = option[key];
    const axis = Array.isArray(raw) ? raw[0] : raw;
    if (axis && axis.type === "category" && Array.isArray(axis.data)) {
      return { key, data: axis.data };
    }
  }
  return null;
}
function normalizeData(data) {
  if (!Array.isArray(data)) return data;
  return data.map((value) => {
    if (value && typeof value === "object" && !Array.isArray(value) && "value" in value) {
      return value.value;
    }
    return value;
  });
}
function namesOf(data) {
  if (!Array.isArray(data)) return null;
  const names = data.map(
    (value) => value && typeof value === "object" && !Array.isArray(value) && "name" in value ? String(value.name) : ""
  );
  return names.some((name) => name) ? names : null;
}
function sameNumber(a, b) {
  if (Number.isNaN(a) && Number.isNaN(b)) return true;
  return Math.abs(a - b) <= 1e-6;
}
var ECHARTS_DEFAULT_COLOR = [
  "#5470c6",
  "#91cc75",
  "#fac858",
  "#ee6666",
  "#73c0de",
  "#3ba272",
  "#fc8452",
  "#9a60b4",
  "#ea7ccc"
];
function deepEqualValue(a, b) {
  if (typeof a === "number" && typeof b === "number") return sameNumber(a, b);
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((value, index) => deepEqualValue(value, b[index]));
  }
  if (a && b && typeof a === "object" && typeof b === "object") {
    const left = a;
    const right = b;
    const keys = /* @__PURE__ */ new Set([...Object.keys(left), ...Object.keys(right)]);
    for (const key of keys) if (!deepEqualValue(left[key], right[key])) return false;
    return true;
  }
  return a === b;
}
function compareOptions(design, generated) {
  const diffs = [];
  const designSeries = seriesOf2(design);
  const generatedSeries = seriesOf2(generated);
  if (designSeries.length !== generatedSeries.length) {
    diffs.push({ field: "seriesCount", design: designSeries.length, generated: generatedSeries.length });
  }
  const count = Math.min(designSeries.length, generatedSeries.length);
  for (let index = 0; index < count; index++) {
    const left = designSeries[index];
    const right = generatedSeries[index];
    if (left.type !== right.type) diffs.push({ field: `series[${index}].type`, design: left.type, generated: right.type });
    if (left.name !== void 0 && right.name !== void 0 && left.name !== right.name) {
      diffs.push({ field: `series[${index}].name`, design: left.name, generated: right.name });
    }
    const leftNames = namesOf(left.data);
    const rightNames = namesOf(right.data);
    if (leftNames || rightNames) {
      if (!deepEqualValue(leftNames ?? [], rightNames ?? [])) {
        diffs.push({ field: `series[${index}].names`, design: leftNames, generated: rightNames });
      }
    }
    const leftData = normalizeData(left.data);
    const rightData = normalizeData(right.data);
    if (!deepEqualValue(leftData, rightData)) {
      diffs.push({ field: `series[${index}].data`, design: leftData, generated: rightData });
    }
    if (Array.isArray(left.links) && Array.isArray(right.links) && !deepEqualValue(left.links, right.links)) {
      diffs.push({ field: `series[${index}].links`, design: left.links, generated: right.links });
    }
    if (Array.isArray(left.nodes) && Array.isArray(right.nodes) && !deepEqualValue(left.nodes, right.nodes)) {
      diffs.push({ field: `series[${index}].nodes`, design: left.nodes, generated: right.nodes });
    }
  }
  const designAxis = categoryAxis(design);
  const generatedAxis = categoryAxis(generated);
  if (designAxis || generatedAxis) {
    if (!designAxis || !generatedAxis) {
      diffs.push({ field: "categoryAxis", design: designAxis?.key ?? null, generated: generatedAxis?.key ?? null });
    } else {
      if (designAxis.key !== generatedAxis.key) {
        diffs.push({ field: "categoryAxis", design: designAxis.key, generated: generatedAxis.key });
      }
      if (!deepEqualValue(designAxis.data, generatedAxis.data)) {
        diffs.push({ field: "categoryValues", design: designAxis.data, generated: generatedAxis.data });
      }
    }
  }
  if (Array.isArray(design.color) && Array.isArray(generated.color) && !deepEqualValue(design.color, generated.color)) {
    if (!deepEqualValue(design.color, ECHARTS_DEFAULT_COLOR)) {
      diffs.push({ field: "color", design: design.color, generated: generated.color });
    }
  }
  return diffs;
}
function pairDesignCharts(design, model) {
  const rendered = model.items.filter((item) => item.kind === "chart");
  const pairs = [];
  const details = [];
  const count = Math.max(design.length, rendered.length);
  for (let index = 0; index < count; index++) {
    const chart = design[index];
    const item = rendered[index];
    const designRef = chart ? chart.card || chart.id || `order:${chart.order}` : "";
    if (!chart || !item) {
      pairs.push({
        specId: item?.specId ?? chart?.id ?? "",
        designRef: designRef || `order:${index}`,
        renderRef: item?.i ?? "",
        verdict: "pending",
        knownDiffs: [chart ? "RENDER_ITEM_MISSING" : "DESIGN_CHART_MISSING"]
      });
      continue;
    }
    const diffs = compareOptions(chart.option, item.option ?? {});
    pairs.push({
      specId: item.specId ?? "",
      designRef,
      renderRef: item.i,
      verdict: diffs.length === 0 ? "match" : "diff",
      knownDiffs: diffs.map((diff) => diff.field)
    });
    details.push({ order: index, designRef, renderRef: item.i, specId: item.specId ?? "", diffs });
  }
  return { pairs, details };
}

// src/design-compile.ts
var NUMERIC_TEXT = /^-?\d+(\.\d+)?%?$/;
function applyDesignLabels(option, labelTexts) {
  const copy = JSON.parse(JSON.stringify(option));
  for (const entry of labelTexts ?? []) {
    if (entry.key !== "label") continue;
    const seriesList2 = Array.isArray(copy.series) ? copy.series : [];
    const series = seriesList2[entry.series];
    if (!series) continue;
    const texts = entry.texts ?? [];
    const seriesType = String(series.type);
    const data = Array.isArray(series.data) ? series.data : [];
    const scalar = data.every((item) => item === null || typeof item !== "object");
    if (["bar", "line"].includes(seriesType) && scalar) {
      if (texts.length && texts.every((text2) => NUMERIC_TEXT.test(String(text2).trim()))) {
        series.label = { ...series.label, show: true, formatter: "{c}" };
        continue;
      }
      if (!texts.length || texts.some((text2) => !text2 || /undefined|NaN/.test(String(text2)))) continue;
      series.data = data.map((item, index) => ({ value: item, name: texts[index] ?? "" }));
      series.label = { ...series.label, show: true, formatter: "{b}" };
      continue;
    }
    if (data.some((item) => item && typeof item === "object")) {
      series.data = data.map((item, index) => {
        const record = item ?? {};
        const fromTexts = texts[index];
        const usable = fromTexts && !/undefined|NaN/.test(String(fromTexts)) ? String(fromTexts) : void 0;
        const raw = typeof record.raw === "number" ? record.raw : record.rawText !== void 0 ? record.rawText : record.text !== void 0 ? record.text : void 0;
        const name = usable ?? (raw === void 0 || raw === null || raw === "" ? "\u2014" : String(raw));
        return { ...record, name };
      });
      series.label = { ...series.label, show: true, formatter: "{b}" };
    }
  }
  copy.backgroundColor = "transparent";
  copy.animation = false;
  const seriesList = Array.isArray(copy.series) ? copy.series : [];
  const heatmap = seriesList.find((series) => series.type === "heatmap");
  if (heatmap && (!Array.isArray(copy.visualMap) || copy.visualMap.length === 0)) {
    const values = (Array.isArray(heatmap.data) ? heatmap.data : []).map((item) => typeof item.raw === "number" ? item.raw : Array.isArray(item.value) ? Number(item.value[2]) : 0).filter((value) => Number.isFinite(value));
    copy.visualMap = [{ type: "continuous", min: 0, max: Math.max(1, ...values), show: false, inRange: { color: ["#f3f6f8", "#a8c3d6", "#587d9f"] } }];
  }
  return copy;
}
function compileDesignCharts(charts, pageId) {
  const specs = [];
  const skipped = [];
  const items = [];
  charts.forEach((chart, index) => {
    const key = chart.card || `o${chart.order}`;
    const series = Array.isArray(chart.option.series) ? chart.option.series : [];
    const type = String(series[0] && series[0].type || "bar");
    try {
      catalogOf(type);
    } catch {
      skipped.push({ card: key, reason: `CHART_TYPE_UNSUPPORTED:${type}` });
      return;
    }
    const spec = {
      id: `viz_${key}`,
      title: chart.title || key,
      mode: "baked",
      type,
      option: applyDesignLabels(chart.option, chart.labelTexts),
      note: `design ${key}`
    };
    specs.push(spec);
    items.push({ kind: "chart", i: `viz_${key}`, specId: spec.id, x: index % 3 * 8, y: Math.floor(index / 3) * 10, w: 8, h: 10 });
  });
  return { specs, layout: { pageId, columns: 24, rowHeight: 36, items }, skipped };
}

// src/text.ts
function estimateTextWidth(text2, size, weight = 400) {
  let units = 0;
  for (const char of text2) {
    if (/[　-鿿＀-￯]/.test(char)) units += 1;
    else if (/[il.,:;'!|]/.test(char)) units += 0.28;
    else if (/[A-Z0-9%·]/.test(char)) units += 0.6;
    else units += 0.53;
  }
  return units * size * (weight >= 600 ? 1.04 : 1);
}

// src/design-notes.ts
var PROBE2 = `(function () {
  function r(el) { var b = el.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; }
  var result = [];
  Array.prototype.forEach.call(document.querySelectorAll('article.card[data-chart-card]'), function (card) {
    var chart = card.querySelector('.ec-chart');
    if (!chart) return;
    var cr = r(chart);
    var blocks = [];
    Array.prototype.forEach.call(card.children, function (el) {
      if (el === chart) return;
      var cls = (el.className || '').toString();
      if (!/review-question|review-caption|review-note|review-evidence/.test(cls)) return;
      var s = getComputedStyle(el); var br = r(el);
      var text;
      var details = el.querySelector('details');
      if (details) {
        var clone = el.cloneNode(true);
        var hidden = clone.querySelector('details');
        if (hidden) hidden.remove();
        text = (clone.innerText || clone.textContent || '').trim();
        var summary = details.querySelector('summary');
        if (summary) text += (text ? '\\n' : '') + '\u25B6 ' + (summary.textContent || '').trim();
      } else {
        text = (el.innerText || el.textContent || '').trim();
      }
      var lineHeight = parseFloat(s.lineHeight) || 14;
      var lines = text ? text.split('\\n').filter(function (line) { return line.trim(); }).length : 0;
      blocks.push({
        cls: cls,
        text: text,
        rect: { x: br.x, y: br.y, w: br.w, h: Math.max(lineHeight, Math.round(lines * lineHeight)) },
        position: br.y + br.h <= cr.y + 2 ? 'above' : (br.y >= cr.y + cr.h - 2 ? 'below' : 'overlap'),
        fontSize: s.fontSize, fontWeight: s.fontWeight, color: s.color, lineHeight: s.lineHeight
      });
    });
    if (blocks.length) result.push({ card: card.getAttribute('data-chart-card'), cardRect: r(card), chartRect: cr, blocks: blocks });
  });
  return result;
})()`;
async function extractDesignNotes(options) {
  const timeoutMs = options.timeoutMs ?? 3e4;
  const settleMs = options.settleMs ?? 1200;
  const { wsUrl, proc } = await launchBrowser(
    options.executablePath,
    timeoutMs,
    options.windowSize ?? { width: 1920, height: 1400 },
    options.signal
  );
  const socket = new WebSocket(wsUrl);
  try {
    await new Promise((resolve3, reject) => {
      socket.addEventListener("open", () => resolve3(), { once: true });
      socket.addEventListener("error", () => reject(new VizError("DESIGN_CDP_CONNECT_FAILED")), { once: true });
    });
    const cdp = new Cdp(socket);
    const created = await cdp.send("Target.createTarget", { url: "about:blank" });
    const attached = await cdp.send("Target.attachToTarget", { targetId: created.targetId, flatten: true });
    const sessionId = attached.sessionId;
    await cdp.send("Page.enable", {}, sessionId);
    const loaded = new Promise((resolve3) => cdp.on("Page.loadEventFired", () => resolve3()));
    await cdp.send("Page.navigate", { url: options.url }, sessionId);
    await Promise.race([loaded, new Promise((resolve3) => setTimeout(resolve3, timeoutMs))]);
    await new Promise((resolve3) => setTimeout(resolve3, settleMs));
    const evaluated = await cdp.send("Runtime.evaluate", { expression: PROBE2, returnByValue: true, awaitPromise: true }, sessionId);
    const value = evaluated.result?.value;
    if (!Array.isArray(value)) throw new VizError("DESIGN_NOTES_EMPTY", JSON.stringify(evaluated).slice(0, 400));
    return value;
  } finally {
    socket.close();
    if (options.signal?.aborted) {
      proc.kill("SIGKILL");
    } else {
      proc.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve3) => proc.once("exit", () => resolve3())),
        new Promise((resolve3) => setTimeout(() => {
          proc.kill("SIGKILL");
          resolve3();
        }, 2e3))
      ]);
    }
  }
}
var GAP = 6;
function blocks(notes, position2) {
  return notes.blocks.filter((block) => block.position === position2);
}
function blockHeight(block, canvasWidth) {
  const size = Number.parseFloat(block.fontSize) || 11;
  const lineHeight = Number.parseFloat(block.lineHeight) || 14;
  const lines = Math.max(1, Math.ceil(estimateTextWidth(block.text, size) / Math.max(80, canvasWidth - 12)));
  return Math.max(block.rect.h, Math.ceil((lines + (lines > 1 ? 1 : 0)) * lineHeight) + 2);
}
function reserve(notes, position2, canvasWidth) {
  const list = blocks(notes, position2);
  if (!list.length) return 0;
  return list.reduce((sum, block) => sum + blockHeight(block, canvasWidth) + GAP, 0);
}
function applyDesignNotes(option, notes, canvasWidth) {
  const top = blocks(notes, "above");
  const bottom = blocks(notes, "below");
  if (!top.length && !bottom.length) return option;
  const next = JSON.parse(JSON.stringify(option));
  const previous = next._designNotes;
  const gridTarget = Array.isArray(next.grid) ? next.grid[0] : next.grid;
  if (previous && gridTarget && typeof gridTarget === "object") {
    gridTarget.top = Number(gridTarget.top ?? 0) - Number(previous.top ?? 0);
    gridTarget.bottom = Number(gridTarget.bottom ?? 0) - Number(previous.bottom ?? 0);
  }
  if (Array.isArray(next.graphic)) {
    next.graphic = next.graphic.filter((element) => element?._designNote !== true);
    if (!next.graphic.length) delete next.graphic;
  }
  const topReserve = reserve(notes, "above", canvasWidth);
  const bottomReserve = reserve(notes, "below", canvasWidth);
  if (gridTarget && typeof gridTarget === "object") {
    gridTarget.top = Number(gridTarget.top ?? 0) + topReserve;
    gridTarget.bottom = Number(gridTarget.bottom ?? 0) + bottomReserve;
  }
  const legendTarget = Array.isArray(next.legend) ? next.legend[0] : next.legend;
  if (legendTarget && typeof legendTarget === "object") {
    if (topReserve && legendTarget.top !== void 0) legendTarget.top = Number(legendTarget.top) + topReserve;
    if (bottomReserve && legendTarget.bottom !== void 0) legendTarget.bottom = Number(legendTarget.bottom) + bottomReserve;
  }
  const visualTarget = Array.isArray(next.visualMap) ? next.visualMap[0] : next.visualMap;
  if (visualTarget && typeof visualTarget === "object") {
    if (topReserve && visualTarget.top !== void 0) visualTarget.top = Number(visualTarget.top) + topReserve;
    if (bottomReserve && visualTarget.bottom !== void 0) visualTarget.bottom = Number(visualTarget.bottom) + bottomReserve;
  }
  const graphic = Array.isArray(next.graphic) ? next.graphic : [];
  let y = 0;
  for (const block of top) {
    graphic.push(textElement(0, y, block, canvasWidth));
    y += blockHeight(block, canvasWidth) + GAP;
  }
  let fromBottom = bottomReserve;
  for (const block of bottom) {
    fromBottom -= blockHeight(block, canvasWidth) + GAP;
    graphic.push(textElement(0, void 0, block, canvasWidth, fromBottom));
  }
  next.graphic = graphic;
  next._designNotes = { top: topReserve, bottom: bottomReserve };
  next._bypassBuilder = true;
  return next;
}
function textElement(left, top, block, canvasWidth, bottom) {
  const element = {
    type: "text",
    _designNote: true,
    left,
    silent: true,
    style: {
      text: block.text,
      font: `${block.fontWeight} ${block.fontSize} "Segoe UI", Arial, sans-serif`,
      fill: block.color,
      lineHeight: Number.parseFloat(block.lineHeight) || 14,
      width: Math.max(120, canvasWidth - 4),
      overflow: "break",
      verticalAlign: "top"
    }
  };
  if (bottom === void 0) element.top = top ?? 0;
  else element.bottom = bottom;
  return element;
}

// src/store.ts
var VizStore = class {
  datasets = /* @__PURE__ */ new Map();
  specs = /* @__PURE__ */ new Map();
  layouts = /* @__PURE__ */ new Map();
  putDataset(input) {
    const dataset = validateDataset(input);
    this.datasets.set(dataset.id, dataset);
    return dataset;
  }
  getDataset(id) {
    const dataset = this.datasets.get(id);
    if (!dataset) fail("DATASET_NOT_FOUND", id);
    return dataset;
  }
  listDatasets() {
    return [...this.datasets.values()].map((dataset) => ({
      id: dataset.id,
      name: dataset.name,
      rowCount: dataset.rows.length,
      columns: dataset.columns.map((column) => ({ key: column.key, label: column.label, type: column.type }))
    }));
  }
  allDatasets() {
    return [...this.datasets.values()];
  }
  datasetDigest(id) {
    const dataset = this.getDataset(id);
    return digestOf({ columns: dataset.columns, rows: dataset.rows });
  }
  putSpecs(input) {
    const datasets = [...this.datasets.values()];
    for (const spec of input) validateSpec(spec, datasets);
    for (const spec of input) this.specs.set(spec.id, spec);
    return input;
  }
  /** No shared state changes until the entire detached candidate passes. */
  putPage(input, inputLayout) {
    if (!Array.isArray(input)) fail("SPECS_INVALID");
    const specs = structuredClone(input);
    const layout = structuredClone(inputLayout);
    const candidate = new Map(this.specs);
    const ids = /* @__PURE__ */ new Set();
    for (const spec of specs) {
      validateSpec(spec, [...this.datasets.values()]);
      if (ids.has(spec.id)) fail("SPEC_ID_DUPLICATE", spec.id);
      ids.add(spec.id);
      candidate.set(spec.id, spec);
    }
    const issues = validateLayout(layout, [...candidate.values()]);
    if (issues.length) fail("LAYOUT_INVALID", issues.map((issue) => `${issue.code}@${issue.i}`).join(","));
    pageBundle({ datasets: [...this.datasets.values()], specs: [...candidate.values()], layout });
    for (const spec of specs) this.specs.set(spec.id, spec);
    this.layouts.set(layout.pageId, layout);
  }
  putLayout(layout) {
    const issues = validateLayout(layout, [...this.specs.values()]);
    if (issues.length) {
      fail("LAYOUT_INVALID", issues.map((issue) => `${issue.code}@${issue.i}`).join(","));
    }
    this.layouts.set(layout.pageId, layout);
    return layout;
  }
  bundle(pageId) {
    const layout = this.layouts.get(pageId);
    if (!layout) fail("PAGE_NOT_FOUND", pageId);
    const ids = /* @__PURE__ */ new Set();
    for (const item of layout.items) {
      if (item.kind === "chart") ids.add(item.specId);
    }
    const specs = [...ids].map((id) => {
      const spec = this.specs.get(id);
      if (!spec) fail("SPEC_NOT_FOUND", id);
      return spec;
    });
    return pageBundle({ datasets: [...this.datasets.values()], specs, layout });
  }
  describe() {
    const referencedSpecIds = /* @__PURE__ */ new Set();
    const referencedDatasetIds = /* @__PURE__ */ new Set();
    for (const layout of this.layouts.values()) {
      for (const item of layout.items) {
        if (item.kind === "chart") {
          const specId = item.specId;
          referencedSpecIds.add(specId);
          const spec = this.specs.get(specId);
          if (spec?.datasetId) referencedDatasetIds.add(spec.datasetId);
        }
      }
    }
    return {
      datasets: [...this.datasets.values()].filter((dataset) => referencedDatasetIds.has(dataset.id)).map((dataset) => ({
        id: dataset.id,
        name: dataset.name,
        rowCount: dataset.rows.length,
        columns: dataset.columns.map((column) => ({ key: column.key, label: column.label, type: column.type }))
      })),
      specs: [...this.specs.values()].filter((spec) => referencedSpecIds.has(spec.id)).map((spec) => ({
        id: spec.id,
        title: spec.title,
        type: spec.type,
        mode: spec.mode
      })),
      pages: [...this.layouts.values()].map((layout) => ({
        pageId: layout.pageId,
        title: layout.title,
        items: layout.items.length
      }))
    };
  }
};

// src/xlsx.ts
import { readFile } from "node:fs/promises";

// ../platform-workbook/src/index.ts
import yauzl from "yauzl";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { posix } from "node:path";
var MAX_ARCHIVE = 16 * 1024 * 1024;
var MAX_ENTRY = 32 * 1024 * 1024;
var MAX_TOTAL = 64 * 1024 * 1024;
var WorkbookError = class extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
  code;
};
function validateRegion(region) {
  if (!region || ["startRow", "endRow", "startColumn", "endColumn"].some((k) => !Number.isSafeInteger(region[k])) || region.startRow < 1 || region.endRow < region.startRow || region.endRow > 1048576 || region.startColumn < 1 || region.endColumn < region.startColumn || region.endColumn > 16384 || (region.endRow - region.startRow + 1) * (region.endColumn - region.startColumn + 1) > 1e4) throw new WorkbookError("PROJECTION_REGION_INVALID");
}
function coordinate(ref) {
  const match = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/.exec(ref);
  if (!match) throw new WorkbookError("CELL_REFERENCE_INVALID");
  const column = [...match[1]].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0), row = Number(match[2]);
  if (column > 16384 || row > 1048576) throw new WorkbookError("CELL_REFERENCE_INVALID");
  return { row, column };
}
var asArray2 = (value) => value === void 0 ? [] : Array.isArray(value) ? value : [value];
function xml(text2) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text2) || XMLValidator.validate(text2) !== true) throw new WorkbookError("UNSUPPORTED_XML");
  return new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@", parseTagValue: false, parseAttributeValue: false, removeNSPrefix: true, processEntities: false }).parse(text2);
}
function decodeXml(value) {
  return value.replace(/&(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (entity) => {
    const named = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'" };
    if (Object.hasOwn(named, entity)) return named[entity];
    const hex = entity.startsWith("&#x"), cp = Number.parseInt(entity.slice(hex ? 3 : 2, -1), hex ? 16 : 10);
    if (!Number.isSafeInteger(cp) || !(cp === 9 || cp === 10 || cp === 13 || cp >= 32 && cp <= 55295 || cp >= 57344 && cp <= 65533 || cp >= 65536 && cp <= 1114111)) throw new WorkbookError("INVALID_XML_CHARACTER");
    return String.fromCodePoint(cp);
  });
}
function text(value) {
  if (value === void 0 || value === null) return "";
  if (typeof value !== "object") return decodeXml(String(value));
  if ("#text" in value) return text(value["#text"]);
  return asArray2(value.r).map((r) => text(r.t)).join("");
}
var Workbook = class _Workbook {
  constructor(zip, entries, observe) {
    this.zip = zip;
    this.entries = entries;
    this.observe = observe;
  }
  zip;
  entries;
  observe;
  static async open(buffer, observe = () => {
  }) {
    if (buffer.length > MAX_ARCHIVE) throw new WorkbookError("ARCHIVE_TOO_LARGE");
    return new Promise((resolve3, reject) => {
      yauzl.fromBuffer(buffer, { lazyEntries: true, autoClose: false, validateEntrySizes: true }, (error, zip) => {
        if (error || !zip) {
          reject(new WorkbookError("INVALID_XLSX"));
          return;
        }
        const entries = /* @__PURE__ */ new Map();
        let total = 0;
        const fail2 = () => {
          zip.close();
          reject(new WorkbookError("UNSAFE_ARCHIVE"));
        };
        zip.on("error", fail2);
        zip.on("entry", (entry) => {
          const p = entry.fileName;
          total += entry.uncompressedSize;
          const mode = entry.externalFileAttributes >>> 16 & 61440;
          if (p.includes("\\") || p.startsWith("/") || p.includes(":") || p.split("/").includes("..") || entries.has(p.toLowerCase()) || mode === 40960 || entry.isEncrypted() || entries.size > 2048 || entry.uncompressedSize > MAX_ENTRY || total > MAX_TOTAL || /vbaProject\.bin$/i.test(p)) {
            fail2();
            return;
          }
          entries.set(p.toLowerCase(), entry);
          zip.readEntry();
        });
        zip.once("end", () => resolve3(new _Workbook(zip, entries, observe)));
        zip.readEntry();
      });
    });
  }
  close() {
    this.zip.close();
  }
  async read(path) {
    const entry = this.entries.get(path.toLowerCase());
    if (!entry) throw new WorkbookError("XLSX_ENTRY_MISSING");
    this.observe(path);
    return new Promise((resolve3, reject) => {
      this.zip.openReadStream(entry, (error, stream) => {
        if (error || !stream) {
          reject(new WorkbookError("XLSX_READ_FAILED"));
          return;
        }
        const chunks = [];
        let length = 0;
        stream.on("data", (chunk) => {
          length += chunk.length;
          if (length > MAX_ENTRY) {
            stream.destroy();
            reject(new WorkbookError("ENTRY_TOO_LARGE"));
          } else chunks.push(chunk);
        });
        stream.on("error", () => reject(new WorkbookError("XLSX_READ_FAILED")));
        stream.on("end", () => resolve3(Buffer.concat(chunks).toString("utf8")));
      });
    });
  }
  async listSheets() {
    const workbook = xml(await this.read("xl/workbook.xml"));
    const relationships = xml(await this.read("xl/_rels/workbook.xml.rels"));
    const rels = asArray2(relationships.Relationships?.Relationship);
    return asArray2(workbook.workbook?.sheets?.sheet).map((s, index) => {
      const relationship = rels.find((r) => r["@Id"] === s["@id"]);
      if (!relationship || relationship["@TargetMode"] === "External") throw new WorkbookError("INVALID_SHEET_RELATIONSHIP");
      const target = String(relationship["@Target"]);
      if (target.includes("\\") || target.includes(":") || target.split("/").includes("..")) throw new WorkbookError("INVALID_SHEET_PATH");
      const p = target.startsWith("/") ? target.slice(1) : posix.join("xl", target);
      if (!/^xl\/worksheets\/[^/]+\.xml$/.test(p)) throw new WorkbookError("INVALID_SHEET_PATH");
      const name = decodeXml(String(s["@name"] ?? ""));
      if (!name || name.length > 128) throw new WorkbookError("INVALID_SHEET_NAME");
      const visibility = s["@state"] ?? "visible";
      if (!["visible", "hidden", "veryHidden"].includes(visibility)) throw new WorkbookError("INVALID_SHEET_VISIBILITY");
      return { id: `sheet-${index + 1}`, name, path: p, visibility };
    });
  }
  /** Strict single-table output profile. Never used to classify clinical input workbooks. */
  async readOutputTable() {
    const allowed = /^(?:\[content_types\]\.xml|_rels\/\.rels|docprops\/(?:app|core)\.xml|xl\/(?:workbook\.xml|sharedstrings\.xml|styles\.xml|theme\/theme1\.xml|_rels\/workbook\.xml\.rels|worksheets\/sheet1\.xml|worksheets\/_rels\/sheet1\.xml\.rels|printersettings\/printersettings1\.bin))$/;
    for (const [name] of this.entries) {
      if (!allowed.test(name)) throw new WorkbookError("OUTPUT_XLSX_UNSUPPORTED_PART");
      if (name.endsWith(".rels")) {
        const rels = asArray2(xml(await this.read(name)).Relationships?.Relationship);
        if (rels.some((r) => r["@TargetMode"] === "External" || /(?:hyperlink|oleObject|externalLink|attachedTemplate)/i.test(String(r["@Type"])))) throw new WorkbookError("OUTPUT_XLSX_EXTERNAL_REFERENCE");
      }
    }
    const sheets = await this.listSheets();
    if (sheets.length !== 1 || sheets[0].name !== "Listing" || sheets[0].path !== "xl/worksheets/sheet1.xml") throw new WorkbookError("OUTPUT_XLSX_SHEET_CONTRACT");
    const meta = xml(await this.read("xl/workbook.xml"));
    if (asArray2(meta.workbook?.sheets?.sheet).some((s) => s["@state"] && s["@state"] !== "visible")) throw new WorkbookError("OUTPUT_XLSX_HIDDEN_CONTENT");
    const document = xml(await this.read(sheets[0].path));
    const worksheet = document.worksheet;
    if (worksheet.hyperlinks || worksheet.oleObjects || worksheet.controls || worksheet.drawing || worksheet.legacyDrawing) throw new WorkbookError("OUTPUT_XLSX_ACTIVE_CONTENT");
    if (asArray2(worksheet.cols?.col).some((c) => ["1", "true"].includes(c["@hidden"]))) throw new WorkbookError("OUTPUT_XLSX_HIDDEN_CONTENT");
    const rows = asArray2(worksheet.sheetData?.row);
    if (rows.some((r) => ["1", "true"].includes(r["@hidden"]))) throw new WorkbookError("OUTPUT_XLSX_HIDDEN_CONTENT");
    const cells = rows.flatMap((r) => {
      const rowRef = String(r["@r"] ?? ""), rowNumber = Number(rowRef);
      if (!/^[1-9][0-9]{0,6}$/.test(rowRef) || !Number.isSafeInteger(rowNumber) || rowNumber > 1048576) throw new WorkbookError("OUTPUT_XLSX_ROW_REFERENCE");
      return asArray2(r.c).map((c) => {
        const match = /^[A-Z]{1,3}([1-9][0-9]{0,6})$/.exec(String(c["@r"]));
        if (match && Number(match[1]) !== rowNumber) throw new WorkbookError("OUTPUT_XLSX_CELL_ROW_MISMATCH");
        return c;
      });
    });
    if (cells.length > 1e4) throw new WorkbookError("TOO_MANY_CELLS");
    if (cells.some((c) => c.f !== void 0 || c["@s"] && c["@s"] !== "0")) throw new WorkbookError("OUTPUT_XLSX_FORMULA_OR_STYLE");
    const strings = cells.some((c) => c["@t"] === "s") ? asArray2(xml(await this.read("xl/sharedStrings.xml")).sst?.si) : [];
    const seen = /* @__PURE__ */ new Set();
    return cells.map((c) => {
      const ref = String(c["@r"]);
      if (!/^[A-Z]{1,3}[1-9][0-9]{0,4}$/.test(ref) || seen.has(ref)) throw new WorkbookError("OUTPUT_XLSX_CELL_REFERENCE");
      seen.add(ref);
      const t = c["@t"];
      let value = text(c.v), type;
      if (c.v === void 0 && c.is === void 0) {
        value = "";
        type = "blank";
      } else if (t === "s") {
        const i = Number(value);
        if (!Number.isSafeInteger(i) || i < 0 || i >= strings.length) throw new WorkbookError("INVALID_STRING_REFERENCE");
        value = text(strings[i].t ?? strings[i]);
        type = "character";
      } else if (t === "inlineStr") {
        value = text(c.is?.t ?? c.is);
        type = "character";
      } else if (t === "b" && ["0", "1"].includes(value)) {
        value = value === "1" ? "TRUE" : "FALSE";
        type = "logical";
      } else if ((t === void 0 || t === "n") && value.trim() && Number.isFinite(Number(value))) type = "numeric";
      else throw new WorkbookError("OUTPUT_XLSX_CELL_TYPE");
      if (value.length > 12e3 || type === "character" && /^[\s]*[=+@\t\r]/.test(value)) throw new WorkbookError("OUTPUT_XLSX_UNSAFE_TEXT");
      return { ref, value, type };
    });
  }
  /** Legacy regional reader retained for existing synthetic fixtures and old approvals. */
  async readRegion(sheetId, region) {
    validateRegion(region);
    const sheets = await this.listSheets(), sheet = sheets.find((s) => s.id === sheetId);
    if (!sheet) throw new WorkbookError("UNKNOWN_SHEET");
    if (sheet.visibility !== "visible") throw new WorkbookError("PROJECTION_HIDDEN_SHEET");
    const worksheet = xml(await this.read(sheet.path)).worksheet;
    if (!worksheet || worksheet.mergeCells || worksheet.hyperlinks || worksheet.oleObjects || worksheet.controls || worksheet.drawing || worksheet.legacyDrawing) throw new WorkbookError("PROJECTION_UNSUPPORTED_LAYOUT");
    const inside = (p) => p.row >= region.startRow && p.row <= region.endRow && p.column >= region.startColumn && p.column <= region.endColumn;
    const rows = asArray2(worksheet.sheetData?.row);
    if (asArray2(worksheet.cols?.col).some((c) => ["1", "true"].includes(c["@hidden"]) && Number(c["@min"]) <= region.endColumn && Number(c["@max"]) >= region.startColumn)) throw new WorkbookError("PROJECTION_HIDDEN_CONTENT");
    const seen = /* @__PURE__ */ new Set();
    const selected = [];
    for (const row of rows) for (const cell of asArray2(row.c)) {
      const ref = String(cell["@r"]), p = coordinate(ref);
      if (seen.has(ref)) throw new WorkbookError("CELL_REFERENCE_DUPLICATE");
      seen.add(ref);
      if (!inside(p)) continue;
      if (Number(row["@r"]) !== p.row) throw new WorkbookError("CELL_REFERENCE_INVALID");
      if (["1", "true"].includes(row["@hidden"])) throw new WorkbookError("PROJECTION_HIDDEN_CONTENT");
      if (cell.f !== void 0) throw new WorkbookError("FORMULA_REQUIRES_LOCAL_REVIEW");
      if (cell["@t"] !== void 0 && !["s", "inlineStr", "n", "b"].includes(cell["@t"])) throw new WorkbookError("PROJECTION_CELL_TYPE_UNSUPPORTED");
      selected.push(cell);
    }
    let strings = [];
    if (selected.some((c) => c["@t"] === "s")) strings = asArray2(xml(await this.read("xl/sharedStrings.xml")).sst?.si);
    const cells = selected.map((c) => {
      let value = c["@t"] === "inlineStr" ? text(c.is?.t ?? c.is) : text(c.v);
      if (c["@t"] === "s") {
        const i = Number(value);
        if (!Number.isSafeInteger(i) || i < 0 || i >= strings.length) throw new WorkbookError("INVALID_STRING_REFERENCE");
        value = text(strings[i].t ?? strings[i]);
      }
      if (value.length > 12e3) throw new WorkbookError("CELL_TOO_LARGE");
      return { ref: String(c["@r"]), value };
    });
    return { sheet, cells };
  }
  /** General whole-sheet reader for any task-selected sheet (no name-based denials in the new flow).
   * Formula expressions are inert text: no cached values, cross-sheet reads or link refresh. */
  async readWorksheet(sheetId, window) {
    const sheets = await this.listSheets(), sheet = sheets.find((s) => s.id === sheetId);
    if (!sheet) throw new WorkbookError("UNKNOWN_SHEET");
    const worksheet = xml(await this.read(sheet.path)).worksheet;
    if (!worksheet) throw new WorkbookError("INVALID_WORKSHEET");
    const rows = asArray2(worksheet.sheetData?.row);
    const sourceCells = rows.flatMap((r) => asArray2(r.c));
    if (sourceCells.length > 5e5) throw new WorkbookError("TOO_MANY_CELLS");
    if (window && (!Number.isSafeInteger(window.startRow) || !Number.isSafeInteger(window.endRow) || window.startRow < 1 || window.endRow < window.startRow)) throw new WorkbookError("PROJECTION_REGION_INVALID");
    const strings = sourceCells.some((c) => c.f === void 0 && c["@t"] === "s") ? asArray2(xml(await this.read("xl/sharedStrings.xml")).sst?.si) : [];
    const hiddenRows = [], seen = /* @__PURE__ */ new Set(), cells = [];
    for (const row of rows) {
      const rowNumber = Number(row["@r"]);
      if (!Number.isSafeInteger(rowNumber) || rowNumber < 1 || rowNumber > 1048576) throw new WorkbookError("CELL_REFERENCE_INVALID");
      const inWindow = !window || rowNumber >= window.startRow && rowNumber <= window.endRow;
      if (["1", "true"].includes(row["@hidden"])) hiddenRows.push(rowNumber);
      if (!inWindow) continue;
      for (const c of asArray2(row.c)) {
        const ref = String(c["@r"]), position2 = coordinate(ref);
        if (position2.row !== rowNumber) throw new WorkbookError("CELL_REFERENCE_INVALID");
        if (seen.has(ref)) throw new WorkbookError("CELL_REFERENCE_DUPLICATE");
        seen.add(ref);
        const type = String(c["@t"] ?? "n");
        if (c.f !== void 0) {
          const attributes = {};
          if (c.f && typeof c.f === "object") {
            for (const [key, value2] of Object.entries(c.f)) if (key.startsWith("@")) attributes[key.slice(1)] = decodeXml(String(value2));
          }
          const expression = text(c.f);
          if (expression.length > 32767) throw new WorkbookError("CELL_TOO_LARGE");
          cells.push({ ref, value: "", type, formula: { text: expression, attributes } });
          continue;
        }
        let value = type === "inlineStr" ? text(c.is?.t ?? c.is) : text(c.v);
        if (type === "s") {
          const i = Number(value);
          if (!Number.isSafeInteger(i) || i < 0 || i >= strings.length) throw new WorkbookError("INVALID_STRING_REFERENCE");
          value = text(strings[i].t ?? strings[i]);
        }
        if (value.length > 32767) throw new WorkbookError("CELL_TOO_LARGE");
        cells.push({ ref, value, type });
      }
    }
    if (cells.length > 1e5) throw new WorkbookError("TOO_MANY_CELLS");
    cells.sort((a, b) => {
      const x = coordinate(a.ref), y = coordinate(b.ref);
      return x.row - y.row || x.column - y.column;
    });
    const mergedRanges = asArray2(worksheet.mergeCells?.mergeCell).map((m) => {
      const ref = String(m["@ref"]), parts = ref.split(":");
      if (parts.length !== 2) throw new WorkbookError("CELL_REFERENCE_INVALID");
      const a = coordinate(parts[0]), b = coordinate(parts[1]);
      if (a.row > b.row || a.column > b.column) throw new WorkbookError("CELL_REFERENCE_INVALID");
      return ref;
    });
    const hiddenColumns = asArray2(worksheet.cols?.col).filter((c) => ["1", "true"].includes(c["@hidden"])).map((c) => {
      const min = Number(c["@min"]), max = Number(c["@max"]);
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 1 || max < min || max > 16384) throw new WorkbookError("CELL_REFERENCE_INVALID");
      return { min, max };
    });
    const warnings = [];
    if (cells.some((c) => c.formula)) warnings.push("FORMULAS_TEXT_ONLY_CACHED_VALUES_WITHHELD");
    if (worksheet.hyperlinks) warnings.push("HYPERLINK_TARGETS_NOT_FOLLOWED");
    if (worksheet.oleObjects || worksheet.controls || worksheet.drawing || worksheet.legacyDrawing) warnings.push("EMBEDDED_CONTENT_NOT_DECODED");
    if (worksheet.extLst) warnings.push("WORKSHEET_EXTENSIONS_NOT_DECODED");
    if (this.entries.has(sheet.path.replace("worksheets/", "worksheets/_rels/") + ".rels")) warnings.push("RELATED_PARTS_NOT_EXPANDED");
    return { sheet, cells, mergedRanges, hiddenRows, hiddenColumns, warnings };
  }
  /** Caller supplies the selected sheet ID; sheet names never gate content reads. */
  async readSheet(sheetId) {
    const sheets = await this.listSheets();
    const sheet = sheets.find((s) => s.id === sheetId);
    if (!sheet) throw new WorkbookError("UNKNOWN_SHEET");
    const document = xml(await this.read(sheet.path));
    const rows = asArray2(document.worksheet?.sheetData?.row);
    const sourceCells = rows.flatMap((r) => asArray2(r.c));
    if (sourceCells.length > 1e4) throw new WorkbookError("TOO_MANY_CELLS");
    if (sourceCells.some((c) => c.f !== void 0)) throw new WorkbookError("FORMULA_REQUIRES_LOCAL_REVIEW");
    let strings = [];
    if (sourceCells.some((c) => c["@t"] === "s")) strings = asArray2(xml(await this.read("xl/sharedStrings.xml")).sst?.si);
    const cells = sourceCells.map((c) => {
      let value = c["@t"] === "inlineStr" ? text(c.is?.t ?? c.is) : text(c.v);
      if (c["@t"] === "s") {
        const index = Number(value);
        if (!Number.isSafeInteger(index) || index < 0 || index >= strings.length) throw new WorkbookError("INVALID_STRING_REFERENCE");
        value = text(strings[index].t ?? strings[index]);
      }
      if (value.length > 12e3) throw new WorkbookError("CELL_TOO_LARGE");
      return { ref: String(c["@r"]), value };
    });
    return { sheet, cells };
  }
};

// src/xlsx.ts
var MAX_ROWS = 5e3;
var MAX_COLUMNS = 200;
var DATE_TEXT = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/;
function isNumericText(text2) {
  return text2.trim() !== "" && Number.isFinite(Number(text2));
}
function keyOf(label, index, used) {
  const base = label.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "_").replace(/^_+|_+$/g, "") || `col_${index + 1}`;
  let key = base;
  let suffix = 2;
  while (used.has(key)) key = `${base}_${suffix++}`;
  used.add(key);
  return key;
}
function inferType(values) {
  if (values.length === 0) return "text";
  if (values.every(isNumericText)) return "number";
  if (values.every((value) => DATE_TEXT.test(value))) return "date";
  return "text";
}
function convert(text2, type) {
  const trimmed = text2.trim();
  if (trimmed === "") return null;
  if (type === "number") return isNumericText(trimmed) ? Number(trimmed) : null;
  return text2;
}
function datasetFromGrid(options) {
  const headerIndex = options.headerRowIndex ?? 0;
  const maxRows = options.maxRows ?? MAX_ROWS;
  if (headerIndex < 0 || headerIndex >= options.rows.length) throw new VizError("XLSX_HEADER_ROW_MISSING");
  const header = options.rows[headerIndex] ?? [];
  if (header.length === 0) throw new VizError("XLSX_EMPTY_SHEET");
  if (header.length > MAX_COLUMNS) throw new VizError("XLSX_COLUMN_LIMIT", `${header.length}>${MAX_COLUMNS}`);
  const dataRows = options.rows.slice(headerIndex + 1).filter((row) => row.some((cell) => (cell ?? "").trim() !== ""));
  if (dataRows.length > maxRows) throw new VizError("XLSX_ROW_LIMIT", `${dataRows.length}>${maxRows}`);
  const used = /* @__PURE__ */ new Set();
  const columns = header.map((label, index) => {
    const text2 = String(label ?? "").trim();
    const key = keyOf(text2, index, used);
    const values = dataRows.map((row) => String(row[index] ?? "").trim()).filter((value) => value !== "");
    const override = options.columnTypes?.[key] ?? options.columnTypes?.[text2];
    return { key, label: text2 || key, type: override ?? inferType(values) };
  });
  const rows = dataRows.map(
    (row) => columns.map((column, index) => convert(String(row[index] ?? ""), column.type))
  );
  return { id: options.id, name: options.name, columns, rows };
}
function gridFromCells(cells) {
  const map = /* @__PURE__ */ new Map();
  let firstRow = Number.POSITIVE_INFINITY;
  let lastRow = 0;
  let lastColumn = 0;
  let formulaCells = 0;
  for (const cell of cells) {
    const match = /^([A-Z]+)(\d+)$/.exec(cell.ref);
    if (!match) continue;
    const column = [...match[1]].reduce((total, letter) => total * 26 + letter.charCodeAt(0) - 64, 0);
    const row = Number(match[2]);
    if (cell.formula) {
      formulaCells++;
      continue;
    }
    map.set(`${row}:${column}`, cell.value);
    firstRow = Math.min(firstRow, row);
    lastRow = Math.max(lastRow, row);
    lastColumn = Math.max(lastColumn, column);
  }
  if (!Number.isFinite(firstRow) || lastRow === 0) return { rows: [], firstRow: 1, formulaCells };
  const rows = [];
  for (let row = firstRow; row <= lastRow; row++) {
    const line = [];
    for (let column = 1; column <= lastColumn; column++) line.push(map.get(`${row}:${column}`) ?? "");
    rows.push(line);
  }
  return { rows, firstRow, formulaCells };
}
async function importWorkbookSheet(options) {
  const buffer = await readFile(options.path);
  const workbook = await Workbook.open(buffer);
  const warnings = [];
  try {
    const sheets = await workbook.listSheets();
    const sheet = options.sheetId ? sheets.find((item) => item.id === options.sheetId) : sheets.find((item) => item.visibility === "visible");
    if (!sheet) throw new VizError("XLSX_SHEET_NOT_FOUND", options.sheetId ?? "(first visible)");
    if (sheet.visibility !== "visible") throw new VizError("XLSX_SHEET_HIDDEN", sheet.name);
    const content = await workbook.readWorksheet(sheet.id);
    const grid = gridFromCells(content.cells);
    if (grid.rows.length === 0) throw new VizError("XLSX_EMPTY_SHEET");
    if (grid.formulaCells > 0) warnings.push(`FORMULA_CELLS_SKIPPED:${grid.formulaCells}`);
    if (content.hiddenRows.length > 0) warnings.push(`HIDDEN_ROWS_INCLUDED:${content.hiddenRows.length}`);
    if (content.hiddenColumns.length > 0) warnings.push(`HIDDEN_COLUMNS_INCLUDED:${content.hiddenColumns.length}`);
    if (content.mergedRanges.length > 0) warnings.push(`MERGED_RANGES_IGNORED:${content.mergedRanges.length}`);
    const headerRowNumber = options.headerRow ?? grid.firstRow;
    const dataset = datasetFromGrid({
      id: options.datasetId,
      name: options.name ?? sheet.name,
      rows: grid.rows,
      headerRowIndex: Math.max(0, headerRowNumber - grid.firstRow),
      columnTypes: options.columnTypes,
      maxRows: options.maxRows
    });
    return { dataset, sheet: { id: sheet.id, name: sheet.name }, warnings };
  } finally {
    workbook.close();
  }
}

// src/deliver.ts
import { createHash as createHash2 } from "node:crypto";
import { lstat, readFile as readFile3, readdir, writeFile as writeFile2 } from "node:fs/promises";
import { basename, resolve as resolve2 } from "node:path";

// src/artifacts.ts
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile as readFile2, rename, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
var sessions = /* @__PURE__ */ new WeakMap();
var executions = /* @__PURE__ */ new WeakMap();
function createArtifactSession(root) {
  const session = Object.freeze({ sessionId: randomUUID() });
  sessions.set(session, resolve(root));
  return session;
}
function createArtifactExecution(session) {
  const root = sessions.get(session);
  if (!root) throw new Error("ARTIFACT_SESSION_INVALID");
  const execution = Object.freeze({ sessionId: session.sessionId, executionId: randomUUID() });
  executions.set(execution, root);
  return execution;
}
function artifactRoot(execution) {
  const root = executions.get(execution);
  if (!root) throw new Error("ARTIFACT_EXECUTION_INVALID");
  return root;
}
function validateArtifactName(name) {
  if (typeof name !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(name) || name.endsWith(".") || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name)) {
    throw new Error("ARTIFACT_NAME_INVALID");
  }
}
async function allocateArtifactAttempt(execution, options = {}) {
  options.signal?.throwIfAborted();
  const parent = resolve(artifactRoot(execution), "sessions", execution.sessionId, "executions", execution.executionId);
  await mkdir(parent, { recursive: true, mode: 448 });
  options.signal?.throwIfAborted();
  const deliveryId = randomUUID();
  const attempt = await mkdtemp(resolve(parent, `attempt-${deliveryId}-`));
  options.signal?.throwIfAborted();
  const staging = resolve(attempt, ".staging");
  await mkdir(staging, { mode: 448 });
  options.signal?.throwIfAborted();
  return Object.freeze({ deliveryId, staging, directory: resolve(attempt, "published") });
}
async function publishArtifactAttempt(attempt, options = {}) {
  options.signal?.throwIfAborted();
  try {
    const dir = await open(attempt.staging, "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } catch {
  }
  await rename(attempt.staging, attempt.directory);
}
async function writeArtifact(execution, name, content, options = {}) {
  validateArtifactName(name);
  const bytes = Buffer.from(content);
  const attempt = await allocateArtifactAttempt(execution, options);
  const path = resolve(attempt.staging, name);
  await writeFile(path, bytes, { flag: "wx", mode: 384, signal: options.signal });
  options.signal?.throwIfAborted();
  const actual = await readFile2(path, { signal: options.signal });
  if (!actual.equals(bytes)) throw new Error("ARTIFACT_VERIFICATION_FAILED");
  await publishArtifactAttempt(attempt, options);
  return resolve(attempt.directory, name);
}

// src/deliver.ts
function deliveryContent(bundle, pairs = []) {
  bundle = pageBundle(bundle);
  const acceptance = acceptPage(bundle, pairs);
  return {
    digest: pageDigest(bundle),
    acceptance,
    files: [
      { name: "snapshot.json", content: Buffer.from(stableStringify(bundle), "utf8") },
      { name: "page.html", content: Buffer.from(renderHtml(buildModel(bundle)), "utf8") },
      { name: "acceptance.json", content: Buffer.from(JSON.stringify(acceptance, null, 2), "utf8") }
    ]
  };
}
function sha256(buffer) {
  return createHash2("sha256").update(buffer).digest("hex");
}
async function sealDelivery(root, bundle, pairs = [], createdAt = (/* @__PURE__ */ new Date()).toISOString(), options = {}) {
  const { signal, faultInjector } = options;
  signal?.throwIfAborted();
  const content = deliveryContent(bundle, pairs);
  let primaryPage = "page.html";
  if (options.primaryPage) {
    primaryPage = options.primaryPage.name;
    validateArtifactName(primaryPage);
    if (!/\.html?$/i.test(primaryPage)) throw new Error("DELIVERY_PRIMARY_PAGE_INVALID");
    content.files[1] = { name: primaryPage, content: Buffer.from(options.primaryPage.content) };
  }
  const execution = options.execution ?? createArtifactExecution(createArtifactSession(root));
  if (artifactRoot(execution) !== resolve2(root)) throw new Error("DELIVERY_ROOT_MISMATCH");
  const attempt = await allocateArtifactAttempt(execution, { signal });
  const manifest = {
    schemaVersion: 2,
    deliveryId: attempt.deliveryId,
    primaryPage,
    pageId: content.acceptance.pageId,
    createdAt,
    specDigest: content.digest,
    result: content.acceptance.result,
    files: content.files.map((file) => ({ name: file.name, sha256: sha256(file.content), bytes: file.content.length })),
    note: "\u914D\u7F6E\u7EA7\u9A8C\u6536\uFF1B\u5168\u90E8\u5185\u5BB9\u6587\u4EF6\u542B\u5B9E\u9645\u4E3B\u9875\u9762\u5DF2\u5C01\u5B58\u3002\u6458\u8981\u4E0D\u6784\u6210\u6570\u5B57\u7B7E\u540D\uFF1B\u4E0D\u4EE3\u8868\u6D4F\u89C8\u5668\u6216\u4E1A\u52A1\u9A8C\u6536\u3002"
  };
  const checkpoint = async (phase, name) => {
    signal?.throwIfAborted();
    await faultInjector?.({ phase, staging: attempt.staging, name });
    signal?.throwIfAborted();
  };
  const files = [...content.files, { name: "manifest.json", content: Buffer.from(JSON.stringify(manifest, null, 2)) }];
  for (const file of files) {
    await checkpoint("before-write", file.name);
    await writeFile2(resolve2(attempt.staging, file.name), file.content, { flag: "wx", mode: 384, signal });
    await checkpoint("after-write", file.name);
  }
  await checkpoint("before-verify");
  const verified = await verifyContents(attempt.staging, signal);
  if (stableStringify(verified) !== stableStringify(manifest)) throw new Error("DELIVERY_MANIFEST_MISMATCH");
  await checkpoint("before-publish");
  await publishArtifactAttempt(attempt, { signal });
  return {
    directory: attempt.directory,
    manifestPath: resolve2(attempt.directory, "manifest.json"),
    pagePath: resolve2(attempt.directory, primaryPage),
    manifest
  };
}
async function verifyDelivery(directory, options = {}) {
  options.signal?.throwIfAborted();
  if (basename(resolve2(directory)) !== "published") throw new Error("DELIVERY_NOT_PUBLISHED");
  return verifyContents(directory, options.signal);
}
async function verifyContents(directory, signal) {
  signal?.throwIfAborted();
  const dir = await lstat(directory);
  if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error("DELIVERY_DIRECTORY_INVALID");
  const readRegular = async (name) => {
    signal?.throwIfAborted();
    const path = resolve2(directory, name);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error("DELIVERY_FILE_INVALID");
    return readFile3(path, { signal });
  };
  const manifest = JSON.parse((await readRegular("manifest.json")).toString("utf8"));
  if (!manifest || manifest.schemaVersion !== 2 || typeof manifest.deliveryId !== "string" || !/^[0-9a-f-]{36}$/.test(manifest.deliveryId) || typeof manifest.pageId !== "string" || typeof manifest.createdAt !== "string" || typeof manifest.note !== "string" || !/^[0-9a-f]{64}$/.test(manifest.specDigest) || !["pass", "fail"].includes(manifest.result) || !Array.isArray(manifest.files) || manifest.files.length !== 3) throw new Error("DELIVERY_MANIFEST_INVALID");
  validateArtifactName(manifest.primaryPage);
  if (!/\.html?$/i.test(manifest.primaryPage)) throw new Error("DELIVERY_PRIMARY_PAGE_INVALID");
  const names = /* @__PURE__ */ new Set();
  const bytes = /* @__PURE__ */ new Map();
  for (const file of manifest.files) {
    if (!file || typeof file !== "object") throw new Error("DELIVERY_MANIFEST_INVALID");
    validateArtifactName(file.name);
    if (names.has(file.name.toLowerCase()) || file.name.toLowerCase() === "manifest.json" || !Number.isSafeInteger(file.bytes) || file.bytes < 0 || !/^[0-9a-f]{64}$/.test(file.sha256)) {
      throw new Error("DELIVERY_MANIFEST_INVALID");
    }
    names.add(file.name.toLowerCase());
    const actual = await readRegular(file.name);
    if (actual.length !== file.bytes || sha256(actual) !== file.sha256) throw new Error("DELIVERY_DIGEST_MISMATCH");
    bytes.set(file.name, actual);
  }
  for (const name of ["snapshot.json", "acceptance.json", manifest.primaryPage]) {
    if (!bytes.has(name)) throw new Error("DELIVERY_MANIFEST_INCOMPLETE");
  }
  const actualNames = (await readdir(directory)).sort();
  const expectedNames = ["manifest.json", ...bytes.keys()].sort();
  if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) throw new Error("DELIVERY_UNEXPECTED_FILES");
  const snapshot = JSON.parse(bytes.get("snapshot.json").toString("utf8"));
  const acceptance = JSON.parse(bytes.get("acceptance.json").toString("utf8"));
  if (pageDigest(snapshot) !== manifest.specDigest || snapshot.layout.pageId !== manifest.pageId || acceptance.specDigest !== manifest.specDigest || acceptance.pageId !== manifest.pageId || acceptance.result !== manifest.result) throw new Error("DELIVERY_METADATA_MISMATCH");
  signal?.throwIfAborted();
  return manifest;
}

// src/rbqm-http.ts
import { createCipheriv } from "node:crypto";
var SLOTS = [
  { key: "dimension", label: "Dimension", type: "NotNumber", limitNum: 1, required: false },
  { key: "number", label: "Numerical value", type: "Number", limitNum: 10, required: true },
  { key: "otherInfo", label: "Prompt", type: "Any", limitNum: 777, required: false }
];
var PANELS = [
  { name: "Chart drawing", rules: [SLOTS[0], SLOTS[1]] },
  { name: "Additional information", rules: [SLOTS[2]] }
];
function encryptPassword(password, key, iv) {
  const keyBytes = Buffer.from(key, "utf8");
  const ivBytes = Buffer.from(iv, "utf8");
  const algorithm = keyBytes.length === 32 ? "aes-256-cfb" : keyBytes.length === 24 ? "aes-192-cfb" : "aes-128-cfb";
  const plain = Buffer.from(password, "utf8");
  const pad = 16 - plain.length % 16;
  const padded = Buffer.concat([plain, Buffer.alloc(pad, pad)]);
  const cipher = createCipheriv(algorithm, keyBytes, ivBytes);
  return Buffer.concat([cipher.update(padded), cipher.final()]).toString("base64");
}
function nonEmpty2(value, code) {
  if (typeof value !== "string" || !value.trim()) throw new Error(code);
  return value;
}
var RbqmClient = class {
  constructor(config, call_ = fetch) {
    this.config = config;
    this.call_ = call_;
  }
  config;
  call_;
  token = "";
  /** 已进入的研究环境。RBQM 的「当前研究」是服务端按账号保存的状态（CurrentUser.CurrStudyId），
   *  同账号的其他登录/切环境会改写它——上传因此可能落到别的研究。重登与上传前都必须重新申明。 */
  envId = null;
  headers(extra = {}) {
    return {
      "content-type": "application/json",
      "RBQM-language": "en",
      ...this.token ? { Authorization: "Bearer " + this.token } : {},
      ...extra
    };
  }
  async json(path, options = {}) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await this.call_(this.config.apiBase + path, {
        method: options.method ?? "GET",
        headers: this.headers(),
        body: options.body === void 0 ? void 0 : JSON.stringify(options.body)
      });
      const text2 = await response.text();
      let body;
      try {
        body = JSON.parse(text2);
      } catch {
        if (attempt === 2) throw new Error("RBQM_RESPONSE_INVALID");
        continue;
      }
      if (Number(body.syscode ?? 0) === 10001 || response.status === 401) {
        if (attempt === 2) throw new Error("RBQM_SESSION_KICKED");
        await this.relogin();
        continue;
      }
      return body;
    }
    throw new Error("RBQM_RESPONSE_INVALID");
  }
  async login() {
    const keyResponse = await this.call_(this.config.apiBase + "/user/loginAccessKey", {
      headers: { "RBQM-language": "en" }
    });
    const keyBody = await keyResponse.json();
    const bag = keyBody.data?.data;
    if (bag?.keyId === void 0) throw new Error("RBQM_LOGIN_KEY_UNAVAILABLE");
    const key = nonEmpty2(bag.key, "RBQM_LOGIN_KEY_INVALID");
    const iv = nonEmpty2(bag.iv, "RBQM_LOGIN_IV_INVALID");
    const response = await this.call_(this.config.apiBase + "/user/login", {
      method: "POST",
      headers: { "content-type": "application/json", "RBQM-language": "en", "RBQM-keyId": String(bag.keyId) },
      body: JSON.stringify({ userName: this.config.userName, password: encryptPassword(this.config.password, key, iv) })
    });
    const body = await response.json();
    const payload = body.data?.data;
    const token = payload?.accessToken;
    if (body.code !== 200 || typeof token !== "string" || !token) throw new Error("RBQM_LOGIN_FAILED");
    this.token = token;
  }
  async enterEnvironment(envId) {
    const body = await this.json("/study/saveStudyEnvironment?id=" + encodeURIComponent(envId), { method: "POST" });
    if (body.code !== 200) throw new Error("RBQM_ENV_FAILED");
    this.envId = envId;
  }
  /** 直接申明环境（不走 json()，避免重登→申明→重登的递归）。 */
  async assertEnvironment() {
    if (!this.envId) return;
    const response = await this.call_(this.config.apiBase + "/study/saveStudyEnvironment?id=" + encodeURIComponent(this.envId), {
      method: "POST",
      headers: this.headers()
    });
    const body = await response.json();
    if (Number(body.code ?? 0) !== 200) throw new Error("RBQM_ENV_FAILED");
  }
  /** 会话被挤占后重登：登录会把服务端「当前研究」重置，必须立刻重进目标环境，
   *  否则后续上传/保存会静默落到别的研究。 */
  async relogin() {
    await this.login();
    await this.assertEnvironment();
  }
  /** 导入队列最新一行的 id（列表按时间倒序）；上传前的基线，用于认出本次上传产生的行。 */
  async newestFileId() {
    const body = await this.json("/dynamicdata/getDynamicDataFileList?pageNo=1&pageSize=1");
    const rows = (body.data ?? {}).data ?? [];
    return Number(rows[0]?.id ?? 0);
  }
  /** 上传后核验导入队列：必须出现「本研究、本次上传」的新行，并等到处理终态。
   *  队列里没有新行 = 上传落到了别的研究（账号当前研究被他人改写）——显性报错，不静默。
   *  状态：1 待处理 / 2 上传失败 / 3 处理中 / 4 处理成功 / 5 处理失败。 */
  async waitImport(fileName, baselineId) {
    for (let attempt = 0; attempt < 30; attempt++) {
      const body = await this.json("/dynamicdata/getDynamicDataFileList?pageNo=1&pageSize=20");
      const rows = (body.data ?? {}).data ?? [];
      const row = rows.find((item) => Number(item.id ?? 0) > baselineId && String(item.fileName ?? "") === fileName + ".xlsx");
      if (row) {
        const status = Number(row.fileStatus ?? 0);
        if (status === 4) return;
        if (status === 2 || status === 5) {
          throw new Error("RBQM_IMPORT_FAILED:" + fileName + ":" + JSON.stringify(row.failureFileList ?? row.remark ?? status).slice(0, 200));
        }
      } else if (attempt >= 3) {
        throw new Error("RBQM_UPLOAD_WRONG_STUDY:" + fileName + ":env=" + String(this.envId));
      }
      await new Promise((resolve3) => setTimeout(resolve3, 2e3));
    }
    throw new Error("RBQM_IMPORT_TIMEOUT:" + fileName);
  }
  /** 上传建表；同账号会话可能被其它登录挤占（10001），重登一次重试。
   *  每次上传前重新申明环境：服务端「当前研究」是账号级共享状态。 */
  async uploadXlsx(name, data) {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.assertEnvironment();
      const baselineId = await this.newestFileId();
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(data)], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), name + ".xlsx");
      const response = await this.call_(this.config.uploadBase + "/api/file/uplaod?uploadType=1&id=0", {
        method: "POST",
        headers: { "X-Requested-With": "XMLHttpRequest", "RBQM.language": "en", Authorization: "Bearer " + this.token },
        body: form
      });
      const body = await response.json();
      const syscode = Number(body.syscode ?? NaN);
      if (syscode === 10001 || response.status === 401) {
        if (attempt === 1) throw new Error("RBQM_SESSION_KICKED");
        await this.relogin();
        continue;
      }
      if (syscode === 10013) {
        await this.waitImport(name, -1);
        return;
      }
      if (body.code !== 200 || syscode !== 0) throw new Error("RBQM_UPLOAD_FAILED:" + String(body.syscode ?? body.code));
      const message = String((body.data ?? {}).message ?? "");
      if (!/operation successful|操作成功/i.test(message)) throw new Error("RBQM_UPLOAD_REJECTED:" + message);
      await this.waitImport(name, baselineId);
      return;
    }
  }
  /** 列出动态数据树中的全部表名（探测/验收用，findTable 复用）。 */
  async listDatasetNames() {
    const tree = await this.json("/dynamicdata/getdynamicdatatree");
    const names = [];
    const walk = (node) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      const record = node;
      if (typeof record.name === "string") names.push(record.name);
      for (const value of Object.values(record)) if (value && typeof value === "object") walk(value);
    };
    walk(tree.data);
    return names;
  }
  async findTable(name) {
    for (let attempt = 0; attempt < 10; attempt++) {
      const tree = await this.json("/dynamicdata/getdynamicdatatree");
      let hit = null;
      const walk = (node) => {
        if (hit || !node || typeof node !== "object") return;
        if (Array.isArray(node)) {
          node.forEach(walk);
          return;
        }
        const record = node;
        if (record.name === name && record.id !== void 0) hit = { id: String(record.id), name };
        for (const value of Object.values(record)) if (value && typeof value === "object") walk(value);
      };
      walk(tree.data);
      if (hit) return hit;
      await new Promise((resolve3) => setTimeout(resolve3, 2e3));
    }
    return null;
  }
  /** 建表（同名已存在则复用），返回列 id 映射。 */
  async ensureDataset(name, xlsx, header) {
    let table = await this.findTable(name);
    if (!table) {
      await this.uploadXlsx(name, xlsx);
      table = await this.findTable(name);
    }
    if (!table) throw new Error("RBQM_TABLE_MISSING");
    const columnResponse = await this.json("/dynamicData/getDynamicDataColumn?dynamicDataTableId=" + table.id);
    const rows = columnResponse.data?.data ?? columnResponse.data ?? [];
    const columns = {};
    for (const item of Array.isArray(rows) ? rows : []) {
      const column = item;
      const columnName2 = String(column.lable ?? column.label ?? "");
      if (!header.includes(columnName2)) continue;
      columns[columnName2] = { id: String(column.id), name: columnName2, type: String(column.columnType ?? "") };
    }
    return { tableId: table.id, tableName: table.name, columns };
  }
  /** 注册或更新自定义类型；返回行 id 与对外 typeCode（≥100000 才走动态渲染）。
   *  槽位/面板是类型自己的声明（不是系统硬限制）：PP 类型必须声明 participant 槽位，
   *  配置端才把「参与者字段关联」当成必填项呈现，与后端 PatientMustConfigured 对齐。 */
  async saveType(name, baseType, option, scope = {}) {
    const participantSlot = { key: "patient", label: "Participant", type: "NotNumber", limitNum: 1, required: true };
    const slots = scope.scopeType === 2 ? [...SLOTS, participantSlot] : SLOTS;
    const panels = scope.scopeType === 2 ? [{ name: "Chart drawing", rules: [SLOTS[0], SLOTS[1]] }, { name: "Participant", rules: [participantSlot] }, { name: "Additional information", rules: [SLOTS[2]] }] : PANELS;
    const list = await this.json("/chartType/getChartTypeList", { method: "POST", body: { pageNo: 1, pageSize: 10, chartName: name } });
    const rows = list.data?.data ?? [];
    const existing = (Array.isArray(rows) ? rows : []).find((row2) => String(row2.chartName) === name);
    const saved = await this.json("/chartType/saveChartType", {
      method: "POST",
      body: {
        id: existing?.id ?? 0,
        chartName: name,
        baseType,
        description: "design replica",
        thumbnailUrl: "",
        defaultOption: JSON.stringify(option),
        state: 1,
        slots,
        panels,
        enableCordon: true
      }
    });
    if (saved.code !== 200) throw new Error("RBQM_TYPE_SAVE_FAILED");
    const after = await this.json("/chartType/getChartTypeList", { method: "POST", body: { pageNo: 1, pageSize: 10, chartName: name } });
    const afterRows = after.data?.data ?? [];
    const row = (Array.isArray(afterRows) ? afterRows : []).find((item) => String(item.chartName) === name);
    if (!row) throw new Error("RBQM_TYPE_MISSING");
    return { rowId: Number(row.id), typeCode: Number(row.typeCode) };
  }
  /** 槽位字段：dataset 列 → RBQM fieldList 项；列缺失显式报错（调用方保证列存在）。 */
  slotOf(dataset, columnName2, code) {
    const column = dataset.columns[columnName2];
    if (!column) throw new Error(code + ":" + columnName2);
    return {
      cordonList: [],
      isOutlier: false,
      id: column.id,
      name: column.name,
      type: /number/i.test(column.type) ? "Number" : "Text"
    };
  }
  /** 保存响应判据：后端三条静默失败通道都带 code=200——
   * ① SysCode=10014 校验失败/SQL异常（SaveChartConfigAsync 不落库即返回）；
   * ② message=NoDataTheChart（SysCode 仍 0，不落库）；
   * ③ 存储过程未返回 ok（message=OperationFailed）。
   * 只有「code=200 + syscode=0 + OperationSuccessful」才证明落库。 */
  assertConfigSaved(body, code) {
    const message = String((body.data ?? {}).message ?? "");
    if (Number(body.code ?? 0) !== 200) throw new Error(code + ":" + String(body.code) + ":" + message.slice(0, 200));
    const syscode = Number(body.syscode ?? 0);
    if (syscode !== 0) throw new Error(code + ":" + syscode + ":" + message);
    if (!/operation\s+successful|操作成功/i.test(message)) throw new Error(code.replace("FAILED", "NODATA") + ":" + message);
  }
  /** 按 scope 过滤查同名配置（列表端点 type 缺省=1：CSM；PP 配置必须带 type=2 才查得到）。 */
  async findConfig(name, scopeType) {
    const list = await this.json("/csm/getChartConfigList", { method: "POST", body: { pageNo: 1, pageSize: 50, chartName: name, type: scopeType } });
    const rows = list.data?.data ?? [];
    return (Array.isArray(rows) ? rows : []).find((row) => String(row.name) === name || String(row.chartName) === name) ?? null;
  }
  /** 槽位覆盖集：按当前数据集与 scope 重算 number/dimension/column/patient，其余桶保留原值。 */
  slotOverrides(dataset, scope) {
    const numberColumns = scope.numberColumns?.length ? scope.numberColumns : ["VALUE"];
    const dimensionName = scope.dimensionColumn ?? "CATEGORY";
    const dimension = dataset.columns[dimensionName];
    if (scope.dimensionColumn && !dimension) throw new Error("RBQM_DIMENSION_MISSING:" + dimensionName);
    return {
      number: numberColumns.map((name) => this.slotOf(dataset, name, "RBQM_COLUMNS_MISSING")),
      dimension: dimension ? [this.slotOf(dataset, dimensionName, "RBQM_COLUMNS_MISSING")] : [],
      column: scope.columnColumn ? [this.slotOf(dataset, scope.columnColumn, "RBQM_COLUMN_MISSING")] : [],
      patient: scope.patientColumn ? [this.slotOf(dataset, scope.patientColumn, "RBQM_PATIENT_COLUMN_MISSING")] : []
    };
  }
  /**
   * 幂等保存图表配置：同名配置已存在（按 scope 过滤）则取详情按 id 覆盖
   * （重复建档会被后端 10010 拒绝），否则新建；保存响应按 assertConfigSaved 验证，
   * 不落库的静默通道显性报错；新建后回查兜底。
   * 参与者字段关联：PP（type=2）保存硬性要求 patient 槽位非空（PatientMustConfigured）。
   */
  async saveConfig(name, typeCode, dataset, description = "design replica", scope = {}) {
    const scopeType = scope.scopeType ?? 1;
    const existing = await this.findConfig(name, scopeType);
    if (existing) {
      const detail = await this.json("/csm/getCsmChartDetail?id=" + encodeURIComponent(String(existing.id)));
      const payload = detail.data?.data ?? {};
      if (!payload.fieldList) throw new Error("RBQM_CONFIG_DETAIL_MISSING");
      const saved2 = await this.json("/csm/saveChartConfig", {
        method: "POST",
        body: {
          fieldList: { ...payload.fieldList, ...this.slotOverrides(dataset, scope) },
          calculationMethod: payload.calculationMethod ?? {},
          // 数据源必须跟着当前数据集走：沿用旧 fileObj 会让新字段指向旧表（后端报 Column does not exist）。
          fileObj: { id: dataset.tableId, parentId: null, name: dataset.tableName, type: 3, fileName: null, dataType: "1" },
          chartType: String(typeCode),
          chartInfo: { ...payload.chartInfo ?? {}, id: existing.id, name, description },
          style: payload.style ?? {},
          type: scopeType
        }
      });
      this.assertConfigSaved(saved2, "RBQM_CONFIG_UPDATE_FAILED");
      return Number(existing.id);
    }
    const saved = await this.json("/csm/saveChartConfig", {
      method: "POST",
      body: {
        chartInfo: { name, description },
        type: scopeType,
        chartType: String(typeCode),
        fileObj: { id: dataset.tableId, parentId: null, name: dataset.tableName, type: 3, fileName: null, dataType: "1" },
        fieldList: {
          otherInfo: [],
          colour: [],
          size: [],
          outlier: [],
          dimensionY: [],
          study: [],
          site: [],
          country: [],
          ...this.slotOverrides(dataset, scope)
        },
        calculationMethod: { number: {}, dimension: {}, otherInfo: {}, column: {}, colour: {}, size: {}, outlier: {}, dimensionY: {}, study: {}, site: {}, country: {}, patient: {} },
        style: {},
        demo: false,
        state: null,
        isDelete: "0",
        pageNo: 0,
        pageSize: 0
      }
    });
    this.assertConfigSaved(saved, "RBQM_CONFIG_FAILED");
    const config = await this.findConfig(name, scopeType);
    if (!config) throw new Error("RBQM_CONFIG_MISSING");
    return Number(config.id);
  }
  /** 保存布局：scopeType 1=CSM、2=参与者档案（pageType 固定 2）。 */
  async saveLayout(pageId, items, scopeType = 1) {
    const body = await this.json("/csm/saveChartLayoutInfo", {
      method: "POST",
      body: { type: scopeType, pageType: 2, layout: items.map((item) => ({ ...item, pageId })) }
    });
    if (body.code !== 200) throw new Error("RBQM_LAYOUT_FAILED");
  }
  /** 读取布局（验收读回用）：PP 页面读取路径即 type=2&pageType=1。 */
  async getLayout(type, pageType) {
    const body = await this.json(`/csm/getChartLayoutInfo?type=${type}&pageType=${pageType}`);
    if (body.code !== 200) throw new Error("RBQM_LAYOUT_READ_FAILED");
    return body.data;
  }
  /** 患者登记（PP 页参与者下拉的唯一数据源，读 PATIENT_PROFILE）。
   *  登记为空 ⇒ PP 页 chartIds=[] 零预览请求 ⇒「参与者图表加载失败」的根因；
   *  行形状 {value, label, site, country, age, sex}，label 必须与上传数据表的患者列值一致。 */
  async getPatientRegistry() {
    const body = await this.json("/patientProfile/getPatientProfile");
    const data = body.data;
    const rows = Array.isArray(data) ? data : data?.data;
    return rows ?? [];
  }
  /** 执行目标数据 SQL 并**落库**（患者登记的唯一写入通道）。
   *
   *  两个端点必须分清（后端 SqlScriptService）：
   *  - `executeDiagramsSql` 只做**预览**：物化临时表、执行 SQL、把结果集返回给前端，**不写任何真实表**；
   *  - `saveDiagramsData` 才落库：执行后取回临时表、按目标列序映射、数值列校验，
   *    再 BulkCopy 进 PATIENT_PROFILE 并删除该研究旧行（替换语义）。
   *  早前只用前者，SQL 返回 Operation Successful 与真实行，但表里一行都没多——这正是登记"写不进去"的根因。
   *
   *  源表契约：临时表名 = `#<SYSTEM_TABLE_NAME>`，而 SYSTEM_TABLE_NAME 由 GetValidString 生成，
   *  **会删掉下划线**（PT_PATIENTS → `#PTPATIENTS`）；临时表列名是 `DATA_1..DATA_n`（不是 xlsx 表头）。
   *  空串进 numeric 列会报 `Error converting nvarchar to numeric`，用 NULLIF 转 NULL。
   *  响应判据：仅 OperationSuccessful 算落库；后端失败时 syscode=10014 + message=ExecuteError+异常文本。 */
  async saveDiagramsData(diagramsKey, sql) {
    if (/DIAGRAMS_|DYNAMIC_DATA_STORAGE_TABLE/i.test(sql)) throw new Error("RBQM_DIAGRAMS_SQL_FORBIDDEN");
    const body = await this.json("/sqlScript/saveDiagramsData", {
      method: "POST",
      body: { diagramsKey, sql, tableIds: [], pageNo: 1, pageSize: 20 }
    });
    const message = String((body.data ?? {}).message ?? "");
    if (Number(body.code ?? 0) !== 200 || Number(body.syscode ?? 0) !== 0) {
      throw new Error("RBQM_DIAGRAMS_SAVE_FAILED:" + String(body.syscode ?? body.code) + ":" + message.slice(0, 200));
    }
    if (!/operation\s+successful/i.test(message)) throw new Error("RBQM_DIAGRAMS_SAVE_REJECTED:" + message.slice(0, 200));
    return body.data ?? {};
  }
  /** 执行目标数据 SQL 的**预览**（不落库）：物化临时表后执行并返回结果集。
   *  用途是核对 SQL 与源表契约是否正确；写登记请用 saveDiagramsData。 */
  async executeDiagramsSql(diagramsKey, sql) {
    if (/DIAGRAMS_|DYNAMIC_DATA_STORAGE_TABLE/i.test(sql)) throw new Error("RBQM_DIAGRAMS_SQL_FORBIDDEN");
    const body = await this.json("/sqlScript/executeDiagramsSql", {
      method: "POST",
      body: { diagramsKey, sql, tableIds: [], pageNo: 1, pageSize: 20 }
    });
    const message = String((body.data ?? {}).message ?? "");
    if (Number(body.code ?? 0) !== 200 || Number(body.syscode ?? 0) !== 0) {
      throw new Error("RBQM_DIAGRAMS_SQL_FAILED:" + String(body.syscode ?? body.code) + ":" + message.slice(0, 200));
    }
    if (!/operation\s+successful/i.test(message)) throw new Error("RBQM_DIAGRAMS_SQL_REJECTED:" + message.slice(0, 200));
    return body.data ?? {};
  }
};

// src/xlsx-write.ts
var CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index++) {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? 3988292384 ^ value >>> 1 : value >>> 1;
    table[index] = value >>> 0;
  }
  return table;
})();
function crc32(buffer) {
  let value = 4294967295;
  for (const byte of buffer) value = CRC_TABLE[(value ^ byte) & 255] ^ value >>> 8;
  return (value ^ 4294967295) >>> 0;
}
function zipStored(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const crc = crc32(file.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(67324752, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(2048, 6);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(file.data.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, file.data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(33639248, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(2048, 8);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(file.data.length, 20);
    entry.writeUInt32LE(file.data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += local.length + name.length + file.data.length;
  }
  const centralBuffer = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(101010256, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralBuffer, end]);
}
function escapeXml(value) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
function columnName(index) {
  let name = "";
  let value = index;
  while (value > 0) {
    const remainder = (value - 1) % 26;
    name = String.fromCharCode(65 + remainder) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}
function buildXlsx(rows, sheetName = "Sheet1") {
  const sheetRows = rows.map((row, rowIndex) => {
    const cells = row.map((cell, columnIndex) => {
      const ref = `${columnName(columnIndex + 1)}${rowIndex + 1}`;
      if (typeof cell === "number" && Number.isFinite(cell)) return `<c r="${ref}"><v>${cell}</v></c>`;
      return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(String(cell ?? ""))}</t></is></c>`;
    }).join("");
    return `<row r="${rowIndex + 1}">${cells}</row>`;
  }).join("");
  const files = [
    {
      name: "[Content_Types].xml",
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
        "utf8"
      )
    },
    {
      name: "_rels/.rels",
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
        "utf8"
      )
    },
    {
      name: "xl/workbook.xml",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
        "utf8"
      )
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
        "utf8"
      )
    },
    {
      name: "xl/worksheets/sheet1.xml",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`,
        "utf8"
      )
    }
  ];
  return zipStored(files);
}
export {
  CATALOG,
  Cdp,
  DEFAULT_PALETTE,
  RbqmClient,
  VizError,
  VizStore,
  acceptPage,
  aggregateCells,
  allocateArtifactAttempt,
  applyDesignLabels,
  applyDesignNotes,
  applyStyle,
  artifactRoot,
  buildItem,
  buildModel,
  buildOption,
  buildXlsx,
  catalogOf,
  columnOf,
  compareOptions,
  compileDesignCharts,
  createArtifactExecution,
  createArtifactSession,
  datasetColumnLabel,
  datasetFromGrid,
  datasetOf,
  deliveryContent,
  digestOf,
  encryptPassword,
  escapeHtml,
  estimateTextWidth,
  extractDesignCharts,
  extractDesignNotes,
  fail,
  importWorkbookSheet,
  itemRect,
  launchBrowser,
  normalizeAggregate,
  orderedItems,
  pageBundle,
  pageDigest,
  pairDesignCharts,
  planOne,
  planSpecs,
  presetOf,
  publishArtifactAttempt,
  rectsOverlap,
  renderHtml,
  requiredSlots,
  sealDelivery,
  sha256,
  stableStringify,
  usesSeries,
  validateArtifactName,
  validateBundle,
  validateDataset,
  validateLayout,
  validateSpec,
  verifyDelivery,
  writeArtifact
};
//# sourceMappingURL=index.js.map
