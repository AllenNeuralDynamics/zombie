export const RETURN_GAP_MS = 30 * 60 * 1000;
export const MAJOR_PAGES = ['/search', '/view'];

const COLORS = ['#5077cf', '#319d8c', '#ad78ba', '#d7953e', '#4d9abf', '#a65e83', '#6b9b4c', '#8d7cc3', '#b97c5b', '#459fba'];

export function visitorColor(uuid) {
  let value = 0;
  for (const character of uuid) value = (Math.imul(value, 31) + character.charCodeAt(0)) >>> 0;
  return COLORS[value % COLORS.length];
}

export function analyzeAccesses(events, windowStart, windowEnd) {
  const start = +new Date(windowStart);
  const end = +new Date(windowEnd);
  const accesses = events.map((event) => ({ ...event, time: +new Date(event.timestamp) }))
    .filter((event) => event.browser_id && Number.isFinite(event.time) && event.time >= start && event.time <= end)
    .sort((a, b) => a.time - b.time);
  const visitors = new Map();
  const byPage = new Map();
  let sessions = 0;
  const returns = [];
  for (const event of accesses) {
    byPage.set(event.page, (byPage.get(event.page) || 0) + 1);
    let visitor = visitors.get(event.browser_id);
    if (!visitor) {
      visitor = { id: event.browser_id, count: 0, sessions: 0, last: event.time, pages: new Map() };
      visitors.set(event.browser_id, visitor);
    }
    const gap = event.time - visitor.last;
    if (visitor.count === 0 || gap >= RETURN_GAP_MS) {
      visitor.sessions++;
      sessions++;
      if (visitor.count > 0) returns.push(gap);
    }
    visitor.last = event.time;
    visitor.count++;
    visitor.pages.set(event.page, (visitor.pages.get(event.page) || 0) + 1);
  }
  const hours = (end - start) / 3600000;
  const binMs = (hours <= 1 ? 5 : hours <= 6 ? 15 : hours <= 24 ? 60 : 360) * 60000;
  const buckets = new Map();
  for (const event of accesses.filter((event) => MAJOR_PAGES.includes(event.page))) {
    const bin = Math.floor(event.time / binMs) * binMs;
    const key = `${event.page}:${bin}`;
    if (!buckets.has(key)) buckets.set(key, { page: event.page, bin, visitors: new Map() });
    const counts = buckets.get(key).visitors;
    counts.set(event.browser_id, (counts.get(event.browser_id) || 0) + 1);
  }
  const bars = [];
  let maximum = 1;
  for (const bucket of [...buckets.values()].sort((a, b) => a.bin - b.bin)) {
    let y = 0;
    for (const [uuid, count] of [...bucket.visitors].sort(([a], [b]) => a.localeCompare(b))) {
      bars.push({ page: bucket.page, browser_id: uuid, start: new Date(bucket.bin),
        end: new Date(bucket.bin + binMs), count, y1: y, y2: y + count });
      y += count;
    }
    maximum = Math.max(maximum, y);
  }
  const returningVisitors = [...visitors.values()].filter((visitor) => visitor.sessions > 1).length;
  return { accesses, visitors, byPage, bars, maximum, start, end, binMs, sessions, returningVisitors,
    averageReturnMs: returns.length ? returns.reduce((sum, gap) => sum + gap, 0) / returns.length : null,
    accessesPerVisitor: visitors.size ? accesses.length / visitors.size : 0 };
}

export function formatDuration(milliseconds) {
  if (milliseconds === null) return '—';
  const minutes = Math.round(milliseconds / 60000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (hours < 24) return `${hours}h${remainder ? ` ${remainder}m` : ''}`;
  const days = Math.floor(hours / 24);
  return `${days}d${hours % 24 ? ` ${hours % 24}h` : ''}`;
}

export function dailyUniqueVisitors(events, windowEnd, weekStart = null) {
  const end = +new Date(windowEnd);
  const first = new Date(weekStart ?? end);
  first.setHours(0, 0, 0, 0);
  if (!weekStart) first.setDate(first.getDate() - 6);
  const days = Array.from({ length: 7 }, (_, index) => {
    const start = new Date(first);
    start.setDate(start.getDate() + index);
    const next = new Date(start);
    next.setDate(next.getDate() + 1);
    return { start, end: next, visitors: new Set(), count: 0 };
  });
  for (const event of events) {
    const time = +new Date(event.timestamp);
    if (!event.browser_id || !Number.isFinite(time) || time >= end) continue;
    const day = days.find((day) => time >= +day.start && time < +day.end);
    day?.visitors.add(event.browser_id);
  }
  const bars = [];
  for (const day of days) {
    day.count = day.visitors.size;
    [...day.visitors].sort().forEach((browser_id, index) => {
      bars.push({ browser_id, start: day.start, end: day.end, count: 1, y1: index, y2: index + 1 });
    });
  }
  return { days, bars, maximum: Math.max(1, ...days.map((day) => day.count)) };
}

export function weekBounds(offset = 0, now = new Date()) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - start.getDay() + offset * 7);
  const end = new Date(start);
  end.setDate(end.getDate() + 7);
  return { start, end };
}

export function weeklyAverages(events, selectedStart, now = new Date()) {
  const totals = Array.from({ length: 7 }, (_, day) => ({ day, total: 0, samples: 0 }));
  for (let index = 0; index < 8; index++) {
    const start = new Date(selectedStart);
    start.setDate(start.getDate() - (7 - index) * 7);
    const end = new Date(start);
    end.setDate(end.getDate() + 7);
    const daily = dailyUniqueVisitors(events, new Date(Math.min(+end, +now + 1)), start);
    if (!daily.days.some((day) => day.count > 0)) continue;
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    daily.days.forEach((day, weekday) => {
      if (+day.start > +today) return;
      totals[weekday].total += day.count;
      totals[weekday].samples++;
    });
  }
  return totals.map(({ day, total, samples }) => ({ day, samples, average: samples ? total / samples : null }));
}
