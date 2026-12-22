import * as Plot from '../../web/node_modules/@observablehq/plot/src/index.js';
import { MAJOR_PAGES, visitorColor } from './analytics.mjs';

const { document } = globalThis;
export const HIGHLIGHT = '#dc2626';
export const MUTED = '#d1d8e2';

function interactiveMarks(plot, bars, description) {
  plot.querySelectorAll('style').forEach((element) => element.remove());
  plot.querySelectorAll('rect').forEach((mark) => {
    const bar = bars[mark.__data__];
    if (!bar) return;
    mark.dataset.browserId = bar.browser_id;
    mark.dataset.visitorMark = '';
    mark.dataset.baseFill = visitorColor(bar.browser_id);
    mark.setAttribute('tabindex', '0');
    mark.setAttribute('aria-label', description(bar));
  });
  return plot;
}

export function renderCharts(container, model) {
  const cards = MAJOR_PAGES.map((page) => {
    const card = document.createElement('article');
    card.className = 'chart-card';
    const heading = document.createElement('div');
    heading.className = 'chart-heading';
    const label = document.createElement('h3');
    label.textContent = page;
    heading.append(label);
    const bars = model.bars.filter((bar) => bar.page === page);
    const columns = document.defaultView.innerWidth <= 950 ? 1 : 2;
    const width = Math.max(270, Math.floor((container.clientWidth || 1100) / columns) - 40);
    const plot = Plot.plot({
      document,
      width, height: 265, marginLeft: 45, marginBottom: 48, marginTop: 20, marginRight: 16,
      className: 'visitor-chart',
      style: { background: 'transparent', fontFamily: 'inherit', fontSize: '12px' },
      x: { type: 'time', domain: [new Date(model.start), new Date(model.end)], label: null, ticks: 4 },
      y: { label: 'Accesses', domain: [0, model.maximum], grid: true,
        ticks: Math.min(model.maximum, 4), tickFormat: (value) => Number.isInteger(value) ? String(value) : '' },
      color: { type: 'identity', legend: false },
      marks: [
        Plot.ruleY([0], { stroke: '#9cacc1' }),
        Plot.rectY(bars, { x1: 'start', x2: 'end', y1: 'y1', y2: 'y2',
          fill: (bar) => visitorColor(bar.browser_id), stroke: 'white', strokeWidth: 1,
          insetLeft: 1, insetRight: 1, clip: true,
          title: (bar) => `${bar.browser_id}\n${bar.count} ${bar.count === 1 ? 'access' : 'accesses'}\n${bar.start.toLocaleString()} – ${bar.end.toLocaleTimeString()}` }),
      ],
    });
    interactiveMarks(plot, bars,
      (bar) => `${bar.browser_id}, ${bar.count} ${page} ${bar.count === 1 ? 'access' : 'accesses'}`);
    card.append(heading, plot);
    if (!bars.length) {
      const empty = document.createElement('p');
      empty.className = 'chart-empty';
      empty.textContent = 'No page opens in this window';
      card.append(empty);
    }
    return card;
  });
  container.replaceChildren(...cards);
}

export function renderDailyVisitors(container, daily) {
  const format = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
  const plot = Plot.plot({
    document, className: 'visitor-chart',
    width: Math.max(270, (container.clientWidth || 1100) - 8), height: 250,
    marginLeft: 52, marginBottom: 42, marginTop: 25, marginRight: 18,
    style: { background: 'transparent', fontFamily: 'inherit', fontSize: '12px' },
    x: { type: 'time', domain: [daily.days[0].start, daily.days[6].end], label: null,
      ticks: daily.days.map((day) => new Date((+day.start + +day.end) / 2)),
      tickFormat: (date) => format.format(date) },
    y: { label: 'Unique visitors', domain: [0, daily.maximum], grid: true,
      ticks: Math.min(daily.maximum, 4), tickFormat: (value) => Number.isInteger(value) ? String(value) : '' },
    color: { type: 'identity', legend: false },
    marks: [
      Plot.ruleY([0], { stroke: '#9cacc1' }),
      Plot.rectY(daily.bars, { x1: 'start', x2: 'end', y1: 'y1', y2: 'y2',
        fill: (bar) => visitorColor(bar.browser_id), insetLeft: 3, insetRight: 3,
        stroke: 'white', strokeWidth: 1,
        title: (bar) => `${bar.browser_id}\n${format.format(bar.start)} · 1 unique visitor` }),
    ],
  });
  interactiveMarks(plot, daily.bars, (bar) => `${bar.browser_id}, ${format.format(bar.start)}, 1 unique visitor`);
  container.replaceChildren(plot);
}

export function renderWeeklyAverages(container, weeks) {
  const labels = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const plot = Plot.plot({
    document, className: 'visitor-chart', width: Math.max(270, (container.clientWidth || 1100) - 8),
    height: 250, marginLeft: 52, marginBottom: 42, marginTop: 25, marginRight: 18,
    style: { background: 'transparent', fontFamily: 'inherit', fontSize: '12px' },
    x: { type: 'band', domain: labels, label: null }, y: { label: 'Avg. daily visitors', grid: true, zero: true },
    marks: [Plot.ruleY([0]), Plot.barY(weeks.filter((week) => week.samples), { x: (week) => labels[week.day],
      y: 'average', fill: '#5077cf', title: (week) => `${labels[week.day]}: ${week.average.toFixed(1)} unique visitors` })],
  });
  plot.querySelectorAll('style').forEach((element) => element.remove());
  container.replaceChildren(plot);
}

export function linkVisitorHighlights(root, onChange) {
  let active = null;
  const highlight = (uuid) => {
    if (active === uuid) return;
    active = uuid;
    root.querySelectorAll('[data-visitor-mark]').forEach((mark) => {
      mark.setAttribute('fill', uuid ? (mark.dataset.browserId === uuid ? HIGHLIGHT : MUTED) : mark.dataset.baseFill);
    });
    root.querySelectorAll('.event-row[data-browser-id]').forEach((row) => {
      row.classList.toggle('visitor-active', Boolean(uuid && row.dataset.browserId === uuid));
      row.classList.toggle('visitor-muted', Boolean(uuid && row.dataset.browserId !== uuid));
    });
    onChange(uuid);
  };
  const idFrom = (element) => element?.closest?.('[data-browser-id]')?.dataset.browserId || null;
  root.addEventListener('pointerover', (event) => highlight(idFrom(event.target)));
  root.addEventListener('pointerout', (event) => highlight(idFrom(event.relatedTarget)));
  root.addEventListener('focusin', (event) => highlight(idFrom(event.target)));
  root.addEventListener('focusout', (event) => highlight(idFrom(event.relatedTarget)));
  return { clear: () => highlight(null) };
}
