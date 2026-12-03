const CACHE = "stash-tv-media-v1";
const LIMIT = 1024 * 1024 * 1024;
const ITEM_LIMIT = 64 * 1024 * 1024;
const CHUNK = 2 * 1024 * 1024;
const UPSTREAM_CHUNK = 4 * 1024 * 1024;
const MAX_LARGE_STREAMS_PER_URL = 2;
const MAX_UPSTREAM_CONCURRENCY = 4;
const TTL = 10 * 60 * 1000;
const root = new URL("./_media/", self.location.href);
let writes = Promise.resolve();
let cachePromise = null;
let indexMap = null;
let indexLoad = null;
const urlMap = new Map();
const activeStreams = new Map();
const clientWanted = new Map();
const bypassedRevisions = new Map();
let upstreamInFlight = 0;
const upstreamQueue = [];

function openCache() { return cachePromise ||= caches.open(CACHE); }
async function hash(url) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url));
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
function key(id, part = "index") { return new URL(id + "/" + part, root).href; }
function rangeKey(entry, range) {
  return key(entry.id, (entry.revision ? entry.revision + "/" : "") + range.start);
}

function acquireUpstream(signal) {
  if (signal.aborted) return Promise.reject(new Error("Stream aborted"));
  if (upstreamInFlight < MAX_UPSTREAM_CONCURRENCY) {
    upstreamInFlight++;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject };
    const onAbort = () => {
      const idx = upstreamQueue.indexOf(waiter);
      if (idx >= 0) upstreamQueue.splice(idx, 1);
      reject(new Error("Stream aborted"));
    };
    waiter.onAbort = onAbort;
    waiter.signal = signal;
    signal.addEventListener("abort", onAbort, { once: true });
    upstreamQueue.push(waiter);
  });
}
function releaseUpstream() {
  upstreamInFlight = Math.max(0, upstreamInFlight - 1);
  while (upstreamInFlight < MAX_UPSTREAM_CONCURRENCY && upstreamQueue.length) {
    const waiter = upstreamQueue.shift();
    waiter.signal.removeEventListener("abort", waiter.onAbort);
    if (waiter.signal.aborted) continue;
    upstreamInFlight++;
    waiter.resolve();
    return;
  }
}

function abortInactiveStreams(clientId, keepUrls) {
  const byUrl = activeStreams.get(clientId);
  if (!byUrl) return;
  const keep = new Set(keepUrls || []);
  for (const [streamUrl, set] of [...byUrl.entries()]) {
    if (keep.has(streamUrl)) continue;
    for (const handle of [...set]) handle.abort();
  }
}
function abortClientUrlStreams(clientId, streamUrl) {
  const set = activeStreams.get(clientId)?.get(streamUrl);
  if (!set) return;
  for (const handle of [...set]) handle.abort();
}
function markBypass(clientId, streamUrl, revision) {
  if (!streamUrl || !revision) return;
  let map = bypassedRevisions.get(clientId);
  if (!map) { map = new Map(); bypassedRevisions.set(clientId, map); }
  map.set(streamUrl, revision);
}
function isBypassed(clientId, streamUrl, revision) {
  return !!revision && bypassedRevisions.get(clientId)?.get(streamUrl) === revision;
}
function trackStream(clientId, streamUrl, handle) {
  let byUrl = activeStreams.get(clientId);
  if (!byUrl) { byUrl = new Map(); activeStreams.set(clientId, byUrl); }
  let set = byUrl.get(streamUrl);
  if (!set) { set = new Set(); byUrl.set(streamUrl, set); }
  if (handle.large) {
    const existing = [...set].filter(item => item.large);
    while (existing.length >= MAX_LARGE_STREAMS_PER_URL) existing.shift().abort();
  }
  set.add(handle);
  return () => {
    set.delete(handle);
    if (!set.size) byUrl.delete(streamUrl);
    if (!byUrl.size) activeStreams.delete(clientId);
  };
}
async function collectWanted(clientId, ownWanted) {
  clientWanted.set(clientId, ownWanted);
  if (self.clients?.matchAll) {
    try {
      const live = new Set((await self.clients.matchAll({ type: "window" })).map(c => c.id));
      for (const id of [...clientWanted.keys()]) {
        if (id !== clientId && id !== "default" && !live.has(id)) clientWanted.delete(id);
      }
    } catch {}
  }
  const otherWanted = new Set();
  const combined = [];
  const seen = new Set();
  // Protect other live tabs' retained entries first so a speculative write in one tab
  // cannot evict a range another live tab is actively relying on.
  for (const [otherClient, list] of clientWanted) {
    if (otherClient === clientId) continue;
    for (const id of list) {
      otherWanted.add(id);
      if (!seen.has(id)) { seen.add(id); combined.push(id); }
    }
  }
  for (const id of ownWanted) {
    if (!seen.has(id)) { seen.add(id); combined.push(id); }
  }
  return { wanted: combined, otherWanted };
}
async function entries(cache) {
  const keys = await cache.keys();
  const indexes = keys.filter(request => request.url.endsWith("/index"));
  return Promise.all(indexes.map(async request => ({ ...(await (await cache.match(request)).json()), key: request.url })));
}
async function loadIndexes(cache) {
  if (indexMap) return indexMap;
  if (!indexLoad) indexLoad = entries(cache).then(list => {
    indexMap = new Map(list.map(entry => [entry.id, entry]));
    return indexMap;
  }).finally(() => { indexLoad = null; });
  return indexLoad;
}
async function syncUrlMap(urlList) {
  if (!indexMap) return;
  for (const [mappedUrl, mappedEntry] of urlMap) {
    const current = indexMap.get(mappedEntry.id);
    if (!current || current.revision !== mappedEntry.revision) urlMap.delete(mappedUrl);
  }
  for (const rawUrl of urlList || []) {
    if (typeof rawUrl !== "string") continue;
    const id = await hash(rawUrl);
    const entry = indexMap.get(id);
    if (entry) urlMap.set(rawUrl, entry);
    else urlMap.delete(rawUrl);
  }
}
async function remove(cache, entry) {
  indexMap?.delete(entry.id);
  for (const [mappedUrl, mappedEntry] of urlMap) if (mappedEntry.id === entry.id) urlMap.delete(mappedUrl);
  await Promise.all([cache.delete(entry.key), ...entry.ranges.map(range => cache.delete(rangeKey(entry, range)))]);
}
async function budget(cache) {
  try {
    const { quota, usage } = await navigator.storage.estimate();
    if (Number.isFinite(quota) && quota > 0 && Number.isFinite(usage)) {
      const cached = (await entries(cache)).reduce((sum, entry) => sum + entry.bytes, 0);
      return Math.max(0, Math.min(LIMIT, Math.floor(quota * 0.8 - Math.max(0, usage - cached))));
    }
  } catch {}
  return LIMIT;
}
async function prune(cache, wanted, limit, slots = 4, ownWanted = wanted) {
  const list = (await entries(cache)).sort((a, b) => wanted
    ? wanted.indexOf(a.id) - wanted.indexOf(b.id) : b.stored - a.stored);
  let bytes = 0, count = 0;
  const keep = new Set(), retained = [];
  for (const entry of list) {
    if (Date.now() - entry.stored > TTL || (wanted && !wanted.includes(entry.id)) ||
        bytes + entry.bytes > limit || count >= slots) await remove(cache, entry);
    else {
      bytes += entry.bytes; count++;
      keep.add(entry.key);
      for (const range of entry.ranges) keep.add(rangeKey(entry, range));
      retained.push({
        id: entry.id,
        urlIndex: ownWanted ? ownWanted.indexOf(entry.id) : -1,
        signature: entry.signature,
        seconds: entry.seconds,
        stored: entry.stored,
      });
    }
  }
  for (const request of await cache.keys()) if (!keep.has(request.url)) await cache.delete(request.url);
  return { bytes, count, retained };
}
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("message", event => {
  if (!event.source?.url?.startsWith(new URL("./", self.location.href).href)) return;
  const input = event.data;
  const clientId = event.source?.id || "default";
  if (input?.type === "active") {
    abortInactiveStreams(clientId, input.urls);
    if (input.close) {
      clientWanted.delete(clientId);
      bypassedRevisions.delete(clientId);
    } else if (Array.isArray(input.urls) && input.urls.length) {
      openCache().then(loadIndexes).then(() => syncUrlMap(input.urls)).catch(() => {});
    }
    return;
  }
  if (input?.type === "bypass" && typeof input.url === "string") {
    abortClientUrlStreams(clientId, input.url);
    const port = event.ports[0];
    const current = urlMap.get(input.url);
    const done = current?.revision
      ? Promise.resolve(markBypass(clientId, input.url, current.revision))
      : openCache().then(loadIndexes).then(async () => {
          const entry = indexMap?.get(await hash(input.url));
          if (entry?.revision) markBypass(clientId, input.url, entry.revision);
        }).catch(() => {});
    event.waitUntil(done.finally(() => port?.postMessage({ result: { bypassed: true } })));
    return;
  }
  const port = event.ports[0];
  if (!port) return;
  if (input?.type === "retain" && Array.isArray(input.activeUrls)) abortInactiveStreams(clientId, input.activeUrls);
  writes = writes.catch(() => {}).then(async () => {
    const cache = await openCache();
    await loadIndexes(cache);
    const limit = await budget(cache);
    const ownWanted = await Promise.all((input.urls || []).slice(0, 16).map(hash));
    const { wanted, otherWanted } = await collectWanted(clientId, ownWanted);
    const slots = Math.max(4, wanted.length);
    const mapUrls = [...(input.urls || []), ...(input.activeUrls || [])];
    if (input.type === "retain") {
      const stats = await prune(cache, wanted, limit, slots, ownWanted);
      await syncUrlMap(mapUrls);
      return { ...stats, limit };
    }
    if (input.type === "store") {
      const value = input.prepared;
      const url = new URL(value.url);
      if (url.origin !== self.location.origin || !/\/scene\/\d+\/stream$/.test(url.pathname) ||
          !Number.isSafeInteger(value.bytes) || value.bytes <= 0 || value.bytes > ITEM_LIMIT ||
          value.ranges.reduce((sum, range) => sum + range.data.byteLength, 0) !== value.bytes ||
          value.ranges.some(range => range.end - range.start + 1 !== range.data.byteLength || range.start < 0 || range.end >= value.total))
        throw new Error("Invalid prepared stream");
      const id = await hash(url.href);
      const priority = wanted.indexOf(id);
      const higher = (await entries(cache)).filter(entry => entry.id !== id &&
        Date.now() - entry.stored <= TTL &&
        (otherWanted.has(entry.id) || (wanted.includes(entry.id) && wanted.indexOf(entry.id) < priority)));
      if (priority < 0 || higher.length >= slots || higher.reduce((sum, entry) => sum + entry.bytes, 0) + value.bytes > limit) {
        const stats = await prune(cache, wanted, limit, slots, ownWanted);
        await syncUrlMap(mapUrls);
        return { ...stats, limit, stored: false };
      }
      const old = await cache.match(key(id));
      if (old) await remove(cache, { ...(await old.json()), key: key(id) });
      const revision = crypto.getRandomValues(new Uint32Array(4)).join("-");
      const entry = { id, revision, ranges: [] };
      await prune(cache, wanted, limit - value.bytes, slots - 1, ownWanted);
      try {
        for (const range of value.ranges) for (let offset = 0; offset < range.data.byteLength; offset += CHUNK) {
          const data = new Uint8Array(range.data, offset, Math.min(CHUNK, range.data.byteLength - offset));
          const part = { start: range.start + offset, end: range.start + offset + data.byteLength - 1 };
          entry.ranges.push(part);
          await cache.put(rangeKey(entry, part), new Response(data));
        }
        const record = { id, revision, total: value.total, mime: value.mime,
          modified: value.modified, ranges: entry.ranges, bytes: value.bytes, signature: value.signature, seconds: value.seconds, stored: Date.now() };
        await cache.put(key(id), new Response(JSON.stringify(record),
        { headers: { "Content-Type": "application/json" } }));
        const mapped = { ...record, key: key(id) };
        indexMap?.set(id, mapped);
        urlMap.set(url.href, mapped);
      } catch (error) {
        await remove(cache, { ...entry, key: key(id) });
        throw error;
      }
    }
    const stats = await prune(cache, wanted, limit, slots, ownWanted);
    await syncUrlMap(mapUrls);
    return { ...stats, limit, stored: true };
  });
  event.waitUntil(writes.then(result => port.postMessage({ result }), error => port.postMessage({ error: error.message })));
});

// Stream a bounded (<=4 MiB) upstream fetch into a local chunk queue as bytes arrive:
// downstream consumers receive the very first bytes with zero stall while the background
// pump drains the bounded chunk and releases the HTTP/1.1 socket even under backpressure.
function startUpstreamPump(requestUrl, baseHeaders, startByte, endByte, entry, signal) {
  const expectedLen = endByte - startByte + 1;
  const chunks = [];
  let done = false;
  let error = null;
  let reader = null;
  let waiter = null;
  let consumed = 0;
  const wake = () => {
    if (!waiter) return;
    const fn = waiter;
    waiter = null;
    fn();
  };
  const cancel = () => {
    if (!error) error = new Error("Stream aborted");
    done = true;
    chunks.length = 0;
    reader?.cancel().catch(() => {});
    wake();
  };
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });

  (async () => {
    try {
      await acquireUpstream(signal);
    } catch (err) {
      error ||= err;
      done = true;
      wake();
      return;
    }
    try {
      const headers = new Headers(baseHeaders);
      headers.set("Range", "bytes=" + startByte + "-" + endByte);
      const response = await fetch(requestUrl, { headers, credentials: "same-origin", signal });
      if (response.status !== 206 ||
          response.headers.get("Content-Range") !== "bytes " + startByte + "-" + endByte + "/" + entry.total ||
          (response.headers.get("Last-Modified") || "") !== entry.modified) {
        response.body?.cancel().catch(() => {});
        throw new Error("Original stream changed");
      }
      reader = response.body.getReader();
      let received = 0;
      while (true) {
        if (signal.aborted) throw new Error("Stream aborted");
        const next = await reader.read();
        if (next.done) break;
        if (next.value?.byteLength) {
          received += next.value.byteLength;
          if (received > expectedLen) throw new Error("Oversized original stream");
          chunks.push(next.value);
          wake();
        }
      }
      if (received !== expectedLen) throw new Error("Incomplete original stream");
      done = true;
      wake();
    } catch (err) {
      error ||= err;
      done = true;
      wake();
    } finally {
      const active = reader;
      reader = null;
      active?.cancel().catch(() => {});
      releaseUpstream();
    }
  })();

  return {
    start: startByte,
    end: endByte,
    expectedLen,
    consumed: () => consumed,
    isDone: () => done && !error,
    async read() {
      while (!chunks.length) {
        if (error) throw error;
        if (done) return null;
        await new Promise(resolve => { waiter = resolve; });
      }
      const next = chunks.shift();
      consumed += next.byteLength;
      return next;
    },
    cancel,
  };
}

self.addEventListener("fetch", event => {
  const request = event.request;
  const url = new URL(request.url);
  const match = /^bytes=(\d+)-(\d*)$/.exec(request.headers.get("Range") || "");
  if (request.method !== "GET" || request.destination !== "video" || !match ||
      url.origin !== self.location.origin || !/\/scene\/\d+\/stream$/.test(url.pathname)) return;
  // Bypass the Service Worker synchronously on cache misses and uncached seeks so
  // native media loaders (especially iOS/WebKit over HTTP/1.1) never leak SW fetches.
  const clientId = event.clientId || "default";
  const entry = urlMap.get(url.href);
  if (!entry || Date.now() - entry.stored > TTL || isBypassed(clientId, url.href, entry.revision)) return;
  const ifRange = request.headers.get("If-Range");
  if (ifRange && ifRange !== entry.modified) return;
  const start = Number(match[1]);
  const requestedEnd = match[2] ? Math.min(Number(match[2]), entry.total - 1) : entry.total - 1;
  if (start > requestedEnd) return;
  const ranges = entry.ranges.filter(range => range.end >= start && range.start <= requestedEnd).sort((a, b) => a.start - b.start);
  if (!ranges.length || ranges[0].start > start) return;
  let end = requestedEnd;
  if (!match[2]) {
    // Chromium natively follows bounded 206 responses with a native Range read for the tail,
    // avoiding JS ReadableStream pumping; WebKit/GStreamer treats shorter open-ended 206
    // responses as EOS, so preserve full length while fetching upstream in bounded chunks.
    const chromium = /\b(?:Chrome|Chromium|Edg|OPR)\//.test(self.navigator?.userAgent || "");
    if (chromium) {
      end = Math.min(requestedEnd, ranges[0].end);
      for (let i = 1; i < ranges.length && ranges[i].start <= end + 1; i++)
        end = Math.min(requestedEnd, Math.max(end, ranges[i].end));
    }
  }
  event.respondWith((async () => {
    const cache = await openCache();
    const controller = new AbortController();
    let cursor = start, pump = null, nextPump = null, closed = false, cachedChunks = 0;
    let untrack = () => {};
    const abort = () => {
      if (closed) return;
      closed = true;
      untrack();
      controller.abort();
      pump?.cancel();
      pump = null;
      nextPump?.cancel();
      nextPump = null;
    };
    const maybePrefetchNext = () => {
      if (!pump || nextPump || closed || controller.signal.aborted) return;
      if (!pump.isDone() && pump.consumed() < pump.expectedLen * 0.25) return;
      if (upstreamInFlight >= MAX_UPSTREAM_CONCURRENCY - 1 || upstreamQueue.length) return;
      const aheadStart = pump.end + 1;
      if (aheadStart > end) return;
      if (ranges.some(range => range.start <= aheadStart && range.end >= aheadStart)) return;
      const nextCached = ranges.find(range => range.start > aheadStart);
      const aheadGapEnd = nextCached ? Math.min(end, nextCached.start - 1) : end;
      const aheadEnd = Math.min(aheadGapEnd, aheadStart + UPSTREAM_CHUNK - 1);
      if (aheadEnd >= aheadStart) {
        nextPump = startUpstreamPump(request.url, request.headers, aheadStart, aheadEnd, entry, controller.signal);
      }
    };
    untrack = trackStream(clientId, url.href, { abort, large: end - start + 1 > UPSTREAM_CHUNK });
    if (request.signal) {
      if (request.signal.aborted) abort();
      else request.signal.addEventListener("abort", abort, { once: true });
    }
    const stream = new ReadableStream({
      async pull(output) {
        try {
          if (closed || controller.signal.aborted) { output.error(new Error("Stream aborted")); return; }
          if (pump) {
            const value = await pump.read();
            if (value) {
              cursor += value.byteLength;
              maybePrefetchNext();
              output.enqueue(value);
              return;
            }
            const promoted = nextPump && nextPump.start === cursor ? nextPump : null;
            if (nextPump && nextPump !== promoted) nextPump.cancel();
            pump = promoted;
            nextPump = null;
            if (pump) {
              const prefetched = await pump.read();
              if (prefetched) {
                cursor += prefetched.byteLength;
                maybePrefetchNext();
                output.enqueue(prefetched);
                return;
              }
              pump = null;
            }
          }
          if (cursor > end) { closed = true; untrack(); output.close(); return; }
          const chunk = ranges.find(range => range.start <= cursor && range.end >= cursor);
          if (chunk) {
            const last = Math.min(end, chunk.end);
            const response = await cache.match(rangeKey(entry, chunk));
            if (response) {
              const data = new Uint8Array(await response.arrayBuffer());
              if (data.byteLength !== chunk.end - chunk.start + 1) throw new Error("Incomplete cached range");
              const slice = data.subarray(cursor - chunk.start, last - chunk.start + 1);
              cachedChunks++;
              cursor = last + 1;
              // When finishing a multi-chunk cached startup block (>=2 chunks), start the first live
              // upstream chunk while the browser decodes this final cached chunk so handoff has zero stall.
              if (cachedChunks >= 2 && !nextPump && !pump && cursor <= end &&
                  !controller.signal.aborted && upstreamInFlight < MAX_UPSTREAM_CONCURRENCY - 1 &&
                  !upstreamQueue.length && !ranges.some(range => range.start <= cursor && range.end >= cursor)) {
                const nextCached = ranges.find(range => range.start > cursor);
                const aheadGapEnd = nextCached ? Math.min(end, nextCached.start - 1) : end;
                const aheadEnd = Math.min(aheadGapEnd, cursor + UPSTREAM_CHUNK - 1);
                if (aheadEnd >= cursor) {
                  nextPump = startUpstreamPump(request.url, request.headers, cursor, aheadEnd, entry, controller.signal);
                }
              }
              output.enqueue(slice);
              return;
            }
          }
          if (nextPump && nextPump.start === cursor) {
            pump = nextPump;
            nextPump = null;
          } else {
            if (nextPump) { nextPump.cancel(); nextPump = null; }
            const next = ranges.find(range => range.start > cursor);
            const gapEnd = chunk ? Math.min(end, chunk.end) : next ? Math.min(end, next.start - 1) : end;
            const last = Math.min(gapEnd, cursor + UPSTREAM_CHUNK - 1);
            pump = startUpstreamPump(request.url, request.headers, cursor, last, entry, controller.signal);
          }
          const value = await pump.read();
          if (!value) throw new Error("Empty original stream");
          cursor += value.byteLength;
          maybePrefetchNext();
          output.enqueue(value);
        } catch (error) {
          // If an upstream continuation failed mid-body, record a per-client bypass for this
          // revision so automatic native recovery bypasses the Service Worker even after `active` syncs.
          if (!controller.signal.aborted && entry.revision) {
            markBypass(clientId, url.href, entry.revision);
          }
          abort();
          output.error(error);
        }
      },
      cancel() { abort(); },
    });
    const headers = { "Content-Type": entry.mime, "Accept-Ranges": "bytes", "Cache-Control": "no-store",
      "Content-Range": "bytes " + start + "-" + end + "/" + entry.total,
      "Content-Length": String(end - start + 1), "X-Stash-TV-Cache": "hit" };
    if (entry.modified) headers["Last-Modified"] = entry.modified;
    return new Response(stream, { status: 206, headers });
  })().catch(() => fetch(request)));
});
