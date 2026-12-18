import { analyzeAccesses, dailyUniqueVisitors, formatDuration, weekBounds, weeklyAverages } from './analytics.mjs';
import { linkVisitorHighlights, renderCharts, renderDailyVisitors, renderWeeklyAverages } from './charts.js';

const { document, Intl, Date, URLSearchParams, fetch, AbortController, setTimeout, clearTimeout } = globalThis;
const byId = (id) => document.getElementById(id);
const form = byId('filters');
let weekOffset = 0;
let weekly;
const rows = byId('events');
const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
let requestNumber = 0;
let controller;
let analytics;
let daily;
const hover = linkVisitorHighlights(document.querySelector('main'), (uuid) => {
  const visitor = analytics?.visitors.get(uuid);
  const label = byId('visitor-focus');
  const days = daily?.days.filter((day) => day.visitors.has(uuid)).length || 0;
  label.classList.toggle('highlighted', Boolean(visitor || days));
  label.textContent = visitor
    ? `Visitor ${uuid} · ${visitor.count} ${visitor.count === 1 ? 'access' : 'accesses'} · /search ${visitor.pages.get('/search') || 0} · /view ${visitor.pages.get('/view') || 0}`
    : days ? `Visitor ${uuid} · ${days} active ${days === 1 ? 'day' : 'days'} in the last 7 days`
      : '';
});

function renderAnalytics(data) {
  hover.clear();
  analytics = analyzeAccesses(data.access_events, data.window_start, data.window_end);
  daily = dailyUniqueVisitors(data.access_events, data.window_end, data.window_start);
  weekly = weeklyAverages(data.weekly_access_events, data.window_start);
  byId('unique-visitors').textContent = analytics.visitors.size.toLocaleString();
  byId('page-accesses').textContent = analytics.accesses.length.toLocaleString();
  byId('returning-visitors').textContent = analytics.returningVisitors.toLocaleString();
  byId('return-time').textContent = formatDuration(analytics.averageReturnMs);
  byId('sessions').textContent = analytics.sessions.toLocaleString();
  byId('accesses-per-visitor').textContent = analytics.accessesPerVisitor.toFixed(1);
  byId('analytics-warning').hidden = !(data.analytics_truncated || data.weekly_truncated);
  byId('analytics-warning').textContent = `Page-open data exceeds the ${data.analytics_limit?.toLocaleString()}-event analysis limit. Some counts may be incomplete.`;
  renderCharts(byId('charts'), analytics);
  renderDailyVisitors(byId('daily-chart'), daily);
  renderWeeklyAverages(byId('weekly-chart'), weekly);
}

function cell(text, className) {
  const td = document.createElement('td');
  td.textContent = text ?? '—';
  if (className) td.className = className;
  return td;
}

function eventRow(event) {
  const tr = document.createElement('tr');
  tr.className = 'event-row';
  tr.dataset.browserId = event.browser_id;
  const timestamp = event.cloudwatch_timestamp || event.timestamp;
  const date = new Date(timestamp);
  const timeCell = cell('');
  const time = document.createElement('time');
  time.dateTime = timestamp;
  const validTime = !Number.isNaN(date.getTime());
  time.textContent = validTime ? timeFormat.format(date) : 'Unknown time';
  const day = document.createElement('span');
  day.className = 'secondary';
  day.textContent = validTime ? dateFormat.format(date) : '';
  timeCell.append(time, day);

  const pageCell = cell(event.page);
  if (/^\/[a-z_]+$/.test(event.page)) {
    const link = document.createElement('a');
    link.href = `https://data.allenneuraldynamics.org${event.page}`;
    link.textContent = event.page;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    pageCell.replaceChildren(link);
  }

  const activity = cell(event.message);
  if (event.bot_suspected) {
    const badge = document.createElement('span');
    badge.className = 'bot';
    badge.textContent = 'Suspected bot';
    activity.append(badge);
  }
  const browser = cell(event.browser_id?.slice(0, 8), 'browser-id');
  const context = [];
  if (event.project_name) context.push(event.project_name);
  if (event.subject_id) context.push(`Subject ${event.subject_id}`);
  if (event.asset_name) context.push(event.asset_name);
  if (event.filter_fields?.length) context.push(`Filters: ${event.filter_fields.join(', ')}`);
  if (event.query_builder) context.push('Query builder');
  if (event.result_count !== undefined) context.push(`${event.result_count} results`);

  const detailsRow = document.createElement('tr');
  detailsRow.className = 'details';
  detailsRow.hidden = true;
  const detailsCell = cell('');
  detailsCell.colSpan = 6;
  const pre = document.createElement('pre');
  pre.textContent = JSON.stringify(event, null, 2);
  detailsCell.append(pre);
  detailsRow.append(detailsCell);
  const detailsButton = document.createElement('button');
  detailsButton.className = 'detail-button';
  detailsButton.textContent = 'Details';
  detailsButton.setAttribute('aria-expanded', 'false');
  detailsButton.addEventListener('click', () => {
    detailsRow.hidden = !detailsRow.hidden;
    detailsButton.setAttribute('aria-expanded', String(!detailsRow.hidden));
    detailsButton.textContent = detailsRow.hidden ? 'Details' : 'Close';
  });
  const buttonCell = cell('');
  buttonCell.append(detailsButton);
  tr.append(timeCell, pageCell, activity, browser, cell(context.join(' · ') || '—', 'context'), buttonCell);
  return [tr, detailsRow];
}

async function readJson(url, signal) {
  const response = await fetch(url, { signal });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

async function refresh() {
  const currentRequest = ++requestNumber;
  controller?.abort();
  controller = new AbortController();
  const currentController = controller;
  const timeout = setTimeout(() => currentController.abort(), 60000);
  byId('refresh').disabled = true;
  byId('refresh').textContent = 'Reading…';
  byId('results').setAttribute('aria-busy', 'true');
  byId('status').textContent = 'Reading production logs…';
  byId('status').hidden = false;
  byId('error').hidden = true;
  const week = weekBounds(weekOffset);
  const saturday = new Date(week.end);
  saturday.setDate(saturday.getDate() - 1);
  byId('week-label').textContent = `${dateFormat.format(week.start)} – ${dateFormat.format(saturday)}, ${saturday.getFullYear()}`;
  byId('next-week').disabled = weekOffset === 0;
  const query = new URLSearchParams({ start: String(Math.floor(+week.start / 1000)), end: String(Math.floor(+week.end / 1000)), kind: byId('kind').value,
    bots: byId('bots').checked ? '1' : '0' });
  try {
    const data = await readJson(`/api/events?${query}`, currentController.signal);
    if (currentRequest !== requestNumber) return;
    renderAnalytics(data);
    rows.replaceChildren(...data.events.flatMap(eventRow));
    const browsers = new Set(data.events.map((event) => event.browser_id).filter(Boolean));
    const count = data.events.length;
    const label = byId('kind').value === 'accesses' ? (count === 1 ? 'access' : 'accesses') : (count === 1 ? 'event' : 'events');
    const total = data.matched > count ? ` of ${data.matched.toLocaleString()}` : '';
    byId('summary').textContent = `${count}${total} ${label} · ${browsers.size} ${browsers.size === 1 ? 'browser' : 'browsers'} shown`;
    byId('empty').hidden = count !== 0;
    byId('updated').textContent = `Updated ${timeFormat.format(new Date(data.fetched_at))}`;
    byId('status').hidden = true;
    byId('results').querySelector('h2').textContent = byId('kind').value === 'accesses' ? 'Recent accesses' : 'Recent events';
  } catch (error) {
    if (currentRequest !== requestNumber) return;
    byId('error').textContent = currentController.signal.aborted ? 'The query timed out. Try a shorter time window.' : error.message;
    byId('error').hidden = false;
    byId('status').textContent = rows.children.length ? 'Showing the previous results. Refresh to retry.' : 'Could not load production logs.';
  } finally {
    clearTimeout(timeout);
    if (currentRequest === requestNumber) {
      byId('refresh').disabled = false;
      byId('refresh').textContent = 'Refresh';
      byId('results').setAttribute('aria-busy', 'false');
    }
  }
}

if (globalThis.ResizeObserver) {
  let lastWidth;
  new globalThis.ResizeObserver(([entry]) => {
    const width = Math.floor(entry.contentRect.width);
    if (analytics && width !== lastWidth) {
      lastWidth = width;
      hover.clear();
      renderCharts(byId('charts'), analytics);
      renderDailyVisitors(byId('daily-chart'), daily);
      renderWeeklyAverages(byId('weekly-chart'), weekly);
    }
  }).observe(byId('charts'));
}

byId('previous-week').addEventListener('click', () => { weekOffset--; void refresh(); });
byId('next-week').addEventListener('click', () => { if (weekOffset < 0) { weekOffset++; void refresh(); } });
form.addEventListener('submit', (event) => { event.preventDefault(); void refresh(); });
form.addEventListener('change', () => { void refresh(); });
byId('timezone').textContent = `(${new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(new Date()).find((part) => part.type === 'timeZoneName')?.value || 'local'})`;

try {
  const config = await readJson('/api/config');
  byId('source').textContent = `CloudWatch · ${config.log_group} · ${config.region} · account ${config.account}`;
  void refresh();
} catch (error) {
  byId('source').textContent = 'Connection unavailable';
  byId('error').textContent = error.message;
  byId('error').hidden = false;
  byId('status').hidden = true;
  byId('results').setAttribute('aria-busy', 'false');
}
