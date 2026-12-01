/** Parser for Pulsar's "ComUsbUpgradeFile" firmware containers.
 *
 *  The vendor updater zips from pulsar.gg ship one .bin per product:
 *  a single firmware image (mice) or a merged two-MCU image (dongles:
 *  a USB MCU + a wireless MCU, flashed slave-first). The layout below
 *  was reverse-engineered from the vendor's own QA logs recorded inside
 *  the zips — see docs/pulsar-flash-protocol.md for the full wire
 *  protocol and the evidence for each field.
 *
 *  Header (8192 bytes):
 *    [0]   magic   3E 25 55 55 (single image) | 5B 24 55 55 (merged)
 *    [4]   u32le   0x2D0 (meta size, constant)
 *    [8]   u32le   first image payload size      (single: total payload)
 *    [12]  u32le   second image offset, absolute (0 = no second image)
 *    [23]  64 ASCII fileId "ComUsbUpgradeFile"
 *    [87]  64 ASCII icName  (NRF52833 / CH32V305 / NRF52810 …)
 *    [151] 64 ASCII boot HID endpoint   [279] 64 ASCII normal endpoint
 *    [599] 64 ASCII sensor name         (mice only)
 *  Payloads follow at [8192] (image 1) and at the [12] offset (image 2,
 *  running to EOF).
 */

const HEADER_SIZE = 8192;
const MAGIC_SINGLE = 0x3e255555;
const MAGIC_MERGED = 0x5b245555;
/** A merged file's embedded slave image is itself a complete upgrade file
 *  with this magic; parsed recursively through the same reader. */
const MAGIC_NESTED = 0x53215555;

/** Which MCU an image is for and how it is reached. */
export type PulsarImageRole = "device" | "main" | "slave";

export interface PulsarUpgradeImage {
  role: PulsarImageRole;
  /** MCU part name from the header (e.g. "NRF52833"). */
  icName: string;
  /** Windows device-path fragment for the bootloader HID interface, e.g. "vid_3554&pid_f400&col01". */
  bootEndpoint: string;
  /** Windows device-path fragment for the normal operating interface. */
  normalEndpoint: string;
  /** Sensor name for mouse images (PAW number, e.g. "3395"). */
  sensorName: string | null;
  /** Firmware payload exactly as it goes on the wire (32-byte chunks). */
  payload: Uint8Array;
}

export interface PulsarUpgradeFile {
  fileId: string;
  /** Merged dongle files list the USB MCU first ("main"); the log flashes the slave first. */
  images: PulsarUpgradeImage[];
}

/** Extract the numeric identity from a Windows device-path fragment. */
export function parseHidEndpoint(endpoint: string): {
  vendorId: number | null;
  productId: number | null;
  collection: number | null;
} {
  const vid = /vid_([0-9a-f]{1,4})/i.exec(endpoint);
  const pid = /pid_([0-9a-f]{1,4})/i.exec(endpoint);
  const col = /col([0-9a-f]{2})/i.exec(endpoint);
  return {
    vendorId: vid ? Number.parseInt(vid[1]!, 16) : null,
    productId: pid ? Number.parseInt(pid[1]!, 16) : null,
    collection: col ? Number.parseInt(col[1]!, 16) : null,
  };
}

function asciiField(bytes: Uint8Array, offset: number): string {
  const end = bytes.subarray(offset, offset + 64).indexOf(0);
  const slice = bytes.subarray(offset, end === -1 ? offset + 64 : offset + end);
  return new TextDecoder("latin1").decode(slice).trim();
}

function u32(bytes: Uint8Array, offset: number): number {
  return (
    bytes[offset]!
    + (bytes[offset + 1]! << 8)
    + (bytes[offset + 2]! << 16)
    + bytes[offset + 3]! * 0x100000000
  );
}

export function parsePulsarUpgradeFile(bytes: Uint8Array): PulsarUpgradeFile {
  if (bytes.length < HEADER_SIZE + 32) {
    throw new Error("Firmware file is too small to be a Pulsar upgrade file.");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = view.getUint32(0, false);
  if (magic !== MAGIC_SINGLE && magic !== MAGIC_MERGED && magic !== MAGIC_NESTED) {
    throw new Error("Not a Pulsar firmware upgrade file (magic mismatch).");
  }
  const fileId = asciiField(bytes, 23);
  if (fileId !== "ComUsbUpgradeFile") {
    throw new Error(`Unrecognised firmware file id "${fileId}".`);
  }

  const firstSize = u32(bytes, 8);
  const secondOffset = u32(bytes, 12);
  const shared = {
    icName: asciiField(bytes, 87),
    bootEndpoint: asciiField(bytes, 151),
    normalEndpoint: asciiField(bytes, 279),
    sensorName: asciiField(bytes, 599) || null,
  };

  if (magic === MAGIC_SINGLE || secondOffset === 0) {
    if (firstSize <= 0 || HEADER_SIZE + firstSize > bytes.length) {
      throw new Error("Firmware payload size does not fit the file.");
    }
    return {
      fileId,
      images: [{
        role: "device",
        ...shared,
        payload: bytes.subarray(bytes.length - firstSize),
      }],
    };
  }

  // Merged two-MCU image: main first at 8192, slave from secondOffset to EOF.
  if (firstSize <= 0 || secondOffset < HEADER_SIZE + firstSize) {
    throw new Error("Merged firmware image bounds are invalid.");
  }
  // The slave is a complete nested upgrade file (own 8 KB header), parsed
  // recursively. Its boot endpoint is a HID collection on the SAME device —
  // the slave never re-enumerates; see docs/pulsar-flash-protocol.md.
  const nested = parsePulsarUpgradeFile(bytes.subarray(secondOffset));
  if (nested.images.length !== 1) {
    throw new Error("Nested firmware image is itself merged (unexpected).");
  }
  return {
    fileId,
    images: [
      { role: "main", icName: shared.icName, bootEndpoint: asciiField(bytes, 151), normalEndpoint: asciiField(bytes, 279), sensorName: null, payload: bytes.subarray(HEADER_SIZE, HEADER_SIZE + firstSize) },
      { ...nested.images[0]!, role: "slave" as const },
    ],
  };
}

/** Minimal ZIP reader good enough for the vendor layout: finds *.bin
 *  members by name and inflates stored or deflated entries. Uses the
 *  browser's DecompressionStream so no dependency is added. */
export async function extractFirmwareBinsFromZip(zip: Uint8Array): Promise<Uint8Array[]> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  // End of Central Directory: signature 0x06054b50, within 22+65535 bytes of EOF.
  let eocd = -1;
  const scanFrom = Math.max(0, zip.length - 22 - 65535);
  for (let i = zip.length - 22; i >= scanFrom; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd === -1) throw new Error("Not a ZIP archive.");
  const count = view.getUint16(eocd + 10, true);
  let ptr = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const out: Uint8Array[] = [];
  for (let n = 0; n < count; n += 1) {
    if (view.getUint32(ptr, true) !== 0x02014b50) break;
    const method = view.getUint16(ptr + 10, true);
    const compSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localOffset = view.getUint32(ptr + 42, true);
    const name = decoder.decode(zip.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;
    if (!name.toLowerCase().endsWith(".bin")) continue;
    // Local file header: name/extra lengths differ from the central entry.
    const localExtra = view.getUint16(localOffset + 28, true);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const dataStart = localOffset + 30 + localNameLen + localExtra;
    const compData = zip.subarray(dataStart, dataStart + compSize);
    if (method === 0) {
      out.push(compData.slice());
    } else if (method === 8) {
      out.push(await inflateRaw(compData));
    } else {
      throw new Error(`Unsupported ZIP compression method ${method}.`);
    }
  }
  if (out.length === 0) throw new Error("The firmware archive contains no .bin file.");
  return out;
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const copy = data.slice();
  const stream = new Blob([copy.buffer as ArrayBuffer]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}
