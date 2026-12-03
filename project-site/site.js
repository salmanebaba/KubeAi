const experiments = {
  layout: {
    context: "Steady traffic · KubeAI policy fixed",
    pointLabel: "Offered load",
    axis: "Offered load (requests/s)",
    note: "Mean across repeats. 1 × 0.40 has six runs per rate. Each other layout has three.",
    series: [
      ["single40", "1 × 0.40 VRAM", "#176950", "circle"],
      ["single80", "1 × 0.80 VRAM", "#4654a4", "square"],
      ["shared40", "2 × 0.40 VRAM", "#a44b24", "diamond"],
    ],
  },
  routing: {
    context: "Steady traffic · Two vLLM Pods on one GPU",
    pointLabel: "Offered load",
    axis: "Offered load (requests/s)",
    note: "Three repeats per policy and rate. A policy passes a rate when every repeat meets both service targets.",
    series: [
      ["kubeai", "KubeAI", "#176950", "circle"],
      ["round_robin", "Round Robin", "#a44b24", "diamond"],
      ["capacity", "Capacity", "#4654a4", "square"],
    ],
  },
  burst: {
    context: "Saved trace · Nominal 30 → 120 → 30 requests/s",
    pointLabel: "Arrival phase",
    axis: "Phase of the burst trace",
    note: "Three replays per policy. Each phase contains 400 scheduled requests per replay.",
    series: [
      ["kubeai", "KubeAI", "#176950", "circle"],
      ["round_robin", "Round Robin", "#a44b24", "diamond"],
      ["capacity", "Capacity", "#4654a4", "square"],
    ],
  },
};

const byId = id => document.getElementById(id);
const canvas = byId("plot");
const context = canvas.getContext("2d");
const selector = byId("chart-point");
const tabs = [...document.querySelectorAll("[role=tab]")];
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const percent = value => `${value.toFixed(2)}%`;
const integer = new Intl.NumberFormat("en", {maximumFractionDigits: 0});
const selection = {layout: 1, routing: 1, burst: 1};
let data;
let current = "layout";
let frame;
let chartBounds;

function optionLabels() {
  return data[current].labels.map(label => current === "burst" ? label : `${label} req/s`);
}

function node(tag, value) {
  const element = document.createElement(tag);
  element.textContent = value;
  return element;
}

function seriesMark(color, shape) {
  const mark = node("span", "");
  mark.className = `series-mark ${shape}`;
  mark.style.setProperty("--series-color", color);
  mark.setAttribute("aria-hidden", "true");
  return mark;
}

function layoutFinding(series, index) {
  const shared = series.shared40[index];
  const use80 = series.single80[index].onTime >= series.single40[index].onTime;
  const single = use80 ? series.single80[index] : series.single40[index];
  const budget = use80 ? "0.80" : "0.40";
  const gap = single.onTime - shared.onTime;
  return [
    `${gap.toFixed(1)} pp`,
    "On-time lead for one replica",
    `At this load, 1 × ${budget} had an end-to-end P95 of ${integer.format(single.p95Ms)} ms. With 2 × 0.40, it was ${integer.format(shared.p95Ms)} ms.`,
  ];
}

function routingFinding(series, index) {
  const points = Object.values(series).map(values => values[index]);
  const passing = points.filter(point => point.passes === point.runs).length;
  const explanation = passing === points.length
    ? "Every policy met the service targets in all three repeats at this rate."
    : "At this load, every policy fell below 95% on-time completion in its three repeats.";
  return [`${passing} of 3`, "Policies meeting the target", explanation];
}

function burstFinding(series, index) {
  const points = Object.values(series).map(values => values[index].onTime);
  const average = points.reduce((total, value) => total + value, 0) / points.length;
  const findings = [
    ["On time before the burst", "At the initial load, each policy kept more than 99% of responses within both deadlines."],
    ["On time during the burst", "During the peak, all three policies missed the deadline on roughly one in four requests."],
    ["On time after the burst", "When the arrival rate dropped, more than 99% of requests were back within both deadlines for each policy."],
  ];
  return [`${average.toFixed(1)}%`, ...findings[index]];
}

function renderReadout() {
  const index = selection[current];
  const {series} = data[current];
  const explain = {layout: layoutFinding, routing: routingFinding, burst: burstFinding};
  const [number, title, copy] = explain[current](series, index);
  byId("readout-number").textContent = number;
  byId("readout-title").textContent = title;
  byId("readout-copy").textContent = copy;
  byId("readout-values").replaceChildren(...experiments[current].series.map(([key, name, color, shape]) => {
    const row = node("div", "");
    const label = node("dt", name);
    label.prepend(seriesMark(color, shape));
    row.append(label, node("dd", percent(series[key][index].onTime)));
    return row;
  }));
  const name = optionLabels()[index];
  canvas.setAttribute("aria-label", `On-time responses by ${experiments[current].pointLabel.toLowerCase()}. Selected: ${name}. Exact data in the measurement table.`);
}

function renderTable() {
  const {series} = experiments[current];
  const measurements = data[current];
  const table = byId("measurements");
  const caption = node("caption", current === "burst"
    ? "Mean on-time share at each phase."
    : "Mean on-time share and repeats meeting the service targets.");
  const head = table.createTHead();
  head.replaceChildren();
  const header = head.insertRow();
  for (const name of [experiments[current].pointLabel, ...series.map(item => item[1])]) {
    const cell = node("th", name);
    cell.scope = "col";
    header.append(cell);
  }
  const body = node("tbody", "");
  optionLabels().forEach((label, index) => {
    const row = body.insertRow();
    const pointHeader = node("th", label);
    pointHeader.scope = "row";
    row.append(pointHeader);
    for (const [key] of series) {
      const point = measurements.series[key][index];
      const text = current === "burst" ? percent(point.onTime) : `${percent(point.onTime)} · ${point.passes}/${point.runs}`;
      row.insertCell().textContent = text;
    }
  });
  table.replaceChildren(caption, head, body);
}

function chartMarker(shape, x, y, radius, color) {
  context.fillStyle = color;
  context.beginPath();
  if (shape === "diamond") {
    context.moveTo(x, y - radius);
    context.lineTo(x + radius, y);
    context.lineTo(x, y + radius);
    context.lineTo(x - radius, y);
    context.closePath();
  } else if (shape === "square") {
    context.rect(x - radius, y - radius, 2 * radius, 2 * radius);
  } else {
    context.arc(x, y, radius, 0, 2 * Math.PI);
  }
  context.fill();
}

function draw(progress = 1) {
  if (!data || !context || canvas.hidden) return;
  const {width, height} = canvas.getBoundingClientRect();
  const density = Math.min(devicePixelRatio || 1, 2);
  const pixels = [Math.round(width * density), Math.round(height * density)];
  if (canvas.width !== pixels[0] || canvas.height !== pixels[1]) {
    [canvas.width, canvas.height] = pixels;
  }
  context.setTransform(density, 0, 0, density, 0, 0);
  context.clearRect(0, 0, width, height);

  const {labels, series} = data[current];
  const left = 43;
  const right = width - (current === "burst" ? 32 : 22);
  const top = 17;
  const bottom = height - 46;
  const x = index => left + (right - left) * index / (labels.length - 1);
  const y = value => bottom - (value - 60) / 40 * (bottom - top);
  chartBounds = {left, right, top, bottom};

  const selectedX = x(selection[current]);
  context.fillStyle = "#ecf2e8";
  const bandLeft = Math.max(left, selectedX - 14);
  context.fillRect(bandLeft, top, Math.min(right, selectedX + 14) - bandLeft, bottom - top);
  context.font = "13px system-ui, sans-serif";
  context.textBaseline = "middle";
  context.textAlign = "right";
  context.fillStyle = "#53645c";
  context.lineWidth = 1;
  for (const tick of [60, 70, 80, 90, 100]) {
    const level = y(tick);
    context.strokeStyle = "#dce3da";
    context.beginPath();
    context.moveTo(left, level);
    context.lineTo(right, level);
    context.stroke();
    context.fillText(`${tick}%`, left - 7, level);
  }

  context.strokeStyle = "#6e7b71";
  context.setLineDash([4, 4]);
  context.beginPath();
  context.moveTo(left, y(95));
  context.lineTo(right, y(95));
  context.stroke();
  context.setLineDash([]);

  context.textAlign = "center";
  labels.forEach((label, index) => {
    const active = selection[current] === index;
    context.font = `${active ? "700 " : ""}13px system-ui, sans-serif`;
    context.fillStyle = active ? "#164a39" : "#53645c";
    context.fillText(label, x(index), bottom + 16);
  });
  context.font = "13px system-ui, sans-serif";
  context.fillStyle = "#53645c";
  context.fillText(experiments[current].axis, (left + right) / 2, height - 11);

  context.save();
  context.beginPath();
  context.rect(left - 7, top - 8, (right - left + 14) * progress, bottom - top + 16);
  context.clip();
  experiments[current].series.forEach(([key, , color, shape], order) => {
    context.strokeStyle = color;
    context.lineWidth = 2.3;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.setLineDash([[], [7, 4], [2, 4]][order]);
    context.beginPath();
    series[key].forEach((point, index) => {
      const coordinate = [x(index), y(point.onTime)];
      if (index === 0) context.moveTo(...coordinate);
      else context.lineTo(...coordinate);
    });
    context.stroke();
    series[key].forEach((point, index) => {
      const radius = index === selection[current] ? 5 : 3.6;
      chartMarker(shape, x(index), y(point.onTime), radius, color);
    });
  });
  context.restore();
}

function animateChart() {
  cancelAnimationFrame(frame);
  if (reducedMotion.matches) {
    draw();
    return;
  }
  const start = performance.now();
  function step(now) {
    const elapsed = Math.max(0, Math.min((now - start) / 500, 1));
    draw(1 - (1 - elapsed) ** 3);
    if (elapsed < 1) frame = requestAnimationFrame(step);
  }
  frame = requestAnimationFrame(step);
}

function selectPoint(index) {
  selection[current] = index;
  selector.value = String(index);
  renderReadout();
  cancelAnimationFrame(frame);
  draw();
}

function activate(key) {
  current = key;
  const experiment = experiments[key];
  for (const tab of tabs) {
    const active = tab.dataset.experiment === key;
    tab.setAttribute("aria-selected", active);
    tab.tabIndex = active ? 0 : -1;
  }
  byId("experiment-panel").setAttribute("aria-labelledby", `tab-${key}`);
  byId("plot-context").textContent = experiment.context;
  byId("plot-note").textContent = experiment.note;
  byId("point-label").textContent = experiment.pointLabel;
  selector.replaceChildren(...optionLabels().map((label, index) => {
    const option = node("option", label);
    option.value = String(index);
    return option;
  }));
  selector.value = String(selection[current]);
  byId("plot-legend").replaceChildren(...experiment.series.map(([, label, color, shape]) => {
    const item = node("li", label);
    item.prepend(seriesMark(color, shape));
    return item;
  }));
  renderReadout();
  renderTable();
  animateChart();
}

function bindControls() {
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => activate(tab.dataset.experiment));
    tab.addEventListener("keydown", event => {
      const destinations = {ArrowLeft: (index + tabs.length - 1) % tabs.length,
                            ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1};
      if (!Object.hasOwn(destinations, event.key)) return;
      event.preventDefault();
      const next = tabs[destinations[event.key]];
      activate(next.dataset.experiment);
      next.focus();
    });
  });
  selector.addEventListener("change", () => selectPoint(Number(selector.value)));
  canvas.addEventListener("click", event => {
    if (!chartBounds) return;
    const rect = canvas.getBoundingClientRect();
    const {left, right, top, bottom} = chartBounds;
    const y = event.clientY - rect.top;
    if (y < top || y > bottom + 26) return;
    const fraction = Math.max(0, Math.min((event.clientX - rect.left - left) / (right - left), 1));
    selectPoint(Math.round(fraction * (data[current].labels.length - 1)));
  });
  new ResizeObserver(() => draw()).observe(canvas);
  reducedMotion.addEventListener("change", animateChart);
}

try {
  const response = await fetch(new URL("measurements.json", import.meta.url));
  if (!response.ok) throw new Error(`Measurements returned HTTP ${response.status}`);
  data = await response.json();
  byId("plot-empty").hidden = true;
  canvas.hidden = false;
  selector.disabled = false;
  bindControls();
  activate("layout");
} catch (error) {
  byId("plot-empty").textContent = "The measurements could not be loaded.";
  console.error(error);
}
