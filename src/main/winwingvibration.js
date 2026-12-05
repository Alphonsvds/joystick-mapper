// Drives the vibration motors in WinWing/WINCTRL Orion 2 devices. These devices do not
// advertise DirectInput force feedback; their motors use vendor HID output reports instead.
// Report format follows the public WinWing HID driver protocol. The motor
// address is device-specific:
//   throttle: 02 01 BF ... <left>, 02 02 BF ... <right>
//   joystick: 02 07 BE ... <grip motor>
import { EventEmitter } from 'node:events';

export const WINWING_VIBRATION_IDS = Object.freeze(new Set(['4098:bea8', '4098:bd64', '4098:bc2a', '4098:b970']));

const report = (channel, value) => [0x02, channel, 0xbf, 0x00, 0x00, 0x03, 0x49, 0x00, value, 0x00, 0x00, 0x00, 0x00, 0x00];
const deviceReport = (address, value) => [0x02, address[0], address[1], 0x00, 0x00, 0x03, 0x49, 0x00, value, 0x00, 0x00, 0x00, 0x00, 0x00];

export class WinwingVibration extends EventEmitter {
  constructor(key = '') {
    super();
    this.status = { state: process.platform === 'win32' ? 'off' : 'unsupported', detail: '' };
    this.hid = null;
    this.key = key;
    this.wanted = { large: 0, small: 0 };
  }

  get open() {
    return this.hid !== null;
  }

  setStatus(state, detail = '') {
    if (this.status.state === state && this.status.detail === detail) return;
    this.status = { state, detail };
    this.emit('status', this.status);
  }

  start(hid) {
    if (this.status.state === 'unsupported') return false;
    this.close();
    if (!hid) {
      this.setStatus('missing');
      return false;
    }
    this.hid = hid;
    this.setStatus('ready');
    return true;
  }

  set(large, small) {
    this.wanted = { large: Number(large) || 0, small: Number(small) || 0 };
    if (!this.hid) return;
    if (this.key === '4098:bea8') {
      // The F-16 grip has one motor, addressed by the grip sub-device.
      this.write([0x07, 0xbe], Math.max(this.wanted.large, this.wanted.small));
      return;
    }
    if (this.key === '4098:bc2a') {
      // URSA MINOR Combat Stick has one grip motor. Its device number is
      // product-low-byte (0x2a) minus the family base (0x20).
      this.write([0x0a, 0xbf], Math.max(this.wanted.large, this.wanted.small));
      return;
    }
    // The throttle base exposes two grip motors.
    this.write([0x01, 0xbf], this.wanted.large);
    this.write([0x02, 0xbf], this.wanted.small);
  }

  write(address, value) {
    const hid = this.hid;
    if (!hid) return;
    const clamped = Math.max(0, Math.min(255, Math.round(Number(value) || 0)));
    Promise.resolve(hid.write(Array.isArray(address) ? deviceReport(address, clamped) : report(address, clamped))).catch((err) => {
      if (this.hid !== hid) return;
      this.setStatus('error', err.message);
      this.hid = null;
      this.wanted = { large: 0, small: 0 };
    });
  }

  close() {
    const hid = this.hid;
    this.hid = null;
    this.wanted = { large: 0, small: 0 };
    if (hid) {
      try {
        if (this.key === '4098:bea8') {
          Promise.resolve(hid.write(deviceReport([0x07, 0xbe], 0))).catch(() => {});
        } else if (this.key === '4098:bc2a') {
          Promise.resolve(hid.write(deviceReport([0x0a, 0xbf], 0))).catch(() => {});
        } else {
          Promise.resolve(hid.write(deviceReport([0x01, 0xbf], 0))).catch(() => {});
          Promise.resolve(hid.write(deviceReport([0x02, 0xbf], 0))).catch(() => {});
        }
      } catch {
        // The device may already have disappeared.
      }
    }
    if (this.status.state !== 'unsupported') this.setStatus('off');
  }
}

export const winwingReport = report;
export const winwingDeviceReport = deviceReport;
