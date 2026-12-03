import { expect, test } from "bun:test";
import { scanTopLevelBox, planNextIndexEnd, isSkippableBox, selectMediaTracks } from "../plugins/stash-tv/web/prepare-worker.js";

function writeBoxHeader(buf, offset, type, size) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (size > 0xffffffff) {
    view.setUint32(offset, 1, false);
    for (let i = 0; i < 4; i++) buf[offset + 4 + i] = type.charCodeAt(i);
    view.setUint32(offset + 8, Math.floor(size / 4294967296), false);
    view.setUint32(offset + 12, size >>> 0, false);
  } else {
    view.setUint32(offset, size, false);
    for (let i = 0; i < 4; i++) buf[offset + 4 + i] = type.charCodeAt(i);
  }
}

test("large faststart moov atom plans a single follow-up read to exact moov end", () => {
  const PAGE = 1024 * 1024;
  const fileSize = 6 * 1024 ** 3;
  const moovSize = 7_180_000;
  const chunk0 = new Uint8Array(PAGE);
  writeBoxHeader(chunk0, 0, "ftyp", 32);
  writeBoxHeader(chunk0, 32, "moov", moovSize);

  const scan = scanTopLevelBox(chunk0.buffer, 0, 0, fileSize);
  expect(scan.spanning).toEqual({ type: "moov", start: 32, end: 32 + moovSize });
  expect(scan.cursor).toBe(32 + moovSize);

  // Remaining budget 11 MiB easily fits the rest of the 7.18 MB moov in ONE request.
  const nextEnd = planNextIndexEnd(PAGE, fileSize, 11 * PAGE, scan.spanning, PAGE);
  expect(nextEnd).toBe(32 + moovSize - 1);
});

test("leading free padding before moov crosses padding plus one page in one read", () => {
  const PAGE = 1024 * 1024;
  const fileSize = 4 * 1024 ** 3;
  const freeSize = 2_400_000;
  const chunk0 = new Uint8Array(PAGE);
  writeBoxHeader(chunk0, 0, "ftyp", 32);
  writeBoxHeader(chunk0, 32, "free", freeSize);

  const scan0 = scanTopLevelBox(chunk0.buffer, 0, 0, fileSize);
  expect(scan0.spanning).toEqual({ type: "free", start: 32, end: 32 + freeSize });
  const end1 = planNextIndexEnd(PAGE, fileSize, 11 * PAGE, scan0.spanning, PAGE);
  expect(end1).toBe(32 + freeSize + PAGE - 1);

  // Second chunk starts at PAGE and contains the moov header right after freeSize.
  const chunk1 = new Uint8Array(end1 - PAGE + 1);
  const moovOffsetInChunk1 = 32 + freeSize - PAGE;
  writeBoxHeader(chunk1, moovOffsetInChunk1, "moov", 2_500_000);
  const scan1 = scanTopLevelBox(chunk1.buffer, PAGE, scan0.cursor, fileSize);
  expect(scan1.spanning).toEqual({ type: "moov", start: 32 + freeSize, end: 32 + freeSize + 2_500_000 });
  const end2 = planNextIndexEnd(end1 + 1, fileSize, 8 * PAGE, scan1.spanning, PAGE);
  expect(end2).toBe(32 + freeSize + 2_500_000 - 1);
});

test("tail moov after 64-bit largesize mdat reads the entire tail in one request when within budget", () => {
  const PAGE = 1024 * 1024;
  const mdatSize = 4_500_000_000; // > 4 GiB, requires 64-bit largesize box
  const tailMoovSize = 3_200_000;
  const fileSize = 32 + mdatSize + tailMoovSize;
  const chunk0 = new Uint8Array(PAGE);
  writeBoxHeader(chunk0, 0, "ftyp", 32);
  writeBoxHeader(chunk0, 32, "mdat", mdatSize);

  const scan = scanTopLevelBox(chunk0.buffer, 0, 0, fileSize);
  expect(scan.spanning).toEqual({ type: "mdat", start: 32, end: 32 + mdatSize });
  // Never expand mdat reads if mp4box hasn't jumped yet.
  expect(planNextIndexEnd(PAGE, fileSize, 11 * PAGE, scan.spanning, PAGE)).toBe(2 * PAGE - 1);
  // Once mp4box jumps past mdat to 32 + mdatSize, the 3.2 MB tail fits in remaining budget -> single read to EOF.
  expect(planNextIndexEnd(32 + mdatSize, fileSize, 11 * PAGE, null, PAGE)).toBe(fileSize - 1);
});

test("straddling box header, malformed size, and oversized moov fall back safely without exceeding budget", () => {
  const PAGE = 1024 * 1024;
  const fileSize = 5 * 1024 ** 3;
  // Box header starting 4 bytes before end of chunk 0 straddles into chunk 1.
  const chunk0 = new Uint8Array(PAGE);
  writeBoxHeader(chunk0, 0, "ftyp", PAGE - 4);
  const scan0 = scanTopLevelBox(chunk0.buffer, 0, 0, fileSize);
  expect(scan0).toEqual({ cursor: PAGE - 4, spanning: null, ftyp: { start: 0, end: PAGE - 4 }, moov: null });
  // On chunk 1 starting at PAGE, boxCursor (PAGE - 4) < rangeStart (PAGE), so scan safely no-ops to default PAGE.
  const chunk1 = new Uint8Array(PAGE).fill(0xff);
  const scan1 = scanTopLevelBox(chunk1.buffer, PAGE, scan0.cursor, fileSize);
  expect(scan1).toEqual({ cursor: PAGE - 4, spanning: null, ftyp: null, moov: null });
  expect(planNextIndexEnd(2 * PAGE, fileSize, 10 * PAGE, scan1.spanning, PAGE)).toBe(3 * PAGE - 1);

  // Oversized 30 MB moov must stay capped by remainingBudget.
  const huge = new Uint8Array(PAGE);
  writeBoxHeader(huge, 0, "moov", 30 * PAGE);
  const scanHuge = scanTopLevelBox(huge.buffer, 0, 0, fileSize);
  expect(planNextIndexEnd(PAGE, fileSize, 11 * PAGE, scanHuge.spanning, PAGE)).toBe(12 * PAGE - 1);

  // Malformed box size < 8 stops cleanly.
  const bad = new Uint8Array(64);
  writeBoxHeader(bad, 0, "ftyp", 4);
  expect(scanTopLevelBox(bad.buffer, 0, 0, fileSize)).toEqual({ cursor: 0, spanning: null, ftyp: null, moov: null });
});

test("skippable padding boxes capture ftyp and identify direct jumps without downloading zeros", () => {
  const PAGE = 1024 * 1024;
  const fileSize = 11_721_025_904; // 11.72 GB file like scene 113
  const chunk0 = new Uint8Array(PAGE);
  writeBoxHeader(chunk0, 0, "ftyp", 36);
  writeBoxHeader(chunk0, 36, "free", 7_156_218);

  const scan = scanTopLevelBox(chunk0.buffer, 0, 0, fileSize);
  expect(scan.ftyp).toEqual({ start: 0, end: 36 });
  expect(scan.moov).toBeNull();
  expect(scan.spanning).toEqual({ type: "free", start: 36, end: 7_156_254 });
  expect(isSkippableBox(scan.spanning.type)).toBe(true);
  expect(isSkippableBox("mdat")).toBe(true);
  expect(isSkippableBox("moov")).toBe(false);
});

test("selectMediaTracks excludes metadata, text, and subtitle tracks sitting at EOF", () => {
  const tracks = [
    { id: 1, type: "video" },
    { id: 2, type: "audio" },
    { id: 3, type: "metadata" },
    { id: 4, type: "subtitles" },
    { id: 5, type: "audio" },
    { id: 6, type: "video" },
  ];
  expect(selectMediaTracks(tracks, 1).map(t => t.id)).toEqual([1, 2, 5]);
});
