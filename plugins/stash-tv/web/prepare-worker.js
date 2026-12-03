import { createFile, DataStream } from "./mp4box-parser.js?v=2.4.1";

const ITEM_LIMIT = 64 * 1024 * 1024;
const INDEX_LIMIT = 12 * 1024 * 1024;
const PAGE = 1024 * 1024;
const STARTUP_SECONDS = 6;
const STARTUP_BYTES = 36 * 1024 * 1024;
const RANGE_LOOKBEHIND = 128 * 1024;
let active = null;

export function scanTopLevelBox(data, rangeStart, boxCursor, fileSize) {
  const bytes = new Uint8Array(data);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rangeEnd = rangeStart + bytes.byteLength;
  let cursor = boxCursor;
  let spanning = null;
  let ftyp = null;
  let moov = null;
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
      if (boxSize < 16) return { cursor, spanning: null, ftyp, moov };
    } else if (size32 < 8) {
      return { cursor, spanning: null, ftyp, moov };
    } else {
      boxSize = size32;
    }
    const boxEnd = Math.min(fileSize, cursor + boxSize);
    if (boxEnd <= cursor) return { cursor, spanning: null, ftyp, moov };
    if (type === "moov") moov = { start: cursor, end: boxEnd };
    if (boxEnd > rangeEnd) {
      spanning = { type, start: cursor, end: boxEnd };
      return { cursor: boxEnd, spanning, ftyp, moov };
    }
    if (type === "ftyp" && !ftyp) ftyp = { start: cursor, end: boxEnd };
    cursor = boxEnd;
  }
  return { cursor, spanning, ftyp, moov };
}

export function isSkippableBox(type) {
  return type === "free" || type === "wide" || type === "skip" || type === "mdat";
}

export function planNextIndexEnd(nextOffset, fileSize, remainingBudget, spanning, page = PAGE) {
  const limitEnd = Math.min(fileSize, nextOffset + Math.max(1, remainingBudget));
  if (spanning && nextOffset >= spanning.start && nextOffset < spanning.end) {
    if (spanning.type === "moov") {
      // Fetch the entire remaining moov atom in one request instead of sequential 1 MiB slices.
      return Math.min(limitEnd, spanning.end) - 1;
    }
    if (spanning.type === "free" || spanning.type === "wide" || spanning.type === "skip") {
      // Cross leading padding plus one page of the following atom in a single read if contiguous.
      return Math.min(limitEnd, spanning.end + page) - 1;
    }
  }
  // After jumping past mdat or padding to a tail moov, fetch the entire remaining tail in one shot if it fits.
  if (nextOffset > 0 && fileSize - nextOffset <= remainingBudget) {
    return fileSize - 1;
  }
  return Math.min(limitEnd, nextOffset + page) - 1;
}

export function selectMediaTracks(tracks, primaryVideoId) {
  return (tracks || []).filter(item => item.id === primaryVideoId || item.type === "audio");
}

function copyRangeBytes(ranges, start, end) {
  const length = end - start;
  if (length <= 0) return null;
  const out = new Uint8Array(length);
  let cursor = start;
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  for (const range of sorted) {
    if (range.end < cursor) continue;
    if (range.start > cursor) return null;
    const takeEnd = Math.min(end, range.end + 1);
    out.set(new Uint8Array(range.data, cursor - range.start, takeEnd - cursor), cursor - start);
    cursor = takeEnd;
    if (cursor >= end) return out.buffer;
  }
  return null;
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
  let file = createFile(false);
  let info, parserError;
  file.onReady = value => { info = value; };
  file.onError = error => { parserError = new Error(String(error)); };
  let offset = 0, indexBytes = 0, boxCursor = 0, spanningBox = null;
  let skippedPadding = false, ftypBox = null, moovBox = null;
  let nextReadEnd = Math.min(input.size, PAGE) - 1;
  while (!info) {
    // Native readers align byte ranges before the start of an MP4 index or keyframe.
    const start = Math.max((ranges.at(-1)?.end ?? -1) + 1, offset - RANGE_LOOKBEHIND);
    const range = await read(start, Math.min(total || input.size, nextReadEnd + 1) - 1);
    indexBytes += range.data.byteLength;
    const fileSize = total || input.size;
    let suggested = range.end + 1;
    if (!skippedPadding) {
      const index = start === offset ? range.data : range.data.slice(offset - start);
      index.fileStart = offset;
      suggested = file.appendBuffer(index);
      if (parserError) throw parserError;
      if (info) break;
    }
    if (boxCursor <= range.end) {
      let scanBuf = range.data, scanStart = range.start;
      if (boxCursor < range.start) {
        const stitched = copyRangeBytes(ranges, boxCursor, range.end + 1);
        if (stitched) {
          scanBuf = stitched;
          scanStart = boxCursor;
        }
      }
      if (boxCursor >= scanStart) {
        const scan = scanTopLevelBox(scanBuf, scanStart, boxCursor, fileSize);
        if (scan.ftyp && !ftypBox) ftypBox = scan.ftyp;
        if (scan.moov) moovBox = scan.moov;
        boxCursor = scan.cursor;
        spanningBox = scan.spanning;
      }
    }
    if (skippedPadding && moovBox && moovBox.end <= range.end + 1) {
      const moovData = copyRangeBytes(ranges, moovBox.start, moovBox.end);
      if (moovData) {
        file = createFile(false);
        parserError = null;
        file.onReady = value => { info = value; };
        file.onError = error => { parserError = new Error(String(error)); };
        let syntheticOffset = 0;
        if (ftypBox) {
          const ftypData = copyRangeBytes(ranges, ftypBox.start, ftypBox.end);
          if (ftypData) {
            ftypData.fileStart = 0;
            file.appendBuffer(ftypData);
            syntheticOffset = ftypData.byteLength;
          }
        }
        moovData.fileStart = syntheticOffset;
        file.appendBuffer(moovData);
        if (parserError) throw parserError;
        if (info) break;
      }
      throw new Error("MP4 index exceeds preparation limit");
    }
    let next;
    const skipRemaining = spanningBox ? spanningBox.end - (range.end + 1) : 0;
    if (spanningBox && isSkippableBox(spanningBox.type) &&
        (spanningBox.type === "mdat" ? skipRemaining > 0 : skipRemaining > RANGE_LOOKBEHIND)) {
      // Jump straight past large free/wide/skip padding or mdat instead of downloading zero padding.
      if (spanningBox.type !== "mdat") skippedPadding = true;
      next = spanningBox.end;
      boxCursor = next;
      spanningBox = null;
    } else if (!skippedPadding && file.parsingMdat) {
      next = suggested;
      if (next > range.end + 1) {
        boxCursor = next;
        spanningBox = null;
      }
    } else {
      next = range.end + 1;
    }
    if (indexBytes >= INDEX_LIMIT || next >= fileSize || next <= range.end)
      throw new Error("MP4 index exceeds preparation limit");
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
  // Budget the actual byte span of complete A/V samples from the preceding keyframe through
  // the checkpoint, ignoring metadata/timecode tracks that often sit at EOF.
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
  const audioRequired = [];
  const lookahead = [];
  for (const item of selectMediaTracks(info.tracks, videoInfo.id)) {
    const t = file.getTrackById(item.id);
    const samples = t.samples;
    const delay = trackShift(t, info.timescale);
    const isPrimaryVideo = item.id === track.tkhd.track_id;
    let reachedTarget = false;
    let trackReqStart = Infinity, trackReqEnd = -1;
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
        if (isPrimaryVideo) {
          reqStart = Math.min(reqStart, sample.offset);
          reqEnd = Math.max(reqEnd, sampleEnd);
        } else {
          trackReqStart = Math.min(trackReqStart, sample.offset);
          trackReqEnd = Math.max(trackReqEnd, sampleEnd);
        }
      } else {
        lookahead.push({ seconds, start: sample.offset, end: sampleEnd, trackId: item.id });
      }
    }
    if (!isPrimaryVideo && trackReqEnd >= trackReqStart) {
      audioRequired.push({ trackId: item.id, start: trackReqStart, end: trackReqEnd });
    }
  }
  const existingRanges = [...ranges].sort((a, b) => a.start - b.start);
  const spans = [{ start: Math.max(0, reqStart - RANGE_LOOKBEHIND), end: reqEnd, rawStart: reqStart }];
  const trackSpan = new Map([[videoInfo.id, spans[0]]]);
  const MERGE_GAP = 2 * RANGE_LOOKBEHIND;
  for (const audio of audioRequired) {
    // Only merge audio into an existing span when truly interleaved (<=256 KiB gap);
    // keep non-interleaved tracks separate so gaps never consume the startup budget.
    let host = null;
    for (const span of spans) {
      const gap = audio.start > span.end ? audio.start - span.end - 1
        : span.rawStart > audio.end ? span.rawStart - audio.end - 1 : 0;
      if (gap <= MERGE_GAP) { host = span; break; }
    }
    if (host) {
      host.rawStart = Math.min(host.rawStart, audio.start);
      host.start = Math.max(0, host.rawStart - RANGE_LOOKBEHIND);
      host.end = Math.max(host.end, audio.end);
      trackSpan.set(audio.trackId, host);
    } else {
      const separate = { start: Math.max(0, audio.start - RANGE_LOOKBEHIND), end: audio.end, rawStart: audio.start };
      spans.push(separate);
      trackSpan.set(audio.trackId, separate);
    }
  }
  const totalUncovered = () => {
    const merged = [...spans].sort((a, b) => a.start - b.start);
    let total = 0, prevEnd = -1;
    for (const span of merged) {
      const s = Math.max(span.start, prevEnd + 1);
      if (s <= span.end) {
        total += uncoveredBytes(existingRanges, s, span.end);
        prevEnd = span.end;
      }
    }
    return total;
  };
  if (totalUncovered() > byteBudget) {
    // Try without extra lookbehind before giving up on a tight GOP.
    for (const span of spans) span.start = span.rawStart;
    if (totalUncovered() > byteBudget)
      throw new Error("Checkpoint exceeds startup budget");
  }
  lookahead.sort((a, b) => a.seconds - b.seconds);
  for (const sample of lookahead) {
    const targetSpan = trackSpan.get(sample.trackId) || spans[0];
    const prevStart = targetSpan.start, prevEnd = targetSpan.end;
    targetSpan.start = Math.min(prevStart, Math.max(0, sample.start - RANGE_LOOKBEHIND));
    targetSpan.end = Math.max(prevEnd, sample.end);
    if (totalUncovered() > byteBudget) {
      targetSpan.start = prevStart;
      targetSpan.end = prevEnd;
    }
  }
  const fetchList = [...spans].sort((a, b) => a.start - b.start);
  for (const span of fetchList) {
    let cursor = span.start;
    for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
      if (range.end < cursor || range.start > span.end) continue;
      if (range.start > cursor) await read(cursor, range.start - 1);
      cursor = Math.max(cursor, range.end + 1);
    }
    if (cursor <= span.end) await read(cursor, span.end);
  }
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
          resizeHeight: Math.round(width * chosen.displayHeight / chosen.displayWidth), resizeQuality: "medium" });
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
