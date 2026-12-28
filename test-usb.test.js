/**
 * USB transport (Android USB host): terminal identification, framing per terminal, timing and
 * the network test. The native module is a scripted fake.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

let devices = [];
let replies = [];
const calls = [];
const fakeNative = {
  usbListDevices: async () => devices,
  usbOpen: async (name, baud) => { calls.push({ fn: 'usbOpen', name, baud }); },
  usbSendReceive: async (frame, timeout, byteLengths) => {
    calls.push({ fn: 'usbSendReceive', frame, timeout, byteLengths, at: Date.now() });
    const r = replies.shift();
    if (r instanceof Error) throw r;
    return r;
  },
  usbClose: async () => { calls.push({ fn: 'usbClose' }); },
};
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'react-native') {
    return { NativeModules: { TkpayNaps: fakeNative }, Platform: { OS: 'android' } };
  }
  return originalLoad.call(this, request, ...rest);
};

const { NapsPayClient, resolveUsbTarget, buildField } = require('./lib');
const { UsbLink } = require('./lib/usb');

const lane = { deviceName: '/dev/bus/usb/001/002', vendorId: '0b00', productId: '0080', cdc: true };
const p2 = { deviceName: '/dev/bus/usb/001/003', vendorId: '05c6', productId: '901f', manufacturer: 'SUNMI', cdc: true };
const otherCdc = { deviceName: '/dev/bus/usb/001/004', vendorId: '1234', productId: '0001', cdc: true };
const keyboard = { deviceName: '/dev/bus/usb/001/005', vendorId: '046d', productId: 'c31c', cdc: false };

function reset() { devices = []; replies = []; calls.length = 0; }

/** A client on USB with short timings, so the tests don't wait 32 s. */
function usbClient(opts = {}) {
  const client = new NapsPayClient({ transport: 'usb', ...opts });
  client.link = new UsbLink(() => fakeNative, {
    terminal: opts.usbDevice ?? 'auto',
    deviceName: opts.usbDeviceName,
    baudRate: 115200,
    terminator: '!',
    timing: { readyMs: 0, idleMs: 0, settleMs: 0, ...opts.timing },
  });
  return client;
}

const approved = buildField('001', '101') + buildField('013', '000') + buildField('008', '000042') +
  buildField('007', '516794******3315');
const confirmed = buildField('001', '102') + buildField('013', '000') + buildField('008', '000042');

test('resolveUsbTarget: vendor 0b00 is an Ingenico, SUNMI / 05c6 a Sunmi', () => {
  assert.deepEqual(resolveUsbTarget([keyboard, lane], undefined, 'auto'), { deviceName: lane.deviceName, terminal: 'ingenico' });
  assert.deepEqual(resolveUsbTarget([keyboard, p2], undefined, 'auto'), { deviceName: p2.deviceName, terminal: 'sunmi' });
  const qualcommNoName = { ...p2, manufacturer: undefined };
  assert.equal(resolveUsbTarget([qualcommNoName], undefined, 'auto').terminal, 'sunmi');
});

test('resolveUsbTarget: both terminals plugged in → error naming both, nothing chosen', () => {
  assert.throws(() => resolveUsbTarget([lane, p2], undefined, 'auto'), /Both an Ingenico \(\/dev\/bus\/usb\/001\/002\) and a Sunmi \(\/dev\/bus\/usb\/001\/003\)/);
});

test('resolveUsbTarget: no terminal identified → first serial device that is not a Sunmi, else error', () => {
  assert.deepEqual(resolveUsbTarget([keyboard, otherCdc], undefined, 'auto'), { deviceName: otherCdc.deviceName, terminal: 'ingenico' });
  assert.throws(() => resolveUsbTarget([keyboard], undefined, 'auto'), /No TKpay terminal found on USB .*046d:c31c/);
});

test('resolveUsbTarget: a named device is a Sunmi only if identified as one', () => {
  assert.equal(resolveUsbTarget([p2], p2.deviceName, 'auto').terminal, 'sunmi');
  assert.equal(resolveUsbTarget([p2], otherCdc.deviceName, 'auto').terminal, 'ingenico');
  assert.deepEqual(resolveUsbTarget([], '/dev/x', 'sunmi'), { deviceName: '/dev/x', terminal: 'sunmi' });
  assert.throws(() => resolveUsbTarget([lane], undefined, 'sunmi'), /No Sunmi terminal/);
  // A forced Ingenico never picks the Sunmi.
  assert.throws(() => resolveUsbTarget([p2], undefined, 'ingenico'), /No Ingenico terminal/);
});

test('Ingenico over USB: requests end with "!", replies read with byte lengths', async () => {
  reset();
  devices = [lane];
  replies = [approved, confirmed];
  const client = usbClient();
  const r = await client.processPayment({ amount: 1, registerId: '01', cashierId: '00001' });
  assert.equal(r.success, true);
  assert.deepEqual(calls[0], { fn: 'usbOpen', name: lane.deviceName, baud: 115200 });
  const sends = calls.filter((c) => c.fn === 'usbSendReceive');
  assert.equal(sends.length, 2);
  assert.ok(sends.every((c) => c.frame.endsWith('!') && c.byteLengths === true));
  assert.equal(calls.filter((c) => c.fn === 'usbOpen').length, 1, 'port kept open for the confirmation');
});

test('Sunmi over USB: no terminator, UTF-8, and the port is opened once for two sales', async () => {
  reset();
  devices = [p2];
  replies = [approved, confirmed, approved, confirmed];
  const client = usbClient();
  await client.processPayment({ amount: 1, registerId: '01', cashierId: '00001' });
  await client.processPayment({ amount: 2, registerId: '01', cashierId: '00001' });
  const sends = calls.filter((c) => c.fn === 'usbSendReceive');
  assert.equal(sends.length, 4);
  assert.ok(sends.every((c) => !/[!?]$/.test(c.frame) && c.byteLengths === false));
  assert.equal(calls.filter((c) => c.fn === 'usbOpen').length, 1);
});

test('USB timing: first frame waits for the port to be ready, a new operation waits after the last reply', async () => {
  reset();
  devices = [lane];
  replies = [approved, confirmed, buildField('001', '108') + buildField('013', '000')];
  const client = usbClient({ timing: { readyMs: 300, idleMs: 200, settleMs: 50 } });
  const t0 = Date.now();
  await client.processPayment({ amount: 1, registerId: '01', cashierId: '00001' });
  await client.printDuplicate('01', '00001');
  const [pay, confirm, dup] = calls.filter((c) => c.fn === 'usbSendReceive').map((c) => c.at - t0);
  assert.ok(pay >= 290, `first frame after ready (${pay} ms)`);
  assert.ok(confirm - pay >= 45 && confirm - pay < 190, `confirmation after settle only (${confirm - pay} ms)`);
  assert.ok(dup - confirm >= 190, `new operation after idle (${dup - confirm} ms)`);
});

test('USB error closes the port; the next call reopens it', async () => {
  reset();
  devices = [lane];
  replies = [Object.assign(new Error('Read timed out'), { code: 'TIMEOUT' }), buildField('001', '108') + buildField('013', '000')];
  const client = usbClient();
  const first = await client.printDuplicate('01', '00001');
  assert.equal(first.success, false);
  const second = await client.printDuplicate('01', '00001');
  assert.equal(second.success, true);
  assert.equal(calls.filter((c) => c.fn === 'usbOpen').length, 2);
});

test('USB lost confirmation: declined with the STAN, not approved', async () => {
  reset();
  devices = [p2];
  replies = [approved, Object.assign(new Error('Read timed out'), { code: 'TIMEOUT' })];
  const r = await usbClient().processPayment({ amount: 1, registerId: '01', cashierId: '00001' });
  assert.equal(r.success, false);
  assert.equal(r.responseCode, 'TIMEOUT');
  assert.equal(r.stan, '000042');
});

test('networkTest: sent to an Ingenico over USB, never to a Sunmi', async () => {
  reset();
  devices = [lane];
  replies = [buildField('001', '109') + buildField('013', '000')];
  const ok = await usbClient().networkTest('01', '00001');
  assert.equal(ok.success, true);
  assert.ok(calls.find((c) => c.fn === 'usbSendReceive').frame.startsWith('001003009'));

  reset();
  devices = [p2];
  const sunmi = await usbClient().networkTest('01', '00001');
  assert.equal(sunmi.responseCode, 'UNSUPPORTED');
  assert.equal(calls.length, 0, 'nothing opened or sent to the Sunmi');
});

test('testConnection over USB finds the terminal without sending anything', async () => {
  reset();
  devices = [p2];
  assert.equal(await usbClient().testConnection(), true);
  devices = [keyboard];
  assert.equal(await usbClient().testConnection(), false);
  assert.equal(calls.length, 0);
});

test('usbTerminal() and disconnect()', async () => {
  reset();
  devices = [p2];
  replies = [buildField('001', '108') + buildField('013', '000')];
  const client = usbClient();
  assert.equal(await client.usbTerminal(), 'sunmi');
  await client.printDuplicate('01', '00001');
  client.disconnect();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.at(-1).fn, 'usbClose');
});

test('tcp still requires a host; USB on a platform without it fails clearly', async () => {
  assert.throws(() => new NapsPayClient({}), /host is required/);
  const saved = fakeNative.usbListDevices;
  delete fakeNative.usbListDevices;
  try {
    await assert.rejects(NapsPayClient.listUsbDevices(), /Android only/);
  } finally {
    fakeNative.usbListDevices = saved;
  }
});

test('after an error the devices are listed again (a replugged device gets a new name)', async () => {
  reset();
  devices = [lane];
  replies = [Object.assign(new Error('USB device not found'), { code: 'CONNECTION_ERROR' }), buildField('001', '108') + buildField('013', '000')];
  const client = usbClient();
  assert.equal((await client.printDuplicate('01', '00001')).success, false);
  devices = [{ ...lane, deviceName: '/dev/bus/usb/001/009' }];
  assert.equal((await client.printDuplicate('01', '00001')).success, true);
  assert.equal(calls.filter((c) => c.fn === 'usbOpen').at(-1).name, '/dev/bus/usb/001/009');
});
