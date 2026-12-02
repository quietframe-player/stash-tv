export function frameInsets(pixels, width, height) {
  let lit = 0;
  const black = (x, y) => {
    const offset = (y * width + x) * 4;
    return Math.max(pixels[offset], pixels[offset + 1], pixels[offset + 2]) <= 12;
  };
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (!black(x, y)) lit++;
  if (lit < width * height * 0.03) return null;
  function edge(length, cross, vertical, reverse) {
    const limit = Math.floor(length * 0.4);
    // Tolerate a few noisy compression pixels along an otherwise black letterbox bar.
    const outlierBudget = Math.max(1, Math.floor(cross * 0.02));
    for (let distance = 0; distance <= limit; distance++) {
      const position = reverse ? length - distance - 1 : distance;
      let nonBlack = 0;
      for (let other = 0; other < cross; other++) {
        if (!black(vertical ? position : other, vertical ? other : position)) {
          if (++nonBlack > outlierBudget) return distance;
        }
      }
    }
    return limit + 1;
  }
  function paired(a, b, length) {
    if (Math.max(a, b) > length * 0.4) return null;
    return Math.min(a, b) >= 2 && Math.abs(a - b) <= 2 ? (Math.min(a, b) + 1) / length : 0;
  }
  const x = paired(edge(width, height, true, false), edge(width, height, true, true), width);
  const y = paired(edge(height, width, false, false), edge(height, width, false, true), height);
  return x === null || y === null ? null : { x, y };
}

export function frameScale(insets, width, height, tileWidth, tileHeight) {
  const full = Math.max(tileWidth / width, tileHeight / height);
  const picture = Math.max(tileWidth / (width * (1 - 2 * insets.x)), tileHeight / (height * (1 - 2 * insets.y)));
  return picture / full;
}

const layoutHandlers = new Map();
let sharedResize = null;
let sharedWindowBound = false;
const readQueue = [];
let readFrame = 0;

function flushGeometry() {
  for (const fn of layoutHandlers.values()) fn();
}

function pumpReadQueue() {
  readFrame = 0;
  const next = readQueue.shift();
  if (next) next();
  if (readQueue.length) readFrame = requestAnimationFrame(pumpReadQueue);
}

function enqueueRead(fn) {
  if (!readQueue.includes(fn)) readQueue.push(fn);
  if (!readFrame) readFrame = requestAnimationFrame(pumpReadQueue);
}

function registerLayout(node, fn) {
  layoutHandlers.set(node, fn);
  if (!sharedResize && typeof ResizeObserver === "function") {
    sharedResize = new ResizeObserver((entries) => {
      for (const entry of entries) layoutHandlers.get(entry.target)?.();
    });
  }
  sharedResize?.observe(node);
  if (!sharedWindowBound) {
    sharedWindowBound = true;
    window.addEventListener("resize", flushGeometry);
    document.addEventListener("fullscreenchange", flushGeometry);
    document.addEventListener("webkitfullscreenchange", flushGeometry);
  }
}

function unregisterLayout(node) {
  layoutHandlers.delete(node);
  sharedResize?.unobserve(node);
  if (!layoutHandlers.size) {
    sharedResize?.disconnect();
    sharedResize = null;
    if (sharedWindowBound) {
      sharedWindowBound = false;
      window.removeEventListener("resize", flushGeometry);
      document.removeEventListener("fullscreenchange", flushGeometry);
      document.removeEventListener("webkitfullscreenchange", flushGeometry);
    }
  }
}

export function mountFrameFill(node, video) {
  const canvas = document.createElement("canvas");
  canvas.width = 160; canvas.height = 90;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  let source = "", samples = 0, zeroSamples = 0, attempts = 0, sampledAt = -Infinity, insets = null, width = 0, height = 0;
  let watchingTime = false, disposed = false;

  const isDuoContain = () => !!node.closest('[data-layout="2"][data-duo-fit="contain"]');

  function clearScale() {
    node.style.removeProperty("--frame-scale");
    delete node.dataset.frameScaled;
  }
  function stopTime() {
    if (!watchingTime) return;
    watchingTime = false;
    video.removeEventListener("timeupdate", schedule);
  }
  function startTime() {
    if (watchingTime || disposed) return;
    watchingTime = true;
    video.addEventListener("timeupdate", schedule);
  }
  function resetSource(nextSource) {
    source = nextSource;
    samples = zeroSamples = attempts = 0;
    sampledAt = -Infinity;
    insets = null;
    clearScale();
    startTime();
  }
  function geometry() {
    if (disposed || !insets || !width || !height || isDuoContain()) {
      clearScale();
      return;
    }
    const tileWidth = node.clientWidth, tileHeight = node.clientHeight;
    if (!tileWidth || !tileHeight) return;
    const scale = frameScale(insets, width, height, tileWidth, tileHeight);
    if (scale > 1.005) {
      node.style.setProperty("--frame-scale", String(scale));
      node.dataset.frameScaled = "true";
    } else clearScale();
  }
  function capture() {
    if (disposed || video.readyState < 2 || video.seeking || !video.videoWidth || !video.currentSrc) return;
    if (source !== video.currentSrc) resetSource(video.currentSrc);
    if (isDuoContain()) return;
    if (samples >= 3 || zeroSamples >= 2 || attempts >= 12) { stopTime(); return; }
    if (Math.abs(video.currentTime - sampledAt) < 0.15) return;
    sampledAt = video.currentTime;
    attempts++;
    let result;
    try {
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      result = frameInsets(context.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
    } catch {
      attempts = 12;
      stopTime();
      clearScale();
      return;
    }
    if (!result) { if (attempts >= 12) stopTime(); return; }
    insets = insets ? { x: Math.min(insets.x, result.x), y: Math.min(insets.y, result.y) } : result;
    width = video.videoWidth; height = video.videoHeight;
    // Insets only shrink via min(); an unpadded frame clears any crop immediately so
    // full-bleed content is never clipped, while per-line outlier tolerance absorbs noise.
    if (insets.x === 0 && insets.y === 0) {
      zeroSamples++;
      samples = 3;
    } else samples++;
    if (samples >= 3 || attempts >= 12) stopTime();
    geometry();
  }
  function schedule() {
    if (disposed) return;
    enqueueRead(capture);
  }
  const events = ["loadeddata", "seeked", "playing"];
  events.forEach(event => video.addEventListener(event, schedule));
  startTime();
  registerLayout(node, geometry);
  schedule();
  return {
    refresh() {
      if (video.currentSrc && source !== video.currentSrc) resetSource(video.currentSrc);
      schedule();
      geometry();
    },
    dispose() {
      disposed = true;
      const idx = readQueue.indexOf(capture);
      if (idx >= 0) readQueue.splice(idx, 1);
      stopTime();
      events.forEach(event => video.removeEventListener(event, schedule));
      unregisterLayout(node);
      clearScale();
    },
  };
}
