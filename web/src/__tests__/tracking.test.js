import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ROUTES, TRACKED_ROUTES } from '../../build/routes.js';

let trackEvent;
let createChangeTracker;
let trackingConfig;
let stored;

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  stored = new Map();
  vi.stubGlobal('window', { location: { pathname: '/search' } });
  vi.stubGlobal('localStorage', {
    getItem: vi.fn((key) => stored.get(key) ?? null),
    setItem: vi.fn((key, value) => stored.set(key, value)),
  });
  let serial = 0;
  vi.stubGlobal('crypto', {
    randomUUID: vi.fn(() => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`),
  });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
  ({ trackEvent, createChangeTracker, TRACKING_CONFIG: trackingConfig } = await import('../lib/tracking.js'));
  trackingConfig.enabled = true;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('browser tracking', () => {
  it('defaults to disabled and creates no identifier or requests when disabled', async () => {
    vi.resetModules();
    const tracking = await import('../lib/tracking.js');
    expect(tracking.TRACKING_CONFIG.enabled).toBe(false);
    tracking.trackEvent('Page opened');
    expect(fetch).not.toHaveBeenCalled();
    expect(localStorage.getItem).not.toHaveBeenCalled();
    expect(localStorage.setItem).not.toHaveBeenCalled();
    expect(crypto.randomUUID).not.toHaveBeenCalled();
  });

  it('tracks exactly search, view, and the seven platform pages, including HTML aliases', () => {
    expect(TRACKED_ROUTES).toEqual([
      '/search', '/view', '/smartspim', '/exaspim', '/fiber_photometry',
      '/vr_foraging', '/dynamic_foraging', '/dynamic_routing', '/slap2',
    ]);
    for (const page of TRACKED_ROUTES) {
      window.location.pathname = `${page}.html`;
      trackEvent('Page opened');
      expect(JSON.parse(fetch.mock.lastCall[1].body).page).toBe(page);
    }
    expect(fetch).toHaveBeenCalledTimes(9);
  });

  it('does not create an identifier or send events from any other route', () => {
    for (const { route } of ROUTES.filter(({ route }) => !TRACKED_ROUTES.includes(route))) {
      window.location.pathname = route;
      trackEvent('Page opened');
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(localStorage.getItem).not.toHaveBeenCalled();
    expect(crypto.randomUUID).not.toHaveBeenCalled();
  });

  it('reuses the UUID across page loads and generates another after site data is cleared', async () => {
    trackEvent('Page opened');
    const first = JSON.parse(fetch.mock.lastCall[1].body).browser_id;
    vi.resetModules();
    ({ trackEvent, TRACKING_CONFIG: trackingConfig } = await import('../lib/tracking.js'));
    trackingConfig.enabled = true;
    window.location.pathname = '/view';
    trackEvent('Page opened');
    expect(JSON.parse(fetch.mock.lastCall[1].body).browser_id).toBe(first);
    stored.clear();
    trackEvent('Page opened');
    expect(JSON.parse(fetch.mock.lastCall[1].body).browser_id).not.toBe(first);
    expect(fetch.mock.lastCall[1]).toMatchObject({ keepalive: true, credentials: 'omit' });
  });

  it('uses an in-memory UUID when storage is blocked and ignores transport failures', () => {
    localStorage.getItem.mockImplementation(() => { throw new Error('Blocked'); });
    fetch.mockRejectedValue(new Error('Offline'));
    expect(() => { trackEvent('Page opened'); trackEvent('Page opened'); }).not.toThrow();
    const events = fetch.mock.calls.map(([, options]) => JSON.parse(options.body));
    expect(events[0].browser_id).toBe(events[1].browser_id);
    expect(crypto.randomUUID).toHaveBeenCalledOnce();
  });

  it('reports disclosed automation as a boolean', () => {
    vi.stubGlobal('navigator', { webdriver: true });
    trackEvent('Page opened');
    expect(JSON.parse(fetch.mock.lastCall[1].body).webdriver).toBe(true);
    vi.stubGlobal('navigator', {});
    trackEvent('Page opened');
    expect(JSON.parse(fetch.mock.lastCall[1].body).webdriver).toBe(false);
  });

  it('debounces changes, suppresses repeats, and cancels a change reverted before emission', () => {
    const changed = createChangeTracker('Search filters changed', 'initial');
    changed('initial', {});
    changed('a', { result_count: 4 });
    changed('b', { result_count: 2 });
    vi.advanceTimersByTime(500);
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(fetch.mock.lastCall[1].body).result_count).toBe(2);
    changed('b', {});
    changed('c', {});
    changed('b', {});
    vi.advanceTimersByTime(500);
    expect(fetch).toHaveBeenCalledOnce();
  });
});
