import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

function cacheWorker(estimate = async () => ({ quota: 8 * 1024 ** 3, usage: 0 }), network = () => { throw new Error("Unexpected network read"); }, userAgent = "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36") {
  const data = new Map(), handlers = {};
  let chunkReads = 0;
  const cache = {
    keys: async () => [...data.keys()].map(url => ({ url })),
    match: async key => {
      const url = typeof key === "string" ? key : key.url;
      if (!url.endsWith("/index")) chunkReads++;
      return data.get(url)?.clone();
    },
    put: async (key, response) => { data.set(String(key), response); },
    delete: async key => data.delete(String(key)),
  };
  const location = new URL("https://stash.example/plugin/stash-tv/assets/media-worker.js");
  const nav = { storage: { estimate }, userAgent };
  runInNewContext(readFileSync(new URL("../plugins/stash-tv/web/media-worker.js", import.meta.url), "utf8"), {
    self: { location, navigator: nav, addEventListener: (type, handler) => { handlers[type] = handler; } },
    location, navigator: nav, caches: { open: async () => cache },
    crypto, TextEncoder, URL, Response, Headers, Uint8Array, Uint32Array, AbortController, ReadableStream, fetch: network,
  });
  return {
    fetch: (request, clientId = "default") => {
      let responded = null;
      handlers.fetch({ request, clientId, respondWith: response => { responded = response; } });
      return responded ? Promise.resolve(responded) : Promise.resolve(null);
    },
    notify: (input, clientId = "default") => {
      handlers.message({
        data: input, source: { id: clientId, url: "https://stash.example/plugin/stash-tv/assets/index.html" },
        ports: [], waitUntil: () => {},
      });
    },
    evictChunk: start => { for (const key of data.keys()) if (key.endsWith("/" + start)) data.delete(key); },
    chunkReads: () => chunkReads,
    async request(input, clientId = "default") {
      let output;
      await new Promise(resolve => handlers.message({
        data: input, source: { id: clientId, url: "https://stash.example/plugin/stash-tv/assets/index.html" },
        ports: [{ postMessage: value => { output = value; } }], waitUntil: promise => promise.then(resolve),
      }));
      if (output.error) throw new Error(output.error);
      return output.result;
    },
    used: async () => (await Promise.all([...data.entries()].filter(([key]) => !key.endsWith("/index"))
      .map(async ([, response]) => (await response.clone().arrayBuffer()).byteLength))).reduce((sum, bytes) => sum + bytes, 0),
  };
}

const urls = Array.from({ length: 6 }, (_, i) => "https://stash.example/scene/" + (i + 1) + "/stream");
const item = (index, bytes) => ({ url: urls[index], bytes, total: bytes, mime: "video/mp4", modified: "",
  signature: String(index), seconds: 0, ranges: [{ start: 0, end: bytes - 1, data: new ArrayBuffer(bytes) }] });

test("cache uses a full GiB budget and falls back when estimates are unavailable", async () => {
  for (const estimate of [undefined, async () => { throw new Error("unavailable"); }, async () => ({})]) {
    expect((await cacheWorker(estimate).request({ type: "retain", urls: [] })).limit).toBe(1024 ** 3);
  }
});

test("quota headroom preserves nearest entries and accounts for the cache itself", async () => {
  const worker = cacheWorker(async () => ({ quota: 100, usage: await worker.used() }));
  const results = [];
  for (const i of [4, 3, 2, 1, 0, 4]) results.push(await worker.request({ type: "store", urls, prepared: item(i, 24) }));
  expect(results.slice(0, 5).every(result => result.stored)).toBe(true);
  expect(results[5].stored).toBe(false);
  expect(results[5].bytes).toBe(72);
  expect(results[5].retained.map(entry => entry.signature).sort()).toEqual(["0", "1", "2"]);
});

test("unrelated origin usage can disable preparation without exceeding its quota", async () => {
  const worker = cacheWorker(async () => ({ quota: 100, usage: 90 }));
  const result = await worker.request({ type: "store", urls, prepared: item(0, 1) });
  expect(result).toMatchObject({ limit: 0, bytes: 0, count: 0, stored: false });
});

test("worker rejects prepared metadata that understates the actual encoded bytes", async () => {
  const worker = cacheWorker();
  const prepared = item(0, 16);
  prepared.bytes = 8;
  await expect(worker.request({ type: "store", urls, prepared })).rejects.toThrow("Invalid prepared stream");
  expect((await worker.request({ type: "retain", urls })).count).toBe(0);
});

test("native reads stay byte accurate across bounded chunks and in-flight eviction", async () => {
  const bytes = 4 * 1024 ** 2 + 10;
  const prepared = item(0, bytes), source = new Uint8Array(prepared.ranges[0].data);
  for (let i = 0; i < bytes; i++) source[i] = i % 251;
  const requests = [];
  const worker = cacheWorker(undefined, async (url, options) => {
    const range = options.headers.get("Range"); requests.push(range);
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range).map(Number);
    return new Response(source.slice(start, end + 1), { status: 206,
      headers: { "Content-Range": "bytes " + start + "-" + end + "/" + bytes } });
  });
  await worker.request({ type: "store", urls, prepared });
  const response = await worker.fetch({ method: "GET", destination: "video", url: urls[0], headers: new Headers({ Range: "bytes=0-" }) });
  expect(worker.chunkReads()).toBeLessThanOrEqual(1);
  worker.evictChunk(2 * 1024 ** 2);
  const actual = await response.arrayBuffer();
  const digest = async data => Buffer.from(await crypto.subtle.digest("SHA-256", data)).toString("hex");
  expect(actual.byteLength).toBe(bytes);
  expect(await digest(actual)).toBe(await digest(source));
  expect(requests).toEqual(["bytes=2097152-4194303"]);
});

test("cache misses and uncached seeks bypass the Service Worker synchronously without respondWith", async () => {
  const total = 10 * 1024 ** 2;
  const headerLen = 1024 ** 2;
  const checkpointStart = 5 * 1024 ** 2;
  const checkpointLen = 2 * 1024 ** 2;
  const prepared = {
    url: urls[0],
    bytes: headerLen + checkpointLen,
    total,
    mime: "video/mp4",
    modified: "",
    signature: "partial",
    seconds: 20,
    ranges: [
      { start: 0, end: headerLen - 1, data: new ArrayBuffer(headerLen) },
      { start: checkpointStart, end: checkpointStart + checkpointLen - 1, data: new ArrayBuffer(checkpointLen) },
    ],
  };
  const worker = cacheWorker();
  // Uncached scene bypasses SW synchronously (returns null instead of calling respondWith)
  const miss = await worker.fetch({ method: "GET", destination: "video", url: urls[1], headers: new Headers({ Range: "bytes=0-" }) });
  expect(miss).toBeNull();

  await worker.request({ type: "store", urls, prepared });
  const headerResponse = await worker.fetch({ method: "GET", destination: "video", url: urls[0], headers: new Headers({ Range: "bytes=0-" }) });
  expect(headerResponse.status).toBe(206);
  expect(headerResponse.headers.get("Content-Range")).toBe("bytes 0-" + (headerLen - 1) + "/" + total);
  expect(headerResponse.headers.get("X-Stash-TV-Cache")).toBe("hit");
  expect((await headerResponse.arrayBuffer()).byteLength).toBe(headerLen);

  const checkpointResponse = await worker.fetch({ method: "GET", destination: "video", url: urls[0], headers: new Headers({ Range: "bytes=" + checkpointStart + "-" }) });
  expect(checkpointResponse.headers.get("Content-Range")).toBe("bytes " + checkpointStart + "-" + (checkpointStart + checkpointLen - 1) + "/" + total);
  expect((await checkpointResponse.arrayBuffer()).byteLength).toBe(checkpointLen);

  // Seek into uncached gap or tail bypasses SW synchronously (no respondWith)
  const gapMiss = await worker.fetch({ method: "GET", destination: "video", url: urls[0], headers: new Headers({ Range: "bytes=" + (headerLen + 100) + "-" }) });
  expect(gapMiss).toBeNull();
  const tailMiss = await worker.fetch({ method: "GET", destination: "video", url: urls[0], headers: new Headers({ Range: "bytes=" + (checkpointStart + checkpointLen) + "-" }) });
  expect(tailMiss).toBeNull();
});

test("non-Chromium open-ended reads preserve full stream length while bounding upstream fetches to 4 MiB chunks", async () => {
  const total = 10 * 1024 ** 2;
  const cachedLen = 1024 ** 2;
  const prepared = {
    url: urls[0],
    bytes: cachedLen,
    total,
    mime: "video/mp4",
    modified: "",
    signature: "webkit-partial",
    seconds: 0,
    ranges: [{ start: 0, end: cachedLen - 1, data: new ArrayBuffer(cachedLen) }],
  };
  const upstreamRanges = [];
  const worker = cacheWorker(
    undefined,
    async (url, options) => {
      const range = options.headers.get("Range");
      upstreamRanges.push(range);
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range).map(Number);
      return new Response(new Uint8Array(end - start + 1), {
        status: 206,
        headers: { "Content-Range": "bytes " + start + "-" + end + "/" + total },
      });
    },
    "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.0.0 Mobile/15E148 Safari/604.1",
  );
  await worker.request({ type: "store", urls, prepared });
  const response = await worker.fetch({ method: "GET", destination: "video", url: urls[0], headers: new Headers({ Range: "bytes=0-" }) });
  expect(response.headers.get("Content-Range")).toBe("bytes 0-" + (total - 1) + "/" + total);
  expect((await response.arrayBuffer()).byteLength).toBe(total);
  // Upstream continuation fetches must each be <= 4 MiB so no HTTP/1.1 socket stays pinned
  expect(upstreamRanges).toEqual([
    "bytes=1048576-5242879",
    "bytes=5242880-9437183",
    "bytes=9437184-10485759",
  ]);
});

test("active message aborts open streams for inactive videos immediately", async () => {
  const total = 12 * 1024 ** 2;
  const cachedLen = 1024 ** 2;
  const prepared = {
    url: urls[0],
    bytes: cachedLen,
    total,
    mime: "video/mp4",
    modified: "",
    signature: "abort-test",
    seconds: 0,
    ranges: [{ start: 0, end: cachedLen - 1, data: new ArrayBuffer(cachedLen) }],
  };
  let aborted = false;
  const worker = cacheWorker(
    undefined,
    async (url, options) => {
      options.signal.addEventListener("abort", () => { aborted = true; });
      return new Response(new ReadableStream({
        pull() { return new Promise(() => {}); },
      }), {
        status: 206,
        headers: { "Content-Range": "bytes 1048576-5242879/" + total },
      });
    },
    "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
  );
  await worker.request({ type: "store", urls, prepared });
  const response = await worker.fetch({ method: "GET", destination: "video", url: urls[0], headers: new Headers({ Range: "bytes=0-" }) });
  const reader = response.body.getReader();
  await reader.read(); // read cached chunk
  const pending = reader.read().catch(() => "errored"); // starts upstream fetch
  await new Promise(r => setTimeout(r, 10));
  worker.notify({ type: "active", urls: [urls[1]] });
  expect(await pending).toBe("errored");
  expect(aborted).toBe(true);
});

test("one tab cannot abort another tab's active stream or evict its retained cache", async () => {
  const total = 10 * 1024 ** 2;
  const cachedLen = 1024 ** 2;
  const preparedA = {
    url: urls[0],
    bytes: cachedLen,
    total,
    mime: "video/mp4",
    modified: "",
    signature: "tab-a",
    seconds: 0,
    ranges: [{ start: 0, end: cachedLen - 1, data: new ArrayBuffer(cachedLen) }],
  };
  let abortedA = false;
  let releaseUpstreamA;
  const worker = cacheWorker(
    undefined,
    async (url, options) => {
      options.signal.addEventListener("abort", () => { abortedA = true; });
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(options.headers.get("Range")).map(Number);
      await new Promise(resolve => { releaseUpstreamA = resolve; });
      return new Response(new Uint8Array(end - start + 1), {
        status: 206,
        headers: { "Content-Range": "bytes " + start + "-" + end + "/" + total },
      });
    },
    "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.0.0 Mobile/15E148 Safari/604.1",
  );
  await worker.request({ type: "store", urls: [urls[0]], prepared: preparedA }, "tab-a");
  const responseA = await worker.fetch({ method: "GET", destination: "video", url: urls[0], headers: new Headers({ Range: "bytes=0-" }) }, "tab-a");
  const readerA = responseA.body.getReader();
  await readerA.read();
  const pendingA = readerA.read();
  await new Promise(r => setTimeout(r, 10));
  // Tab B updates its active streams and retains its own URLs; Tab A must stay untouched.
  worker.notify({ type: "active", urls: [urls[1]] }, "tab-b");
  const retainedB = await worker.request({ type: "retain", urls: [urls[1]], activeUrls: [urls[1]] }, "tab-b");
  expect(abortedA).toBe(false);
  expect(retainedB.count).toBe(1);
  releaseUpstreamA();
  const chunk = await pendingA;
  expect(chunk.done).toBe(false);
  expect(chunk.value.byteLength).toBeGreaterThan(0);
  await readerA.cancel();
});

test("upstream continuation fetches enforce a global concurrency cap of four", async () => {
  const total = 6 * 1024 ** 2;
  const cachedLen = 1024 ** 2;
  let activeFetches = 0, maxConcurrent = 0;
  const resolvers = [];
  const worker = cacheWorker(
    undefined,
    async (url, options) => {
      activeFetches++;
      maxConcurrent = Math.max(maxConcurrent, activeFetches);
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(options.headers.get("Range")).map(Number);
      await new Promise(resolve => resolvers.push(resolve));
      activeFetches--;
      return new Response(new Uint8Array(end - start + 1), {
        status: 206,
        headers: { "Content-Range": "bytes " + start + "-" + end + "/" + total },
      });
    },
    "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.0.0 Mobile/15E148 Safari/604.1",
  );
  for (let i = 0; i < 6; i++) {
    await worker.request({
      type: "store",
      urls,
      prepared: {
        url: urls[i], bytes: cachedLen, total, mime: "video/mp4", modified: "",
        signature: "cap-" + i, seconds: 0,
        ranges: [{ start: 0, end: cachedLen - 1, data: new ArrayBuffer(cachedLen) }],
      },
    });
  }
  const reads = [];
  const readers = [];
  for (let i = 0; i < 6; i++) {
    const res = await worker.fetch({ method: "GET", destination: "video", url: urls[i], headers: new Headers({ Range: "bytes=0-" }) });
    const r = res.body.getReader();
    readers.push(r);
    await r.read(); // consume cached 1 MiB
    reads.push(r.read()); // trigger upstream continuation
  }
  await new Promise(r => setTimeout(r, 20));
  expect(maxConcurrent).toBe(4);
  expect(activeFetches).toBe(4);
  while (resolvers.length || activeFetches > 0) {
    while (resolvers.length) resolvers.shift()();
    await new Promise(r => setTimeout(r, 10));
  }
  await Promise.all(reads);
  await Promise.all(readers.map(r => r.cancel()));
});

test("upstream continuation streams first bytes immediately without waiting for the full 4 MiB range", async () => {
  const total = 8 * 1024 ** 2;
  const cachedLen = 1024 ** 2;
  const firstChunk = new Uint8Array(64 * 1024).fill(7);
  let releaseRest;
  const worker = cacheWorker(
    undefined,
    async (url, options) => {
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(options.headers.get("Range")).map(Number);
      const restLen = end - start + 1 - firstChunk.byteLength;
      let sentFirst = false;
      const body = new ReadableStream({
        async pull(controller) {
          if (!sentFirst) {
            sentFirst = true;
            controller.enqueue(firstChunk);
            return;
          }
          await new Promise(resolve => { releaseRest = resolve; });
          controller.enqueue(new Uint8Array(restLen));
          controller.close();
        },
      });
      return new Response(body, {
        status: 206,
        headers: { "Content-Range": "bytes " + start + "-" + end + "/" + total },
      });
    },
    "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.0.0 Mobile/15E148 Safari/604.1",
  );
  await worker.request({
    type: "store",
    urls,
    prepared: {
      url: urls[0], bytes: cachedLen, total, mime: "video/mp4", modified: "",
      signature: "stream-ttfb", seconds: 0,
      ranges: [{ start: 0, end: cachedLen - 1, data: new ArrayBuffer(cachedLen) }],
    },
  });
  const res = await worker.fetch({ method: "GET", destination: "video", url: urls[0], headers: new Headers({ Range: "bytes=0-" }) });
  const reader = res.body.getReader();
  await reader.read(); // cached prefix
  const firstUpstream = await reader.read(); // must resolve immediately before releaseRest!
  expect(firstUpstream.done).toBe(false);
  expect(firstUpstream.value.byteLength).toBe(64 * 1024);
  expect(firstUpstream.value[0]).toBe(7);
  releaseRest?.();
  await reader.cancel();
});

test("speculative store in one tab cannot evict another live tab's retained range under tight quota", async () => {
  const worker = cacheWorker(async () => ({ quota: 40, usage: await worker.used() }));
  const storedA = await worker.request({ type: "store", urls: [urls[0]], prepared: item(0, 24) }, "tab-a");
  expect(storedA.stored).toBe(true);
  // Quota * 0.8 = 32 bytes; Tab B's 24-byte entry cannot fit alongside Tab A's 24-byte retained entry.
  const storedB = await worker.request({ type: "store", urls: [urls[1]], prepared: item(1, 24) }, "tab-b");
  expect(storedB.stored).toBe(false);
  const hitA = await worker.fetch({ method: "GET", destination: "video", url: urls[0], headers: new Headers({ Range: "bytes=0-" }) }, "tab-a");
  expect(hitA).not.toBeNull();
  expect(hitA.headers.get("X-Stash-TV-Cache")).toBe("hit");
});
