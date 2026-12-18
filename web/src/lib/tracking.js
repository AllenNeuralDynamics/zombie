import { TRACKED_ROUTES } from '../../build/routes.js';

export const TRACKING_CONFIG = { enabled: false };

const STORAGE_KEY = 'zombie.browser_id.v1';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let fallbackId;

function browserId() {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (UUID_RE.test(stored)) return stored;
    const id = crypto.randomUUID();
    localStorage.setItem(STORAGE_KEY, id);
    return id;
  } catch {
    return fallbackId ??= crypto.randomUUID();
  }
}

export function trackEvent(message, fields = {}) {
  if (!TRACKING_CONFIG.enabled) return;
  try {
    const page = window.location.pathname.replace(/\.html$/, '').replace(/\/$/, '');
    if (!TRACKED_ROUTES.includes(page)) return;
    const body = JSON.stringify({
      ...fields, message, page, browser_id: browserId(),
      webdriver: globalThis.navigator?.webdriver === true,
    });
    void fetch('/telemetry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'omit',
      keepalive: true,
      body,
    }).catch(() => {});
  } catch { /* Tracking must not interrupt page interactions. */ }
}

export function createChangeTracker(message, initialKey, delay = 500) {
  let previousKey = initialKey;
  let timer;
  return (key, fields) => {
    clearTimeout(timer);
    if (key === previousKey) return;
    timer = setTimeout(() => {
      previousKey = key;
      trackEvent(message, fields);
    }, delay);
  };
}
