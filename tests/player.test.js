import { expect, test } from "bun:test";
import {
  advanceQueue,
  makeQueue,
  previewAt,
  previewCues,
  randomQueue,
  removeCurrentScene,
  remoteAction,
  seekPosition,
  sceneMarkers,
  markerLabelsAt,
  sourceAt,
  truncatedWebmFallback,
  streamChoices,
  supportsMultiview,
  prefersSoftwareFullscreen,
  shouldRotateSoftwareFullscreen,
  mapRotatedDelta,
  timeLabel,
} from "../plugins/stash-tv/web/player.js";

test("LG webOS and NetCast keep one native stream while other browsers allow multiview", () => {
  expect(supportsMultiview("Mozilla/5.0 (Web0S; Linux/SmartTV) Chrome/108.0.0.0 Large Screen" )).toBe(false);
  expect(supportsMultiview("Mozilla/5.0 (webOS; Linux) SmartTV" )).toBe(false);
  expect(supportsMultiview("Mozilla/5.0 (Linux; U; NetCast)" )).toBe(false);
  expect(supportsMultiview("Mozilla/5.0 (iPhone) Version/26.0 Mobile Safari" )).toBe(true);
  expect(supportsMultiview("Mozilla/5.0 (Macintosh) Chrome/140.0.0.0" )).toBe(true);
});

test("software fullscreen applies only on mobile browsers while desktop and TVs keep browser fullscreen", () => {
  expect(prefersSoftwareFullscreen({
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1",
    platform: "iPhone",
    maxTouchPoints: 5,
    coarsePointer: true,
  })).toBe(true);
  expect(prefersSoftwareFullscreen({
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15",
    platform: "MacIntel",
    maxTouchPoints: 5,
    coarsePointer: true,
  })).toBe(true);
  expect(prefersSoftwareFullscreen({
    userAgent: "Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 Chrome/140.0.0.0 Mobile Safari/537.36",
    platform: "Linux armv8l",
    maxTouchPoints: 5,
    coarsePointer: true,
  })).toBe(true);
  expect(prefersSoftwareFullscreen({
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36",
    platform: "MacIntel",
    maxTouchPoints: 0,
    coarsePointer: false,
  })).toBe(false);
  expect(prefersSoftwareFullscreen({
    userAgent: "Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 Chrome/108.0.0.0 Large Screen Safari/537.36",
    platform: "Linux armv7l",
    maxTouchPoints: 0,
    coarsePointer: true,
  })).toBe(false);
});

test("standalone portrait mobile software fullscreen rotates into landscape and maps touch deltas", () => {
  expect(shouldRotateSoftwareFullscreen({ embedded: false, softwareFullscreen: true, width: 390, height: 844 })).toBe(true);
  expect(shouldRotateSoftwareFullscreen({ embedded: false, softwareFullscreen: true, width: 844, height: 390 })).toBe(false);
  expect(shouldRotateSoftwareFullscreen({ embedded: false, softwareFullscreen: false, width: 390, height: 844 })).toBe(false);
  expect(shouldRotateSoftwareFullscreen({ embedded: true, softwareFullscreen: true, width: 390, height: 844 })).toBe(false);
  expect(mapRotatedDelta(20, 50, false)).toEqual({ dx: 20, dy: 50 });
  expect(mapRotatedDelta(20, 50, true)).toEqual({ dx: 50, dy: -20 });
});

test("markers preserve points, bounded overlaps, tag labels, and fractional boundaries", () => {
  const markers = sceneMarkers([
    { id: "2", seconds: 10.5, end_seconds: 25, title: "Dialogue" },
    { id: "1", seconds: 4, end_seconds: null, title: "", primary_tag: { name: "Chapter" } },
    { id: "3", seconds: 20, end_seconds: 90, title: "Close-up" },
    { id: "4", seconds: 21, end_seconds: 23, title: "Dialogue" },
  ], 50);
  expect(markers.map(m => m.id)).toEqual(["1", "2", "3", "4"]);
  expect(markers[0]).toMatchObject({ start: 4, end: null, label: "Chapter" });
  expect(markers[2].end).toBe(50);
  expect(markerLabelsAt(markers, 4)).toEqual(["Chapter"]);
  expect(markerLabelsAt(markers, 5)).toEqual([]);
  expect(markerLabelsAt(markers, 10.5)).toEqual(["Dialogue"]);
  expect(markerLabelsAt(markers, 22)).toEqual(["Dialogue", "Close-up"]);
  expect(markerLabelsAt(markers, 25)).toEqual(["Close-up"]);
  expect(markerLabelsAt(markers, 50)).toEqual([]);
});

test("invalid marker timing cannot extend a point or escape the scene", () => {
  const markers = sceneMarkers([
    { id: 1, seconds: -1 }, { id: 2, seconds: NaN }, { id: 3, seconds: 50 },
    { id: 4, seconds: 5, end_seconds: 3, title: "  " },
    { id: 5, seconds: 6, end_seconds: Infinity, title: "<b>Literal label</b>" },
  ], 50);
  expect(markers).toEqual([
    { id: "4", start: 5, end: null, label: "Marker" },
    { id: "5", start: 6, end: null, label: "<b>Literal label</b>" },
  ]);
  expect(sceneMarkers([], 50)).toEqual([]);
  expect(sceneMarkers(null, 0)).toEqual([]);
});

test("Stash VTT selects sprite frames at cue boundaries and at the end", () => {
  const cues = previewCues(
    "WEBVTT\r\n\r\n1\r\n00:00:00.000 --> 00:00:22.768\r\nsheet.jpg#xywh=0,0,240,136\r\n\r\n00:00:22.768 --> 00:00:45.537\r\nsheet.jpg#xywh=240,0,240,136\r\n",
    "https://stash.test/scene/hash_thumbs.vtt",
    "https://stash.test",
  );
  expect(cues).toHaveLength(2);
  expect(previewAt(cues, 0)).toMatchObject({
    url: "https://stash.test/scene/sheet.jpg",
    x: 0,
    width: 240,
  });
  expect(previewAt(cues, 22.768).x).toBe(240);
  expect(previewAt(cues, 45.537).x).toBe(240);
  expect(previewAt(cues, 47).x).toBe(240);
  expect(previewAt(cues, -1)).toBeNull();
});

test("malformed, empty, external and zero-sized preview frames are ignored", () => {
  const rows = [
    "https://other.test/a.jpg#xywh=0,0,240,136",
    "sheet.jpg#xywh=0,0,0,136",
    "bad#xywh=-1,0,240,136",
    "javascript:alert(1)#xywh=0,0,240,136",
  ];
  const text = rows.map((row) => "00:00.000 --> 00:20.000\n" + row).join("\n\n");
  expect(previewCues(text, "https://stash.test/scene/a.vtt", "https://stash.test")).toEqual([]);
  expect(previewCues("not a VTT", "https://stash.test/a.vtt", "https://stash.test")).toEqual([]);
  expect(previewAt([], 10)).toBeNull();
});

test("deleting a video removes every occurrence from shuffled history and advances", () => {
  const queue = { ids: ["9", "3", "9", "47", "9", "5"], index: 2 };
  const remaining = removeCurrentScene(queue);
  expect(remaining).toEqual({ ids: ["3", "47", "5"], index: 1 });
  expect(advanceQueue(remaining, -1).ids).not.toContain("9");
  expect(randomQueue(remaining, 0).ids).not.toContain("9");
  expect(queue.ids).toEqual(["9", "3", "9", "47", "9", "5"]);
});

test("deleting at either end selects a remaining video and the last deletion empties the queue", () => {
  expect(removeCurrentScene({ ids: ["1", "2", "3"], index: 0 })).toEqual({
    ids: ["2", "3"],
    index: 0,
  });
  expect(removeCurrentScene({ ids: ["1", "2", "3"], index: 2 })).toEqual({
    ids: ["1", "2"],
    index: 1,
  });
  expect(removeCurrentScene({ ids: ["1", "1"], index: 1 })).toBeNull();
});

test("random changes the video and Previous returns to the video just watched", () => {
  const queue = makeQueue([{ id: "9" }, { id: "3" }, { id: "47" }], "3");
  const random = randomQueue(queue, 0);
  expect(random.ids[random.index]).toBe("9");
  const previous = advanceQueue(random, -1);
  expect(previous.ids[previous.index]).toBe("3");
  expect(random.ids.slice(random.index + 1)).toEqual(["47"]);
  expect(randomQueue(makeQueue([{ id: "9" }]), 0.5)).toBeNull();
});

test("number keys seek by percentage while arrows seek and Enter requests fullscreen", () => {
  for (const [key, action, keyCode] of [
    ["ArrowLeft", "backward", 37],
    ["ArrowRight", "forward", 39],
    ["Enter", "fullscreen", 13],
  ]) {
    expect(remoteAction({ key })).toBe(action);
    expect(remoteAction({ key: "Unidentified", keyCode })).toBe(action);
  }
  for (let digit = 0; digit <= 9; digit++) {
    const action = { type: "seek-percent", percent: digit * 10 };
    expect(remoteAction({ key: String(digit) })).toEqual(action);
    expect(remoteAction({ key: "Unidentified", keyCode: 48 + digit })).toEqual(action);
    expect(remoteAction({ keyCode: 96 + digit })).toEqual(action);
    expect(remoteAction({ key: String(digit), ctrlKey: true })).toBeNull();
  }
  expect(remoteAction({ key: "!", keyCode: 49, shiftKey: true })).toBeNull();
  expect(remoteAction({ key: "End", keyCode: 97 })).toBeNull();
  expect(remoteAction({ key: "Backspace" })).toBeNull();
});

test("Up and Down navigate through the swipe transition", () => {
  for (const [key, keyCode, direction] of [["ArrowUp", 38, 1], ["ArrowDown", 40, -1]]) {
    const action = { type: "navigate", direction };
    expect(remoteAction({ key })).toEqual(action);
    expect(remoteAction({ key: "Unidentified", keyCode })).toEqual(action);
  }
});

test("previous follows the same shuffled snapshot after next", () => {
  const queue = makeQueue([{ id: "9" }, { id: "3" }, { id: "47" }], "3");
  const next = advanceQueue(queue, 1);
  expect(next.ids[next.index]).toBe("47");
  const previous = advanceQueue(next, -1);
  expect(previous.ids[previous.index]).toBe("3");
  expect(queue.index).toBe(1);
  expect(advanceQueue(next, 1)).toBeNull();
  expect(advanceQueue(makeQueue([{ id: "9" }]), -1)).toBeNull();
});

test("LG color buttons share playback actions through key codes and standard key names", () => {
  for (const [keyCode, key, action] of [
    [403, "ColorF0Red", "previous"],
    [404, "ColorF1Green", "random"],
    [405, "ColorF2Yellow", "toggle"],
    [406, "ColorF3Blue", "next"],
  ]) {
    expect(remoteAction({ keyCode, key: "Unidentified" })).toBe(action);
    expect(remoteAction({ key })).toBe(action);
  }
  expect(remoteAction({ keyCode: 407 })).toBeNull();
});

test("deleted requested scenes fall back to an existing ID and duplicates are removed", () => {
  expect(makeQueue([{ id: "7" }, { id: "7" }, { id: "../bad" }, { id: "21" }], "999")).toEqual({
    ids: ["7", "21"],
    index: 0,
  });
  expect(() => makeQueue([])).toThrow("no scenes");
});

test("stream choices keep signed parameters and reject another origin or scene", () => {
  const direct = "https://stash.test/scene/7/stream?apikey=test-value";
  const scene = {
    id: "7",
    paths: { stream: direct },
    sceneStreams: [
      { url: direct },
      {
        url: "https://stash.test/scene/7/stream.mp4?resolution=FULL_HD&apikey=test-value",
        label: "1080p",
        mime_type: "video/mp4",
      },
      { url: "https://external.test/scene/7/stream" },
      { url: "https://user:password@stash.test/scene/7/stream" },
      { url: "https://stash.test/scene/8/stream" },
    ],
  };
  const choices = streamChoices(scene, "https://stash.test");
  expect(choices).toHaveLength(2);
  expect(choices[0]).toMatchObject({ url: direct, offset: false });
  expect(sourceAt(choices[0], 30)).toBe(direct);
  const fallback = new URL(sourceAt(choices[1], 30));
  expect(fallback.searchParams.get("start")).toBe("30");
  expect(fallback.searchParams.get("resolution")).toBe("FULL_HD");
  expect(fallback.searchParams.get("apikey")).toBe("test-value");
});

test("seek time is expressed as media time for direct and HLS sources", () => {
  const scene = {
    id: "7",
    paths: {},
    sceneStreams: [
      { url: "https://stash.test/scene/7/stream.m3u8?resolution=FULL_HD", label: "1080p" },
    ],
  };
  const source = streamChoices(scene, "https://stash.test")[0];
  expect(source.offset).toBe(false);
  expect(sourceAt(source, 40)).toBe(source.url);
  expect(timeLabel(3721)).toBe("1:02:01");
});

test("keyboard playback shortcuts preserve browser modifiers and distinguish Shift F", () => {
  for (const [key, action] of [
    ["w", "volume-up"],
    ["s", "volume-down"],
    ["a", "backward"],
    ["d", "forward"],
    ["f", "next"],
    ["r", "random"],
    ["Delete", "delete"],
  ]) {
    expect(remoteAction({ key })).toBe(action);
    if (key.length === 1) expect(remoteAction({ key: key.toUpperCase() })).toBe(action);
    for (const modifier of ["ctrlKey", "metaKey", "altKey"]) {
      expect(remoteAction({ key, [modifier]: true })).toBeNull();
    }
  }
  expect(remoteAction({ key: "A", shiftKey: true })).toBe("backward-minute");
  expect(remoteAction({ key: "a", shiftKey: true })).toBe("backward-minute");
  expect(remoteAction({ key: "D", shiftKey: true })).toBe("forward-minute");
  expect(remoteAction({ key: "d", shiftKey: true })).toBe("forward-minute");
  expect(remoteAction({ key: "F", shiftKey: true })).toBe("previous");
  expect(remoteAction({ key: "f", shiftKey: true })).toBe("previous");
  expect(remoteAction({ key: "Unidentified", keyCode: 46 })).toBe("delete");
});

test("hover positions match range thumb travel, clamp endpoints, and round to the seek step", () => {
  expect(seekPosition(106, 100, 212, 300)).toBe(0);
  expect(seekPosition(206, 100, 212, 300)).toBe(150);
  expect(seekPosition(306, 100, 212, 300)).toBe(300);
  expect(seekPosition(0, 100, 212, 300)).toBe(0);
  expect(seekPosition(500, 100, 212, 300)).toBe(300);
  expect(seekPosition(203.999999, 100, 212, 300)).toBe(147);
});


test("stream choices support a Stash reverse-proxy path without accepting other paths", () => {
  const scene = {id: "9", paths: {stream: "https://stash.test/library/scene/9/stream?token=test"}, sceneStreams: [
    {url: "https://stash.test/library/scene/9/stream.mp4"},
    {url: "https://stash.test/scene/9/stream"},
    {url: "https://stash.test/library/scene/10/stream"},
    {url: "https://other.test/library/scene/9/stream"}
  ]};
  const sources = streamChoices(scene, "https://stash.test", "/library/");
  expect(sources).toHaveLength(2);
  expect(sources[0].url).toContain("?token=test");
  expect(sourceAt(sources[1], 60)).toContain("start=60");
});


test("truncated WebM duration recovers to the same-resolution MP4 only", () => {
  const sources = [
    {url: "https://stash.test/scene/1/stream.webm?resolution=LOW"},
    {url: "https://stash.test/scene/1/stream.mp4?resolution=STANDARD"},
    {url: "https://stash.test/scene/1/stream.mp4?resolution=LOW"},
  ];
  expect(truncatedWebmFallback(sources, 0, 30, 52, 3)).toBe(2);
  expect(truncatedWebmFallback(sources, 0, 30, 52, Infinity)).toBe(-1);
  expect(truncatedWebmFallback(sources, 0, 30, 52, 22)).toBe(-1);
  expect(truncatedWebmFallback(sources, 0, 52.1, 52.2, 0.2)).toBe(-1);
  expect(truncatedWebmFallback(sources, 2, 30, 52, 3)).toBe(-1);
  expect(truncatedWebmFallback(sources.slice(0, 2), 0, 30, 52, 3)).toBe(-1);
});

test("single-mode random bounds history without dropping unique scenes", () => {
  let queue = makeQueue([{ id: "9" }, { id: "3" }, { id: "47" }], "3");
  for (let i = 0; i < 400; i++) {
    const prev = queue.ids[queue.index];
    queue = randomQueue(queue, (i % 2) * 0.6);
    expect(advanceQueue(queue, -1).ids[advanceQueue(queue, -1).index]).toBe(prev);
  }
  expect(queue.ids.length).toBeLessThanOrEqual(103);
  expect(new Set(queue.ids)).toEqual(new Set(["9", "3", "47"]));
});

test("YouTube-compatible playback shortcuts map without disturbing existing controls", () => {
  expect(remoteAction({ key: "k" })).toBe("toggle");
  expect(remoteAction({ key: "m" })).toBe("mute");
  expect(remoteAction({ key: "j" })).toBe("backward");
  expect(remoteAction({ key: "l" })).toBe("forward");
  expect(remoteAction({ key: "i" })).toBe("pip");
  expect(remoteAction({ key: "," })).toBe("frame-back");
  expect(remoteAction({ key: "." })).toBe("frame-forward");
  expect(remoteAction({ key: "<" })).toBe("rate-down");
  expect(remoteAction({ key: ">" })).toBe("rate-up");
  expect(remoteAction({ key: ",", shiftKey: true })).toBe("rate-down");
  expect(remoteAction({ key: ".", shiftKey: true })).toBe("rate-up");
  expect(remoteAction({ key: "m", ctrlKey: true })).toBeNull();
});

test("binary-search previewAt handles empty lists, gaps, exact boundaries, and large cue tables", () => {
  expect(previewAt([], 5)).toBeNull();
  expect(previewAt(null, 5)).toBeNull();
  const gapped = [
    { start: 10, end: 20, x: 0 },
    { start: 30, end: 40, x: 1 },
    { start: 50, end: 60, x: 2 },
  ];
  expect(previewAt(gapped, 9.999)).toBeNull();
  expect(previewAt(gapped, 10)).toBe(gapped[0]);
  expect(previewAt(gapped, 19.999)).toBe(gapped[0]);
  expect(previewAt(gapped, 20)).toBeNull();
  expect(previewAt(gapped, 25)).toBeNull();
  expect(previewAt(gapped, 30)).toBe(gapped[1]);
  expect(previewAt(gapped, 45)).toBeNull();
  expect(previewAt(gapped, 50)).toBe(gapped[2]);
  expect(previewAt(gapped, 120)).toBe(gapped[2]);
  expect(previewAt(gapped, Number.NaN)).toBeNull();
  const large = Array.from({ length: 1000 }, (_, i) => ({ start: i * 5, end: (i + 1) * 5, x: i }));
  expect(previewAt(large, 0)).toBe(large[0]);
  expect(previewAt(large, 2497.5)).toBe(large[499]);
  expect(previewAt(large, 4999.9)).toBe(large[999]);
  expect(previewAt(large, 9999)).toBe(large[999]);
  const overlapping = [
    { start: 0, end: 20, x: 0 },
    { start: 5, end: 10, x: 1 },
    { start: 30, end: 40, x: 2 },
  ];
  expect(previewAt(overlapping, 7)).toBe(overlapping[0]);
  expect(previewAt(overlapping, 11)).toBe(overlapping[0]);
  expect(previewAt(overlapping, 25)).toBeNull();
  expect(previewAt(overlapping, 35)).toBe(overlapping[2]);
});
