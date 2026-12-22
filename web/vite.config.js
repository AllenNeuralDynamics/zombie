import { defineConfig } from 'vite';
import { resolve, basename } from 'path';
import react from '@vitejs/plugin-react';
import { PAGES, renderHeader, renderThemeInit } from './build/header-template.js';
import { selectRoutes, TRACKED_ROUTES } from './build/routes.js';

/**
 * Inject shared page-shell fragments — the app header and the pre-paint
 * theme initializer — into pages that contain the corresponding placeholder,
 * so this markup lives in one source file instead of being hand-copied into
 * every HTML page. Runs in both dev and build.
 */
function sharedHeaderPlugin(routes) {
  return {
    name: 'shared-header',
    transformIndexHtml(html, ctx) {
      let out = html;
      if (out.includes('<!--THEME_INIT-->')) {
        out = out.replace('<!--THEME_INIT-->', renderThemeInit());
      }
      if (out.includes('<!--APP_HEADER-->')) {
        // Try the relative path first (e.g. 'migrate/submit.html'), fall back
        // to basename to keep existing top-level pages working.
        const rel = ctx.path.replace(/^\/+/, '');
        const page = PAGES[rel] ?? PAGES[basename(ctx.path)];
        if (page) out = out.replace('<!--APP_HEADER-->', renderHeader(page, routes));
      }
      return out;
    },
  };
}

function telemetryPagesPlugin(routes) {
  return {
    name: 'telemetry-pages',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'telemetry-pages.json',
        source: JSON.stringify(TRACKED_ROUTES.filter((route) =>
          routes.some((page) => page.route === route),
        )),
      });
    },
  };
}

/**
 * Which release channel this invocation builds (see `build/routes.js`).
 *
 * The dev server always serves everything so experimental pages can be worked
 * on. `vite build` ships the stable set unless ZOMBIE_EXPERIMENTAL=1 asks for
 * the dev-channel bundle — the safe default, so forgetting the flag under-ships
 * rather than leaking an unfinished page into production.
 */
function includeExperimental(command) {
  return command === 'serve' || process.env.ZOMBIE_EXPERIMENTAL === '1';
}

export default defineConfig(({ command }) => {
  const routes = selectRoutes({ includeExperimental: includeExperimental(command) });

  return {
    // The React plugin is scoped to .jsx/.tsx only so it never runs Babel over the
    // Preact + htm (.js) code that makes up the rest of the app.
    plugins: [sharedHeaderPlugin(routes), telemetryPagesPlugin(routes), react({ include: /\.(jsx|tsx)$/ })],
    // Serve the `web/` directory as the project root during dev
    server: {
      port: 5173,
      open: true,
      proxy: {
        '/telemetry': {
          target: 'http://localhost:3001',
        },
        // Forward /metadata-service/* → docdb_proxy.py, which calls
        // https://aind-metadata-service/* (internal-only, self-signed cert).
        '/metadata-service': {
          target: 'http://localhost:3001',
        },
        // Forward /log-server/* → docdb_proxy.py, which connects to
        // the eng-logtools MySQL server.
        '/log-server': {
          target: 'http://localhost:3001',
        },
        // Forward /s3-list → docdb_proxy.py, which lists images under a public
        // S3 prefix for the /analysis-framework dashboard. (The DocDB query is
        // made directly from the browser; only S3 listing needs a proxy because
        // those buckets have no CORS policy.)
        '/s3-list': {
          target: 'http://localhost:3001',
        },
        '/qc-presign': {
          target: 'https://qc.allenneuraldynamics.org',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/qc-presign/, ''),
        },
        // Forward /metadata-viz/* to the aind-metadata-viz Tornado server on :8000.
        '/metadata-viz': {
          target: 'http://localhost:8000',
          rewrite: (path) => path.replace(/^\/metadata-viz/, ''),
        },
        // Dev proxy for metadata portal upgrade endpoint.
        // Remove this entry before deploying; nginx handles it in production.
        '/metadata-portal': {
          target: 'http://localhost:5006',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/metadata-portal/, ''),
        },
        // Janelia MouseLight API proxy (ExaSPIM morphology viewer). The browser
        // can't call ml-neuronbrowser.janelia.org directly — its /tracings
        // endpoint omits CORS headers — so we proxy /mouselight/* here (dev) and
        // in nginx (prod), stripping the prefix before forwarding.
        '/mouselight': {
          target: 'https://ml-neuronbrowser.janelia.org',
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/mouselight/, ''),
        },
      },
    },

    build: {
      outDir: '../dist',
      emptyOutDir: true,
      rollupOptions: {
        // Build targets are derived from the route manifest (build/routes.js)
        // instead of being hand-maintained here, so adding a page only means
        // adding one manifest entry.
        input: Object.fromEntries(
          routes.map((r) => [r.inputKey, resolve(__dirname, r.html)]),
        ),
      },
    },

    test: {
      // Vitest config lives here so we don't need a separate vitest.config.js
      // Pure-function tests (metadata, constants) don't require DOM APIs.
      environment: 'node',
      globals: true,
      // Node 22+ defines its own global localStorage (undefined without
      // --localstorage-file), which shadows happy-dom's implementation.
      poolOptions: {
        forks: {
          execArgv: Number(process.versions.node.split('.')[0]) >= 22
            ? ['--no-experimental-webstorage'] : [],
        },
      },
      coverage: {
        provider: 'v8',
        reporter: ['text', 'lcov'],
        include: ['src/**/*.js'],
      },
    },
  };
});
