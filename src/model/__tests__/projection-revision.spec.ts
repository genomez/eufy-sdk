import { describe, expect, it } from "vitest";
import { Device } from "../device.js";
import type { CloudRecord, CommandContext } from "../types.js";

const camera = (record: CloudRecord = {}) => Device.fromRecord("fixture", { model: "T8410", ...record });

describe("Device projection revision", () => {
  it("changes for raw property changes and stays stable for repeated values and renewed timestamps", () => {
    const dev = camera({ model: "T8114", params: { 1101: "88" } });
    const initial = dev.projectionRevision;
    dev.applyParams({ 1101: "88" }, 10);
    expect(dev.projectionRevision).toBe(initial);

    dev.applyParams({ 1101: "088" }, 20);
    expect(dev.getProperty("battery")?.value).toBe(88);
    const rawChanged = dev.projectionRevision;
    expect(rawChanged).toBeGreaterThan(initial);

    dev.applyParams({ 1101: "89" }, 30);
    expect(dev.getProperty("battery")?.value).toBe(89);
    const valueChanged = dev.projectionRevision;
    expect(valueChanged).toBeGreaterThan(rawChanged);

    dev.markPropertiesRefreshed(40);
    expect(dev.getProperty("battery")?.ts).toBe(40);
    expect(dev.projectionRevision).toBe(valueChanged);
  });

  it("changes when a property switches between previously reported parameter IDs with the same decoded value", () => {
    const dev = camera({ params: { 1035: "0", 2001: "1" } });
    expect(dev.getProperty("enabled")).toMatchObject({ paramType: 2001, value: true });
    const revision = dev.projectionRevision;
    expect(dev.applyParams({ 1035: "0" })).toEqual([]);
    expect(dev.getProperty("enabled")).toMatchObject({ paramType: 1035, value: true });
    expect(dev.projectionRevision).toBeGreaterThan(revision);
  });

  it.each([
    ["device label", { name: "fixture" }, { name: "fixture" }],
    ["model", { model: "T8423" }, { model: "T8423" }],
  ] as const)("changes on a %s update", (_label, update, manifest) => {
    const dev = camera();
    const revision = dev.projectionRevision;
    dev.reresolve(update);
    expect(dev.describe()).toMatchObject(manifest);
    expect(dev.projectionRevision).toBeGreaterThan(revision);
  });

  it("changes when the parent or its station context changes", () => {
    const dev = camera();
    const initial = dev.projectionRevision;
    dev.reresolve({ parentSn: "station" });
    expect(dev.stationSn).toBe("station");
    const attached = dev.projectionRevision;
    expect(attached).toBeGreaterThan(initial);

    const context = { stationModel: "T9000", channelIsUnambiguous: true };
    dev.setStationContext(context);
    const routed = dev.projectionRevision;
    expect(routed).toBeGreaterThan(attached);
    dev.setStationContext({ ...context });
    expect(dev.projectionRevision).toBe(routed);
    dev.setStationContext({ ...context, channelIsUnambiguous: false });
    expect(dev.projectionRevision).toBeGreaterThan(routed);
  });

  it("changes for new capability evidence and reported IDs even when no value is applied", () => {
    const dev = camera();
    const initial = dev.projectionRevision;
    expect(dev.reresolve({ params: { 1101: "88" } })).toContain("battery");
    const withBattery = dev.projectionRevision;
    expect(withBattery).toBeGreaterThan(initial);

    const record = { model: "T8410", params: { 1101: "88" }, dpParams: { 99_998: "1" } };
    const before = dev.describe();
    expect(dev.reresolve(record)).toEqual([]);
    expect(dev.describe()).toEqual(before);
    expect(dev.getProperty("unknown_99998")).toBeUndefined();
    const withReportedId = dev.projectionRevision;
    expect(withReportedId).toBeGreaterThan(withBattery);
    dev.reresolve(record);
    expect(dev.projectionRevision).toBe(withReportedId);
  });

  it("changes when capabilities bind or replace their action objects", () => {
    const dev = camera();
    const context: CommandContext = { codec: "camera", channel: 0, paramIds: new Set() };
    const sink = { dispatch: async () => {} };
    const unbound = dev.projectionRevision;
    dev.bindActions(context, sink);
    expect(dev.describe().bound).toBe(true);
    const bound = dev.projectionRevision;
    expect(bound).toBeGreaterThan(unbound);
    const original = dev.info?.();
    dev.bindActions(context, sink);
    expect(dev.info?.()).not.toBe(original);
    expect(dev.projectionRevision).toBeGreaterThan(bound);
  });
});
