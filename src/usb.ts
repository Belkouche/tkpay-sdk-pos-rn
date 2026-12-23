/**
 * Links to the terminal: TCP (native socket, Android and iOS) and USB serial (Android USB host).
 *
 * The USB rules are those of the Node SDK 1.5.0 and the C# SDK 1.7.0, verified on a live Ingenico
 * Lane3600 and Sunmi P2 over USB from a computer.
 */

import type { UsbDeviceInfo, UsbTerminal } from './types';

/** Ingenico USB vendor id (0x0B00). */
export const INGENICO_VENDOR_ID = '0b00';

/** USB vendor id of a Sunmi P2 (0x05C6, Qualcomm). A live P2 reported "SUNMI", 05c6, 901f. */
export const SUNMI_VENDOR_ID = '05c6';

/** The terminal a USB device was identified as. */
export type IdentifiedTerminal = 'ingenico' | 'sunmi';

const isSunmi = (d: UsbDeviceInfo) =>
  /sunmi/i.test(d.manufacturer ?? '') || d.vendorId.toLowerCase() === SUNMI_VENDOR_ID;
const isIngenico = (d: UsbDeviceInfo) => d.vendorId.toLowerCase() === INGENICO_VENDOR_ID;

function pickSunmi(devices: UsbDeviceInfo[]): UsbDeviceInfo | undefined {
  return devices.find((d) => /sunmi/i.test(d.manufacturer ?? '')) ?? devices.find(isSunmi);
}

/** Vendor id 0x0B00, otherwise the first serial (CDC) device that is not a Sunmi. */
function pickIngenico(devices: UsbDeviceInfo[]): UsbDeviceInfo | undefined {
  return devices.find(isIngenico) ?? devices.find((d) => d.cdc && !isSunmi(d));
}

/**
 * Choose the USB device and the terminal to drive on it. Pure, for tests. A `!` may crash a
 * Sunmi's payment app, so `'auto'` picks a Sunmi only on its identity, an Ingenico on its vendor
 * id (or, with no terminal identified, the first serial device that is not a Sunmi), and throws
 * when both terminals are present. A `deviceName` given with `'auto'` is a Sunmi only if it is
 * identified as one, otherwise an Ingenico.
 */
export function resolveUsbTarget(
  devices: UsbDeviceInfo[],
  deviceName: string | undefined,
  terminal: UsbTerminal
): { deviceName: string; terminal: IdentifiedTerminal } {
  if (terminal !== 'auto') {
    const found = deviceName ?? (terminal === 'sunmi' ? pickSunmi(devices) : pickIngenico(devices))?.deviceName;
    if (!found) {
      throw new Error(
        `No ${terminal === 'sunmi' ? 'Sunmi' : 'Ingenico'} terminal found on USB. Check the cable, or set usbDeviceName.`
      );
    }
    return { deviceName: found, terminal };
  }
  if (deviceName) {
    const known = devices.find((d) => d.deviceName === deviceName);
    return { deviceName, terminal: known && isSunmi(known) ? 'sunmi' : 'ingenico' };
  }
  const ingenico = devices.filter(isIngenico);
  const sunmi = devices.filter(isSunmi);
  if (ingenico.length > 0 && sunmi.length > 0) {
    throw new Error(
      `Both an Ingenico (${ingenico[0].deviceName}) and a Sunmi (${sunmi[0].deviceName}) are on USB. Set usbDevice ('ingenico' or 'sunmi') and usbDeviceName.`
    );
  }
  if (sunmi.length > 0) return { deviceName: pickSunmi(sunmi)!.deviceName, terminal: 'sunmi' };
  const lane = pickIngenico(devices);
  if (lane) return { deviceName: lane.deviceName, terminal: 'ingenico' };
  const seen = devices.length
    ? devices.map((d) => `${d.deviceName} (${d.vendorId}:${d.productId})`).join(', ')
    : 'none';
  throw new Error(
    `No TKpay terminal found on USB (devices seen: ${seen}). Check the cable, or set usbDeviceName and usbDevice.`
  );
}

/** One connection to the terminal. `confirm` sends phase 2 (TM 002, TM 004) on the same one. */
export interface TerminalLink {
  request(tlv: string, timeout: number): Promise<string>;
  confirm(tlv: string, timeout: number): Promise<string>;
  close(): void;
}

export class TcpLink implements TerminalLink {
  constructor(
    private readonly native: () => any,
    private readonly host: string,
    private readonly port: number
  ) {}

  request(tlv: string, timeout: number): Promise<string> {
    return this.native().sendPaymentRequest(this.host, this.port, tlv, timeout);
  }

  confirm(tlv: string, timeout: number): Promise<string> {
    return this.native().sendConfirmation(tlv, timeout);
  }

  close(): void {}
}

/** Quiet time before a phase-2 frame (TM 002, TM 004), which the terminal is waiting for. */
export const SETTLE_MS = 500;

/**
 * Quiet time before a frame that starts a new operation. After a reply the Lane3600 keeps showing
 * or printing the result for a moment, and a request arriving then is lost (a TM 003 sent right
 * after TM 102 got no reply; the same request 3 s later completed).
 */
export const IDLE_MS = 3_000;

/**
 * The Lane3600 holds back every answer until ~30 s after the port opens, so a TM 101 delayed that
 * way reached the caisse after the terminal had stopped waiting for TM 002 and the payment was not
 * recorded. The first frame waits until the port has been open this long. Keep the client (and
 * the port) open between transactions to pay this once. Also applied to the Sunmi, as in the live
 * runs; it isn't known yet whether the Sunmi needs it.
 */
export const READY_MS = 32_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * USB serial link (Android USB host). The port stays open between operations. Ingenico: requests
 * end with the protocol terminator and the native module converts the terminal's byte lengths to
 * character lengths. Sunmi: no terminator (a `!` may crash its payment app), text read as UTF-8.
 */
export class UsbLink implements TerminalLink {
  private target?: { deviceName: string; terminal: IdentifiedTerminal };
  private open = false;
  private openedAt = 0;
  private lastRxAt = 0;

  constructor(
    private readonly native: () => any,
    private readonly opts: {
      terminal: UsbTerminal;
      deviceName?: string;
      baudRate: number;
      terminator: string;
      timing?: { readyMs: number; idleMs: number; settleMs: number };
    }
  ) {}

  /** The device and the terminal on it, from the USB devices. Opens nothing, sends nothing. */
  async resolve(): Promise<IdentifiedTerminal> {
    if (this.target) return this.target.terminal;
    const { terminal, deviceName } = this.opts;
    // A forced terminal on a named device needs no listing.
    const devices: UsbDeviceInfo[] =
      terminal !== 'auto' && deviceName ? [] : await this.native().usbListDevices();
    this.target = resolveUsbTarget(devices, deviceName, terminal);
    return this.target.terminal;
  }

  request(tlv: string, timeout: number): Promise<string> {
    return this.send(tlv, timeout, this.timing().idleMs);
  }

  confirm(tlv: string, timeout: number): Promise<string> {
    return this.send(tlv, timeout, this.timing().settleMs);
  }

  close(): void {
    this.target = undefined;
    if (!this.open) return;
    this.open = false;
    Promise.resolve(this.native().usbClose()).catch(() => {});
  }

  private timing() {
    return this.opts.timing ?? { readyMs: READY_MS, idleMs: IDLE_MS, settleMs: SETTLE_MS };
  }

  private async send(tlv: string, timeout: number, quiet: number): Promise<string> {
    const terminal = await this.resolve();
    const native = this.native();
    if (!this.open) {
      await native.usbOpen(this.target!.deviceName, this.opts.baudRate);
      this.open = true;
      this.openedAt = Date.now();
    }
    const wait = Math.max(this.openedAt + this.timing().readyMs, this.lastRxAt + quiet) - Date.now();
    if (wait > 0) await sleep(wait);

    const ingenico = terminal === 'ingenico';
    const frame =
      !ingenico || tlv === '' || tlv.endsWith(this.opts.terminator) ? tlv : tlv + this.opts.terminator;
    try {
      const reply: string = await native.usbSendReceive(frame, timeout, ingenico);
      this.lastRxAt = Date.now();
      return reply;
    } catch (error) {
      // The native module closed the port: a late reply must not be read as the answer to the
      // next request. The next call reopens it (and waits again for the terminal), after listing
      // the devices again: Android gives a replugged device a new name.
      this.open = false;
      this.target = undefined;
      throw error;
    }
  }
}
