import { normalizeReference, parseReferenceComponents, resolveReference } from './data.js';
import { renderJsReference } from './js-references.js';
import { QC_API_BASE } from '../constants.js';

const PUBLIC_BUCKET = 'aind-open-data';
const PRESIGN_BASE = `${QC_API_BASE.replace(/\/$/, '')}/get-signed-reference`;

function needsPresign(reference, s3Bucket, type) {
  reference = normalizeReference(reference);
  if (s3Bucket === PUBLIC_BUCKET) return false;
  if (type === 'link' || type === 'text' || type === 'multi' || type === 'js') return false;
  if (reference.startsWith('http') && !reference.includes('s3://')) return false;
  return true;
}

async function fetchPresignedUrl(assetName, reference) {
  const url = `${PRESIGN_BASE}/${encodeURIComponent(assetName)}?reference=${encodeURIComponent(reference)}`;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Presign failed: ${resp.status}`);
  const text = await resp.text();
  try {
    const data = JSON.parse(text);
    if (!data.url) throw new Error('No url in response');
    return data.url;
  } catch (e) {
    throw new Error(`Presign returned invalid response: ${text.slice(0, 100)}`);
  }
}

function applyPresignedUrl(el, tagName, assetName, reference, onError = null) {
  fetchPresignedUrl(assetName, reference)
    .then(signed => { el.src = signed; })
    .catch((e) => {
      console.error('Presign error for', reference, e);
      if (onError) {
        onError();
        return;
      }
      const error = document.createElement('p');
      error.className = 'qc-media-error';
      error.textContent = 'Failed to load media (access denied or not found).';
      el.replaceWith(error);
    });
}

function buildMediaLoading() {
  const loading = document.createElement('div');
  loading.className = 'qc-media-loading';
  loading.setAttribute('role', 'status');
  loading.setAttribute('aria-live', 'polite');
  loading.textContent = 'Loading image…';
  return loading;
}

function materializeMediaError(wrapper, message = 'Failed to load image.') {
  if (!wrapper || wrapper.querySelector('.qc-media-error')) return;
  wrapper.querySelectorAll('img, .qc-media-loading, .qc-fullscreen-btn, .qc-swipe-handle, .qc-swipe-slider')
    .forEach(element => element.remove());
  const error = document.createElement('p');
  error.className = 'qc-media-error';
  error.setAttribute('role', 'alert');
  error.textContent = message;
  wrapper.appendChild(error);
}

function appendImageWithState(wrapper, img, url, presign, assetName, reference, fullscreen = false) {
  const loading = buildMediaLoading();
  wrapper.appendChild(loading);
  wrapper.appendChild(img);
  if (fullscreen) wrapper.appendChild(buildFullscreenBtn(img));

  const fail = () => materializeMediaError(wrapper);
  img.addEventListener('load', () => loading.remove(), { once: true });
  img.addEventListener('error', fail, { once: true });

  if (presign) {
    applyPresignedUrl(img, 'img', assetName, reference, () => {
      materializeMediaError(wrapper, 'Failed to load image (access denied or not found).');
    });
  } else {
    img.src = url;
  }
}

export function renderMedia(reference, s3Bucket, s3Prefix, assetName, rawS3Loc = '') {
  if (!reference) {
    const empty = document.createElement('div');
    return empty;
  }

  const components = parseReferenceComponents(reference);
  if (reference.includes(';')) {
    const parts = components.map(component => component.reference);
    // Two-image comparisons render as a swipe/slider overlay (matches Panel's pn.layout.Swipe).
    if (parts.length === 2) {
      const resolved = parts.map(p => resolveReference(p, s3Bucket, s3Prefix, rawS3Loc));
      if (resolved.every(r => r.type === 'image')) {
        const swipe = buildSwipe(parts, resolved, s3Bucket, assetName);
        swipe.qcJsTargets = parts.map(() => null);
        return swipe;
      }
    }
    const wrapper = document.createElement('div');
    wrapper.className = 'qc-media-multi';
    wrapper.qcJsTargets = [];
    for (const part of parts) {
      const media = renderMedia(part, s3Bucket, s3Prefix, assetName, rawS3Loc);
      wrapper.appendChild(media);
      wrapper.qcJsTargets.push(...(media.qcJsTargets ?? [null]));
    }
    return wrapper;
  }

  const part = components[0]?.reference ?? reference;
  const { url, type } = resolveReference(part, s3Bucket, s3Prefix, rawS3Loc);
  const presign = needsPresign(part, s3Bucket, type);

  const wrapper = document.createElement('div');
  wrapper.className = 'qc-media';
  wrapper.qcJsTargets = [null];

  if (type === 'js') {
    const viewer = renderJsReference(url, { assetName, s3Bucket, s3Prefix });
    wrapper.qcJsTargets[0] = viewer;
    wrapper.appendChild(viewer);
  } else if (type === 'image') {
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.alt = part;
    appendImageWithState(wrapper, img, url, presign, assetName, part, true);
  } else if (type === 'video') {
    const video = document.createElement('video');
    video.src = presign ? '' : url;
    video.controls = true;
    wrapper.appendChild(video);
    wrapper.appendChild(buildFullscreenBtn(video));
    if (presign) applyPresignedUrl(video, 'video', assetName, reference);
  } else if (type === 'pdf' || type === 'iframe') {
    const iframe = document.createElement('iframe');
    iframe.src = presign ? '' : url;
    iframe.setAttribute('allowfullscreen', '');
    wrapper.appendChild(iframe);
    wrapper.appendChild(buildFullscreenBtn(iframe));
    if (presign) applyPresignedUrl(iframe, 'iframe', assetName, reference);
  } else if (type === 'h5') {
    // Volumetric HDF5 data: the Panel app has an interactive z-slice viewer; the read-only
    // web view shows a message plus a link to the file.
    const msg = document.createElement('p');
    msg.className = 'qc-media-h5';
    msg.textContent = 'Volumetric data (HDF5) — open in edit mode to view slices. ';
    const a = document.createElement('a');
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = 'Download file';
    if (presign) {
      a.href = '#';
      fetchPresignedUrl(assetName, reference).then(signed => { a.href = signed; }).catch(() => { a.textContent = 'File unavailable'; });
    } else {
      a.href = url;
    }
    msg.appendChild(a);
    wrapper.appendChild(msg);
  } else if (type === 'link') {
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = 'Open reference';
    wrapper.appendChild(a);
  } else {
    const p = document.createElement('p');
    p.textContent = reference;
    wrapper.appendChild(p);
  }

  return wrapper;
}

function buildFullscreenBtn(el) {
  const btn = document.createElement('button');
  btn.className = 'qc-fullscreen-btn';
  btn.title = 'Full screen';
  btn.textContent = '⛶';
  btn.addEventListener('click', () => {
    if (el.requestFullscreen) el.requestFullscreen();
  });
  return btn;
}

/**
 * Draggable image-comparison overlay for a two-image (semicolon-separated) reference,
 * matching the Panel app's pn.layout.Swipe.
 */
function buildSwipe(references, resolved, s3Bucket, assetName) {
  const wrapper = document.createElement('div');
  wrapper.className = 'qc-media qc-swipe';

  const imgs = resolved.map((r, i) => {
    const img = document.createElement('img');
    const presign = needsPresign(references[i], s3Bucket, r.type);
    img.loading = 'lazy';
    img.alt = references[i];
    appendImageWithState(wrapper, img, r.url, presign, assetName, references[i]);
    return img;
  });

  // imgs[0] is the base (fills flow and defines size); imgs[1] overlays it, clipped from the left.
  imgs[0].className = 'qc-swipe-base';
  imgs[1].className = 'qc-swipe-overlay';

  const handle = document.createElement('div');
  handle.className = 'qc-swipe-handle';

  const slider = document.createElement('input');
  slider.type = 'range';
  slider.min = '0';
  slider.max = '100';
  slider.value = '50';
  slider.className = 'qc-swipe-slider';

  const setPos = (pct) => {
    imgs[1].style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
    handle.style.left = `${pct}%`;
  };
  slider.addEventListener('input', () => setPos(Number(slider.value)));

  wrapper.appendChild(imgs[0]);
  wrapper.appendChild(imgs[1]);
  wrapper.appendChild(handle);
  wrapper.appendChild(slider);
  setPos(50);
  return wrapper;
}
