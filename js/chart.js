// A single-series line chart over ride time, with a crosshair you can drag.
window.RD = window.RD || {};

RD.createChart = function (host, options) {
  const SVG = 'http://www.w3.org/2000/svg';
  const MARGIN = { left: 40, right: 10, top: 8, bottom: 18 };
  let data = null; // { points: [{t, y, seg}], t0, t1 }
  let scale = null;
  let cursorT = null;

  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', 'plot-svg');
  svg.setAttribute('aria-hidden', 'true'); // the splits table carries the same numbers
  const tip = document.createElement('div');
  tip.className = 'plot-tip digits';
  tip.hidden = true;
  host.append(svg, tip);

  function el(name, attrs, parent, text) {
    const node = document.createElementNS(SVG, name);
    for (const key in attrs) node.setAttribute(key, attrs[key]);
    if (text != null) node.textContent = text;
    (parent || svg).appendChild(node);
    return node;
  }

  function niceStep(span, count) {
    const raw = span / count || 1;
    const power = 10 ** Math.floor(Math.log10(raw));
    return [1, 2, 2.5, 5, 10].map((m) => m * power).find((s) => s >= raw);
  }

  function timeTicks(span, width) {
    const minute = 60000;
    const choices = [1, 2, 5, 10, 15, 20, 30, 60, 120, 240, 480, 1440];
    const most = Math.max(2, Math.floor(width / 70));
    const step = (choices.find((m) => span / (m * minute) <= most) || 2880) * minute;
    const ticks = [];
    for (let t = 0; t <= span; t += step) ticks.push(t);
    return ticks;
  }

  const tickLabel = (ms) => {
    const m = Math.round(ms / 60000);
    return m < 60 ? m + 'm' : Math.floor(m / 60) + 'h' + (m % 60 ? String(m % 60).padStart(2, '0') : '');
  };

  // Keeps the highest and lowest value in each pixel column, so peaks survive.
  function thin(run, x) {
    const kept = [];
    let column = null;
    let low = null;
    let high = null;
    const flush = () => {
      if (!low) return;
      if (low === high) kept.push(low);
      else kept.push(...(low.t < high.t ? [low, high] : [high, low]));
    };
    for (const p of run) {
      const c = Math.floor(x(p.t));
      if (c !== column) { flush(); column = c; low = high = p; continue; }
      if (p.y < low.y) low = p;
      if (p.y > high.y) high = p;
    }
    flush();
    return kept;
  }

  function render() {
    svg.replaceChildren();
    scale = null;
    const width = host.clientWidth;
    const height = host.clientHeight;
    if (!data || data.points.length < 2 || width < 80 || height < 40) return;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);

    const plotW = width - MARGIN.left - MARGIN.right;
    const plotH = height - MARGIN.top - MARGIN.bottom;
    let min = Infinity;
    let max = -Infinity;
    for (const p of data.points) { if (p.y < min) min = p.y; if (p.y > max) max = p.y; }
    if (options.fromZero) min = 0;
    if (max - min < 1) max = min + 1;
    const step = niceStep(max - min, Math.max(2, Math.floor(plotH / 34)));
    const low = Math.floor(min / step) * step;
    const high = Math.ceil(max / step) * step;
    const span = Math.max(1, data.t1 - data.t0);
    const x = (t) => MARGIN.left + (t - data.t0) / span * plotW;
    const y = (v) => MARGIN.top + (1 - (v - low) / (high - low)) * plotH;

    for (let v = low; v <= high + step / 2; v += step) {
      el('line', { x1: MARGIN.left, x2: width - MARGIN.right, y1: y(v), y2: y(v), class: v === low ? 'axis' : 'grid' });
      el('text', { x: MARGIN.left - 6, y: y(v) + 3.5, class: 'tick-label', 'text-anchor': 'end' }, null, Math.round(v).toLocaleString());
    }
    for (const offset of timeTicks(span, plotW)) {
      el('text', { x: x(data.t0 + offset), y: height - 5, class: 'tick-label', 'text-anchor': offset ? 'middle' : 'start' }, null, tickLabel(offset));
    }

    const runs = [];
    let run = null;
    let seg = null;
    for (const p of data.points) {
      if (p.seg !== seg) { run = []; runs.push(run); seg = p.seg; }
      run.push(p);
    }
    for (const r of runs) {
      const pts = thin(r, x);
      const line = pts.map((p, i) => (i ? 'L' : 'M') + x(p.t).toFixed(1) + ' ' + y(p.y).toFixed(1)).join(' ');
      if (options.fromZero && pts.length > 1) {
        el('path', { d: `${line} L ${x(pts[pts.length - 1].t).toFixed(1)} ${y(low)} L ${x(pts[0].t).toFixed(1)} ${y(low)} Z`, class: 'area', style: `fill: var(${options.colorVar})` });
      }
      el('path', { d: line, class: 'line', style: `stroke: var(${options.colorVar})` });
    }

    const cursor = el('g', { class: 'cursor', visibility: 'hidden' });
    const rule = el('line', { y1: MARGIN.top, y2: MARGIN.top + plotH, class: 'rule' }, cursor);
    const dot = el('circle', { r: 4.5, class: 'dot', style: `fill: var(${options.colorVar})` }, cursor);
    scale = { x, y, width, plotW, span, cursor, rule, dot };
    placeCursor();
  }

  let cursorValue = null;
  function placeCursor() {
    if (!scale || cursorT == null) return;
    const px = scale.x(cursorT);
    scale.cursor.setAttribute('visibility', 'visible');
    scale.rule.setAttribute('x1', px);
    scale.rule.setAttribute('x2', px);
    scale.dot.setAttribute('visibility', cursorValue == null ? 'hidden' : 'visible');
    if (cursorValue != null) {
      scale.dot.setAttribute('cx', px);
      scale.dot.setAttribute('cy', scale.y(cursorValue));
    }
    if (!tip.hidden) {
      tip.textContent = cursorValue == null ? '–' : options.format(cursorValue, cursorT - data.t0);
      const w = tip.offsetWidth;
      tip.style.left = Math.min(scale.width - w - 2, Math.max(2, px + 8 + w > scale.width ? px - w - 8 : px + 8)) + 'px';
    }
  }

  function scrub(event) {
    if (!scale) return;
    const px = event.clientX - svg.getBoundingClientRect().left;
    const portion = Math.min(1, Math.max(0, (px - MARGIN.left) / scale.plotW));
    tip.hidden = false;
    options.onScrub(data.t0 + portion * scale.span);
  }

  let dragging = false;
  svg.addEventListener('pointerdown', (e) => { dragging = true; svg.setPointerCapture(e.pointerId); scrub(e); });
  svg.addEventListener('pointermove', (e) => { if (dragging || e.pointerType === 'mouse') scrub(e); });
  const release = () => { dragging = false; };
  svg.addEventListener('pointerup', release);
  svg.addEventListener('pointercancel', () => { dragging = false; tip.hidden = true; });
  svg.addEventListener('pointerleave', () => { if (!dragging) tip.hidden = true; });

  new ResizeObserver(() => render()).observe(host);

  return {
    setData(next) { data = next; cursorT = null; cursorValue = null; tip.hidden = true; render(); },
    setCursor(t, value) { cursorT = t; cursorValue = value; placeCursor(); }
  };
};
