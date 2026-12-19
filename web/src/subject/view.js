/**
 * subject-view.js — Subject viewer page (/subject?subject_id=X).
 *
 * Fetches all DocDB records for the given subject, renders:
 *   1. Subject info card (metadata: DOB, sex, genotype, etc.)
 *   2. SVG timeline of events (surgeries, acquisitions, birth, …)
 *   3. Detail panel that updates when the user clicks a timeline event.
 *
 * Public surface:
 *   createSubjectView(opts)  — DOM factory, returns HTMLElement.
 *   generateInfoHtml(subject) — Pure HTML-string builder (exported for testing).
 *   organizeSubjectData(records, subjectId) — Record organiser (exported for testing).
 */

import { buildAssetsTable } from '../lib/assets-table.js';
import { fetchSubjectAssets } from '../combined/cache.js';
import { queryDocDb } from '../lib/docdb.js';
import { fetchAllSubjectIds } from '../lib/metadata.js';
import { escHtml } from '../lib/utils.js';
import { buildTimelineEvents } from './parsers.js';
import { createSubjectTimeline } from './timeline.js';
import { disposeDetail, renderEventDetail, renderMultiEventDetail } from './details.js';
import { createMultiSessionSetting, readMultiSessionSetting } from './multi-session-setting.js';

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit testing)
// ---------------------------------------------------------------------------

/**
 * Build an HTML info card string from a subject object.
 *
 * @param {object} subject - The `subject` field of a DocDB record.
 * @returns {string} HTML string.
 */
export function generateInfoHtml(subject, projects = []) {
  if (!subject) return '<p class="detail-placeholder">No subject data.</p>';

  const id = escHtml(subject.subject_id ?? 'Unknown');
  const details = subject.subject_details ?? {};

  const dob = escHtml(details.date_of_birth ?? 'Unknown');
  const sex = escHtml(details.sex ?? 'Unknown');
  const genotype = escHtml(details.genotype ?? 'Unknown');
  const species = escHtml(details.species?.name ?? 'Unknown');
  const strain = escHtml(details.strain?.name ?? 'Unknown');
  const housing = details.housing ?? {};
  const cageId = escHtml(housing.cage_id ?? 'Unknown');
  const roomId = escHtml(housing.room_id ?? 'Unknown');

  return `
    <div class="subject-info-card">
      <h3>Subject ${id}</h3>
      <dl>
        <dt>Born</dt>       <dd>${dob}</dd>
        <dt>Sex</dt>        <dd>${sex}</dd>
        <dt>Species</dt>    <dd>${species}</dd>
        <dt>Strain</dt>     <dd>${strain}</dd>
        <dt>Genotype</dt>   <dd>${genotype}</dd>
        <dt>Housing</dt>    <dd>Cage ${cageId}, Room ${roomId}</dd>
        ${projects.length ? `<dt>Projects</dt><dd>${projects.map((p) => `<a href="/view?project=${encodeURIComponent(p)}">${escHtml(p)}</a>`).join(', ')}</dd>` : ''}
      </dl>
    </div>`;
}

/**
 * Organise a flat list of DocDB records into the subject-data bundle expected
 * by the parser / timeline functions.
 *
 * Each DocDB record may contribute:
 *   - subject data (if record.subject.subject_id matches)
 *   - procedures (subject_procedures, specimen_procedures)
 *   - acquisition events
 *
 * @param {Array<object>} records
 * @param {string} subjectId
 * @returns {{
 *   subject: object,
 *   procedures: { subject_procedures: object[], specimen_procedures: object[] },
 *   acquisitions: object[],
 *   assetSources: Map<string, string[]>,
 * }}
 */
export function organizeSubjectData(records, subjectId) {
  const bundle = {
    subject: {},
    procedures: { subject_procedures: [], specimen_procedures: [], coordinate_system: null },
    acquisitions: [],
    instruments: new Map(),   // instrument_id → instrument data
    assetSources: new Map(),  // asset name → its source_data parents
  };

  const subjectProcKeys = new Set();
  const specimenProcKeys = new Set();

  for (const rec of records) {
    // Subject details — prefer the record whose subject_id matches
    if (rec.subject?.subject_id === subjectId && !bundle.subject.subject_id) {
      bundle.subject = rec.subject;
    }

    // Procedures — deduplicate across records by type + dates
    if (rec.procedures) {
      if (!bundle.procedures.coordinate_system && rec.procedures.coordinate_system) {
        bundle.procedures.coordinate_system = rec.procedures.coordinate_system;
      }
      for (const proc of (rec.procedures.subject_procedures ?? [])) {
        const key = `${proc.object_type ?? ''}|${proc.start_date ?? ''}`;
        if (!subjectProcKeys.has(key)) {
          subjectProcKeys.add(key);
          bundle.procedures.subject_procedures.push(proc);
        }
      }
      for (const proc of (rec.procedures.specimen_procedures ?? [])) {
        const key = `${proc.procedure_type ?? proc.object_type ?? ''}|${proc.specimen_id ?? ''}|${proc.start_date ?? ''}|${proc.end_date ?? ''}`;
        if (!specimenProcKeys.has(key)) {
          specimenProcKeys.add(key);
          bundle.procedures.specimen_procedures.push(proc);
        }
      }
    }

    // Instrument — index by instrument_id
    if (rec.instrument?.instrument_id && !bundle.instruments.has(rec.instrument.instrument_id)) {
      bundle.instruments.set(rec.instrument.instrument_id, rec.instrument);
    }

    // Acquisitions — store asset name alongside acquisition data.
    //
    // Do not use data_level alone to identify timeline children.  The cache can
    // legitimately label canonical source assets as "derived" (for example,
    // the V1DD assets for subject 409828).  source_data is the authoritative
    // provenance link: only records that point at another asset are duplicate
    // children and should be omitted from the acquisition timeline.
    const sourceData = rec.data_description?.source_data;
    const parents = (Array.isArray(sourceData) ? sourceData : [sourceData]).filter(Boolean);
    const hasSourceData = parents.length > 0;
    if (rec.name) bundle.assetSources.set(rec.name, parents);
    if (
      rec.acquisition?.acquisition_start_time &&
      !hasSourceData
    ) {
      bundle.acquisitions.push({
        ...rec.acquisition,
        _assetName: rec.name ?? '',
        _modalities: rec.data_description?.modalities ?? [],
        // Seed project/location from the DocDB record so platform detection and
        // video loading work immediately on deep-link, before the async DuckDB
        // asset enrichment (below) has a chance to run. The enrichment later
        // refreshes these with the same values.
        _project_name: rec.data_description?.project_name ?? null,
        _location: rec.location ?? null,
      });
    }
  }

  return bundle;
}

// ---------------------------------------------------------------------------
// Main view factory
// ---------------------------------------------------------------------------

/**
 * Create the subject-viewer page element.
 *
 * @param {object} [opts]
 * @param {string} [opts.subjectId]    - Subject ID; falls back to ?subject_id= URL param.
 * @param {object} [opts.coordinator]  - Mosaic coordinator for querying asset_basics subject list.
 * @param {string} [opts.selectedUnitId] - Selected DR unit ID for playback deep links.
 * @param {(unitId:string|null)=>void} [opts.onUnitSelect] - URL-owner callback for DR unit changes.
 * @returns {HTMLElement}
 */
export function createSubjectView(opts = {}) {
  const {
    coordinator,
    embedded = false,
    onSubjectLoaded = null,
    onAcquisitionSelect = null,
    selectedUnitId = null,
    onUnitSelect = null,
    initialAcquisition = null,
    initialSurgery = null,
    initialSurgeryTab = null,
    onTimelineSelect = null,
    onSurgeryTabSelect = null,
  } = opts;
  const initialId =
    opts.subjectId ??
    new URLSearchParams(window.location.search).get('subject_id') ??
    '';

  const root = document.createElement('div');
  root.className = 'subject-view';

  // ── Header + selector ─────────────────────────────────────────────────────
  const headerEl = document.createElement('div');
  headerEl.className = 'view-header';
  if (!embedded) headerEl.innerHTML = '<h2>Subject Viewer</h2>';

  const selectorEl = document.createElement('div');
  selectorEl.className = 'subject-selector';
  selectorEl.innerHTML = `
    <label for="subject-id-input">Subject ID</label>
    <input id="subject-id-input" list="subject-id-list"
           placeholder="Type or select a subject ID…"
           autocomplete="off" spellcheck="false"
           aria-label="Subject ID" />
    <datalist id="subject-id-list"></datalist>`;
  headerEl.appendChild(selectorEl);
  root.appendChild(headerEl);

  // ── Content area (replaced on each selection) ─────────────────────────────
  const contentEl = document.createElement('div');
  contentEl.className = 'subject-content';
  root.appendChild(contentEl);

  // ── Populate datalist ─────────────────────────────────────────────────────
  const input = selectorEl.querySelector('input');
  const datalist = selectorEl.querySelector('datalist');

  if (coordinator) {
    fetchAllSubjectIds(coordinator, opts.indexed).then((ids) => {
      for (const id of ids) {
        const opt = document.createElement('option');
        opt.value = id;
        datalist.appendChild(opt);
      }
    });
  }

  // Pre-set the value synchronously for the initial render (before async load)
  if (initialId) input.value = initialId;

  // ── Sync input → URL → content ────────────────────────────────────────────
  const loadOptions = {
    onSubjectLoaded, onAcquisitionSelect, selectedUnitId, onUnitSelect,
    onTimelineSelect, onSurgeryTabSelect, root, indexed: opts.indexed,
  };
  let loadAbortController = null;

  function handleSubjectChange() {
    const newId = input.value.trim();
    root._pendingSurgery = null;
    root._pendingSurgeryTab = null;
    console.debug('[SubjectView] input changed → newId:', newId, 'prev aborted:', loadAbortController?.signal?.aborted);
    if (!embedded) {
      // The combined view owns the URL when embedded.
      const params = new URLSearchParams(window.location.search);
      if (newId) {
        params.set('subject_id', newId);
      } else {
        params.delete('subject_id');
      }
      try {
        const url = new URL(window.location.href);
        url.search = params.toString();
        history.pushState({}, '', url);
      } catch {
        // pushState can throw in restricted contexts (e.g. Firefox strict mode).
      }
    }
    if (loadAbortController) loadAbortController.abort();
    loadAbortController = new AbortController();
    _loadSubject(contentEl, newId, coordinator, loadAbortController.signal, loadOptions);
  }

  input.addEventListener('change', handleSubjectChange);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      input.blur();
    }
  });

  // ── Initial load ──────────────────────────────────────────────────────────
  loadAbortController = opts.controller ?? new AbortController();
  if (initialAcquisition) root._pendingAcquisition = initialAcquisition;
  if (!initialAcquisition && initialSurgery) {
    root._pendingSurgery = initialSurgery;
    root._pendingSurgeryTab = initialSurgeryTab;
  }
  _loadSubject(contentEl, initialId, coordinator, loadAbortController.signal, {
    ...loadOptions, initialRecords: opts.initialRecords,
  });

  // Imperative API for the combined view: load a subject programmatically,
  // optionally pre-selecting a specific acquisition on the timeline.
  root.loadSubject = (id, { acquisitionName = null } = {}) => {
    if (id && id === input.value.trim()) {
      // Same subject already loaded — just jump to the acquisition if given.
      if (acquisitionName) root._pendingAcquisition = acquisitionName;
      root._selectAcquisition?.(acquisitionName);
      return;
    }
    input.value = id ?? '';
    root._pendingAcquisition = acquisitionName;
    root._pendingSurgery = null;
    root._pendingSurgeryTab = null;
    if (loadAbortController) loadAbortController.abort();
    loadAbortController = new AbortController();
    _loadSubject(contentEl, id ?? '', coordinator, loadAbortController.signal, loadOptions);
  };

  return root;
}

async function _loadSubject(contentEl, subjectId, coordinator, signal, {
  onSubjectLoaded = null,
  onAcquisitionSelect = null,
  onTimelineSelect = null,
  onSurgeryTabSelect = null,
  selectedUnitId = null,
  onUnitSelect = null,
  root = null, indexed = false, initialRecords = null,
} = {}) {
  const currentSelectedUnitId = () => {
    if (!onUnitSelect) return selectedUnitId;
    const params = new URLSearchParams(window.location.search);
    return params.get('unit_id') ?? params.get('unit') ?? null;
  };
  console.debug('[SubjectView] _loadSubject start:', subjectId, 'aborted:', signal?.aborted);
  // Clear previous content and show loading indicator
  const _prevH = contentEl.offsetHeight;
  contentEl.innerHTML = '';
  if (_prevH > 0) contentEl.style.minHeight = `${_prevH}px`;
  try {
  if (!subjectId) {
    contentEl.innerHTML = `
      <div class="error-banner">
        No subject ID selected. Pick one from the dropdown or use <code>?subject_id=&lt;id&gt;</code> in the URL.
      </div>`;
    return;
  }

  const loadingEl = document.createElement('div');
  loadingEl.className = 'subject-loading';
  loadingEl.textContent = 'Loading subject data…';
  contentEl.appendChild(loadingEl);

  try {
    const assetsSection = document.createElement('div');
    assetsSection.className = 'subject-assets-section';
    assetsSection.innerHTML = '<h3>Assets</h3><p class="subject-loading">Loading assets…</p>';
    let hasProceduresFallback = false;
    const assetsPromise = coordinator && fetchSubjectAssets(coordinator, subjectId, indexed, signal)
      .then(result => {
        if (signal.aborted || hasProceduresFallback) return;
        const tableEl = buildAssetsTable(result.assets, result.sourceMap);
        assetsSection.innerHTML = '<h3>Assets</h3>';
        assetsSection.appendChild(tableEl);
        contentEl.appendChild(assetsSection);
        return { ...result, tableEl };
      })
      .catch(error => {
        if (signal.aborted || hasProceduresFallback) return;
        _renderAssetsError(assetsSection, error);
        contentEl.appendChild(assetsSection);
      });
    const records = await (initialRecords ?? queryDocDb({ 'subject.subject_id': subjectId }, { signal }));
    if (signal.aborted) return;
    console.debug('[SubjectView] queryDocDb returned', records.length, 'records for', subjectId, 'aborted:', signal?.aborted);

    let bundle;

    if (!records.length) {
      loadingEl.className = 'loading-message';
      loadingEl.textContent = 'No DocDB records found. Trying procedures service\u2026';
      let procData = null;
      let subjectData = null;
      try {
        [procData, subjectData] = await Promise.all([
          _fetchMetadataServiceFallback(`procedures/${encodeURIComponent(subjectId)}`, signal),
          _fetchMetadataServiceFallback(`subject/${encodeURIComponent(subjectId)}`, signal),
        ]);
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) {
          console.debug('[SubjectView] fallback aborted for', subjectId);
          return;
        }
        console.warn('[SubjectView] Procedures fallback failed:', err);
      }
      if (signal?.aborted) return;
      if (!procData || (!procData.subject_procedures?.length && !procData.specimen_procedures?.length)) {
        loadingEl.replaceWith(_errorEl(`No records found for subject ID "${subjectId}".`));
        return;
      }
      bundle = {
        subject: subjectData ?? { subject_id: subjectId },
        procedures: {
          subject_procedures: procData.subject_procedures ?? [],
          specimen_procedures: procData.specimen_procedures ?? [],
          coordinate_system: null,
        },
        acquisitions: [],
        instruments: new Map(),
        assetSources: new Map(),
      };
      hasProceduresFallback = true;
      assetsSection.innerHTML = '<h3>Assets</h3><p class="detail-placeholder">Asset data unavailable (procedures-only fallback).</p>';
    } else {
      bundle = organizeSubjectData(records, subjectId);
    }

    // Build timeline events
    const events = buildTimelineEvents(bundle);

    // Render
    const infoEl = document.createElement('div');
    infoEl.innerHTML = generateInfoHtml(bundle.subject);

    const timelineSection = document.createElement('div');
    timelineSection.className = 'subject-timeline-section';
    const timelineHeader = document.createElement('div');
    timelineHeader.className = 'subject-timeline-header';
    const timelineHeading = document.createElement('h3');
    timelineHeading.textContent = 'Timeline';
    timelineHeader.appendChild(timelineHeading);
    timelineSection.appendChild(timelineHeader);

    const detailSection = document.createElement('div');
    detailSection.className = 'subject-detail-section';
    const detailHeading = document.createElement('h3');
    detailHeading.textContent = 'Event Details';
    detailSection.appendChild(detailHeading);

    const detailContainer = document.createElement('div');
    detailContainer.className = 'subject-detail-container';
    detailSection.appendChild(detailContainer);

    // Render the initial placeholder
    renderEventDetail(null, detailContainer);

    let assetsTableEl = null;

    const timelineSvg = createSubjectTimeline(events, {
      assetSources: bundle.assetSources,
      onSelect: (ev, { programmatic = false, selection = null } = {}) => {
        if (signal?.aborted) return;
        const surgeryKey = timelineSvg.surgeryKey?.(ev) ?? null;
        onTimelineSelect?.(ev, { surgeryKey });
        const detailContext = {
          subjectId,
          proceduresCoordSys: bundle.procedures.coordinate_system,
          coordinator,
          instruments: bundle.instruments,
          selectedUnitId: currentSelectedUnitId(),
          onUnitSelect,
          signal,
          surgeryTab: root?._pendingSurgeryTab ?? null,
          onSurgeryTabSelect: label => onSurgeryTabSelect?.(label),
        };
        if (root) root._pendingSurgeryTab = null;
        // A shift/ctrl-click range replaces the per-session views with one
        // multi-session comparison; a plain click restores them.
        if (selection && selection.length > 1) {
          detailHeading.textContent = `Session Comparison (${selection.length})`;
          renderMultiEventDetail(selection, detailContainer, detailContext);
        } else {
          detailHeading.textContent = 'Event Details';
          disposeDetail(detailContainer);
          renderEventDetail(ev, detailContainer, detailContext);
        }
        if (ev?.type === 'Acquisition') {
          const targetName = ev.data?._assetName ?? '';
          if (targetName) {
            assetsTableEl?.goToAsset?.(targetName);
            onAcquisitionSelect?.(targetName, { programmatic });
          }
        }
      },
    });

    timelineHeader.appendChild(createMultiSessionSetting({
      onApply: (count) => timelineSvg.selectLastAcquisitions?.(count),
      onClear: () => timelineSvg.collapseSelection?.(),
    }));
    timelineSection.appendChild(timelineSvg);

    // Expose acquisition selection to the combined view and honour any
    // acquisition requested before this load completed (e.g. project dot click).
    let pendingHighlight = null;
    if (root) {
      root._selectAcquisition = (name) => timelineSvg.selectAcquisition?.(name);
      if (root._pendingAcquisition) {
        const target = root._pendingAcquisition;
        root._pendingAcquisition = null;
        pendingHighlight = target;
        // Defer until the bubble strip has laid out.
        requestAnimationFrame(() => {
          if (signal?.aborted) return;
          if (timelineSvg.selectAcquisition?.(target)) pendingHighlight = null;
        });
      }
    }

    // A surgery or acquisition deep link takes precedence over the multi-session default.
    const pendingSurgery = root?._pendingSurgery;
    if (pendingSurgery && !pendingHighlight) {
      root._pendingSurgery = null;
      requestAnimationFrame(() => {
        if (signal?.aborted) return;
        if (!timelineSvg.selectSurgery?.(pendingSurgery)) root._pendingSurgeryTab = null;
      });
    }
    const multiDefault = readMultiSessionSetting();
    if (multiDefault.enabled && !pendingHighlight && !pendingSurgery) {
      requestAnimationFrame(() => {
        if (signal?.aborted) return;
        timelineSvg.selectLastAcquisitions?.(multiDefault.count);
      });
    }

    // Replace loading message
    loadingEl.replaceWith(infoEl);
    contentEl.appendChild(timelineSection);
    contentEl.appendChild(detailSection);
    contentEl.appendChild(assetsSection);

    // Enrich the timeline once both requests have finished.
    if (!hasProceduresFallback && coordinator) {
      assetsPromise.then(result => {
        if (signal.aborted || !result) return;
        const { assets, sourceMap, tableEl } = result;
        const projects = [...new Set(assets.map(a => a.project_name).filter(Boolean))].sort();
        infoEl.innerHTML = generateInfoHtml(bundle.subject, projects);
        assetsTableEl = tableEl;
        if (pendingHighlight) assetsTableEl.goToAsset?.(pendingHighlight);
        // Report the most-recent asset's project to the combined view so it can
        // populate the project section when the subject was opened first.
        if (onSubjectLoaded) {
          const mostRecentProject = assets.find((a) => a.project_name)?.project_name ?? null;
          onSubjectLoaded({ subjectId, mostRecentProject });
        }
        // Enrich acquisition event data with S3 location and Code Ocean from DuckDB
        if (assets?.length) {
          const assetByName = new Map(assets.map((a) => [a.name, a]));
          for (const ev of events) {
            if (ev.type === 'Acquisition' && ev.data?._assetName) {
              const asset = assetByName.get(ev.data._assetName);
              if (asset) {
                ev.data._codeOcean = asset.code_ocean ?? null;
                ev.data._location = asset.location ?? null;
                ev.data._project_name = asset.project_name ?? null;
              }
            }
          }
        }
        // Retry after canonical enrichment so the selected acquisition has the
        // project/location fields needed by the shared playback dispatcher.
        if (pendingHighlight) {
          timelineSvg.setAssetSources?.(sourceMap);
          if (timelineSvg.selectAcquisition?.(pendingHighlight)) pendingHighlight = null;
        }
      }).catch((err) => {
        if (signal.aborted) return;
        console.error('[SubjectView] Asset fetch failed:', err);
        _renderAssetsError(assetsSection, err);
      });
    } else if (!hasProceduresFallback) {
      assetsSection.innerHTML = '<h3>Assets</h3><p class="detail-placeholder">No data connection available.</p>';
    }

  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      console.debug('[SubjectView] load aborted for', subjectId);
      return;
    }
    console.error('[SubjectView] Failed to load subject data:', err);
    loadingEl.replaceWith(_errorEl(`Failed to load data: ${err.message}`));
  }
  } finally {
    if (!signal.aborted) contentEl.style.minHeight = '';
  }
}

function _renderAssetsError(container, err) {
  container.replaceChildren();
  const heading = document.createElement('h3');
  heading.textContent = 'Assets';
  const message = document.createElement('p');
  message.className = 'error-banner';
  message.textContent = `Failed to load assets: ${err?.message ?? err}`;
  container.append(heading, message);
}

async function _fetchMetadataServiceFallback(path, signal) {
  const url = `https://aind-metadata-service/api/v2/${path}`;
  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => timeoutController.abort(), 180_000);
  if (signal) {
    signal.addEventListener('abort', () => timeoutController.abort(), { once: true });
  }
  try {
    const resp = await fetch(url, { signal: timeoutController.signal });
    clearTimeout(timeoutId);
    return await resp.json();
  } catch (err) {
    clearTimeout(timeoutId);
    throw err;
  }
}

function _errorEl(msg) {
  const el = document.createElement('div');
  el.className = 'error-banner';
  el.textContent = msg;
  return el;
}
