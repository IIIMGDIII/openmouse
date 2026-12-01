/** Real mouse names behind Pulsar wireless receivers.
 *
 *  Over the 2.4 GHz link WebHID only ever sees the receiver's USB
 *  descriptor, so a wireless connection would show "Pulsar 4K Wireless
 *  Receiver" everywhere. The driver does query the mouse's CID/MID over
 *  the air (exposed in status.connectionDetail) and resolves them against
 *  PULSAR_MODEL_NAMES in @openmouse/protocol — but that table comes from
 *  Pulsar's web database, which only enumerates CID 0x57 devices under
 *  the Pulsar vendor id. Two gaps follow:
 *  - The Pulsar 4K Wireless Receiver enumerates under the shared VGN
 *    vendor id (0x3554), so the driver's vendor gate never resolves a
 *    model name for it.
 *  - X2 V2-generation mice report CID 0x06, which is absent from that
 *    web database entirely.
 *
 *  This map fills the gap at the app layer. Entries need on-hardware
 *  verification before being added — the values below were read from a
 *  real X2 V2 Mini (CID 0x06 · MID 0x0B, firmware Mouse v2.18 /
 *  Dongle v2.21). Unknown CID/MID pairs keep the receiver's product
 *  name, which is still functional, just vague.
 */

import type { MouseStatus } from "@openmouse/protocol/drivers/mouse-types";

const PULSAR_VERIFIED_MODEL_NAMES: ReadonlyMap<number, string> = new Map([
  [(0x06 << 8) | 0x0b, "Pulsar X2 V2 Mini"],
]);

/** Matches the driver's readout format: "CID 0x06 · MID 0x0B · Dongle type 0". */
const CID_MID_PATTERN = /CID\s+0x([0-9a-f]{1,4})\s*·\s*MID\s+0x([0-9a-f]{1,4})/i;

/** Combined (cid << 8) | mid from a connectionDetail string, or null. */
export function pulsarCidMid(connectionDetail: string | null | undefined): number | null {
  const match = connectionDetail?.match(CID_MID_PATTERN);
  if (!match) return null;
  return (Number.parseInt(match[1]!, 16) << 8) | Number.parseInt(match[2]!, 16);
}

/** Verified model name for a connectionDetail readout, or null. */
export function pulsarModelName(connectionDetail: string | null | undefined): string | null {
  const id = pulsarCidMid(connectionDetail);
  return id === null ? null : PULSAR_VERIFIED_MODEL_NAMES.get(id) ?? null;
}

/** Rename a status that reports the receiver's USB name to the mouse model
 *  its CID/MID identifies. Everything downstream (sidebar, hero, firmware
 *  card, profile keys, remembered device names) follows status.name, so
 *  this single pass makes the true model appear in the whole app. The
 *  receiver keeps its place via the device's USB product name at the call
 *  sites that show it ("Connected via …"). */
export function identifyPulsarMouse(status: MouseStatus): MouseStatus {
  if (status.brand !== "Pulsar") return status;
  const model = pulsarModelName(status.connectionDetail);
  if (!model || status.name === model) return status;
  return { ...status, name: model, ui: { ...status.ui, defaultDisplayName: model } };
}
