/** Modified for genomez S1 experimental source preview, 2026-10-14. */
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveVideoFrame } from "../../../core/contracts.js";
import type { RtcSession } from "../session.js";
import { splitAnnexbNals } from "../../p2p/annexb.js";
import { LiveHevcPoc } from "../live-hevc-poc.js";
import {
  RtcLive,
  T9000Live,
  T9000_KEEPALIVE,
  buildT9000StartLive,
  isHevcKeyframe,
  stripT9000FramePrefix,
} from "../live.js";
import {
  buildPortalHeader,
  parsePortalHeader,
  PORTAL_HEADER_LENGTH,
  PortalLinkType,
  SegmentCounter,
} from "../portal-packet.js";
import { parsePtcsHeader } from "../ptcs-framer.js";
import { RtcLiveTimingRecorder } from "../live-timing.js";

/** A session that records what is sent and lets the test push media frames in. */
class FakeSession extends EventEmitter {
  sent: Buffer[] = [];
  raw: Buffer[] = [];
  open = true;
  sendCommand(pkt: Buffer): boolean {
    if (!this.open) return false;
    this.sent.push(pkt);
    return true;
  }
  sendRaw(b: Buffer): boolean {
    if (!this.open) return false;
    this.raw.push(b);
    return true;
  }
}

const START = Buffer.from([0, 0, 0, 1]);
const vps = Buffer.concat([START, Buffer.from([0x40, 0x01, 0x0c])]);
const idr = Buffer.concat([START, Buffer.from([0x26, 0x01, 0xaf, 0x00])]);
const pslice = Buffer.concat([START, Buffer.from([0x02, 0x01, 0xd0, 0x11])]);
/** A synthetic 1300 media packet with an exactly bounded portal video body. */
const media = (channel: number, annexB: Buffer, key: boolean, width = 1920, height = 1080) => {
  const prefix = Buffer.alloc(22);
  prefix.writeUInt32LE(annexB.length, 0);
  prefix[4] = key ? 1 : 0;
  prefix[5] = 1;
  prefix.writeUInt16LE(width, 10);
  prefix.writeUInt16LE(height, 12);
  const body = Buffer.concat([prefix, annexB]);
  return Buffer.concat([buildPortalHeader(T9000Live.MEDIA, body.length, channel, 0, 0), body]);
};
const inner = (pkt: Buffer) => {
  const hd = parsePortalHeader(pkt)!;
  return {
    hd,
    json: JSON.parse(pkt.subarray(PORTAL_HEADER_LENGTH, PORTAL_HEADER_LENGTH + hd.paramLength).toString("utf8")),
  };
};

/** Correlated start acknowledgement for source-observation qualification. */
function acknowledgeStart(session: FakeSession): void {
  const header = parsePortalHeader(session.sent.at(-1)!)!;
  session.emit(
    "commandData",
    Buffer.concat([buildPortalHeader(header.commandId, 4, header.channel, header.segment, 1), Buffer.alloc(4)]),
    PortalLinkType.COMMAND,
  );
}

function bits(value: number, length: number): string {
  return value.toString(2).padStart(length, "0");
}

function golomb(value: number): string {
  const code = (value + 1).toString(2);
  return "0".repeat(code.length - 1) + code;
}

/** Encode a synthetic NAL header and escaped RBSP prefix. */
function hevcNal(type: number, header: string): Buffer {
  const syntax = header + "1";
  const padded = syntax.padEnd(Math.ceil(syntax.length / 8) * 8, "0");
  const escaped: number[] = [];
  let zeros = 0;
  for (let i = 0; i < padded.length; i += 8) {
    const byte = Number.parseInt(padded.slice(i, i + 8), 2);
    if (zeros === 2 && byte <= 3) {
      escaped.push(3);
      zeros = 0;
    }
    escaped.push(byte);
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return Buffer.concat([START, Buffer.from([type << 1, 1, ...escaped])]);
}

const reorderPps = hevcNal(34, golomb(0).repeat(2) + "01011");
const makeReorderSets = (pocBits: number) => {
  const sps = hevcNal(
    33,
    "00000001" +
      "00000001" +
      "0".repeat(16) +
      "00000011" +
      "0".repeat(64) +
      golomb(0) +
      golomb(1) +
      golomb(1920) +
      golomb(1080) +
      "0" +
      golomb(0).repeat(2) +
      golomb(pocBits - 4),
  );
  return Buffer.concat([vps, sps, reorderPps]);
};
const reorderSets = makeReorderSets(16);
const makeIdr = () => hevcNal(19, "10" + golomb(0) + "000" + golomb(2) + "1");
const makeDelta = (poc: number, sliceType = 1, pocBits = 16) =>
  hevcNal(1, "1" + golomb(0) + "000" + golomb(sliceType) + "1" + bits(poc % 2 ** pocBits, pocBits));

describe("HEVC live picture headers", () => {
  it("reads all 16 POC bits from the first of multiple slices in an access unit", () => {
    const parser = new LiveHevcPoc();
    parser.read(splitAnnexbNals(Buffer.concat([reorderSets, makeIdr()])), false);
    const picture = Buffer.concat([makeDelta(0xabcd), hevcNal(1, "0" + golomb(0) + "1")]);
    expect(parser.read(splitAnnexbNals(picture), true)).toEqual({ kind: "p", ppsId: 0, pocBits: 16, lsb: 0xabcd });
  });

  it("reads a 16-bit slice POC whose last bit follows an emulation-prevention byte", () => {
    const parser = new LiveHevcPoc();
    parser.read(splitAnnexbNals(Buffer.concat([reorderSets, makeIdr()])), false);
    const slice = hevcNal(1, "1" + golomb(0) + "000" + golomb(1) + "0" + "0".repeat(23));
    expect(slice.subarray(7, 11)).toEqual(Buffer.from([0, 0, 3, 0]));
    expect(parser.read(splitAnnexbNals(slice), true)).toEqual({ kind: "p", ppsId: 0, pocBits: 16, lsb: 0 });
  });
});

describe("shared live HEVC reorder hold", () => {
  let live: RtcLive;
  let session: FakeSession;
  let timing: RtcLiveTimingRecorder;
  let consumer: ReturnType<RtcLive["attach"]>;
  let delivered: Buffer[];

  function emit(frame: Buffer, keyframe = false): void {
    session.emit("mediaData", media(101, frame, keyframe), PortalLinkType.LIVE);
  }

  function key(withSets = false): void {
    emit(withSets ? Buffer.concat([reorderSets, makeIdr()]) : makeIdr(), true);
  }

  function send(...pocs: number[]): void {
    for (const poc of pocs) emit(makeDelta(poc));
  }

  function counters() {
    const { recent, totals } = timing.snapshot();
    expect(recent[0]).toMatchObject(totals);
    return totals;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    session = new FakeSession();
    timing = new RtcLiveTimingRecorder();
    live = new RtcLive({
      session: session as unknown as RtcSession,
      seg: new SegmentCounter(),
      stationSn: "SYNTH_BASE",
      channel: 1,
      accountId: "synthetic",
      timing,
    });
    consumer = live.attach();
    delivered = [];
    consumer.on("video", (frame: LiveVideoFrame) => delivered.push(frame.data));
  });

  afterEach(() => {
    live.close();
    vi.useRealTimers();
  });

  it("delivers ordered pictures synchronously without starting a hold", () => {
    send(7);
    key(true);
    for (const poc of [1, 2, 3, 4]) {
      send(poc);
      expect(delivered.at(-1)).toEqual(makeDelta(poc));
    }
    expect(counters()).toMatchObject({ holdEvents: 0, maxHoldMs: 0, holdDisabled: 0 });
  });

  it.each([
    { first: 24, inversion: [25, 24, 26], recovered: 1 },
    { first: 18, inversion: [19, 18, 20], recovered: 1 },
    { first: 4, inversion: [5, 6, 7, 8, 4, 9], recovered: 4 },
    { first: 4, inversion: [5, 6, 7, 8, 9, 10, 11, 12, 4, 13], recovered: 8 },
  ])("recovers the inversion beginning with POC $first", ({ first, inversion, recovered }) => {
    key(true);
    for (let poc = 1; poc < first; poc++) send(poc);
    for (const poc of inversion) {
      send(poc);
      vi.advanceTimersByTime(50);
    }
    expect(delivered.slice(first)).toEqual([...inversion].sort((a, b) => a - b).map((poc) => makeDelta(poc)));
    expect(counters()).toMatchObject({
      framesReordered: recovered,
      holdEvents: 1,
      maxHeldFrames: recovered,
      maxHoldMs: 50 * recovered,
      resyncs: 0,
    });
  });

  it("times out without new input, drops late pictures and resumes with an IDR and retained sets", () => {
    key(true);
    send(1, 2, 4);
    vi.advanceTimersByTime(499);
    expect(consumer.primed).toBe(true);
    vi.advanceTimersByTime(1);
    expect(consumer.primed).toBe(false);
    send(1, 3, 5);
    expect(delivered.slice(1)).toEqual([makeDelta(1), makeDelta(2)]);
    key();
    send(1, 2, 1, 3);
    expect(delivered.slice(3)).toEqual([
      Buffer.concat([reorderSets, makeIdr()]),
      makeDelta(1),
      makeDelta(2),
      makeDelta(3),
    ]);
    expect(counters()).toMatchObject({ holdTimeouts: 1, resyncs: 1, framesSkippedToResync: 4, lateFramesDropped: 1 });
  });

  it("drops pending pictures and delivers the IDR that interrupts the hold", () => {
    key(true);
    send(1, 2, 4);
    key();
    send(1);
    vi.advanceTimersByTime(500);
    expect(delivered.slice(2)).toEqual([makeDelta(2), Buffer.concat([reorderSets, makeIdr()]), makeDelta(1)]);
    expect(counters()).toMatchObject({ holdTimeouts: 0, resyncs: 1, framesSkippedToResync: 1 });
  });

  it("drains across the POC wrap and drops a duplicate from the preceding POC cycle", () => {
    const delta = (poc: number) => makeDelta(poc, 1, 4);
    emit(Buffer.concat([makeReorderSets(4), makeIdr()]), true);
    for (let poc = 1; poc < 15; poc++) emit(delta(poc));
    for (const poc of [16, 15, 14, 17]) emit(delta(poc));
    expect(delivered.slice(15)).toEqual([15, 16, 17].map(delta));
    expect(counters()).toMatchObject({ framesReordered: 1, lateFramesDropped: 1 });
  });

  it("drops a late previous-GOP picture after an IDR without opening a hold", () => {
    key(true);
    for (let poc = 1; poc <= 38; poc++) send(poc);
    key();
    send(39);
    const nextGop = Array.from({ length: 12 }, (_, i) => i + 1);
    for (const poc of nextGop) {
      send(poc);
      vi.advanceTimersByTime(50);
    }
    expect(delivered.slice(40)).toEqual(nextGop.map((poc) => makeDelta(poc)));
    expect(counters()).toMatchObject({ outOfWindowFramesDropped: 1, holdEvents: 0, resyncs: 0, holdDisabled: 0 });
  });

  it("resyncs when the queued video bytes would exceed the byte cap", () => {
    key(true);
    send(1, 2);
    for (const poc of [4, 5]) emit(Buffer.concat([makeDelta(poc), Buffer.alloc(4 * 1024 * 1024, 255)]));
    expect(delivered).toHaveLength(3);
    expect(counters()).toMatchObject({ maxHeldFrames: 1, framesSkippedToResync: 2, resyncs: 1 });
  });

  it("does not count a future picture that exceeds the byte cap as a hold", () => {
    key(true);
    send(1, 2);
    emit(Buffer.concat([makeDelta(4), Buffer.alloc(8 * 1024 * 1024, 255)]));
    expect(delivered).toHaveLength(3);
    expect(counters()).toMatchObject({ holdEvents: 0, maxHeldFrames: 0, framesSkippedToResync: 1, resyncs: 1 });
  });

  it("clears the hold timer and buffered pictures on teardown", () => {
    key(true);
    const timers = vi.getTimerCount();
    send(2);
    expect(vi.getTimerCount()).toBe(timers + 1);
    consumer.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(500);
    expect(delivered).toHaveLength(1);
    expect(counters()).toMatchObject({ holdTimeouts: 0, resyncs: 0 });
  });

  it("delivers the recovered sequence to active consumers while a paused reader waits for the next IDR", () => {
    const second = live.attach();
    const secondFrames: Buffer[] = [];
    second.on("video", (frame: LiveVideoFrame) => secondFrames.push(frame.data));
    key(true);
    second.pause();
    send(2, 1);
    expect(delivered.slice(1)).toEqual([makeDelta(1), makeDelta(2)]);
    second.resume();
    send(3);
    expect(secondFrames).toHaveLength(1);
    key();
    send(1);
    expect(secondFrames.slice(1)).toEqual([Buffer.concat([reorderSets, makeIdr()]), makeDelta(1)]);
  });

  it("flushes the held frames in arrival order and fails open on an invalid slice header", () => {
    key(true);
    send(3, 2);
    const malformed = Buffer.concat([START, Buffer.from([2, 1, 0x80])]);
    emit(malformed);
    send(4);
    expect(delivered.slice(1)).toEqual([makeDelta(3), makeDelta(2), malformed, makeDelta(4)]);
    vi.advanceTimersByTime(500);
    expect(counters()).toMatchObject({ holdDisabled: 1, holdDisabledReason: 1, holdTimeouts: 0 });
  });

  it("disables the hold on a B slice", () => {
    key(true);
    emit(makeDelta(2, 0));
    send(4);
    expect(delivered.slice(1)).toEqual([makeDelta(2, 0), makeDelta(4)]);
    expect(counters()).toMatchObject({ holdDisabled: 1, holdDisabledReason: 2, holdEvents: 0 });
  });

  it.each([
    [2, 4, 6],
    [1, 3, 5],
  ])("falls back on unqualified cadence %j, %j, %j within one hold", (...pocs) => {
    key(true);
    send(...pocs);
    vi.advanceTimersByTime(499);
    expect(delivered).toHaveLength(pocs[0] === 1 ? 2 : 1);
    vi.advanceTimersByTime(1);
    send(8);
    expect(delivered.slice(1)).toEqual([...pocs, 8].map((poc) => makeDelta(poc)));
    expect(counters()).toMatchObject({ holdDisabled: 1, holdDisabledReason: 4, holdTimeouts: 1, resyncs: 0 });
  });

  it("falls back without dropping when an unqualified cadence jumps past the window", () => {
    const pocs = [2, 4, 6, 8, 10, 12, 14, 16, 18, 20];
    key(true);
    send(...pocs);
    expect(delivered.slice(1)).toEqual(pocs.map((poc) => makeDelta(poc)));
    expect(counters()).toMatchObject({ holdDisabled: 1, holdDisabledReason: 4, holdTimeouts: 0, resyncs: 0 });
    expect(counters().outOfWindowFramesDropped ?? 0).toBe(0);
  });

  it("clears the failed-hold count after a clean GOP", () => {
    key(true);
    send(1, 2, 4);
    vi.advanceTimersByTime(500);
    key();
    send(1, 2, 3, 4);
    key();
    send(1, 2, 4);
    vi.advanceTimersByTime(500);
    key();
    send(1, 3, 2);
    expect(delivered.slice(-3)).toEqual([1, 2, 3].map((poc) => makeDelta(poc)));
    expect(counters()).toMatchObject({ holdDisabled: 0, holdTimeouts: 2, resyncs: 2, framesReordered: 1 });
  });

  it("fails open after gaps in successive GOPs on a qualified stream", () => {
    key(true);
    send(1, 2, 4);
    vi.advanceTimersByTime(500);
    key();
    send(1, 2, 4);
    vi.advanceTimersByTime(500);
    send(8);
    expect(consumer.primed).toBe(false);
    key();
    send(2, 4);
    expect(delivered.slice(-2)).toEqual([makeDelta(2), makeDelta(4)]);
    expect(counters()).toMatchObject({ holdDisabled: 1, holdDisabledReason: 3, holdTimeouts: 2, resyncs: 2 });
  });
});

describe("T9000 live helpers", () => {
  it("builds the start-live frame the portal sends: streamId 1 in the header, chn_list as objects", () => {
    const { hd, json } = inner(buildT9000StartLive({ accountId: "acct", channel: 1, segment: 7 }));
    expect(hd.commandId).toBe(1350);
    expect(hd.channel).toBe(255);
    expect(hd.isResponse).toBe(1);
    expect(hd.segment).toBe(7);
    expect(json.cmd).toBe(1003);
    expect(json.payload).toMatchObject({
      ClientOS: "WEB",
      streamtype: 2,
      stitch_mode: 1,
      station_video_type: 6,
      play_id: 1,
      chn_list: [{ index: 0, chn: 1, sensor: 0, isUps: 0, isClicked: true }],
    });
  });
  it("strips the hub prefix to the first start code and recognises HEVC keyframes", () => {
    expect(stripT9000FramePrefix(Buffer.concat([Buffer.from("c502", "hex"), pslice])).equals(pslice)).toBe(true);
    expect(isHevcKeyframe(Buffer.concat([vps, idr]))).toBe(true);
    expect(isHevcKeyframe(pslice)).toBe(false);
  });
  it("keeps the portal's keepalive byte for byte", () => {
    expect(T9000_KEEPALIVE.length).toBe(36);
    expect(T9000_KEEPALIVE.subarray(20, 24).toString()).toBe("XZYH");
    expect(T9000_KEEPALIVE.readUInt16LE(24)).toBe(T9000Live.KEEPALIVE);
  });
});

describe("RtcLive", () => {
  let s: FakeSession;
  let seg: SegmentCounter;
  let idle: ReturnType<typeof vi.fn<() => void>>;
  let live: RtcLive;
  beforeEach(() => {
    vi.useFakeTimers();
    s = new FakeSession();
    seg = new SegmentCounter();
    idle = vi.fn<() => void>();
    live = new RtcLive({
      session: s as unknown as RtcSession,
      seg,
      stationSn: "T9000X",
      channel: 1,
      accountId: "acct",
      onIdle: idle,
      keepaliveMs: 1000,
    });
  });
  afterEach(() => vi.useRealTimers());

  it("delivers pre-ACK media normally while withholding camera-contact evidence", () => {
    const observe = vi.fn();
    const source = new RtcLive({
      session: s as unknown as RtcSession,
      seg,
      stationSn: "synthetic-station",
      channel: 2,
      accountId: "synthetic",
      onSourceMedia: observe,
    });
    const consumer = source.attach();
    const delivered = vi.fn();
    consumer.onMedia(delivered);
    s.emit("mediaData", media(101, idr, true), PortalLinkType.LIVE);
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(observe).not.toHaveBeenCalled();
    acknowledgeStart(s);
    s.emit("mediaData", media(101, pslice, false), PortalLinkType.LIVE);
    expect(observe).toHaveBeenCalledTimes(1);
    consumer.detach();
  });

  it("observes each decoded source frame once before consumer keyframe and pause filtering", () => {
    const onSourceMedia = vi.fn<() => void>();
    const source = new RtcLive({
      session: s as unknown as RtcSession,
      seg,
      stationSn: "T9000X",
      channel: 1,
      accountId: "acct",
      onSourceMedia,
    });
    const first = source.attach();
    const second = source.attach();
    acknowledgeStart(s);
    const received = vi.fn();
    first.onMedia(received);
    second.onMedia(received);

    s.emit("mediaData", media(101, pslice, false), PortalLinkType.LIVE);
    expect(onSourceMedia).toHaveBeenCalledTimes(1);
    expect(received).not.toHaveBeenCalled();
    s.emit("mediaData", media(101, Buffer.concat([vps, idr]), true), PortalLinkType.LIVE);
    expect(onSourceMedia).toHaveBeenCalledTimes(2);
    expect(received).toHaveBeenCalledTimes(2);
    first.pause();
    second.pause();
    s.emit("mediaData", media(101, pslice, false), PortalLinkType.LIVE);
    expect(onSourceMedia).toHaveBeenCalledTimes(3);
    expect(received).toHaveBeenCalledTimes(2);
    first.resume();
    second.resume();
    expect(onSourceMedia).toHaveBeenCalledTimes(3);
    first.detach();
    second.detach();
  });

  it.each([
    "wrong link",
    "wrong channel",
    "wrong command",
    "short portal header",
    "invalid portal magic",
    "truncated portal body",
    "short media header",
    "wrong media length",
    "wrong codec",
    "missing Annex B header",
    "short NAL header",
  ])("ignores %s for source media observations", (invalid) => {
    const onSourceMedia = vi.fn<() => void>();
    const source = new RtcLive({
      session: s as unknown as RtcSession,
      seg,
      stationSn: "T9000X",
      channel: 1,
      accountId: "acct",
      onSourceMedia,
    });
    const consumer = source.attach();
    acknowledgeStart(s);
    let packet = media(101, Buffer.concat([vps, idr]), true);
    let link: number = PortalLinkType.LIVE;
    switch (invalid) {
      case "wrong link":
        link = PortalLinkType.PLAYBACK;
        break;
      case "wrong channel":
        packet[12] = 102;
        break;
      case "wrong command":
        packet.writeUInt16LE(T9000Live.KEEPALIVE, 4);
        break;
      case "short portal header":
        packet = packet.subarray(0, PORTAL_HEADER_LENGTH - 1);
        break;
      case "invalid portal magic":
        packet[0] = 0;
        break;
      case "truncated portal body":
        packet = packet.subarray(0, packet.length - 1);
        break;
      case "short media header":
        packet = Buffer.concat([buildPortalHeader(T9000Live.MEDIA, 21, 101, 0), Buffer.alloc(21)]);
        break;
      case "wrong media length":
        packet.writeUInt32LE(1, PORTAL_HEADER_LENGTH);
        break;
      case "wrong codec":
        packet[PORTAL_HEADER_LENGTH + 5] = 0;
        break;
      case "missing Annex B header":
        packet = media(101, Buffer.from([1, 2, 3, 4, 5, 6]), true);
        break;
      case "short NAL header":
        packet = media(101, Buffer.from([0, 0, 0, 1, 0x26]), true);
        break;
    }
    s.emit("mediaData", packet, link);
    expect(onSourceMedia).not.toHaveBeenCalled();
    s.emit("mediaData", media(101, Buffer.concat([vps, idr]), true), PortalLinkType.LIVE);
    expect(onSourceMedia).toHaveBeenCalledTimes(1);
    consumer.detach();
  });

  it("filters media on the play slot (101), not the device channel: a camera on channel 5 still streams", () => {
    const l5 = new RtcLive({
      session: s as unknown as RtcSession,
      seg,
      stationSn: "T9000X",
      channel: 5,
      accountId: "acct",
      onIdle: idle,
      keepaliveMs: 1000,
    });
    const frames: number[] = [];
    const c = l5.attach();
    c.onMedia(({ frame }) => frames.push(frame.data.length));
    s.emit("mediaData", media(105, Buffer.concat([vps, idr]), true), PortalLinkType.LIVE); // device channel: NOT where video comes
    s.emit("mediaData", media(101, Buffer.concat([vps, idr]), true), PortalLinkType.LIVE); // play slot: this is the stream
    expect(frames.length).toBe(1);
    c.detach();
  });

  it("sends only 1003 on the first consumer and 1004 after the last one", () => {
    const c = live.attach();
    expect(live.active).toBe(true);
    const cmds = s.sent.map((p) => {
      const hd = parsePortalHeader(p)!;
      return hd.commandId === 1350 ? inner(p).json.cmd : hd.commandId;
    });
    expect(cmds).toEqual([1003]);
    c.detach();
    expect(live.active).toBe(false);
    expect(inner(s.sent[s.sent.length - 1]!).json.cmd).toBe(1004);
    expect(idle).toHaveBeenCalledTimes(1);
  });

  it.each(["false", "throw", "close"])(
    "cleans a synchronous %s start failure before returning a consumer",
    (failure) => {
      const sends: number[] = [];
      s.sendCommand = (packet) => {
        const command = inner(packet).json.cmd as number;
        sends.push(command);
        if (command === 1003) {
          if (failure === "false") return false;
          if (failure === "throw") throw new Error("synthetic start failure");
          s.emit("close");
        }
        return true;
      };
      expect(() => live.attach()).toThrow();
      expect(sends).toEqual([1003, 1004]);
      expect(live.active).toBe(false);
      expect(idle).toHaveBeenCalledTimes(1);
      expect(s.listenerCount("commandData")).toBe(0);
      expect(s.listenerCount("mediaData")).toBe(0);
      expect(s.listenerCount("close")).toBe(0);
      vi.advanceTimersByTime(5000);
      expect(s.raw).toHaveLength(0);
    },
  );

  it("closes consumers without error listeners and releases all resources", () => {
    const first = live.attach();
    const second = live.attach();
    expect(() => s.emit("close")).not.toThrow();
    expect(live.active).toBe(false);
    first.stop();
    second.stop();
    expect(idle).toHaveBeenCalledTimes(1);
    expect(s.sent.map((packet) => inner(packet).json.cmd)).toEqual([1003, 1004]);
    vi.advanceTimersByTime(5000);
    expect(s.raw).toHaveLength(0);
  });

  it("cleans every consumer even when an error handler throws", () => {
    const first = live.attach();
    const second = live.attach();
    first.on("error", () => {
      throw new Error("synthetic listener failure");
    });
    const stopped = vi.fn();
    second.on("stop", stopped);
    expect(() => s.emit("close")).toThrow("synthetic listener failure");
    expect(stopped).toHaveBeenCalledTimes(1);
    expect(live.active).toBe(false);
    expect(idle).toHaveBeenCalledTimes(1);
    expect(s.listenerCount("commandData")).toBe(0);
    expect(s.listenerCount("mediaData")).toBe(0);
    expect(s.listenerCount("close")).toBe(0);
  });

  it("releases the live lease even when the stop send throws", () => {
    const consumer = live.attach();
    s.sendCommand = () => {
      throw new Error("synthetic stop failure");
    };
    expect(() => consumer.stop()).not.toThrow();
    expect(live.active).toBe(false);
    expect(idle).toHaveBeenCalledTimes(1);
    expect(s.listenerCount("close")).toBe(0);
  });

  it("delivers only this camera's 1300 frames, prefix stripped, starting from a keyframe, with the size from the prefix", () => {
    const c = live.attach();
    const got: Array<{ keyframe: boolean; data: Buffer; width: number; height: number }> = [];
    c.on("video", (f) => got.push(f as never));
    s.emit("mediaData", media(101, pslice, false), PortalLinkType.LIVE); // P-frame before any keyframe: dropped
    s.emit("mediaData", media(102, Buffer.concat([vps, idr]), true), PortalLinkType.LIVE); // another camera: ignored
    s.emit("mediaData", media(101, Buffer.concat([vps, idr]), true), PortalLinkType.LIVE);
    s.emit("mediaData", media(101, pslice, false), PortalLinkType.LIVE);
    expect(got.map((f) => f.keyframe)).toEqual([true, false]);
    expect(got[0]!.data.equals(Buffer.concat([vps, idr]))).toBe(true);
    expect(got[1]!.data.equals(pslice)).toBe(true);
    expect(got[0]).toMatchObject({ width: 1920, height: 1080 });
    expect(c.awaitingKeyframe).toBe(false);
  });

  it("sends the raw keepalive on its interval, unframed, and stops it with the live", () => {
    const c = live.attach();
    vi.advanceTimersByTime(2500);
    expect(s.raw).toHaveLength(2);
    expect(s.raw[0]!.equals(T9000_KEEPALIVE)).toBe(true);
    expect(parsePtcsHeader(s.raw[0]!)).toBeUndefined(); // not PTCS-framed
    c.detach();
    vi.advanceTimersByTime(5000);
    expect(s.raw).toHaveLength(2);
  });

  it("reports frame-size changes and return to the original size on one live consumer", () => {
    const consumer = live.attach();
    const sizes: Array<[number, number]> = [];
    consumer.on("video", ({ width, height }: LiveVideoFrame) => sizes.push([width, height]));
    const keyframe = Buffer.concat([vps, idr]);
    s.emit("mediaData", media(101, keyframe, true), PortalLinkType.LIVE);
    s.emit("mediaData", media(101, keyframe, true, 2560, 1440), PortalLinkType.LIVE);
    s.emit("mediaData", media(101, keyframe, true), PortalLinkType.LIVE);
    expect(sizes).toEqual([[1920, 1080], [2560, 1440], [1920, 1080]]);
    expect(s.sent.map((packet) => inner(packet).json.cmd)).toEqual([1003]);
  });

  it.each(["on", "addListener", "once", "prependListener", "prependOnceListener", "onMedia"] as const)(
    "waits for a live IDR after an asynchronously delayed %s video subscription",
    async (method) => {
      const c = live.attach();
      const got: LiveVideoFrame[] = [];
      const started = vi.fn();
      c.on("start", started);
      s.emit("mediaData", media(101, Buffer.concat([vps, idr]), true), PortalLinkType.LIVE);
      expect(c.primed).toBe(false);
      expect(started).not.toHaveBeenCalled();
      const subscription = new Promise<void>((resolve) => {
        setTimeout(() => {
          if (method === "onMedia") c.onMedia(({ frame }) => got.push(frame));
          else c[method]("video", (frame: LiveVideoFrame) => got.push(frame));
          resolve();
        }, 50);
      });
      s.emit("mediaData", media(101, pslice, false), PortalLinkType.LIVE);
      await vi.advanceTimersByTimeAsync(50);
      await subscription;
      expect(got).toEqual([]);
      s.emit("mediaData", media(101, pslice, false), PortalLinkType.LIVE);
      expect(got).toEqual([]);
      s.emit("mediaData", media(101, idr, true), PortalLinkType.LIVE);
      expect(got.map((frame) => frame.keyframe)).toEqual([true]);
      expect(got[0]!.data).toEqual(Buffer.concat([vps, idr]));
      expect(started).toHaveBeenCalledTimes(1);
      c.detach();
    },
  );

  it("rearms when the last video listener leaves and a new listener subscribes", () => {
    const c = live.attach();
    const first = vi.fn();
    c.on("video", first);
    s.emit("mediaData", media(101, idr, true), PortalLinkType.LIVE);
    expect(first).toHaveBeenCalledTimes(1);
    c.off("video", first);
    const next = vi.fn();
    c.on("video", next);
    expect(c.primed).toBe(false);
    s.emit("mediaData", media(101, pslice, false), PortalLinkType.LIVE);
    expect(next).not.toHaveBeenCalled();
    s.emit("mediaData", media(101, idr, true), PortalLinkType.LIVE);
    expect(next).toHaveBeenCalledTimes(1);
    c.detach();
  });

  it.each(["on", "addListener", "once", "prependListener", "prependOnceListener", "onMedia"] as const)(
    "preserves the %s video subscription gate after all listeners are removed",
    (method) => {
      const c = live.attach();
      c.on("video", () => {});
      s.emit("mediaData", media(101, idr, true), PortalLinkType.LIVE);
      c.removeAllListeners();
      const got: LiveVideoFrame[] = [];
      if (method === "onMedia") c.onMedia(({ frame }) => got.push(frame));
      else c[method]("video", (frame: LiveVideoFrame) => got.push(frame));
      s.emit("mediaData", media(101, pslice, false), PortalLinkType.LIVE);
      expect(got).toEqual([]);
      s.emit("mediaData", media(101, idr, true), PortalLinkType.LIVE);
      expect(got.map((frame) => frame.keyframe)).toEqual([true]);
      c.detach();
    },
  );

  it("keeps independently timed consumers on the shared source without stalling an existing reader", () => {
    const first = live.attach();
    const second = live.attach();
    const early: boolean[] = [];
    const late: boolean[] = [];
    first.onMedia(({ frame }) => early.push(frame.keyframe));
    s.emit("mediaData", media(101, idr, true), PortalLinkType.LIVE);
    second.onMedia(({ frame }) => late.push(frame.keyframe));
    s.emit("mediaData", media(101, pslice, false), PortalLinkType.LIVE);
    expect(early).toEqual([true, false]);
    expect(late).toEqual([]);
    s.emit("mediaData", media(101, idr, true), PortalLinkType.LIVE);
    s.emit("mediaData", media(101, pslice, false), PortalLinkType.LIVE);
    expect(late).toEqual([true, false]);
    expect(s.sent.map((packet) => inner(packet).json.cmd)).toEqual([1003]);
    first.detach();
    expect(live.active).toBe(true);
    second.detach();
    expect(s.sent.map((packet) => inner(packet).json.cmd)).toEqual([1003, 1004]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not count audio subscriptions as video subscriptions or gate audio events", () => {
    const c = live.attach();
    const audio = vi.fn();
    const video = vi.fn();
    c.on("audio", audio);
    const frame = { codec: "aac-lc", data: Buffer.from([1, 2]) };
    c.emit("audio", frame);
    s.emit("mediaData", media(101, idr, true), PortalLinkType.LIVE);
    expect(c.primed).toBe(false);
    expect(audio).toHaveBeenCalledExactlyOnceWith(frame);
    c.on("video", video);
    s.emit("mediaData", media(101, pslice, false), PortalLinkType.LIVE);
    c.emit("audio", frame);
    expect(audio).toHaveBeenCalledTimes(2);
    expect(video).not.toHaveBeenCalled();
    s.emit("mediaData", media(101, idr, true), PortalLinkType.LIVE);
    expect(video).toHaveBeenCalledTimes(1);
    c.detach();
  });

  it("keeps the source startup deadline separate from a delayed subscriber's IDR wait", () => {
    const c = live.attach();
    s.emit("mediaData", media(101, idr, true), PortalLinkType.LIVE);
    vi.advanceTimersByTime(T9000Live.FIRST_FRAME_TIMEOUT_MS + 1);
    expect(live.active).toBe(true);
    const frames = vi.fn();
    c.on("video", frames);
    s.emit("mediaData", media(101, pslice, false), PortalLinkType.LIVE);
    expect(frames).not.toHaveBeenCalled();
    s.emit("mediaData", media(101, idr, true), PortalLinkType.LIVE);
    expect(frames).toHaveBeenCalledTimes(1);
    expect(s.sent).toHaveLength(1);
    c.detach();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cannot deliver or restart after detaching before a delayed video subscription", async () => {
    const c = live.attach();
    s.emit("mediaData", media(101, idr, true), PortalLinkType.LIVE);
    c.detach();
    await Promise.resolve();
    const frames = vi.fn();
    c.on("video", frames);
    s.emit("mediaData", media(101, idr, true), PortalLinkType.LIVE);
    vi.advanceTimersByTime(T9000Live.FIRST_FRAME_TIMEOUT_MS + 1);
    expect(frames).not.toHaveBeenCalled();
    expect(live.active).toBe(false);
    expect(idle).toHaveBeenCalledTimes(1);
    expect(s.sent.map((packet) => inner(packet).json.cmd)).toEqual([1003, 1004]);
    expect(s.listenerCount("mediaData")).toBe(0);
    expect(s.listenerCount("commandData")).toBe(0);
    expect(s.listenerCount("close")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resumes on the next keyframe after a pause and fails every consumer when the session closes", () => {
    const c = live.attach();
    const got: boolean[] = [];
    const errors: string[] = [];
    c.on("video", (f) => got.push((f as { keyframe: boolean }).keyframe));
    c.on("error", (e: Error) => errors.push(e.message));
    s.emit("mediaData", media(101, Buffer.concat([vps, idr]), true), PortalLinkType.LIVE);
    c.pause();
    s.emit("mediaData", media(101, pslice, false), PortalLinkType.LIVE);
    c.resume();
    s.emit("mediaData", media(101, pslice, false), PortalLinkType.LIVE); // after resume: waits for a keyframe
    s.emit("mediaData", media(101, Buffer.concat([vps, idr]), true), PortalLinkType.LIVE);
    expect(got).toEqual([true, true]);
    s.emit("close");
    expect(errors[0]).toMatch(/session closed/);
    expect(live.active).toBe(false);
  });
});
