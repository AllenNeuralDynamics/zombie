import assert from 'node:assert/strict';
import test from 'node:test';
import { Window } from '../../web/node_modules/happy-dom/lib/index.js';
import { analyzeAccesses, dailyUniqueVisitors, visitorColor } from './analytics.mjs';

test('weekday averages show Sunday through Saturday in calendar order', async (t) => {
  const window = new Window({ url: 'http://127.0.0.1:8787' });
  const original = globalThis.document;
  globalThis.document = window.document;
  t.after(() => { globalThis.document = original; window.happyDOM.abort(); });
  const { renderWeeklyAverages } = await import('./charts.js');
  const container = window.document.createElement('div');
  renderWeeklyAverages(container, Array.from({ length: 7 }, (_, day) => ({ day, average: day, samples: 8 })));
  assert.deepEqual([...container.querySelectorAll('[aria-label="x-axis tick label"] text')].map((node) => node.textContent),
    ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']);
});

test('hover and keyboard focus link UUIDs across page charts and the daily unique-visitor histogram', async (t) => {
  const window = new Window({ url: 'http://127.0.0.1:8787' });
  const original = globalThis.document;
  globalThis.document = window.document;
  t.after(() => { globalThis.document = original; window.happyDOM.abort(); });
  const { renderCharts, renderDailyVisitors, linkVisitorHighlights, HIGHLIGHT, MUTED } = await import('./charts.js');
  const root = window.document.createElement('main');
  const container = window.document.createElement('div');
  root.append(container);
  const events = ['a', 'b'].flatMap((browser_id) => ['/search', '/view'].map((page) => ({
    browser_id, page, timestamp: '2026-11-30T08:10:00Z',
  })));
  renderCharts(container, analyzeAccesses(events, '2026-11-30T08:00:00Z', '2026-11-30T09:00:00Z'));
  let active;
  linkVisitorHighlights(root, (uuid) => { active = uuid; });
  assert.equal(root.querySelectorAll('.chart-card').length, 2);
  const dailyContainer = window.document.createElement('div');
  root.append(dailyContainer);
  renderDailyVisitors(dailyContainer, dailyUniqueVisitors(events, '2026-11-30T09:00:00Z'));
  const a = [...root.querySelectorAll('[data-visitor-mark][data-browser-id="a"]')];
  const b = [...root.querySelectorAll('[data-visitor-mark][data-browser-id="b"]')];
  assert.equal(a.length, 3);
  assert.equal(b.length, 3);
  a[0].dispatchEvent(new window.PointerEvent('pointerover', { bubbles: true }));
  assert.equal(active, 'a');
  assert.ok(a.every((mark) => mark.getAttribute('fill') === HIGHLIGHT));
  assert.ok(b.every((mark) => mark.getAttribute('fill') === MUTED));
  a[0].dispatchEvent(new window.PointerEvent('pointerout', { bubbles: true, relatedTarget: null }));
  assert.equal(active, null);
  assert.ok(a.every((mark) => mark.getAttribute('fill') === visitorColor('a')));
  assert.ok(b.every((mark) => mark.getAttribute('fill') === visitorColor('b')));
  b[1].dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
  assert.equal(active, 'b');
  assert.ok(b.every((mark) => mark.getAttribute('fill') === HIGHLIGHT));
  assert.ok(a.every((mark) => mark.getAttribute('fill') === MUTED));
});
