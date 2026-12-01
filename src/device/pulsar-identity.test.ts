import assert from "node:assert/strict";
import test from "node:test";

import type { MouseStatus } from "@openmouse/protocol/drivers/mouse-types";

import { identifyPulsarMouse, pulsarCidMid, pulsarModelName } from "./pulsar-identity.ts";

/** Only the fields the identity pass reads; the cast keeps the fixture short. */
function pulsarStatus(overrides: Partial<MouseStatus> = {}): MouseStatus {
  return {
    brand: "Pulsar",
    name: "Pulsar 4K Wireless Receiver",
    connectionDetail: "CID 0x06 · MID 0x0B · Dongle type 0",
    firmware: ["Mouse v2.18", "Dongle v2.21"],
    ...overrides,
  } as unknown as MouseStatus;
}

test("pulsarCidMid parses the driver's hex readout", () => {
  assert.equal(pulsarCidMid("CID 0x06 · MID 0x0B · Dongle type 0"), 0x060b);
  assert.equal(pulsarCidMid("CID 0x57 · MID 0x24 · Dongle type 1"), 0x5724);
  // Preview fixtures use a decimal format the driver never emits.
  assert.equal(pulsarCidMid("CID 1 · MID 2 · Type 3"), null);
  assert.equal(pulsarCidMid("2.4 GHz receiver"), null);
  assert.equal(pulsarCidMid(null), null);
  assert.equal(pulsarCidMid(undefined), null);
});

test("pulsarModelName resolves verified models only", () => {
  assert.equal(pulsarModelName("CID 0x06 · MID 0x0B · Dongle type 0"), "Pulsar X2 V2 Mini");
  assert.equal(pulsarModelName("CID 0x06 · MID 0x02 · Dongle type 0"), null);
});

test("identifyPulsarMouse renames the receiver row to the mouse model", () => {
  const next = identifyPulsarMouse(pulsarStatus());
  assert.equal(next.name, "Pulsar X2 V2 Mini");
  assert.equal(next.ui?.defaultDisplayName, "Pulsar X2 V2 Mini");
  // Everything else rides through untouched.
  assert.deepEqual(next.firmware, ["Mouse v2.18", "Dongle v2.21"]);
  assert.equal(next.connectionDetail, "CID 0x06 · MID 0x0B · Dongle type 0");
});

test("identifyPulsarMouse leaves unknown and unrelated statuses alone", () => {
  const unknown = identifyPulsarMouse(pulsarStatus({ connectionDetail: "CID 0x09 · MID 0x01 · Dongle type 0" }));
  assert.equal(unknown.name, "Pulsar 4K Wireless Receiver");
  const other = identifyPulsarMouse(pulsarStatus({ brand: "VGN", name: "VGN F1 MOBA" }));
  assert.equal(other.name, "VGN F1 MOBA");
  const noDetail = identifyPulsarMouse(pulsarStatus({ connectionDetail: null }));
  assert.equal(noDetail.name, "Pulsar 4K Wireless Receiver");
});

test("identifyPulsarMouse is idempotent across status refreshes", () => {
  const once = identifyPulsarMouse(pulsarStatus());
  const twice = identifyPulsarMouse(once);
  assert.equal(twice.name, "Pulsar X2 V2 Mini");
  assert.equal(twice.ui?.defaultDisplayName, "Pulsar X2 V2 Mini");
});
