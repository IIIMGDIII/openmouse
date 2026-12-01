import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  compareVersions,
  currentFirmwareVersion,
  describeFirmwareEntities,
  extractVersionToken,
  getDfuInfo,
  mergeManifests,
  matchManifestEntry,
  type FirmwareDeviceRef,
  type FirmwareEntityInfo,
  type FirmwareManifest,
} from "./firmware-updates.ts";

const manifest: FirmwareManifest = {
  manifestVersion: 1,
  updatedAt: "2026-10-01T00:00:00.000Z",
  source: "test",
  devices: [
    {
      id: "logitech-pro-x-superlight-2",
      brand: "Logitech",
      nameMatch: ["PRO X SUPERLIGHT 2"],
      latestVersion: "27.1.2",
      downloadUrl: "https://www.logitechg.com/software/ghub",
    },
    {
      id: "logitech-g502-x",
      brand: "Logitech",
      nameMatch: ["G502 X"],
      latestVersion: "4.2.1",
      required: true,
    },
  ],
};

function device(overrides: Partial<FirmwareDeviceRef> = {}): FirmwareDeviceRef {
  return {
    brand: "Logitech",
    name: "PRO X SUPERLIGHT 2",
    modelId: null,
    firmware: ["Mouse v27.0.0"],
    interfaceId: null,
    ...overrides,
  };
}

test("extractVersionToken finds the dotted token inside driver strings", () => {
  assert.equal(extractVersionToken("Mouse v27.1.2"), "27.1.2");
  assert.equal(extractVersionToken("MPM 39.00.B0004"), "39.00");
  assert.equal(extractVersionToken("  "), null);
});

test("compareVersions compares numerically, not lexicographically", () => {
  assert.equal(compareVersions("27.0.0", "27.1.2"), -1);
  assert.equal(compareVersions("27.1.2", "27.1.2"), 0);
  assert.equal(compareVersions("9.10.0", "9.9.0"), 1);
  assert.equal(compareVersions("4.2", "4.2.1"), -1);
});

test("currentFirmwareVersion uses the first readable entry", () => {
  assert.equal(currentFirmwareVersion(["Mouse v27.0.0", "BL2 73.00.B0011"]), "27.0.0");
  assert.equal(currentFirmwareVersion([]), null);
});

test("matchManifestEntry matches on brand plus name substring", () => {
  assert.equal(matchManifestEntry(device(), manifest)?.id, "logitech-pro-x-superlight-2");
  assert.equal(matchManifestEntry(device({ brand: "Razer" }), manifest), null);
  assert.equal(matchManifestEntry(device({ name: "Unknown Mouse 123" }), manifest), null);
});

test("getDfuInfo reports available only when behind latest", () => {
  const behind = getDfuInfo(device(), manifest);
  assert.equal(behind?.dfuAvailable, true);
  assert.equal(behind?.dfuRequired, false);
  assert.equal(behind?.latestVersion, "27.1.2");

  const current = getDfuInfo(device({ firmware: ["Mouse v27.1.2"] }), manifest);
  assert.equal(current?.dfuAvailable, false);

  const required = getDfuInfo(
    device({ name: "G502 X", firmware: ["v1.0.0"] }),
    manifest,
  );
  assert.equal(required?.dfuAvailable, true);
  assert.equal(required?.dfuRequired, true);
});

test("getDfuInfo is null when unknown (no entry or no version)", () => {
  assert.equal(getDfuInfo(device({ name: "Unknown Mouse 123" }), manifest), null);
  assert.equal(getDfuInfo(device({ firmware: [] }), manifest), null);
});

const entityManifest: FirmwareManifest = {
  manifestVersion: 1,
  updatedAt: "2026-10-01T00:00:00.000Z",
  source: "test",
  devices: [
    {
      id: "logitech-g502-mpm",
      brand: "Logitech",
      nameMatch: ["G502"],
      firmwareName: "MPM",
      latestVersion: "39.00",
    },
  ],
};

test("entity entries compare only their own firmware element", () => {
  const behind = getDfuInfo(
    device({ name: "G502 X", firmware: ["OTHER 50.00", "MPM 38.00"] }),
    entityManifest,
  );
  assert.equal(behind?.dfuAvailable, true);
  assert.equal(behind?.entityName, "MPM");
  assert.equal(behind?.currentVersion, "38.00");

  const current = getDfuInfo(
    device({ name: "G502 X", firmware: ["OTHER 50.00", "MPM 39.00"] }),
    entityManifest,
  );
  assert.equal(current?.dfuAvailable, false);
  assert.equal(current?.currentVersion, "39.00");
});

test("entity entries never act as device-level fallbacks", () => {
  assert.equal(matchManifestEntry(device({ name: "G502 X" }), entityManifest), null);
});

test("describeFirmwareEntities reports each element separately", () => {
  const infos = describeFirmwareEntities(
    device({ name: "G502 X", firmware: ["OTHER 50.00", "MPM 38.00"] }),
    entityManifest,
  );
  assert.equal(infos.length, 2);
  assert.equal(infos[0]?.available, null);
  assert.equal(infos[0]?.entryId, null);
  assert.equal(infos[1]?.available, true);
  assert.equal(infos[1]?.latestVersion, "39.00");
});

test("interfaceId entries match exactly, names do not matter", () => {
  const m = {
    manifestVersion: 3,
    updatedAt: "2026-10-09T00:00:00.000Z",
    source: "test",
    devices: [
      { id: "g502@25.1.18", interfaceIds: ["046d_c094"], latestVersion: "25.1.18" },
    ],
  } as unknown as import("./firmware-updates.ts").FirmwareManifest;
  const hit = getDfuInfo(device({ name: "Totally Different Name", firmware: ["FW 24.0.0"], interfaceId: "046d_c094" }), m);
  assert.equal(hit?.dfuAvailable, true);
  assert.equal(hit?.latestVersion, "25.1.18");
  const miss = getDfuInfo(device({ name: "G502 X", firmware: ["FW 24.0.0"], interfaceId: "046d_ffff" }), m);
  assert.equal(miss, null);
});

test("matcherless entries never match anything", () => {
  const m = {
    manifestVersion: 3,
    updatedAt: "2026-10-09T00:00:00.000Z",
    source: "test",
    devices: [{ id: "empty", latestVersion: "1.0.0" }],
  } as unknown as import("./firmware-updates.ts").FirmwareManifest;
  assert.equal(getDfuInfo(device(), m), null);
});

test("receiver entries match by interfaceId without brand or names", () => {
  const m = {
    manifestVersion: 3,
    updatedAt: "2026-10-09T00:00:00.000Z",
    source: "test",
    devices: [
      { id: "recv", interfaceIds: ["046d_c54d", "046d_ab24"], latestVersion: "14.4.20", required: true },
    ],
  } as unknown as import("./firmware-updates.ts").FirmwareManifest;
  const ref = { brand: "Logitech", name: "PRO X SUPERLIGHT 2c", firmware: ["Receiver 14.3.19"], interfaceId: "046d_c54d" };
  const hit = getDfuInfo(ref, m);
  assert.equal(hit?.dfuAvailable, true);
  assert.equal(hit?.dfuRequired, true);
  const current = getDfuInfo({ ...ref, firmware: ["Receiver 14.4.20"] }, m);
  assert.equal(current?.dfuAvailable, false);
});

test("starlight X entity entries compare per element without a download", () => {
  const m = {
    manifestVersion: 3,
    updatedAt: "2026-10-10T00:00:00.000Z",
    source: "test",
    devices: [
      {
        id: "finalmouse-starlight-x-mouse",
        brand: "Finalmouse",
        nameMatch: ["Starlight X"],
        interfaceIds: ["361d_0300", "361d_0301"],
        firmwareName: "Mouse",
        latestVersion: "8.0.3",
        required: false,
      },
    ],
  } as unknown as import("./firmware-updates.ts").FirmwareManifest;
  const ref = {
    brand: "Finalmouse",
    name: "Finalmouse Starlight X",
    modelId: null,
    firmware: ["Mouse 8.0.2", "Dongle RF 8.0.3", "Dongle USB 8.0.3"],
    interfaceId: "361d_0300",
  };
  const behind = getDfuInfo(ref, m);
  assert.equal(behind?.dfuAvailable, true);
  assert.equal(behind?.entityName, "Mouse");
  assert.equal(behind?.currentVersion, "8.0.2");
  assert.equal(behind?.downloadUrl, undefined);
  const current = getDfuInfo({ ...ref, firmware: ["Mouse 8.0.3", "Dongle RF 8.0.3", "Dongle USB 8.0.3"] }, m);
  assert.equal(current?.dfuAvailable, false);
});

test("mergeManifests appends new ids and keeps existing ones", () => {
  const extra: FirmwareManifest = {
    manifestVersion: 1,
    updatedAt: "2026-12-01T00:00:00.000Z",
    source: "test extras",
    devices: [
      { id: "logitech-g502-x", brand: "Other", latestVersion: "99.9.9" },
      { id: "new-device", brand: "Pulsar", nameMatch: ["x2 v2"], firmwareName: "Mouse", latestVersion: "1.0.0" },
      { id: "versionless", brand: "Pulsar", latestVersion: "" },
    ],
  };
  const merged = mergeManifests(manifest, extra);
  assert.equal(merged.devices.length, 3);
  // Existing id wins — the extras file may not overwrite upstream data.
  assert.equal(merged.devices.find((d) => d.id === "logitech-g502-x")?.brand, "Logitech");
  assert.equal(merged.devices.some((d) => d.id === "new-device"), true);
  assert.equal(merged.devices.some((d) => d.id === "versionless"), false);
  assert.equal(manifest.devices.length, 2);
});

test("shipped pulsar extras resolve both firmware entities for a renamed X2 V2 Mini", () => {
  const pulsarManifest = JSON.parse(
    readFileSync(new URL("../../public/firmware-manifest-pulsar.json", import.meta.url), "utf-8"),
  ) as FirmwareManifest;
  // Identity exactly as the app reports it after the pulsar-identity rename.
  const ref: FirmwareDeviceRef = {
    brand: "Pulsar",
    name: "Pulsar X2 V2 Mini",
    modelId: null,
    firmware: ["Mouse v2.18", "Dongle v2.21"],
    interfaceId: "3554_f4a9",
  };
  const infos = describeFirmwareEntities(ref, pulsarManifest);
  assert.equal(infos.length, 2);
  const [mouse, dongle] = infos as [FirmwareEntityInfo, FirmwareEntityInfo];
  assert.equal(mouse.available, false);
  assert.equal(mouse.latestVersion, "2.18");
  assert.equal(dongle.available, false);
  assert.equal(dongle.latestVersion, "2.21");
  // The aggregate report is no longer Unknown: the pill goes green.
  assert.equal(getDfuInfo(ref, pulsarManifest)?.dfuAvailable, false);
  // An older mouse flips only the mouse entity.
  const behind = describeFirmwareEntities(
    { ...ref, firmware: ["Mouse v2.16", "Dongle v2.21"] },
    pulsarManifest,
  );
  assert.equal(behind[0]?.available, true);
  assert.equal(behind[1]?.available, false);
  assert.equal(getDfuInfo({ ...ref, firmware: ["Mouse v2.16", "Dongle v2.21"] }, pulsarManifest)?.downloadUrl,
    "https://www.pulsar.gg/cdn/shop/files/pulsar_mech_mouse_update_V0218.zip");
  // Receivers that never resolved a model name still match via the receiver id.
  const unresolved = getDfuInfo({ ...ref, name: "Pulsar 4K Wireless Receiver" }, pulsarManifest);
  assert.equal(unresolved?.currentVersion, "2.18");
});
