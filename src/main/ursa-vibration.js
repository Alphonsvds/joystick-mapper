// Plays the game's rumble on a WINCTRL URSA MINOR Combat HOTAS (Windows only).
//
// These sticks and throttles have real
// vibration motors, but they are not DirectInput force feedback devices, so the
// DirectInput player (forcefeedback.js) can never find them. SimAppPro drives
// them with proprietary 14-byte HID output reports (Report ID 2), recovered by
// capturing SimAppPro2's own vibration test over USB and confirmed on the real
// hardware:
//
//   stick (PID BC27..BC2C)   02 <channel> BF 00 00 03 49 00 <speed> 00 00 00 00 00
//   throttle left  (B940)    02 04 B9 00 00 03 49 0E <speed> 00 00 00 00 00
//   throttle right (B940)    02 08 B9 00 00 03 49 10 <speed> 00 00 00 00 00
//
// The stick takes the Xbox pad's small motor, both throttle levers the large one.
//
// The frames must reach the device at exactly 14 bytes: SimAppPro sends them
// that way, and hidapi (under node-hid) pads every write to the longest output
// report (64 bytes on the throttle), which is not what the firmware was ever
// shown to accept. So the write goes through kernel32 WriteFile via koffi, the
// same way vigem.js talks to its driver; node-hid is only used to list the
// device paths, never to open the sticks.
//
// A device can expose several HID collections under the same USB ids, and only
// one of them takes output reports. start() therefore probes every candidate
// path with a harmless zero-speed frame and keeps the first one that accepts
// it; what went wrong with the others is kept in `diag` and shown in the
// status detail when nothing works.
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

export const URSA_VENDOR_ID = 0x4098;
export const URSA_THROTTLE_PID = 0xb940;
// Per-PID channel byte of the stick's BF frame (Fighter / Combat line).
export const STICK_CHANNELS = Object.freeze({
  0xbc27: 0x07, 0xbc28: 0x08, 0xbc29: 0x09,
  0xbc2a: 0x0a, 0xbc2b: 0x0b, 0xbc2c: 0x0c,
});

const clampSpeed = (v) => Math.round(Math.min(255, Math.max(0, Number(v) || 0)));

export const isUrsaDevice = (d) =>
  !!d && d.vendorId === URSA_VENDOR_ID &&
  (STICK_CHANNELS[d.productId] !== undefined || d.productId === URSA_THROTTLE_PID);

export function stickFrame(productId, speed) {
  const channel = STICK_CHANNELS[productId] ?? 0x0a;
  return [0x02, channel, 0xbf, 0x00, 0x00, 0x03, 0x49, 0x00,
    clampSpeed(speed), 0, 0, 0, 0, 0];
}

export function throttleFrame(identifier, motor, speed) {
  return [0x02, identifier, 0xb9, 0x00, 0x00, 0x03, 0x49, motor,
    clampSpeed(speed), 0, 0, 0, 0, 0];
}

export const throttleLeftFrame = (speed) => throttleFrame(0x04, 0x0e, speed);
export const throttleRightFrame = (speed) => throttleFrame(0x08, 0x10, speed);

// Every device node for one product id, best first: the joystick collection
// (usage page 1, usage 4) is the one that took the frames in testing, but the
// others stay as fallbacks for the probe in start().
export function candidatePaths(devices, productId) {
  const matches = (devices ?? []).filter(
    (d) => d.vendorId === URSA_VENDOR_ID && d.productId === productId && d.path);
  const isJoystick = (d) => d.usagePage === 0x0001 && d.usage === 0x0004;
  return [...matches.filter(isJoystick), ...matches.filter((d) => !isJoystick(d))]
    .map((d) => d.path);
}

const GENERIC_READ_WRITE = (0x80000000 | 0x40000000) >>> 0;
const FILE_SHARE_READ_WRITE = 0x00000001 | 0x00000002;
const OPEN_EXISTING = 3;
const INVALID_HANDLE = -1; // CreateFileW is loaded with an intptr_t result

let win32 = null;
function loadWin32() {
  if (win32) return win32;
  const koffi = createRequire(import.meta.url)('koffi');
  const kernel32 = koffi.load('kernel32.dll');
  win32 = {
    CreateFileW: kernel32.func(
      'intptr_t __stdcall CreateFileW(const char16_t *lpFileName, uint32_t dwDesiredAccess, uint32_t dwShareMode, void *lpSecurityAttributes, uint32_t dwCreationDisposition, uint32_t dwFlagsAndAttributes, intptr_t hTemplateFile)'),
    WriteFile: kernel32.func(
      'int __stdcall WriteFile(intptr_t hFile, void *lpBuffer, uint32_t nNumberOfBytesToWrite, void *lpNumberOfBytesWritten, void *lpOverlapped)'),
    CloseHandle: kernel32.func('int __stdcall CloseHandle(intptr_t hObject)'),
    GetLastError: kernel32.func('uint32_t __stdcall GetLastError()'),
    HidD_SetOutputReport: null,
  };
  try {
    const hid = koffi.load('hid.dll');
    win32.HidD_SetOutputReport = hid.func(
      'int __stdcall HidD_SetOutputReport(intptr_t HidDeviceObject, void *ReportBuffer, uint32_t ReportBufferLength)');
  } catch { /* WriteFile only, then */ }
  return win32;
}

// One exact-length write; reports what Windows said about it. The throttle
// refuses WriteFile (its driver wants the report through the HID class
// driver instead), so a failed WriteFile falls back to
// HidD_SetOutputReport — the same two-step the Python test tool used when it
// confirmed these frames on the real hardware.
function writeRaw(api, handle, frame) {
  const buf = Buffer.from(frame);
  const written = Buffer.alloc(4);
  const ok = api.WriteFile(handle, buf, buf.length, written, null);
  const n = written.readUInt32LE(0);
  if (ok !== 0 && n === buf.length) return { ok: true, via: 'wf', ret: ok, written: n, err: 0 };
  const err = ok === 0 ? api.GetLastError() : 0;
  if (api.HidD_SetOutputReport) {
    let sor = 0;
    try { sor = api.HidD_SetOutputReport(handle, buf, buf.length); } catch { sor = 0; }
    if (sor !== 0) return { ok: true, via: 'sor', ret: ok, written: n, err };
  }
  return { ok: false, via: '', ret: ok, written: n, err };
}

export class UrsaVibration extends EventEmitter {
  constructor() {
    super();
    this.status = {
      state: process.platform === 'win32' && process.arch === 'x64' ? 'off' : 'unsupported',
      detail: '',
    };
    this.handles = { stick: null, throttle: null };
    this.stickPid = 0;
    this.last = { stick: -1, left: -1, right: -1 };
    this.diag = [];
    this.testing = false;
  }

  get open() {
    return this.handles.stick !== null || this.handles.throttle !== null;
  }

  setStatus(state, detail = '') {
    if (this.status.state === 'unsupported' ||
        (this.status.state === state && this.status.detail === detail)) return;
    this.status = { state, detail };
    this.emit('status', this.status);
  }

  // Opens a write handle to the first candidate path (per product id) that
  // accepts a zero-speed probe frame. Returns { handle, pid } or null.
  acquire(api, devices, productIds, probeFrame) {
    for (const pid of productIds) {
      for (const path of candidatePaths(devices, pid)) {
        const h = api.CreateFileW(path, GENERIC_READ_WRITE, FILE_SHARE_READ_WRITE,
          null, OPEN_EXISTING, 0, 0);
        if (h === INVALID_HANDLE) {
          this.diag.push(`open ${pid.toString(16)} err=${api.GetLastError()}`);
          continue;
        }
        const w = writeRaw(api, h, probeFrame(pid));
        if (w.ok) {
          if (w.via === 'sor') this.diag.push(`${pid.toString(16)} via SetOutputReport`);
          return { handle: h, pid };
        }
        this.diag.push(`probe ${pid.toString(16)} ret=${w.ret} n=${w.written} err=${w.err}`);
        try { api.CloseHandle(h); } catch { /* ignore */ }
      }
    }
    return null;
  }

  // Opens write handles for whichever URSA devices are plugged in.
  // Returns true when at least one motor can be driven.
  start() {
    if (this.status.state === 'unsupported') return false;
    if (this.open) return true;
    let devices;
    try {
      const HID = createRequire(import.meta.url)('node-hid');
      // node-hid's devices() takes either no arguments or a vendor AND
      // product id pair; filtering happens in candidatePaths instead.
      devices = HID.devices();
    } catch (err) {
      this.setStatus('error', `node-hid: ${err.message}`);
      return false;
    }
    const api = loadWin32();
    this.diag = [];
    const stick = this.acquire(api, devices,
      Object.keys(STICK_CHANNELS).map(Number), (pid) => stickFrame(pid, 0));
    if (stick) {
      this.handles.stick = stick.handle;
      this.stickPid = stick.pid;
    }
    const throttle = this.acquire(api, devices, [URSA_THROTTLE_PID],
      () => throttleLeftFrame(0));
    if (throttle) this.handles.throttle = throttle.handle;
    if (!this.open) {
      this.setStatus('error', this.diag.join('; ').slice(0, 200) ||
        'URSA MINOR stick/throttle not found');
      return false;
    }
    this.last = { stick: -1, left: -1, right: -1 };
    this.setStatus('ready', this.diag.join('; ').slice(0, 120));
    return true;
  }

  // Plays each motor on its own, then all together, so the user can check the
  // hardware from the settings menu without starting a game. Direct frame
  // writes (set() stays quiet while a test runs). Returns false when no motor
  // could be driven or a write failed; the status says which.
  async test() {
    if (!this.open || this.testing) return false;
    this.testing = true;
    const api = loadWin32();
    const S = 190;
    const framesFor = (stick, left, right) => {
      const frames = [];
      if (this.handles.stick !== null) frames.push([this.handles.stick, stickFrame(this.stickPid, stick)]);
      if (this.handles.throttle !== null) {
        frames.push([this.handles.throttle, throttleLeftFrame(left)]);
        frames.push([this.handles.throttle, throttleRightFrame(right)]);
      }
      return frames;
    };
    const stage = async (stick, left, right, ms) => {
      for (const [handle, frame] of framesFor(stick, left, right)) {
        const w = writeRaw(api, handle, frame);
        if (!w.ok) {
          this.fail(`WriteFile test ret=${w.ret} n=${w.written} err=${w.err}`);
          return false;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, ms));
      return this.open;
    };
    try {
      if (this.handles.stick !== null && !(await stage(S, 0, 0, 600))) return false;
      if (this.handles.throttle !== null && !(await stage(0, S, 0, 600))) return false;
      if (this.handles.throttle !== null && !(await stage(0, 0, S, 600))) return false;
      if (!(await stage(235, 235, 235, 800))) return false;
      await stage(0, 0, 0, 0);
      this.last = { stick: 0, left: 0, right: 0 };
      return true;
    } finally {
      this.testing = false;
    }
  }

  // large/small are the Xbox pad's motor speeds, 0 to 255.
  set(large, small) {
    if (!this.open || this.testing) return;
    const jobs = [];
    if (this.handles.stick !== null) {
      jobs.push(['stick', this.handles.stick, stickFrame(this.stickPid, small), clampSpeed(small)]);
    }
    if (this.handles.throttle !== null) {
      jobs.push(['left', this.handles.throttle, throttleLeftFrame(large), clampSpeed(large)]);
      jobs.push(['right', this.handles.throttle, throttleRightFrame(large), clampSpeed(large)]);
    }
    const api = loadWin32();
    for (const [key, handle, frame, value] of jobs) {
      const changed = Math.abs(value - this.last[key]) >= 2 ||
        (value === 0) !== (this.last[key] === 0);
      if (!changed) continue;
      const w = writeRaw(api, handle, frame);
      if (!w.ok) {
        this.fail(`WriteFile ${key} ret=${w.ret} n=${w.written} err=${w.err}`);
        return;
      }
      this.last[key] = value;
    }
  }

  fail(step) {
    this.stopHandles();
    this.setStatus('error', step);
  }

  // Best effort: park every motor at 0, then let go of the handles.
  stopHandles() {
    const api = this.open ? loadWin32() : null;
    if (api) {
      const frames = [];
      if (this.handles.stick !== null) frames.push([this.handles.stick, stickFrame(this.stickPid, 0)]);
      if (this.handles.throttle !== null) {
        frames.push([this.handles.throttle, throttleLeftFrame(0)]);
        frames.push([this.handles.throttle, throttleRightFrame(0)]);
      }
      for (const [handle, frame] of frames) {
        try { writeRaw(api, handle, frame); } catch { /* the device may already be gone */ }
      }
      for (const key of Object.keys(this.handles)) {
        if (this.handles[key] !== null) {
          try { api.CloseHandle(this.handles[key]); } catch { /* ignore */ }
          this.handles[key] = null;
        }
      }
    }
    this.last = { stick: -1, left: -1, right: -1 };
  }

  close() {
    this.stopHandles();
    this.setStatus('off');
  }
}
