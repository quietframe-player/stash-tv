import { mountFrameFill } from "./frame-fill.js";

export function randomScenes(ids, count, excluded, random = Math.random) {
  const pool = [...new Set(ids)].filter(id => !excluded.includes(id));
  const selected = [];
  while (pool.length && selected.length < count) {
    selected.push(pool.splice(Math.min(pool.length - 1, Math.floor(random() * pool.length)), 1)[0]);
  }
  return selected;
}

export function createGridQueue(ids, current) {
  return { pool: [...new Set(ids)], history: [current.slice()], cursor: 0 };
}

function appendGrid(queue, snapshot) {
  const history = [...queue.history.slice(0, queue.cursor + 1), snapshot].slice(-100);
  return { ...queue, history, cursor: history.length - 1 };
}

export function advanceGrid(queue, direction) {
  const cursor = queue.cursor + direction;
  if (cursor >= 0 && cursor < queue.history.length) return { ...queue, cursor };
  const current = queue.history[queue.cursor];
  const next = current.map(id => queue.pool[(queue.pool.indexOf(id) + direction + queue.pool.length) % queue.pool.length]);
  if (direction > 0) return appendGrid(queue, next);
  return { ...queue, history: [next, ...queue.history].slice(0, 100), cursor: 0 };
}

export function randomGrid(queue, random = Math.random) {
  const current = queue.history[queue.cursor];
  for (let attempt = 0; attempt < 64; attempt++) {
    const next = randomScenes(queue.pool, current.length, [], random);
    if (next.every((id, index) => id !== current[index])) return appendGrid(queue, next);
  }
  const next = current.map(id => queue.pool[(queue.pool.indexOf(id) + 1) % queue.pool.length]);
  return appendGrid(queue, next);
}

export function gridNeighbours(queue) {
  if (!queue) return [];
  const current = queue.history[queue.cursor];
  const next = advanceGrid(queue, 1);
  const second = advanceGrid(next, 1);
  const previous = advanceGrid(queue, -1);
  const seen = new Set();
  return [next.history[next.cursor], second.history[second.cursor], previous.history[previous.cursor], current]
    .flatMap(group => group.filter(id => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }).map(id => ({ id, current: current.includes(id) })));
}

export function singleSoundtrack(userAgent, platform, touchPoints) {
  return /iPhone|iPad|iPod/.test(userAgent) || platform === "MacIntel" && touchPoints > 1;
}

export function createMultiview(options) {
  const slots = [];
  let defaultPlaying = false;
  let suspended = false;
  let primaryFill = null;
  let queue = null;
  let seekFrame = 0;
  let seekTicking = false;
  const seekers = [];
  const stopWatchingSeek = [];
  const oneSoundtrack = singleSoundtrack(navigator.userAgent, navigator.platform, navigator.maxTouchPoints);
  let audio = { volume: options.primaryController.video.volume, muted: options.primaryController.video.muted };
  let rate = options.primaryController.video.playbackRate;

  function applyAudio(playback) {
    const muted = audio.muted || oneSoundtrack || audio.volume === 0;
    // A positive volume unmutes in Video.js and can pause muted autoplay on iOS.
    if (!muted) playback.setVolume(audio.volume);
    playback.setMuted(muted);
  }

  function groupPlaying(value) {
    options.primaryController.setPlaying(value);
    setPlaying(value);
  }
  function toggleAll() {
    const anyIntent = Boolean(options.primaryController.wantsPlay?.()) ||
      slots.some(slot => slot.wantsPlay && slot.phase !== "error");
    const allPaused = [options.primaryController.video, ...slots.map(slot => slot.video)].every(video => video.paused);
    const next = allPaused && !anyIntent;
    groupPlaying(next);
    return next;
  }
  function open(snapshot) {
    options.closeSeekPanel();
    defaultPlaying = true;
    slots.forEach((slot, index) => { slot.wantsPlay = true; load(slot, snapshot[index + 1]); });
    options.openPrimary(snapshot[0]);
    options.neighboursChanged();
  }
  function navigate(direction) {
    queue = advanceGrid(queue, direction);
    open(queue.history[queue.cursor]);
  }
  function random() {
    queue = randomGrid(queue);
    open(queue.history[queue.cursor]);
  }
  function slotDuration(slot) {
    if (!slot.scene) return 0;
    const stream = slot.scene.sources[slot.index];
    const fileDuration = Number(slot.scene.files[0]?.duration) || 0;
    const mediaDuration = stream && !stream.offset && Number.isFinite(slot.video.duration) && slot.video.duration > 0
      ? slot.video.duration : 0;
    return fileDuration && mediaDuration ? Math.min(fileDuration, mediaDuration) : (fileDuration || mediaDuration);
  }
  function position(slot) {
    if (slot.resume) return slot.resume;
    if (slot.video.seeking && slot.pendingSeek !== null) return slot.pendingSeek;
    return slot.video.currentTime + slot.offset;
  }
  function seekSlot(slot, seconds) {
    if (!slot.scene) return null;
    const stream = slot.scene.sources[slot.index];
    const duration = slotDuration(slot);
    const target = Math.max(0, Math.min(seconds, Math.max(0, duration - 0.1)));
    const relative = target - slot.offset;
    const buffered = [slot.video.buffered, slot.video.seekable].every(ranges => {
      for (let i = 0; i < ranges.length; i++) if (relative >= ranges.start(i) && relative < ranges.end(i)) return true;
      return false;
    });
    if (stream.offset && !buffered) { slot.pendingSeek = null; save(slot); source(slot, slot.index, target); }
    else if (slot.video.readyState < 1) { slot.pendingSeek = null; slot.resume = target; }
    else if (Math.abs(slot.video.currentTime - relative) > 0.02) {
      slot.pendingSeek = target;
      void slot.playback.seek(relative);
    }
    return target;
  }

  function closeSeek() {
    seekTicking = false;
    cancelAnimationFrame(seekFrame); seekFrame = 0;
    for (const unsubscribe of stopWatchingSeek.splice(0)) unsubscribe();
    seekers.forEach(row => row.cancel());
  }

  function clearSeek() {
    closeSeek();
    seekers.length = 0;
    options.seekRows.textContent = "";
  }

  function tickSeek() {
    seekFrame = 0;
    if (!seekTicking || options.seekPanel.hidden || document.hidden) return;
    let anyPlaying = false;
    for (const row of seekers) {
      row.render();
      if (!row.controller.video.paused && !row.controller.video.ended) anyPlaying = true;
    }
    if (anyPlaying) seekFrame = requestAnimationFrame(tickSeek);
  }

  function scheduleSeek() {
    if (seekFrame || options.seekPanel.hidden) return;
    seekFrame = requestAnimationFrame(tickSeek);
  }

  function mountSeek(controller, index) {
    const node = document.createElement("div");
    node.className = "grid-seek-row";
    const frame = document.createElement("canvas");
    frame.width = 96; frame.height = 54;
    const context = frame.getContext("2d");
    frame.setAttribute("aria-hidden", "true");
    const details = document.createElement("div");
    const label = document.createElement("div");
    label.className = "grid-seek-label";
    const name = document.createElement("span"); name.textContent = "Video " + (index + 1);
    const time = document.createElement("span");
    label.append(name, time);
    const range = document.createElement("input");
    range.type = "range"; range.min = "0"; range.max = "1"; range.step = "0.1"; range.value = "0";
    range.className = "grid-seek-range";
    range.setAttribute("aria-label", "Seek video " + (index + 1));
    details.append(label, range); node.append(frame, details);
    options.seekRows.appendChild(node);
    let pointer = null, pending = null, thumbnailAt = -1, thumbnailSource = "";
    let lastProgress = "", lastBuffered = "", dragState = null, previewData = null, previewSceneId = "";
    function loadRowPreview() {
      const scene = controller.scene?.();
      if (!scene || !options.getPreview) return;
      if (previewSceneId === scene.id) return;
      previewSceneId = scene.id;
      previewData = null;
      options.getPreview(scene).then(data => {
        if (previewSceneId !== scene.id) return;
        if (data) {
          previewData = data;
          if (pointer !== null) row.render();
        } else {
          previewSceneId = "";
        }
      });
    }
    const row = {
      range, controller,
      clearPending() { pending = null; },
      render() {
        const duration = controller.duration();
        const pos = controller.position();
        if (range.disabled !== !duration) range.disabled = !duration;
        const max = String(duration || 1);
        if (range.max !== max) range.max = max;
        if (pending !== null && !controller.video.seeking && Math.abs(pos - pending) < 0.3) pending = null;
        const value = String(Math.round((pending ?? pos) * 10) / 10);
        if (pointer === null && range.value !== value) range.value = value;
        const seconds = Number(range.value);
        const pct = Math.round(Math.max(0, Math.min(100, 100 * seconds / (duration || 1))) * 100) / 100;
        const progress = pct + "%";
        if (lastProgress !== progress) {
          lastProgress = progress;
          range.style.setProperty("--progress", progress);
        }
        let bufPct = pct;
        const video = controller.video;
        if (duration && video.readyState >= 1) {
          const now = Math.max(0, Number(video.currentTime) || 0);
          const offset = controller.offset ? controller.offset() : 0;
          const ranges = video.buffered;
          for (let i = 0; i < ranges.length; i++) {
            if (ranges.start(i) <= now + 0.5 && ranges.end(i) > now)
              bufPct = Math.max(bufPct, Math.min(100, ((ranges.end(i) + offset) / duration) * 100));
          }
        }
        const buffered = Math.round(bufPct * 100) / 100 + "%";
        if (lastBuffered !== buffered) {
          lastBuffered = buffered;
          range.style.setProperty("--buffered", buffered);
        }
        const text = options.timeLabel(seconds) + " / " + options.timeLabel(duration);
        if (time.textContent !== text) {
          time.textContent = text;
          range.setAttribute("aria-valuetext", text);
        }
        if (pointer !== null && previewData?.cues?.length && previewData.image && options.previewAt) {
          const cue = options.previewAt(previewData.cues, seconds);
          if (cue) {
            context.drawImage(previewData.image, cue.x, cue.y, cue.width, cue.height, 0, 0, 96, 54);
            thumbnailAt = -2;
            return;
          }
        }
        const at = Math.floor(pos / 3);
        if ((at !== thumbnailAt || video.currentSrc !== thumbnailSource) &&
            video.readyState >= 2 && !video.seeking && video.videoWidth) {
          context.drawImage(video, 0, 0, 96, 54);
          thumbnailAt = at;
          thumbnailSource = video.currentSrc;
        }
      },
      cancel() {
        const id = pointer; pointer = null; pending = null; dragState = null;
        delete range.dataset.scrubbing;
        if (id !== null && range.hasPointerCapture(id)) range.releasePointerCapture(id);
      },
    };
    function move(event) {
      const bounds = dragState ? dragState.bounds : range.getBoundingClientRect();
      const rotated = !!options.rotated?.();
      const axis = rotated ? event.clientY - bounds.top : event.clientX - bounds.left;
      const span = Math.max(1, (rotated ? bounds.height : bounds.width) - 12);
      const perp = rotated
        ? Math.abs(event.clientX - (bounds.left + bounds.width / 2))
        : Math.abs(event.clientY - (bounds.top + bounds.height / 2));
      const max = Number(range.max);
      let nextSeconds;
      if (dragState && perp > 44) {
        const factor = perp > 170 ? 0.1 : perp > 100 ? 0.25 : 0.5;
        const delta = ((axis - dragState.prevAxis) / span) * max * factor;
        dragState.value = Math.max(0, Math.min(max, dragState.value + delta));
        nextSeconds = Math.round(dragState.value * 10) / 10;
      } else {
        const fraction = Math.max(0, Math.min(1, (axis - 6) / span));
        nextSeconds = Math.round(fraction * max * 10) / 10;
        if (dragState) dragState.value = nextSeconds;
      }
      if (dragState) dragState.prevAxis = axis;
      range.value = String(nextSeconds);
      row.render();
    }
    function commit() {
      const target = controller.seek(Number(range.value));
      pending = target ?? null;
      row.render();
    }
    function onDocMove(event) { if (event.pointerId === pointer) move(event); }
    function onDocUp(event) {
      if (event.pointerId !== pointer) return;
      event.preventDefault(); move(event);
      const id = pointer; pointer = null; dragState = null;
      document.removeEventListener("pointermove", onDocMove);
      document.removeEventListener("pointerup", onDocUp);
      delete range.dataset.scrubbing;
      commit();
      if (range.hasPointerCapture(id)) range.releasePointerCapture(id);
    }
    const baseCancel = row.cancel;
    row.cancel = () => {
      document.removeEventListener("pointermove", onDocMove);
      document.removeEventListener("pointerup", onDocUp);
      baseCancel();
    };
    range.addEventListener("pointerdown", event => {
      if (!event.isPrimary || range.disabled || event.pointerType === "mouse" && event.button !== 0) return;
      event.preventDefault(); row.cancel(); pointer = event.pointerId;
      const bounds = range.getBoundingClientRect();
      const rotated = !!options.rotated?.();
      dragState = {
        bounds,
        prevAxis: rotated ? event.clientY - bounds.top : event.clientX - bounds.left,
        value: Number(range.value),
      };
      range.dataset.scrubbing = "true";
      loadRowPreview();
      try { range.setPointerCapture(pointer); } catch {}
      document.addEventListener("pointermove", onDocMove);
      document.addEventListener("pointerup", onDocUp);
      move(event); options.showControls();
    });
    for (const type of ["pointercancel", "lostpointercapture"]) range.addEventListener(type, event => {
      if (event.pointerId === pointer) { row.cancel(); row.render(); }
    });
    range.oninput = () => { pending = Number(range.value); row.render(); options.showControls(); };
    range.onchange = commit;
    range.addEventListener("keydown", event => {
      if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(event.key)) event.stopPropagation();
    });
    return row;
  }

  function openSeek(focus) {
    closeSeek();
    seekTicking = true;
    const frameEvents = ["loadeddata", "canplay", "playing", "pause", "progress", "timeupdate", "durationchange"];
    const settleEvents = ["seeked", "error", "emptied"];
    for (const row of seekers) {
      const { video } = row.controller;
      const onSettle = () => { row.clearPending(); scheduleSeek(); };
      frameEvents.forEach(type => video.addEventListener(type, scheduleSeek));
      settleEvents.forEach(type => video.addEventListener(type, onSettle));
      stopWatchingSeek.push(() => {
        frameEvents.forEach(type => video.removeEventListener(type, scheduleSeek));
        settleEvents.forEach(type => video.removeEventListener(type, onSettle));
      });
      row.render();
    }
    scheduleSeek();
    if (focus) seekers[0]?.range.focus();
  }

  function save(slot, keepalive) {
    const video = slot.video;
    if (!slot.scene || !slot.counted || video.seeking || video.readyState < 2) return;
    const now = performance.now();
    const resume = video.ended ? 0 : video.currentTime + slot.offset;
    const duration = slot.playedAt ? Math.max(0, (now - slot.playedAt) / 1000) : 0;
    slot.playedAt = video.paused ? 0 : now;
    options.save(slot.scene, resume, duration, keepalive);
  }

  function clearTimer(slot) {
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = 0;
  }

  function armTimer(slot) {
    if (slot.timer) return;
    const generation = slot.generation;
    slot.timer = setTimeout(() => {
      slot.timer = 0;
      if (generation === slot.generation && slot.phase === "loading") fail(slot, "Retry video");
    }, 20000);
  }

  function play(slot) {
    if (!slot.wantsPlay || suspended || !slot.scene || slot.phase === "error") return;
    if (slot.phase === "loading" || slot.resume || slot.video.seeking) armTimer(slot);
    if (slot.resume || !slot.video.paused) return;
    const generation = slot.generation;
    slot.playback.play().then(() => {
      if (generation !== slot.generation || !slot.wantsPlay || suspended) slot.playback.pause();
    }, error => {
      if (generation !== slot.generation || error.name === "AbortError") return;
      fail(slot, error.name === "NotAllowedError" ? "Tap to play this video" : "Retry video", error.name === "NotAllowedError");
    });
  }

  function fail(slot, label, playOnly = false) {
    clearTimer(slot);
    slot.pendingSeek = null;
    slot.phase = "error";
    slot.node.dataset.phase = "error";
    slot.retry.setAttribute("aria-label", label);
    slot.retry.title = label;
    slot.retry.dataset.action = playOnly ? "play" : "reload";
    slot.retry.hidden = false;
    options.changed();
  }

  function retrySlot(slot) {
    if (!slot.scene) load(slot, slot.id);
    else if (slot.retry.dataset.action === "play") {
      slot.phase = "ready";
      slot.node.dataset.phase = "ready";
      slot.retry.hidden = true;
      play(slot);
    } else source(slot, slot.index, slot.video.currentTime + slot.offset || slot.resume);
  }

  function cancelFrame(slot) {
    if (slot.frame) slot.video.cancelVideoFrameCallback(slot.frame);
    slot.frame = 0;
  }

  function present(slot) {
    const video = slot.video;
    if (!slot.scene || video.currentSrc !== slot.url || slot.resume || video.seeking || video.readyState < 2) return;
    const generation = slot.generation;
    function reveal(_, metadata) {
      slot.frame = 0;
      if (generation !== slot.generation || video.seeking || video.currentSrc !== slot.url) return;
      if (slot.resume || video.readyState < 2 || metadata && Math.abs(metadata.mediaTime - video.currentTime) > 0.15) {
        present(slot);
        return;
      }
      slot.node.dataset.decoded = "true";
      slot.fill?.refresh();
      slot.cover.hidden = true;
      slot.cover.width = slot.cover.height = 0;
    }
    if ((!slot.wantsPlay && video.paused) || !video.requestVideoFrameCallback) reveal();
    else if (!slot.frame) slot.frame = video.requestVideoFrameCallback(reveal);
  }

  function source(slot, index, seconds) {
    ++slot.generation;
    cancelFrame(slot);
    clearTimer(slot);
    slot.index = index;
    slot.pendingSeek = null;
    const stream = slot.scene.sources[index];
    const duration = Number(slot.scene.files[0]?.duration) || 0;
    seconds = Math.max(0, Math.min(seconds, Math.max(0, duration - 0.1)));
    slot.offset = stream.offset ? seconds : 0;
    slot.resume = stream.offset ? 0 : seconds;
    slot.url = options.sourceAt(stream, seconds);
    slot.phase = "loading";
    slot.waitingAt = 0;
    slot.node.dataset.phase = "loading";
    slot.node.dataset.decoded = "false";
    slot.retry.hidden = true;
    slot.playback.pause();
    slot.video.src = slot.url;
    slot.video.load();
    if (rate !== 1) slot.playback.setPlaybackRate(rate);
    options.changed();
    armTimer(slot);
  }

  async function load(slot, id) {
    save(slot);
    if (slot.video.readyState >= 2 && slot.video.videoWidth && !slot.video.seeking) {
      slot.cover.width = Math.min(640, slot.video.videoWidth);
      slot.cover.height = Math.round(slot.cover.width * slot.video.videoHeight / slot.video.videoWidth);
      slot.cover.getContext("2d").drawImage(slot.video, 0, 0, slot.cover.width, slot.cover.height);
      slot.cover.hidden = false;
    }
    const generation = ++slot.generation;
    cancelFrame(slot);
    clearTimer(slot);
    slot.id = id;
    slot.scene = null;
    slot.midStreamRetried = false;
    slot.pendingSeek = null;
    slot.counted = false;
    slot.playedAt = 0;
    slot.url = "";
    slot.phase = "loading";
    slot.waitingAt = 0;
    slot.node.dataset.scene = id;
    slot.node.dataset.phase = "loading";
    slot.node.dataset.decoded = "false";
    slot.retry.hidden = true;
    slot.playback.pause();
    slot.video.removeAttribute("src");
    slot.video.load();
    options.changed();
    try {
      const scene = await options.getScene(id);
      if (generation !== slot.generation) return;
      if (!scene.sources.length) throw new Error("No playable stream");
      slot.scene = scene;
      source(slot, 0, options.checkpoint(scene));
      const sourceGeneration = slot.generation;
      options.getStill(id).then(frame => {
        if (frame && sourceGeneration === slot.generation && slot.node.dataset.decoded !== "true") {
          options.drawStill(slot.cover, frame, undefined, 640);
          slot.cover.hidden = false;
        }
      });
    } catch {
      if (generation === slot.generation) fail(slot, "Retry video");
    }
  }

  function replacement(slot) {
    const excluded = [options.primary(), ...slots.filter(other => other !== slot).map(other => other.id)];
    const ids = randomScenes(options.ids(), 1, [...excluded, slot.id]);
    const id = ids[0] || randomScenes(options.ids(), 1, excluded)[0];
    if (id) load(slot, id);
  }

  function mount() {
    const node = document.createElement("div");
    node.className = "view extra-view";
    const video = document.createElement("video");
    video.playsInline = true;
    const playback = options.attachPlayback(video);
    video.defaultMuted = audio.muted || oneSoundtrack || audio.volume === 0;
    applyAudio(playback);
    playback.setPlaybackRate(rate);
    video.preload = "metadata";
    video.crossOrigin = "anonymous";
    const cover = document.createElement("canvas");
    cover.width = cover.height = 0;
    cover.hidden = true;
    cover.setAttribute("aria-hidden", "true");
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "tile-retry";
    retry.hidden = true;
    retry.appendChild(options.retryIcon.cloneNode(true));
    const loader = options.loadingIcon.cloneNode(true);
    loader.classList.add("tile-loading");
    node.append(video, cover, loader, retry);
    options.root.appendChild(node);
    const slot = { node, video, playback, cover, retry, id: "", scene: null, index: 0, generation: 0,
      wantsPlay: defaultPlaying, fill: mountFrameFill(node, video), pendingSeek: null, midStreamRetried: false,
      offset: 0, resume: 0, url: "", phase: "loading", waitingAt: 0, counted: false, playedAt: 0, timer: 0, frame: 0 };
    retry.onclick = event => {
      event.stopPropagation();
      slot.wantsPlay = true;
      retrySlot(slot);
      options.changed();
    };
    video.addEventListener("loadedmetadata", () => {
      if (slot.scene && video.currentSrc === slot.url && slot.resume) {
        void playback.seek(slot.resume);
        slot.resume = 0;
      }
    });
    for (const event of ["canplay", "seeked"]) video.addEventListener(event, () => {
      if (!slot.scene || video.currentSrc !== slot.url || slot.resume || video.seeking || video.readyState < 2) return;
      clearTimer(slot);
      slot.pendingSeek = null;
      slot.waitingAt = 0;
      slot.phase = "ready";
      slot.node.dataset.phase = "ready";
      slot.retry.hidden = true;
      present(slot);
      play(slot);
      options.changed();
    });
    for (const event of ["waiting", "seeking"]) video.addEventListener(event, () => {
      if (!slot.scene || video.currentSrc !== slot.url || slot.phase === "error") return;
      slot.phase = "loading";
      slot.waitingAt = video.currentTime;
      slot.node.dataset.phase = "loading";
      if (slot.wantsPlay || video.seeking) armTimer(slot);
      options.changed();
    });
    function onPlaying() {
      if (!slot.scene || video.currentSrc !== slot.url) return;
      clearTimer(slot);
      slot.waitingAt = 0;
      slot.phase = "playing";
      slot.node.dataset.phase = "playing";
      slot.retry.hidden = true;
      if (!slot.playedAt) slot.playedAt = performance.now();
      if (!slot.counted) { slot.counted = true; options.played(slot.scene.id); }
      present(slot);
      options.changed();
    }
    video.addEventListener("playing", onPlaying);
    video.addEventListener("timeupdate", () => {
      if (slot.phase === "playing" || slot.phase === "error" || slot.resume || video.paused ||
          video.ended || video.seeking || video.readyState < 2 || video.currentTime <= slot.waitingAt) return;
      onPlaying();
    });
    video.addEventListener("pause", () => {
      if (!slot.wantsPlay) clearTimer(slot);
      save(slot);
      options.changed();
    });
    function recover() {
      if (!slot.scene || video.currentSrc !== slot.url || slot.phase === "error") return false;
      const next = options.truncatedWebmFallback(slot.scene.sources, slot.index, slot.offset,
        Number(slot.scene.files[0]?.duration), video.duration);
      if (next < 0) return false;
      source(slot, next, video.currentTime + slot.offset);
      return true;
    }
    video.addEventListener("durationchange", recover);
    video.addEventListener("ended", () => { if (!recover()) navigate(1); });
    video.addEventListener("error", () => {
      if (!slot.scene || video.currentSrc !== slot.url) return;
      const stream = slot.scene.sources[slot.index];
      const code = video.error && video.error.code;
      if (!stream?.offset && !slot.midStreamRetried && code !== 4 && (video.readyState >= 1 || video.currentTime > 0)) {
        slot.midStreamRetried = true;
        const generation = slot.generation;
        const resumeAt = position(slot);
        const failedUrl = slot.url;
        Promise.resolve(options.bypassStream?.(failedUrl)).finally(() => {
          if (generation === slot.generation && slot.scene && slot.url === failedUrl) {
            source(slot, slot.index, resumeAt);
          }
        });
        return;
      }
      const next = slot.index + 1;
      if (next < slot.scene.sources.length) source(slot, next, video.currentTime + slot.offset || slot.resume);
      else fail(slot, "Retry video");
    });
    slots.push(slot);
    return slot;
  }

  function unmount(slot, keepalive) {
    save(slot, keepalive);
    slot.fill.dispose();
    ++slot.generation;
    cancelFrame(slot);
    clearTimer(slot);
    slot.scene = null;
    slot.pendingSeek = null;
    slot.cover.width = slot.cover.height = 0;
    slot.playback.pause();
    slot.video.removeAttribute("src");
    slot.video.load();
    slot.playback.destroy();
    slot.node.remove();
  }

  function setPlaying(value) {
    defaultPlaying = value;
    slots.forEach(slot => {
      slot.wantsPlay = value;
      if (value && !suspended) {
        if (slot.phase === "error") retrySlot(slot);
        else play(slot);
      } else {
        clearTimer(slot);
        slot.playback.pause();
        present(slot);
      }
    });
    options.changed();
  }

  const progress = setInterval(() => {
    if (!document.hidden) slots.forEach(slot => save(slot));
  }, 15000);
  return {
    toggleAll, navigate, random,
    controllerAt(x, y) {
      return seekers.map(row => row.controller).find(controller => {
        const rect = controller.node.getBoundingClientRect();
        return x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
      });
    },
    neighbours: () => gridNeighbours(queue),
    openSeek, closeSeek,
    setCount(count) {
      clearSeek();
      if (count > 1 && !primaryFill) primaryFill = mountFrameFill(options.primaryController.node, options.primaryController.video);
      if (count === 1 && primaryFill) { primaryFill.dispose(); primaryFill = null; }
      while (slots.length > count - 1) unmount(slots.pop());
      while (slots.length < count - 1) { const slot = mount(); replacement(slot); }
      if (count > 1) {
        seekers.push(mountSeek(options.primaryController, 0));
        slots.forEach((slot, index) => seekers.push(mountSeek({
          node: slot.node, video: slot.video, playback: slot.playback,
          scene: () => slot.scene,
          position: () => position(slot),
          offset: () => slot.offset,
          duration: () => slotDuration(slot),
          seek: seconds => seekSlot(slot, seconds),
        }, index + 1)));
      }
      queue = count > 1 ? createGridQueue(options.ids(), [options.primary(), ...slots.map(slot => slot.id)]) : null;
      primaryFill?.refresh(); slots.forEach(slot => slot.fill.refresh());
      options.changed();
      options.neighboursChanged();
    },
    refreshLayout() {
      primaryFill?.refresh();
      slots.forEach(slot => slot.fill.refresh());
    },
    setPlaying,
    seekBy(delta) { slots.forEach(slot => seekSlot(slot, position(slot) + delta)); },
    seekFraction(fraction) { slots.forEach(slot => seekSlot(slot, fraction * slotDuration(slot))); },
    setAudio(volume, muted) {
      audio = { volume, muted };
      slots.forEach(slot => applyAudio(slot.playback));
    },
    setRate(value) { rate = value; slots.forEach(slot => slot.playback.setPlaybackRate(value)); },
    loading: () => slots.some(slot => slot.phase === "loading"),
    suspend(value) {
      suspended = value;
      slots.forEach(slot => { if (value) slot.playback.pause(); else play(slot); });
    },
    primaryChanged(id) { slots.filter(slot => slot.id === id).forEach(replacement); },
    dispose(keepalive) {
      clearSeek();
      clearInterval(progress);
      primaryFill?.dispose(); primaryFill = null;
      while (slots.length) unmount(slots.pop(), keepalive);
    },
  };
}
