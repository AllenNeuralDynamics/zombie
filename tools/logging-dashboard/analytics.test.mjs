import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeAccesses, dailyUniqueVisitors, formatDuration, visitorColor, weekBounds, weeklyAverages } from './analytics.mjs';

export const accesses = [
  ['a', '/search', '08:05'], ['a', '/search', '08:07'], ['a', '/view', '08:10'],
  ['b', '/search', '08:06'], ['b', '/view', '08:12'],
  ['a', '/search', '09:00'], ['a', '/view', '09:02'],
].map(([browser_id, page, time]) => ({ browser_id, page, timestamp: `2026-11-30T${time}:00Z` }));

test('summarizes UUIDs and sessions without treating ordinary page navigation as a return', () => {
  const model = analyzeAccesses([...accesses].reverse(), '2026-11-30T08:00:00Z', '2026-11-30T10:00:00Z');
  assert.equal(model.accesses.length, 7);
  assert.equal(model.visitors.size, 2);
  assert.equal(model.returningVisitors, 1);
  assert.equal(model.sessions, 3);
  assert.equal(model.accessesPerVisitor, 3.5);
  assert.equal(model.averageReturnMs, 50 * 60000);
  assert.equal(model.byPage.get('/search'), 4);
  assert.equal(model.byPage.get('/view'), 3);
});

test('navigates local Sunday weeks and averages daily unique visitors, including zero days', () => {
  const now = new Date(2026, 11, 9, 12);
  const current = weekBounds(0, now);
  const previous = weekBounds(-1, now);
  assert.equal(current.start.getDay(), 0);
  assert.equal(current.start.getDate(), 6);
  assert.equal(current.end.getDate(), 13);
  assert.equal(previous.start.getDate(), 29);
  const events = [0, 0, 1].map((day) => ({ browser_id: 'a', timestamp: new Date(2026, 11, 6 + day, 9).toISOString() }));
  const weeks = weeklyAverages(events, current.start, now);
  assert.equal(weeks.length, 7);
  assert.equal(weeks[0].samples, 1);
  assert.equal(weeks[0].average, 1);
  assert.equal(weeks[1].average, 1);
  assert.equal(weeks[4].samples, 0);
  assert.equal(weeks[4].average, null);
});

test('averages each weekday across observed weeks and includes zero-visitor days within coverage', () => {
  const now = new Date(2026, 11, 16, 12);
  const selected = weekBounds(0, now).start;
  const event = (id, day) => ({ browser_id: id, timestamp: new Date(2026, 11, day, 9).toISOString() });
  const averages = weeklyAverages([event('a', 6), event('a', 6), event('b', 6), event('c', 13)], selected, now);
  assert.equal(averages[0].samples, 2);
  assert.equal(averages[0].average, 1.5);
  assert.equal(averages[1].samples, 2);
  assert.equal(averages[1].average, 0);
  assert.equal(averages[4].samples, 1);
});

test('excludes weeks without logs and retains zero days in weeks with logs', () => {
  const now = new Date(2026, 11, 20, 12);
  const selected = weekBounds(0, now).start;
  const event = (id, day) => ({ browser_id: id, timestamp: new Date(2026, 11, day, 9).toISOString() });
  const averages = weeklyAverages([event('a', 6), event('b', 6), event('c', 20)], selected, now);
  assert.equal(averages[0].average, 1.5);
  assert.equal(averages[1].average, 0);
  assert.equal(weeklyAverages([], selected, now)[0].average, null);
});

test('stacks counts by UUID within shared time bins and ignores invalid or out-of-window records', () => {
  const model = analyzeAccesses([...accesses,
    { browser_id: 'c', page: '/search', timestamp: 'invalid' },
    { browser_id: 'c', page: '/search', timestamp: '2026-11-29T08:00:00Z' },
    { page: '/search', timestamp: '2026-11-30T08:00:00Z' },
  ], '2026-11-30T08:00:00Z', '2026-11-30T10:00:00Z');
  const first = model.bars.filter((bar) => bar.page === '/search' && +bar.start === +new Date('2026-11-30T08:00:00Z'));
  assert.deepEqual(first.map(({ browser_id, count, y1, y2 }) => [browser_id, count, y1, y2]), [
    ['a', 2, 0, 2], ['b', 1, 2, 3],
  ]);
  assert.equal(model.maximum, 3);
  assert.equal(model.bars.reduce((sum, bar) => sum + bar.count, 0), 7);
  assert.equal(model.visitors.has('c'), false);
  assert.equal(visitorColor('a'), visitorColor('a'));
});

test('shows no return-time estimate until a return is observed', () => {
  const model = analyzeAccesses(accesses.slice(0, 3), '2026-11-30T08:00:00Z', '2026-11-30T09:00:00Z');
  assert.equal(model.averageReturnMs, null);
  assert.equal(formatDuration(model.averageReturnMs), '—');
  assert.equal(formatDuration(50 * 60000), '50 min');
  assert.equal(formatDuration(90 * 60000), '1h 30m');
  assert.equal(formatDuration(27 * 3600000), '1d 3h');
});

test('counts UUIDs once per local calendar day and includes seven days with zero-filled gaps', () => {
  const event = (browser_id, day, hour = 9) => ({ browser_id,
    timestamp: new Date(2026, 10, day, hour).toISOString() });
  const end = new Date(2026, 11, 1, 14);
  const daily = dailyUniqueVisitors([
    event('a', 30), event('a', 30, 10), event('b', 30), event('a', 31),
    event('old', 24), event('future', 31, 15), { browser_id: 'invalid', timestamp: 'invalid' },
  ], end);
  assert.deepEqual(daily.days.map((day) => day.start.getDate()), [25, 26, 27, 28, 29, 30, 1]);
  assert.deepEqual(daily.days.map((day) => day.count), [0, 0, 0, 0, 0, 2, 1]);
  assert.equal(daily.bars.length, 3);
  assert.equal(daily.maximum, 2);
  assert.equal(daily.bars.filter((bar) => bar.browser_id === 'a').length, 2);
});
