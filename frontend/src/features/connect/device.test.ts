import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describeDevice, deviceId, keepTabConn, takeTabConn } from './device.ts'

function memory() {
  const m = new Map<string, string>()
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    m,
  }
}

const UA = {
  firefoxLinux: 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
  chromeWindows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
  edgeMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0',
  safariMac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
  safariIphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  androidWebView: 'Mozilla/5.0 (Linux; Android 14; SM-S911B Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/141.0.0.0 Mobile Safari/537.36',
  androidReduced: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36',
}

test('the web is named browser · system', () => {
  assert.deepEqual(describeDevice('web', UA.firefoxLinux), { name: 'Firefox · Linux', kind: 'web', caps: { volume: true, transfer: true } })
  assert.equal(describeDevice('web', UA.chromeWindows).name, 'Chrome · Windows')
  assert.equal(describeDevice('web', UA.edgeMac).name, 'Edge · macOS')
  assert.equal(describeDevice('web', UA.safariMac).name, 'Safari · macOS')
  assert.equal(describeDevice('web', UA.safariMac, 5).name, 'Safari · iPad')
})

test('Safari on an iPhone has no volume of its own', () => {
  const d = describeDevice('web', UA.safariIphone)
  assert.equal(d.name, 'Safari · iPhone')
  assert.equal(d.caps.volume, false)
})

test('the apps say Android (or the model) and iPhone or iPad', () => {
  assert.deepEqual(describeDevice('android', UA.androidWebView), { name: 'SM-S911B', kind: 'android', caps: { volume: true, transfer: true } })
  assert.equal(describeDevice('android', UA.androidReduced).name, 'Android')
  assert.deepEqual(describeDevice('ios', UA.safariIphone), { name: 'iPhone', kind: 'ios', caps: { volume: false, transfer: true } })
  assert.equal(describeDevice('ios', UA.safariMac, 5).name, 'iPad')
})

test('the device id is made once and kept', () => {
  const s = memory()
  const id = deviceId(s)
  assert.match(id, /^[0-9a-f-]{36}$/)
  assert.equal(deviceId(s), id)
})

test('a tab keeps its connection across a reload, but a copy of it does not', () => {
  const s = memory()
  const first = takeTabConn(s)
  assert.equal(first.seq, 0)
  // While the tab lives nothing is in storage, so a duplicated tab gets a new one.
  assert.notEqual(takeTabConn(memory()).id, first.id)
  assert.equal(s.m.size, 0)
  keepTabConn(s, first.id, 41)
  assert.deepEqual(takeTabConn(s), { id: first.id, seq: 41 })
  assert.equal(s.m.size, 0)
})
