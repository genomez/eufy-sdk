import { describe, expect, it } from "vitest";
import type { Command } from "../../../core/contracts.js";
import { buildRtcControlPacket, rtcCommandRoutable } from "../control-command.js";
import { parsePortalHeader } from "../portal-packet.js";

describe("production RTC control bytes", () => {
  it.each([1045, 1011, 1035, 1207, 1214, 1230, 1240, 1241, 1401, 1403, 1702, 1703, 1704, 1705, 1706, 1708])(
    "encodes direct scalar %i on the device channel",
    (param) => {
      const packet = buildRtcControlPacket(
        { kind: "set-param", param, value: 17, form: "direct-binary", channel: 2 },
        "fixture",
        2,
        7,
      );
      expect(parsePortalHeader(packet)).toMatchObject({ commandId: param, paramLength: 136, channel: 2, segment: 7 });
      const expected = Buffer.alloc(136);
      expected.writeUInt32LE(2, 0);
      expected.writeUInt32LE(17, 4);
      expected.write("fixture", 8, "ascii");
      expect(packet.subarray(16)).toEqual(expected);
    },
  );
  it.each([1249, 1250, 1251])("encodes recording setting %i with station-132", (cmd) => {
    const packet = buildRtcControlPacket({ kind: "p2p-station-scalar", cmd, value: 75, channel: 2 }, "fixture", 2, 9);
    expect(parsePortalHeader(packet)).toMatchObject({ commandId: cmd, paramLength: 132, channel: 2 });
    const expected = Buffer.alloc(132);
    expected.writeUInt32LE(75);
    expected.write("fixture", 4, "ascii");
    expect(packet.subarray(16)).toEqual(expected);
  });
  it("uses station channel 255 inside the direct body for the station itself", () => {
    const packet = buildRtcControlPacket(
      { kind: "set-param", param: 1035, value: 1, form: "auto", channel: 0 },
      "fixture",
      255,
      1,
    );
    expect(packet[12]).toBe(255);
    expect(packet.readUInt32LE(16)).toBe(255);
  });
  it("truncates and zero pads the ASCII account tail", () => {
    const make = (account: string) =>
      buildRtcControlPacket({ kind: "p2p-station-scalar", cmd: 1249, value: 1, channel: 2 }, account, 2, 1);
    expect(make("x").subarray(21)).toEqual(Buffer.alloc(127));
    expect(make("x".repeat(140)).subarray(20)).toEqual(Buffer.alloc(128, 120));
    expect(() => make("")).toThrow(/non-empty/);
  });
  it("refuses unverified bare JSON routes", () => {
    expect(rtcCommandRoutable({ kind: "set-json-raw", cmd: 1271, data: { snooze_time: 30 }, channel: 2 })).toBe(false);
  });
  it("carries exact UTF-8 raw text including NUL, without identity or JSON encoding", () => {
    const text = "text\u0000é\n";
    const packet = buildRtcControlPacket({ kind: "raw-text", cmd: 2731, text, channel: 2 }, "fixture", 2, 1);
    expect(parsePortalHeader(packet)).toMatchObject({ commandId: 2731, paramLength: Buffer.byteLength(text) });
    expect(packet.subarray(16)).toEqual(Buffer.from(text));
  });
  it.each([1286, 1718, 2731])(
    "protects C-string parameter %i (including bool 1286 and numeric 1718) in both binary layouts",
    (param) => {
      for (const cmd of [
        { kind: "set-param", param, value: 2, form: "direct-binary", channel: 2 },
        { kind: "p2p-station-scalar", cmd: param, value: 2, channel: 2 },
      ] as Command[]) {
        expect(rtcCommandRoutable(cmd)).toBe(false);
        expect(() => buildRtcControlPacket(cmd, "fixture", 2, 1)).toThrow(/not routable/);
      }
    },
  );
  it.each([-1, 1.5, NaN, Infinity, 0x100000000])("refuses invalid unsigned scalar %s", (value) => {
    expect(rtcCommandRoutable({ kind: "set-param", param: 1045, value, form: "auto", channel: 2 })).toBe(false);
  });
  it("does not reinterpret an explicitly int-string command as a binary scalar", () => {
    expect(rtcCommandRoutable({ kind: "set-param", param: 1400, value: 1, form: "int-string", channel: 2 })).toBe(
      false,
    );
  });
  it.each([0, 1])("encodes every byte of the verified int-string light packet for value %i", (value) => {
    const packet = buildRtcControlPacket(
      { kind: "p2p-int-string", cmd: 1400, value, valueSub: 9, channel: 9 },
      "fixture",
      9,
      7,
    );
    const expected = Buffer.alloc(152);
    Buffer.from("585a594878058800000000070900000209000000", "hex").copy(expected);
    expected.writeUInt32LE(value, 20);
    expected.write("fixture", 24, "ascii");
    expect(packet).toEqual(expected);
  });
  it("refuses unverified commands, values and channel layouts for int-string", () => {
    const verified = { kind: "p2p-int-string", cmd: 1400, value: 1, valueSub: 9, channel: 9 } as const;
    for (const change of [{ cmd: 1202 }, { value: 2 }, { valueSub: 0 }, { channel: 255, valueSub: 255 }])
      expect(rtcCommandRoutable({ ...verified, ...change })).toBe(false);
    expect(() => buildRtcControlPacket(verified, "fixture", 0, 7)).toThrow(/packet channel/);
  });
  it.each([1281, 1292, 1718, 1276])("retains the working 1350/0 envelope for %i", (cmd) => {
    const packet = buildRtcControlPacket(
      { kind: "set-payload", cmd, payload: { value: 1, channel: 2 }, mValue3: 0, channel: 2 },
      "fixture",
      2,
      1,
    );
    expect(parsePortalHeader(packet)?.commandId).toBe(1350);
    expect(JSON.parse(packet.subarray(16).toString())).toEqual({
      account_id: "fixture",
      cmd,
      mValue3: 0,
      payload: { value: 1, channel: 2 },
    });
  });
});

it.each([1015, 1145, 1235, 1246, 1410, 1280, 1281, 1282])(
  "refuses unverified scalar %i in every new layout",
  (param) => {
    expect(rtcCommandRoutable({ kind: "set-param", param, value: 1, form: "direct-binary", channel: 2 })).toBe(false);
    expect(rtcCommandRoutable({ kind: "p2p-station-scalar", cmd: param, value: 1, channel: 2 })).toBe(false);
    expect(rtcCommandRoutable({ kind: "raw-text", cmd: param, text: "fixture", channel: 2 })).toBe(false);
  },
);
it.each([1249, 1250, 1251])("refuses verified station scalar %i in the wrong layout", (param) => {
  expect(rtcCommandRoutable({ kind: "set-param", param, value: 1, form: "direct-binary", channel: 2 })).toBe(false);
});
