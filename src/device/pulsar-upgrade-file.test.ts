import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { deflateRawSync } from "node:zlib";

import {
  extractFirmwareBinsFromZip,
  parseHidEndpoint,
  parsePulsarUpgradeFile,
} from "./pulsar-upgrade-file.ts";

function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));
}

test("mouse upgrade file exposes the single NRF52833 image", () => {
  const file = parsePulsarUpgradeFile(fixture("pulsar-mouse-mech-v0218.bin"));
  assert.equal(file.fileId, "ComUsbUpgradeFile");
  assert.equal(file.images.length, 1);
  const img = file.images[0]!;
  assert.equal(img.role, "device");
  assert.equal(img.icName, "NRF52833");
  assert.equal(img.sensorName, "3395");
  assert.equal(img.bootEndpoint, "vid_3554&pid_f400&col01");
  assert.equal(img.normalEndpoint, "vid_3554&pid_f507&mi_01&col05");
  // Payload as recorded in the vendor QA log's first data packet.
  assert.equal(img.payload.length, 84176);
  assert.deepEqual([...img.payload.subarray(0, 8)], [0xc4, 0x84, 0x67, 0xea, 0x0e, 0xd3, 0x3a, 0x3e]);
  assert.deepEqual([...img.payload.subarray(-4)], [0x90, 0xde, 0xd0, 0x55]);
});

test("merged dongle upgrade file splits into main and slave images", () => {
  const file = parsePulsarUpgradeFile(fixture("pulsar-4k-dongle-merge-v2.21.bin"));
  assert.equal(file.images.length, 2);
  const [main, slave] = file.images;
  assert.equal(main!.role, "main");
  assert.equal(main!.icName, "CH32V305");
  assert.equal(main!.bootEndpoint, "vid_3554&pid_f401&col01");
  assert.equal(main!.payload.length, 29136);
  assert.deepEqual([...main!.payload.subarray(0, 8)], [0x34, 0xb9, 0x81, 0x24, 0xd3, 0x5d, 0xa8, 0xc2]);
  // The slave is a nested upgrade file with its own header.
  assert.equal(slave!.role, "slave");
  assert.equal(slave!.icName, "NRF52810");
  assert.equal(slave!.bootEndpoint, "vid_3554&pid_f509&mi_01&col07");
  assert.equal(slave!.payload.length, 18112);
  assert.deepEqual([...slave!.payload.subarray(0, 8)], [0x69, 0x2a, 0x72, 0xe1, 0x14, 0xbf, 0x44, 0x76]);
  // Images must not overlap.
  assert.ok(8192 + main!.payload.length <= 37328);
});

test("non-firmware bytes are rejected", () => {
  assert.throws(() => parsePulsarUpgradeFile(new Uint8Array(9000)), /magic mismatch/i);
  const bogus = new Uint8Array(9000);
  bogus.set([0x00, 0x01, 0x02, 0x03]);
  assert.throws(() => parsePulsarUpgradeFile(bogus), /magic mismatch/i);
});

test("parseHidEndpoint reads vid/pid/collection from Windows path fragments", () => {
  assert.deepEqual(parseHidEndpoint("vid_3554&pid_f400&col01"), { vendorId: 0x3554, productId: 0xf400, collection: 1 });
  assert.deepEqual(parseHidEndpoint("vid_3554&pid_f509&mi_01&col07"), { vendorId: 0x3554, productId: 0xf509, collection: 7 });
  assert.deepEqual(parseHidEndpoint("nonsense"), { vendorId: null, productId: null, collection: null });
});

/** Build a minimal store+deflate zip in memory (no zip lib needed). */
function makeZip(entries: Array<{ name: string; data: Uint8Array; deflate?: boolean }>): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = enc.encode(e.name);
    const body = e.deflate ? deflateRawSync(e.data) : e.data;
    const lh = new Uint8Array(30 + name.length + body.length);
    const lv = new DataView(lh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(8, e.deflate ? 8 : 0, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, body.length, true);
    lv.setUint16(26, name.length, true);
    lh.set(name, 30);
    lh.set(body, 30 + name.length);
    locals.push(lh);
    const ch = new Uint8Array(46 + name.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(10, e.deflate ? 8 : 0, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, body.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    ch.set(name, 46);
    centrals.push(ch);
    offset += lh.length;
  }
  const centralSize = centrals.reduce((s, c) => s + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  const total = offset + centralSize + 22;
  const out = new Uint8Array(total);
  let p = 0;
  for (const part of [...locals, ...centrals, eocd]) { out.set(part, p); p += part.length; }
  return out;
}

test("zip extraction finds .bin members stored and deflated", async () => {
  const payload = new Uint8Array(600);
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 37) & 0xff;
  const zip = makeZip([
    { name: "readme.txt", data: new TextEncoder().encode("hello") },
    { name: "tool/updater.exe", data: new Uint8Array([1, 2, 3]) },
    { name: "res/firmware.bin", data: payload },
    { name: "res/second.bin", data: payload, deflate: true },
  ]);
  const bins = await extractFirmwareBinsFromZip(zip);
  assert.equal(bins.length, 2);
  assert.deepEqual([...bins[0]!], [...payload]);
  assert.deepEqual([...bins[1]!], [...payload]);
});

test("zip without a .bin member reports a clear error", async () => {
  const zip = makeZip([{ name: "notes.txt", data: new TextEncoder().encode("x") }]);
  await assert.rejects(() => extractFirmwareBinsFromZip(zip), /no \.bin/i);
});
