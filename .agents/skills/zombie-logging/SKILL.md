---
name: zombie-logging
description: Implement or modify Zombie usage tracking, browser UUIDs, bot labels, and structured stdout logs for CloudWatch. Use when changing telemetry events, page scope, validation, or delivery.
---

# Zombie logging

Keep logging implementation and operator guidance in this skill and the relevant code. Leave the project README free of logging feature documentation unless the user specifically requests it. `/log-server` queries scientific instrument logs; portal usage tracking uses `/telemetry`.

## Trace the existing flow

Read the relevant implementation before changing it:

| Location | Responsibility |
| --- | --- |
| `web/build/routes.js` | `TRACKED_ROUTES`, derived from the route manifest |
| `web/src/lib/tracking.js` | Browser UUID, route guard, event delivery, debouncing and deduplication |
| `web/src/lib/bootstrap.js` | `Page opened` before data initialization |
| `web/src/assets/view.js` | `Search filters changed` after a distinct, settled filter change |
| `web/src/combined/view.js` | `View selection changed` for project, subject, or asset selection |
| `web/docdb_proxy.py` | Request validation, server-owned log fields, bot classification, JSON serialization |
| `web/vite.config.js`, `web/build/serve-docdb.js` | Development forwarding and approved-route configuration |
| `deploy/nginx.conf`, `deploy/supervisord.conf` | Production forwarding and container stdout delivery |

The approved pages are Search, View, and the nav-linked platform pages. Preserve the route guard before UUID creation or network requests; hidden pages and other dashboards emit no usage events. Do not broaden scope merely because a shared module is reused elsewhere.

Keep the route manifest authoritative. Development supplies `ZOMBIE_TELEMETRY_PAGES` through `npm run docdb` or `npm start`. Vite builds emit the selected channel's approved routes in `telemetry-pages.json`; the container reads it from `web/dist/`. Without either source, the proxy accepts no telemetry pages. Check both paths when modifying page scope or packaging.

## Implement or modify events

Reuse `trackEvent()` and `createChangeTracker()`. Send events asynchronously with failure isolation so tracking cannot interrupt the interface. Preserve deduplication across rerenders and debounce text filtering; sorting and pagination do not constitute filter changes.

When adding an event or field, update the client hook and Python event-specific validator together. Retain bounded payloads (currently 8 KiB), explicit allowed fields, type checks, and rejection of unsupported event/page combinations. Do not pass arbitrary client objects or client-provided log metadata through to stdout.

Every emitted record has server-generated ISO8601 UTC `timestamp`, string `level: "INFO"`, a meaningful `message`, `software_name: "zombie"`, canonical `page`, and `browser_id`. Serialize exactly one JSON object per line through the dedicated `zombie.telemetry` logger without text prefixes or propagation to the proxy's ordinary logger. Preserve suppression of duplicate telemetry access logs.

Follow the [AIND logging standards](https://github.com/AllenNeuralDynamics/log-schema) when adding common fields; inspect the standard before assuming a name or format. Its `event_type` describes process stages and should not be repurposed for page or click events.

Keep `browser_id` as a random UUID v4 persisted under `zombie.browser_id.v1`. Reuse it across visits, generate a new one after site data is cleared, and fall back to a page-lifetime ID if storage is unavailable. Do not add fingerprinting, IP-derived identifiers, hashing, or identity recovery without a new request.

Log search field names and result counts rather than raw query values. View events may include `project_name`, animal `subject_id`, and `asset_name`. Exclude credentials, full URLs, and raw user-agent strings. Bot detection is deliberately lightweight: derive `bot_suspected` and `bot_signals` from disclosed `webdriver` automation and recognized user-agent signatures. Keep suspected events available for filtering and accept unfamiliar browsers.

## Validate and inspect delivery

Add minimal regression coverage for changed behavior. Relevant tests are:

- `web/src/__tests__/tracking.test.js`: page exclusions, UUID persistence and reset, storage/network failure isolation, automation reporting, and deduplication.
- `web/src/__tests__/assets-tracking.test.js` and `combined-view.test.js`: event hooks in the actual views.
- `web/tests/test_telemetry.py`: validation, bot classification, and unprefixed JSON output. Run from the repository root with `python -m unittest discover -s web/tests` using the project environment.

Run relevant Vitest tests and JavaScript/Python lint checks. If routing, packaging, or allow-list generation changes, verify stable and dev builds and their emitted manifests.

For a local smoke test, start `cd web && npm start`, visit approved pages, change a filter, and select a subject or asset. Check `/telemetry` requests and proxy stdout; verify a hidden page sends no request and reloads retain the UUID. A local stdout check does not establish CloudWatch ingestion. When deployment is requested, verify the dev ECS task's logs before promoting the change to main; the task's log-driver configuration is external to this repository.

Use CloudWatch Logs Insights on the deployed task's log group:

```text
fields @timestamp, message, page, browser_id, subject_id, result_count, bot_signals
| filter software_name = "zombie"
| filter bot_suspected = 0
| sort @timestamp desc
| limit 50
```

CloudWatch discovers JSON boolean fields as numeric 0/1 for these logs; use `bot_suspected = 0` to include human traffic. Omit the bot filter when inspecting automation or synthetic smoke-test events.

## Local production dashboard

The standalone viewer is in `tools/logging-dashboard/`, outside the portal build and Docker image. Start it from the repository root with `switch prod`, then `python3 tools/logging-dashboard/access_logs.py`. It serves `http://127.0.0.1:8787/`, verifies production account `467914378000`, and reads `/ecs/AindDataPortalAppTD` in `us-west-2` through the inherited AWS profile. AWS credentials stay server-side.

The viewer uses bounded, newest-first Logs Insights queries with timeframe, activity, and bot filters. Its Log time column uses CloudWatch `@timestamp` in the browser’s local timezone; Details retains both `cloudwatch_timestamp` and the application `timestamp`. Refresh is manual. The latest-200 table is separate from the page-open analytics dataset (up to 10,000 events, with a visible truncation warning). Stats apply to the selected window; returning sessions require at least 30 minutes of inactivity, and average return time measures that inactive gap. Observable Plot renders separate stacked time-bin charts for `/search` and `/view`; UUID colors are consistent, legends are hidden, and hover or keyboard focus highlights matching UUIDs red across all plots while muting others. The local server bundles charts at startup with Node/esbuild from the existing `web/node_modules` dependencies. The default window is seven days, and plots appear above the recent-access table. The daily unique-visitor histogram always covers today and the previous six local calendar days, counts each UUID once per day, and participates in linked UUID highlighting even when the selected table window is shorter.

Run its tests with `python -m unittest discover -s tools/logging-dashboard` and `node --test tools/logging-dashboard/*.test.mjs`; the DOM test uses the existing `web/node_modules/happy-dom` dependency. Keep this viewer out of the route manifest and deployment configuration.
