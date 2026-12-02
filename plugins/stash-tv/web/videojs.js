import { playbackFeature, playbackRateFeature, volumeFeature } from "@videojs/core/dom";
import { combine, createStore } from "@videojs/store";

const playback = combine(playbackFeature, playbackRateFeature, volumeFeature);

export function attachPlayback(video) {
  const store = createStore()(playback);
  store.attach({ media: video, container: null });
  let seekController = null;
  let destroyed = false;

  function abortSeek() {
    if (!seekController) return;
    seekController.abort();
    seekController = null;
  }

  function waitEvent(type, signal) {
    return new Promise((resolve) => {
      if (signal.aborted) { resolve(false); return; }
      const done = (ok) => {
        video.removeEventListener(type, onEvent);
        signal.removeEventListener("abort", onAbort);
        resolve(ok);
      };
      const onEvent = () => done(true);
      const onAbort = () => done(false);
      video.addEventListener(type, onEvent, { once: true });
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  video.addEventListener("emptied", abortSeek);

  return {
    play: () => store.play(),
    pause: () => store.pause(),
    setPlaybackRate: (rate) => store.setPlaybackRate(rate),
    setVolume: (volume) => store.setVolume(volume),
    setMuted: (muted) => store.setMuted(muted),
    subscribe: (listener) => store.subscribe(listener),
    async seek(time) {
      abortSeek();
      if (destroyed || (!video.currentSrc && !video.getAttribute("src"))) return video.currentTime;
      const controller = new AbortController();
      seekController = controller;
      const { signal } = controller;
      try {
        if (video.readyState < 1) {
          if (!(await waitEvent("loadedmetadata", signal))) return video.currentTime;
        }
        if (signal.aborted || destroyed) return video.currentTime;
        const limit = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Infinity;
        const clamped = Math.max(0, Math.min(Number(time) || 0, limit));
        if (Math.abs(video.currentTime - clamped) <= 0.001 && !video.seeking) return video.currentTime;
        video.currentTime = clamped;
        await waitEvent("seeked", signal);
        return video.currentTime;
      } finally {
        if (seekController === controller) seekController = null;
      }
    },
    destroy() {
      destroyed = true;
      abortSeek();
      video.removeEventListener("emptied", abortSeek);
      store.destroy();
    },
  };
}
