# Pulsar "ComUsbUpgradeFile" flash protocol (reverse-engineered)

Source of truth: the vendor's own updater QA logs shipped inside the
official pulsar.gg firmware zips (cfg.ini sets `Log=1`), plus the
`.bin` files themselves. Captured 01/12/2026 from:

- `pulsar_mech_mouse_update_V0218.zip` — mouse, NRF52833, fw v2.18
- `pulsar_4K_dongle_update_v2.21.zip` — 4K dongle merge image, fw v2.21

The vendor tool (`Upgrade Tool.exe`, 168 KB, identical in both zips) is a
plain HID ferry: parse file, run the sequence below. Everything on the
wire is 64-byte HID reports, report id in byte 0, so WebHID's
`sendReport`/`inputreport` map onto it 1:1.

## .bin file format ("ComUsbUpgradeFile")

| offset | size | mouse zip | dongle merge zip |
|---|---|---|---|
| 0 | 4 | magic `3E 25 55 55` (">%UU") | magic `5B 24 55 55` ("[$UU") |
| 4 | u32 | 0x2D0 (header meta size) | 0x2D0 |
| 8 | u32 | payload size (file − 8192) | first-image (CH32V305) size, 0x71D0 = 29136 |
| 12 | u32 | 0 | second-image **offset**, 0x91D0 = 37328 |
| 23 | 64 | fileId `ComUsbUpgradeFile` | same |
| 87 | 64 | icName `NRF52833` | icName `CH32V305` |
| 151/215 | 64 | boot in/out endpoints | boot in/out endpoints |
| 279/343 | 64 | normal in/out endpoints | normal in/out endpoints |
| 599 | 64 | sensor name (`3395`) | empty |
| 8192 | … | firmware payload | image 1 payload; image 2 at its offset |

Endpoint strings name the Windows device path fragments, e.g. mouse:
normal `vid_3554&pid_f507&mi_01&col05` (wired), boot
`vid_3554&pid_f400&col01`. Dongle: normal `vid_3554&pid_f509&mi_01&col05`,
CH32 boot `vid_3554&pid_f401&col01`, NRF52810 boot `vid_3554&pid_f509&mi_01&col07`
(same device, different HID collection — no re-enumeration for the slave).

In merged files the slave at `[12]` is **itself a complete
ComUsbUpgradeFile** (third magic variant `53 21 55 55` = "S!UU", own 8 KB
header carrying icName `NRF52810` and the col07 boot endpoint, payload in
its last u32@8 bytes = 18,112). The parser in
`src/device/pulsar-upgrade-file.ts` reads it recursively; fixtures under
`src/device/fixtures/` hold both real vendor bins.

The checksum the tool puts in the handshake is NOT plain zlib CRC32
(payload crc32 `c70c889c`, handshake `31 C4 AC 73`). The device verifies
and reports via the `5B B5` status, so the client only replays it.

## Flash sequence (per image)

All reports 64 bytes; `R:` = device reply, `W:` = our write.

1. **Reset to boot mode** on the normal endpoint:
   `11 00 08 0D 00 00 00 [mode] [target] 01 D3 00 … [chk]`
   - mouse standalone: `11 00 08 0D 00 00 00 00 00 00 00 00 … 40`
   - dongle slave (NRF52810): `11 00 08 0D 00 00 00 03 01 01 D3 00 … 68`
   - dongle main (CH32V305): `11 00 08 0D 00 00 00 03 00 01 D3 00 … 69`
   (byte [8] selects target: 01 = wireless slave, 00 = USB MCU; the last
   byte differs accordingly — replay verbatim, checksum rule unknown.)
2. **Wait for boot mode** (~0.6–1.3 s): mouse re-enumerates as
   `3554:F400`, CH32 dongle as `3554:F401`; NRF52810 slave just exposes
   collection `col07` on the existing `F509`. WebHID needs permission for
   the boot PID *before* it appears — `requestDevice` filters persist for
   later connections, so ask at the start of the flow (user gesture).
3. **Handshake**: `W: 06 B0 00 00 00 00 <u32 LE payload size> <4 unknown
   bytes (per-file)> 00…` → device echoes the packet, then replies
   `06 5B B5 02 00…` and `06 5B B5 02 01…`.
4. **Data stream**: for each 32-byte chunk at payload offset `o`:
   `W: 06 B1 C0 20 00 00 00 <o u16 LE @b7> 00 00 00 00 00 00 00 00 00 <32-byte data @b17>`
   Device ACKs each with an exact echo. Sequential, ~1 ms per packet;
   92 KB mouse image = 2631 data packets.
5. **Final packet**: same framing with `C1 10` instead of `C0 20`, same
   trailing offset, remainder + `FF` padding.
6. **Completion**: replies `06 5B B5 05 …` then `06 5B B5 88 …` ⇒
   `All Upgrade Success`. Device reboots into normal mode.

Dongle merge images flash **slave first, then main** (two full
sequences from the one file, log: "Main and Slave Mode"). The vendor
README: update the **dongle before the mouse** or the pair may need
re-pairing.

## Safety notes for in-app flashing

- Never interrupt mid-stream; battery below ~30 % ⇒ refuse.
- Mouse boot mode is wired (normal endpoint is the wired f507 path); the
  vendor QA logs are wired for the mouse. Wireless OTA boot-mode reset
  is unproven — spike the dongle first (always on USB).
- Flashing the *same* version re-writes the image (cfg.ini
  `AlwaysUpgrade=1`); device-side check is the `5B B5` status.
- Wrong-MCU image risk: the merge filenames pin target PIDs
  (e.g. `PID-F509`); verify icName/endpoint match before sending.

## Reproduction

Logs/zips extracted under `D:\Scratch\pulsar-fw\` (mouse.zip,
dongle.zip). Narrative lines = log minus `Received Data`/`Write Data
Success`; packet fields identified by diffing the 32-byte offset
increment in bytes [7..8] and matching payload bytes to
`bin[8192+o:]`.
