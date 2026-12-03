import { createFile, DataStream } from "./mp4box-parser.js?v=2.4.1";

const ITEM_LIMIT = 64 * 1024 * 1024;
const INDEX_LIMIT = 12 * 1024 * 1024;
const PAGE = 1024 * 1024;
const STARTUP_SECONDS = 6;
const STARTUP_BYTES = 24 * 1024 * 1024;
const RANGE_LOOKBEHIND = 128 * 1024;
let active = null;

export function scanTopLevelBox(data, rangeStart, boxCursor, fileSize) {
  const bytes = new Uint8Array(data);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rangeEnd = rangeStart + bytes.byteLength;
  let cursor = boxCursor;
  let spanning = null;
  while (cursor >= rangeStart && cursor + 8 <= rangeEnd) {
    const rel = cursor - rangeStart;
    const size32 = view.getUint32(rel, false);
    const type = String.fromCharCode(
      bytes[rel + 4], bytes[rel + 5], bytes[rel + 6], bytes[rel + 7],
    );
    let boxSize;
    if (size32 === 0) {
      boxSize = fileSize - cursor;
    } else if (size32 === 1) {
      if (cursor + 16 > rangeEnd) break;
      const hi = view.getUint32(rel + 8, false);
      const lo = view.getUint32(rel + 12, false);
      boxSize = hi * 4294967296 + lo;
      if (boxSize < 16) return { cursor, spanning: null };
    } else if (size32 < 8) {
      return { cursor, spanning: null };
    } else {
      boxSize = size32;
    }
    const boxEnd = Math.min(fileSize, cursor + boxSize);
    if (boxEnd <= cursor) return { cursor, spanning: null };
    if (boxEnd > rangeEnd) {
      spanning = { type, start: cursor, end: boxEnd };
      return { cursor: boxEnd, spanning };
    }
    cursor = boxEnd;
  }
  return { cursor, spanning };
}

export function planNextIndexEnd(nextOffset, fileSize, remainingBudget, spanning, page = PAGE) {
  const limitEnd = Math.min(fileSize, nextOffset + Math.max(1, remainingBudget));
  if (spanning && nextOffset >= spanning.start && nextOffset < spanning.end) {
    if (spanning.type === "moov") {
      // Fetch the entire remaining moov atom in one request instead of sequential 1 MiB slices.
      return Math.min(limitEnd, spanning.end) - 1;
    }
    if (spanning.type === "free" || spanning.type === "wide" || spanning.type === "skip") {
      // Cross leading padding plus one page of the following atom in a single read.
      return Math.min(limitEnd, spanning.end + page) - 1;
    }
  }
  // After jumping past mdat to a tail moov, fetch the entire remaining tail in one shot if it fits.
  if (nextOffset > 0 && fileSize - nextOffset <= remainingBudget) {
    return fileSize - 1;
  }
  return Math.min(limitEnd, nextOffset + page) - 1;
}

function trackShift(track, movieTimescale) {
  const edits = track.edts?.elst.entries || [];
  if (!edits.length) return 0;
  if (edits.some(edit => edit.media_rate_integer !== 1 || edit.media_rate_fraction !== 0) ||
      edits.slice(0, -1).some(edit => edit.media_time !== -1) || edits.at(-1).media_time < 0)
    throw new Error("Unsupported edit list");
  const lead = edits.slice(0, -1).reduce((seconds, edit) => seconds + edit.segment_duration / movieTimescale, 0);
  return edits.at(-1).media_time / track.mdia.mdhd.timescale - lead;
}

function uncoveredBytes(sortedRanges, start, end) {
  if (end < start) return 0;
  let cursor = start, missing = 0;
  for (const range of sortedRanges) {
    if (range.end < cursor) continue;
    if (range.start > end) break;
    if (range.start > cursor) missing += range.start - cursor;
    cursor = Math.max(cursor, range.end + 1);
  }
  if (cursor <= end) missing += end - cursor + 1;
  return missing;
}

async function prepare(input, signal) {
  const url = new URL(input.url);
  if (url.origin !== location.origin || !/\/scene\/\d+\/stream$/.test(url.pathname))
    throw new Error("Invalid original stream");
  const ranges = [];
  let bytes = 0, total = 0, modified = "", mime = "";
  async function read(start, end) {
    signal.throwIfAborted();
    if (bytes + end - start + 1 > ITEM_LIMIT) throw new Error("Preparation byte limit");
    const response = await fetch(url, {
      headers: { Range: "bytes=" + start + "-" + end }, signal, credentials: "same-origin",
    });
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get("Content-Range") || "");
    if (response.status !== 206 || !match || Number(match[1]) !== start || Number(match[2]) > end) {
      await response.body?.cancel();
      throw new Error("Original stream does not support bounded ranges");
    }
    const size = Number(match[3]);
    const stamp = response.headers.get("Last-Modified") || "";
    if (size !== input.size || (total && (size !== total || stamp !== modified))) {
      await response.body?.cancel();
      throw new Error("Original file changed");
    }
    total = size; modified = stamp; mime = response.headers.get("Content-Type") || "video/mp4";
    const data = await response.arrayBuffer();
    if (data.byteLength !== Number(match[2]) - start + 1) throw new Error("Incomplete range");
    bytes += data.byteLength;
    const range = { start, end: start + data.byteLength - 1, data };
    ranges.push(range);
    return range;
  }
  const file = createFile(false);
  let info, parserError;
  file.onReady = value => { info = value; };
  file.onError = error => { parserError = new Error(String(error)); };
  let offset = 0, indexBytes = 0, boxCursor = 0, spanningBox = null;
  let nextReadEnd = Math.min(input.size, PAGE) - 1;
  while (!info) {
    // Native readers align byte ranges before the start of an MP4 index or keyframe.
    const start = Math.max((ranges.at(-1)?.end ?? -1) + 1, offset - RANGE_LOOKBEHIND);
    const range = await read(start, Math.min(total || input.size, nextReadEnd + 1) - 1);
    indexBytes += range.data.byteLength;
    const index = start === offset ? range.data : range.data.slice(offset - start);
    index.fileStart = offset;
    const suggested = file.appendBuffer(index);
    if (parserError) throw parserError;
    if (info) break;
    // Only mdat payloads can skip bytes; incomplete headers and padding must stay contiguous.
    const next = file.parsingMdat ? suggested : range.end + 1;
    if (indexBytes >= INDEX_LIMIT || next >= input.size || next <= range.end)
      throw new Error("MP4 index exceeds preparation limit");
    const fileSize = total || input.size;
    if (next > range.end + 1) {
      boxCursor = next;
      spanningBox = null;
    } else if (boxCursor <= range.end) {
      const scan = scanTopLevelBox(range.data, range.start, boxCursor, fileSize);
      boxCursor = scan.cursor;
      spanningBox = scan.spanning;
    }
    const lookbehind = Math.max(0, next - Math.max(range.end + 1, next - RANGE_LOOKBEHIND));
    const remainingBudget = INDEX_LIMIT - indexBytes - lookbehind;
    if (remainingBudget <= 0) throw new Error("MP4 index exceeds preparation limit");
    nextReadEnd = planNextIndexEnd(next, fileSize, remainingBudget, spanningBox, PAGE);
    offset = next;
  }
  if (!info.videoTracks.length || info.isFragmented) throw new Error("No progressive MP4 video track");
  const videoInfo = info.videoTracks[0];
  const track = file.getTrackById(videoInfo.id);
  const shift = trackShift(track, info.timescale);
  const duration = info.duration / info.timescale;
  const target = Math.max(0, Math.min(input.seconds, duration - 0.05));
  // Budget the actual byte span of complete samples from the preceding keyframe through
  // the checkpoint, then add optional lookahead only while remaining within startupBytes.
  const maxSeconds = Number.isFinite(input.startupSeconds) ? Math.max(2, Math.min(STARTUP_SECONDS, input.startupSeconds)) : STARTUP_SECONDS;
  const maxBytes = Number.isFinite(input.startupBytes) ? Math.max(2 * 1024 * 1024, Math.min(ITEM_LIMIT, input.startupBytes)) : STARTUP_BYTES;
  const byteBudget = Math.min(maxBytes, ITEM_LIMIT - bytes);
  if (byteBudget <= 0) throw new Error("Preparation byte limit");
  let first = -1;
  for (let i = 0; i < track.samples.length; i++) {
    const sample = track.samples[i];
    if (sample.is_sync && sample.cts / sample.timescale - shift <= target) first = i;
  }
  if (first < 0 && track.samples[0]?.is_sync && track.samples[0].cts / track.samples[0].timescale - shift > target)
    first = 0;
  if (first < 0) throw new Error("No preceding keyframe");
  let reqStart = track.samples[first].offset;
  let reqEnd = reqStart + track.samples[first].size - 1;
  const lookahead = [];
  for (const item of info.tracks) {
    const t = file.getTrackById(item.id);
    const samples = t.samples;
    const delay = trackShift(t, info.timescale);
    const isPrimaryVideo = item.id === track.tkhd.track_id;
    let reachedTarget = false;
    for (let i = isPrimaryVideo ? first : 0; i < samples.length; i++) {
      const sample = samples[i];
      const seconds = sample.cts / sample.timescale - delay;
      const sampleEnd = sample.offset + sample.size - 1;
      if (!isPrimaryVideo && seconds + sample.duration / sample.timescale < target) continue;
      if (seconds > target + maxSeconds) break;
      const required = isPrimaryVideo
        ? (seconds <= target + 0.05 || !reachedTarget)
        : (seconds <= target + 0.05);
      if (isPrimaryVideo && seconds >= target) reachedTarget = true;
      if (required) {
        reqStart = Math.min(reqStart, sample.offset);
        reqEnd = Math.max(reqEnd, sampleEnd);
      } else {
        lookahead.push({ seconds, start: sample.offset, end: sampleEnd });
      }
    }
  }
  const existingRanges = [...ranges].sort((a, b) => a.start - b.start);
  let start = Math.max(0, reqStart - RANGE_LOOKBEHIND);
  let end = reqEnd;
  if (uncoveredBytes(existingRanges, start, end) > byteBudget) {
    // Try without extra lookbehind before giving up on a tight GOP.
    start = reqStart;
    if (uncoveredBytes(existingRanges, start, end) > byteBudget)
      throw new Error("Checkpoint exceeds startup budget");
  }
  lookahead.sort((a, b) => a.seconds - b.seconds);
  for (const sample of lookahead) {
    const nextStart = Math.min(start, Math.max(0, sample.start - RANGE_LOOKBEHIND));
    const nextEnd = Math.max(end, sample.end);
    if (uncoveredBytes(existingRanges, nextStart, nextEnd) > byteBudget) break;
    start = nextStart;
    end = nextEnd;
  }
  let cursor = start;
  for (const range of existingRanges) {
    if (range.end < cursor || range.start > end) continue;
    if (range.start > cursor) await read(cursor, range.start - 1);
    cursor = Math.max(cursor, range.end + 1);
  }
  if (cursor <= end) await read(cursor, end);
  let bitmap = null, frameTime = null;
  if (input.decodeFrame !== false && typeof VideoDecoder === "function" && typeof createImageBitmap === "function") {
    let decoder, chosen;
    const close = () => { if (decoder && decoder.state !== "closed") decoder.close(); };
    signal.addEventListener("abort", close, { once: true });
    try {
      const sample = track.samples[first];
      const box = sample.description.avcC || sample.description.hvcC || sample.description.av1C;
      const config = { codec: videoInfo.codec, codedWidth: videoInfo.video.width, codedHeight: videoInfo.video.height,
        hardwareAcceleration: "prefer-software" };
      if (box) {
        const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
        box.write(stream);
        config.description = new Uint8Array(stream.buffer, 8);
      }
      if (!(await VideoDecoder.isConfigSupported(config)).supported) throw new Error("Frame decoder unavailable");
      let failure;
      decoder = new VideoDecoder({
        output: frame => {
          if (frame.timestamp / 1000000 <= target + 0.0001 && (!chosen || frame.timestamp > chosen.timestamp)) {
            chosen?.close(); chosen = frame;
          } else frame.close();
        },
        error: error => { failure = error; },
      });
      decoder.configure(config);
      for (let i = first; i < Math.min(track.samples.length, first + 360); i++) {
        signal.throwIfAborted();
        const sample = track.samples[i];
        const range = ranges.find(r => r.start <= sample.offset && r.end >= sample.offset + sample.size - 1);
        if (!range) break;
        const seconds = sample.cts / sample.timescale - shift;
        decoder.decode(new EncodedVideoChunk({
          type: sample.is_sync ? "key" : "delta", timestamp: Math.round(seconds * 1000000),
          duration: Math.round(sample.duration / sample.timescale * 1000000),
          data: new Uint8Array(range.data, sample.offset - range.start, sample.size),
        }));
        if (seconds > target + 0.4) break;
        if (decoder.decodeQueueSize > 12) await new Promise((resolve, reject) => {
          const aborted = () => { decoder.removeEventListener("dequeue", drained); reject(signal.reason); };
          const drained = () => { signal.removeEventListener("abort", aborted); resolve(); };
          decoder.addEventListener("dequeue", drained, { once: true });
          signal.addEventListener("abort", aborted, { once: true });
          if (signal.aborted) aborted();
        });
      }
      await decoder.flush();
      if (failure) throw failure;
      if (chosen && target - chosen.timestamp / 1000000 < 0.15) {
        const width = Math.min(1280, chosen.displayWidth);
        bitmap = await createImageBitmap(chosen, { resizeWidth: width,
          resizeHeight: Math.round(width * chosen.displayHeight / chosen.displayWidth), resizeQuality: "low" });
        frameTime = chosen.timestamp / 1000000;
      }
    } catch (error) { if (signal.aborted) throw error; }
    finally { signal.removeEventListener("abort", close); chosen?.close(); close(); }
  }
  signal.throwIfAborted();
  return { id: input.id, url: input.url, seconds: input.seconds, signature: input.signature,
    total, modified, mime, bytes, ranges, bitmap, frameTime };
}

if (typeof self !== "undefined") self.onmessage = async event => {
  if (event.data.type === "cancel") { active?.abort(); return; }
  if (event.data.type !== "prepare") return;
  active?.abort();
  const controller = new AbortController();
  active = controller;
  const timer = setTimeout(() => controller.abort(), 30000);
  const token = event.data.token;
  try {
    const prepared = await prepare(event.data.item, controller.signal);
    self.postMessage({ token, prepared }, [...prepared.ranges.map(range => range.data), ...(prepared.bitmap ? [prepared.bitmap] : [])]);
  } catch (error) { self.postMessage({ token, error: controller.signal.aborted ? "cancelled" : error.message }); }
  finally { clearTimeout(timer); if (active === controller) active = null; }
};
