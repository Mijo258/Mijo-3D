import { ReconstructionViewer } from './viewer.js';

const MIN_PHOTOS = 12;
const MAX_PHOTOS = 60;
const MAX_FILE_BYTES = 16 * 1024 ** 2;
const MAX_TOTAL_BYTES = 256 * 1024 ** 2;
const UNIT_METERS = { cm: 0.01, in: 0.0254 };
const AXES = { x: 'Width', y: 'Height', z: 'Depth' };
const API = '/api/reconstructions';
const STORAGE_KEY = 'mijo-reconstruction-job';
const STAGES = [
  ['queued', 'Preparing the photo set'],
  ['features', 'Analyzing feature points'],
  ['poses', 'Estimating camera poses'],
  ['dense', 'Reconstructing dense surface detail'],
  ['mesh', 'Triangulating the mesh'],
  ['texture', 'Texturing the 3D model'],
  ['loading', 'Loading the GLB in the viewport'],
];

const $ = (id) => document.getElementById(id);
const format = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 6 });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function digest(bytes) {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function isStillPhoto(buffer) {
  const data = new DataView(buffer);
  if (data.byteLength < 16) return false;
  if (data.getUint16(0) === 0xffd8) return true;
  if (data.getUint32(0) === 0x89504e47 && data.getUint32(4) === 0x0d0a1a0a) {
    for (let offset = 8; offset + 12 <= data.byteLength;) {
      const length = data.getUint32(offset);
      const type = data.getUint32(offset + 4);
      if (type === 0x6163544c) return false; // acTL marks an animated PNG.
      if (type === 0x49444154) return true; // The animation header must precede IDAT.
      offset += length + 12;
    }
    return false;
  }
  if (data.getUint32(0) !== 0x52494646 || data.getUint32(8) !== 0x57454250) return false;
  return data.getUint32(12) !== 0x56503858 || data.byteLength > 20 && !(data.getUint8(20) & 2);
}

async function inspectPhoto(file) {
  if (!file.size || file.size > MAX_FILE_BYTES) throw new Error('Choose a photo up to 16 MiB.');
  const bytes = await file.arrayBuffer();
  if (!isStillPhoto(bytes)) throw new Error('Choose a still JPEG, PNG, or WebP image.');
  const fileHash = await digest(bytes);
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new Error('The photo could not be decoded.');
  }
  try {
    const { width, height } = bitmap;
    if (Math.min(width, height) < 256 || width * height > 30_000_000) {
      throw new Error('Both sides must be at least 256 pixels, with a maximum of 30 megapixels.');
    }
    const preview = document.createElement('canvas');
    const ratio = 160 / Math.max(width, height);
    preview.width = Math.round(width * ratio);
    preview.height = Math.round(height * ratio);
    const ctx = preview.getContext('2d', { alpha: false, willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, preview.width, preview.height);
    ctx.drawImage(bitmap, 0, 0, preview.width, preview.height);
    const pixels = ctx.getImageData(0, 0, preview.width, preview.height).data;
    const pixelHash = `${preview.width}x${preview.height}:${await digest(pixels)}`;
    return { file, fileHash, pixelHash, preview };
  } finally {
    bitmap.close();
  }
}

async function api(url, options) {
  const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(120_000), ...options });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body) {
    const message = typeof body?.detail === 'string'
      ? body.detail
      : 'The reconstruction service did not return a valid response. Start the local studio server and try again.';
    throw Object.assign(new Error(message), { status: response.status });
  }
  return body;
}

function storedJob(value) {
  try {
    if (value === undefined) return sessionStorage.getItem(STORAGE_KEY);
    if (value === null) sessionStorage.removeItem(STORAGE_KEY);
    else sessionStorage.setItem(STORAGE_KEY, value);
  } catch {
    return null;
  }
}

export function initReconstruction({ canvas, selectTab, closeSidebar, openSidebar, fullscreen }) {
  const dropzone = $('photoDropzone');
  const input = $('photoInput');
  const build = $('buildPhotosBtn');
  const clear = $('clearPhotosBtn');
  const grid = $('photoGrid');
  const resume = $('resumeReconstruction');
  const error = $('photoError');
  const stageList = $('photoStages');
  const reference = $('referenceLength');
  const unit = $('dimensionUnit');
  const calibrate = $('applyCalibration');
  const pick = $('pickReference');
  const editor = $('dimensionEditor');
  const dimensions = $('dimensionFields');
  const exportButton = $('exportReconstruction');
  const originalHint = 'Drag to orbit · scroll / pinch to zoom · right-drag or two fingers to pan';
  const selection = [];
  let job = storedJob();
  let busy = false;
  let validating = false;
  let exporting = false;
  let pointCount = 0;
  let timer;

  function hint(text = originalHint) {
    $('photoViewportHint').textContent = text;
  }

  const viewer = new ReconstructionViewer(canvas, (count, message) => {
    pointCount = count;
    const text = message || (count === 1 ? 'Select the second endpoint on the model.' : 'Two endpoints selected. Apply the measured length.');
    hint(text);
    $('referenceStatus').textContent = text;
    updateCalibration();
    if (count === 2) openSidebar();
  });

  const axes = Object.keys(AXES).map((axis) => ({
    axis,
    slider: $(`dimension-${axis}`),
    number: $(`dimension-value-${axis}`),
    output: $(`dimension-readout-${axis}`),
  }));

  for (const [, label] of STAGES) {
    const step = document.createElement('li');
    step.textContent = label;
    stageList.append(step);
  }

  function report(text = '') {
    error.textContent = text;
    error.hidden = !text;
  }

  function progress(stage, message, registeredPhotos) {
    $('photoProgress').hidden = !stage;
    const index = stage === 'ready' ? STAGES.length : STAGES.findIndex(([key]) => key === stage);
    const bar = $('photoProgressBar');
    bar.value = Math.max(0, index);
    bar.max = STAGES.length;
    if (stage === 'uploading') bar.removeAttribute('value');
    $('photoProgressLabel').textContent = message || STAGES[index]?.[1] || 'Reconstruction ready';
    $('registeredPhotos').textContent = registeredPhotos ? `${registeredPhotos} photos aligned` : '';
    stageList.hidden = stage === 'uploading';
    [...stageList.children].forEach((step, position) => {
      step.classList.toggle('is-complete', position < index);
      if (position === index) step.setAttribute('aria-current', 'step');
      else step.removeAttribute('aria-current');
    });
  }

  function renderPhotos() {
    const total = selection.length;
    const missing = Math.max(0, MIN_PHOTOS - total);
    $('photoCount').textContent = missing
      ? `${total}/${MIN_PHOTOS} photos selected · Need at least ${missing} more`
      : `${total} distinct photos selected`;
    $('photoCount').classList.toggle('needs-photos', missing > 0);
    const locked = validating || busy;
    dropzone.disabled = input.disabled = locked;
    clear.disabled = locked;
    clear.hidden = total === 0;
    build.disabled = locked || !!job || missing > 0;
    grid.hidden = total === 0;
    grid.setAttribute('aria-busy', String(validating));
    grid.replaceChildren(...selection.map(({ file, preview }, index) => {
      const card = document.createElement('div');
      card.className = 'photo-card';
      card.title = file.name;
      preview.className = 'photo-thumb';
      preview.setAttribute('aria-hidden', 'true');
      const remove = document.createElement('button');
      remove.className = 'photo-remove';
      remove.type = 'button';
      remove.textContent = '×';
      remove.setAttribute('aria-label', `Remove ${file.name}, photo ${index + 1}`);
      remove.disabled = locked;
      remove.addEventListener('click', () => {
        selection.splice(index, 1);
        report();
        renderPhotos();
        (grid.querySelectorAll('button')[index] || grid.lastElementChild?.querySelector('button') || dropzone).focus();
      });
      card.append(preview, remove);
      return card;
    }));
  }

  async function addFiles(files) {
    if (validating || busy || !files.length) return;
    selectTab();
    validating = true;
    dropzone.classList.remove('is-dragover');
    renderPhotos();
    const problems = new Set();
    let total = selection.reduce((sum, photo) => sum + photo.file.size, 0);
    try {
      if (!crypto.subtle) throw new Error('Open the studio on localhost or over HTTPS to validate photos.');
      for (const file of files) {
        if (selection.length >= MAX_PHOTOS) {
          problems.add('The photo set can contain up to 60 photos.');
          break;
        }
        try {
          const photo = await inspectPhoto(file);
          if (selection.some((item) => item.fileHash === photo.fileHash || item.pixelHash === photo.pixelHash)) {
            problems.add('Duplicate photos were skipped.');
          } else if (file.size + total > MAX_TOTAL_BYTES) {
            problems.add('The photo set can contain up to 256 MiB.');
          } else {
            selection.push(photo);
            total += file.size;
          }
        } catch (failure) {
          problems.add(failure.message);
        }
      }
    } catch (failure) {
      problems.add(failure.message);
    } finally {
      validating = false;
      renderPhotos();
      report([...problems].join(' '));
    }
  }

  function updateCalibration() {
    const calibrated = !!viewer.metersPerUnit;
    dimensions.hidden = !calibrated;
    $('referenceForm').hidden = calibrated;
    $('resetCalibration').hidden = !calibrated;
    const ready = reference.validity.valid && reference.valueAsNumber > 0;
    const interactive = !exporting && !busy;
    pick.disabled = !interactive;
    calibrate.disabled = !interactive || !ready || pointCount !== 2;
    $('resetCalibration').disabled = !interactive;
    $('resetDimensions').disabled = !interactive;
    exportButton.disabled = !interactive;
    for (const { slider, number } of axes) slider.disabled = number.disabled = !interactive;
  }

  function renderDimensions() {
    if (!viewer.metersPerUnit) return;
    const factor = viewer.metersPerUnit / UNIT_METERS[unit.value];
    for (const { axis, slider, number, output } of axes) {
      const base = viewer.bounds[axis] * factor;
      const amount = base * viewer.model.scale[axis];
      slider.value = String(viewer.model.scale[axis]);
      slider.setAttribute('aria-valuetext', `${format.format(amount)} ${unit.value}`);
      slider.style.setProperty('--pct', `${(Number(slider.value) - 0.1) / 4.9 * 100}%`);
      number.min = String(base * 0.1);
      number.max = String(base * 5);
      number.value = String(Math.min(Number(number.max), Math.max(Number(number.min), Number(amount.toPrecision(8)))));
      number.setAttribute('aria-label', `${AXES[axis]} in ${unit.value === 'cm' ? 'centimeters' : 'inches'}`);
      output.textContent = `${format.format(amount)} ${unit.value}`;
    }
  }

  function setReferenceStatus(text) {
    $('referenceStatus').textContent = text;
    hint(text);
  }

  function loadEditor() {
    pointCount = 0;
    editor.hidden = false;
    reference.value = '';
    $('photoViewportEmpty').hidden = true;
    $('photoViewportActions').hidden = false;
    $('referenceStatus').textContent = '';
    hint();
    updateCalibration();
  }

  function idle() {
    busy = false;
    renderPhotos();
    updateCalibration();
  }

  async function poll() {
    if (!job) return;
    busy = true;
    resume.hidden = true;
    report();
    renderPhotos();
    updateCalibration();
    let lastStage;
    try {
      while (job) {
        const status = await api(`${API}/${job}`);
        if (status.stage === 'failed') {
          job = null;
          storedJob(null);
          progress(null);
          throw new Error(status.error || 'Reconstruction failed.');
        }
        if (status.stage === 'ready') {
          progress('loading');
          try {
            await viewer.load(status.modelUrl);
          } catch (failure) {
            console.error(failure);
            throw new Error('The GLB could not be displayed. Check the connection and retry loading it.');
          }
          loadEditor();
          progress('ready', 'Reconstruction ready', status.registeredPhotos);
          job = null;
          return;
        }
        if (status.stage !== lastStage) progress(status.stage);
        lastStage = status.stage;
        await pause(1600);
      }
    } catch (failure) {
      if (failure.status === 404) {
        job = null;
        storedJob(null);
      }
      report(failure.message);
      resume.hidden = !job;
      progress(null);
    } finally {
      idle();
    }
  }

  async function submit() {
    if (build.disabled || selection.length < MIN_PHOTOS) return;
    busy = true;
    report();
    progress('uploading', 'Uploading photos and checking image content');
    renderPhotos();
    updateCalibration();
    const data = new FormData();
    for (const { file } of selection) data.append('photos', file, file.name);
    try {
      const created = await api(API, { method: 'POST', headers: { 'X-Mijo-Request': 'reconstruct' }, body: data });
      job = created.id;
      storedJob(job);
    } catch (failure) {
      report(failure.message);
      progress(null);
      idle();
      return;
    }
    await poll();
  }

  dropzone.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    const files = Array.from(input.files);
    input.value = '';
    addFiles(files);
  });
  clear.addEventListener('click', () => {
    selection.length = 0;
    report();
    renderPhotos();
    dropzone.focus();
  });
  dropzone.addEventListener('dragover', (event) => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = dropzone.disabled ? 'none' : 'copy';
    if (!dropzone.disabled) dropzone.classList.add('is-dragover');
  });
  dropzone.addEventListener('dragleave', (event) => {
    if (!dropzone.contains(event.relatedTarget)) dropzone.classList.remove('is-dragover');
  });
  dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    dropzone.classList.remove('is-dragover');
    // The studio's window handler also accepts photo and CAD files dropped over the viewport.
  });
  build.addEventListener('click', submit);
  resume.addEventListener('click', poll);
  $('photoFit').addEventListener('click', () => viewer.fit());
  $('photoFullscreen').addEventListener('click', fullscreen);
  document.addEventListener('fullscreenchange', () => {
    $('photoFullscreen').setAttribute('aria-pressed', String(!!document.fullscreenElement));
  });

  reference.addEventListener('input', updateCalibration);
  pick.addEventListener('click', () => {
    pointCount = 0;
    viewer.startPicking();
    setReferenceStatus('Select the first endpoint on the model.');
    updateCalibration();
    closeSidebar();
  });
  $('referenceForm').addEventListener('submit', (event) => {
    event.preventDefault();
    if (calibrate.disabled) return;
    viewer.calibrate(reference.valueAsNumber * UNIT_METERS[unit.value]);
    pointCount = 0;
    hint();
    renderDimensions();
    updateCalibration();
    axes[0].slider.focus();
  });
  $('resetCalibration').addEventListener('click', () => {
    viewer.resetCalibration();
    $('referenceStatus').textContent = '';
    pointCount = 0;
    hint();
    updateCalibration();
    reference.focus();
  });
  unit.addEventListener('change', () => {
    const previous = unit.dataset.previous || 'cm';
    if (reference.valueAsNumber > 0) {
      reference.value = String(Number((reference.valueAsNumber * UNIT_METERS[previous] / UNIT_METERS[unit.value]).toPrecision(8)));
    }
    unit.dataset.previous = unit.value;
    renderDimensions();
    updateCalibration();
  });
  for (const { axis, slider, number } of axes) {
    slider.addEventListener('input', () => {
      viewer.setScale(axis, slider.valueAsNumber);
      renderDimensions();
    });
    number.addEventListener('change', () => {
      if (number.validity.valid && number.valueAsNumber > 0) {
        viewer.setScale(axis, number.valueAsNumber * UNIT_METERS[unit.value] / (viewer.bounds[axis] * viewer.metersPerUnit));
      }
      renderDimensions();
    });
  }
  $('resetDimensions').addEventListener('click', () => {
    viewer.resetDimensions();
    renderDimensions();
  });
  exportButton.addEventListener('click', async () => {
    exporting = true;
    report();
    updateCalibration();
    try {
      const binary = await viewer.exportGLB();
      const url = URL.createObjectURL(new Blob([binary], { type: 'model/gltf-binary' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'mijo-reconstruction.glb';
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (failure) {
      console.error(failure);
      report('The calibrated GLB could not be exported.');
    } finally {
      exporting = false;
      updateCalibration();
    }
  });

  function activate(active) {
    viewer.setActive(active);
    if (active && job && !busy && resume.hidden && !timer) {
      timer = setTimeout(() => {
        timer = null;
        if (viewer.controls.enabled) poll();
      }, 0);
    }
  }

  renderPhotos();
  return { viewer, activate, addFiles, fit: () => viewer.fit(), reset: () => viewer.fit(true) };
}
