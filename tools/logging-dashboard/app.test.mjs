import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Window } from '../../web/node_modules/happy-dom/lib/index.js';

test('renders accesses safely, expands details, filters, and recovers from read failures', async (t) => {
  const window = new Window({ url: 'http://127.0.0.1:8787' });
  window.document.write(await readFile(new URL('./index.html', import.meta.url), 'utf8'));
  const original = { document: globalThis.document, fetch: globalThis.fetch };
  globalThis.document = window.document;
  t.after(() => {
    globalThis.document = original.document;
    globalThis.fetch = original.fetch;
    window.happyDOM.abort();
  });
  let mode = 'success';
  const requests = [];
  const event = {
    timestamp: '2026-11-30T18:00:00Z', message: 'Page opened', page: '/search',
    cloudwatch_timestamp: '2026-11-30T18:00:00.123000+00:00',
    browser_id: '40d779ae-6543-40d4-83b3-6e0452a4d302',
    project_name: '<img src=x onerror="alert(1)">', bot_suspected: false,
  };
  globalThis.fetch = async (url) => {
    requests.push(url);
    const data = url === '/api/config' ? { log_group: '/ecs/test', region: 'us-west-2', account: 'test' }
      : mode === 'failure' ? { error: 'AWS session expired' }
        : { events: mode === 'empty' ? [] : [event], matched: mode === 'empty' ? 0 : 1,
          access_events: mode === 'empty' ? [] : [event],
          weekly_access_events: mode === 'empty' ? [] : [event],
          window_start: '2026-11-30T00:00:00Z', window_end: '2026-12-01T00:00:00Z',
          analytics_truncated: false, analytics_limit: 10000,
          fetched_at: '2026-11-30T18:01:00Z', limit: 200 };
    return { ok: url === '/api/config' || mode !== 'failure', json: async () => data };
  };
  await import(new URL('./app.js', import.meta.url));
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await settle();
  const doc = window.document;
  assert.equal(doc.querySelectorAll('.event-row').length, 1);
  assert.equal(doc.querySelector('time').dateTime, event.cloudwatch_timestamp);
  assert.equal(doc.querySelector('#summary').textContent, '1 access · 1 browser shown');
  assert.equal(doc.querySelector('#unique-visitors').textContent, '1');
  assert.equal(doc.querySelector('#next-week').disabled, true);
  assert.ok(requests.at(-1).includes('start=') && requests.at(-1).includes('end='));
  assert.equal(doc.querySelector('#page-accesses').textContent, '1');
  assert.equal(doc.querySelector('#return-time').textContent, '—');
  assert.equal(doc.querySelectorAll('.chart-card').length, 4);
  assert.equal(doc.querySelector('.context').textContent, event.project_name);
  assert.equal(doc.querySelector('.context img'), null);
  assert.equal(doc.querySelector('.details').hidden, true);
  doc.querySelector('.detail-button').click();
  assert.equal(doc.querySelector('.details').hidden, false);
  assert.ok(doc.querySelector('pre').textContent.includes(event.browser_id));
  const firstRequest = new URL(requests.at(-1), 'http://localhost').searchParams;
  doc.querySelector('#previous-week').click();
  await settle();
  const previousRequest = new URL(requests.at(-1), 'http://localhost').searchParams;
  assert.ok(Number(previousRequest.get('start')) < Number(firstRequest.get('start')));
  assert.equal(doc.querySelector('#next-week').disabled, false);

  doc.querySelector('#kind').value = 'all';
  doc.querySelector('#bots').checked = true;
  doc.querySelector('#bots').dispatchEvent(new window.Event('change', { bubbles: true }));
  await settle();
  assert.ok(requests.at(-1).includes('kind=all&bots=1'));
  assert.equal(doc.querySelector('#summary').textContent, '1 event · 1 browser shown');

  mode = 'failure';
  doc.querySelector('#filters').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(doc.querySelector('#error').hidden, false);
  assert.equal(doc.querySelector('#error').textContent, 'AWS session expired');
  assert.equal(doc.querySelectorAll('.event-row').length, 1);
  assert.equal(doc.querySelector('#refresh').disabled, false);

  mode = 'empty';
  doc.querySelector('#filters').dispatchEvent(new window.Event('submit', { cancelable: true }));
  await settle();
  assert.equal(doc.querySelector('#error').hidden, true);
  assert.equal(doc.querySelector('#empty').hidden, false);
  assert.equal(doc.querySelectorAll('.event-row').length, 0);
});
