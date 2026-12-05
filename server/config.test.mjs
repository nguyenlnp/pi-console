// Data folder and port settings; pure functions, so every OS is checked on any OS.
import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultDataDir, consolePort } from './util.mjs';

test('PI_CONSOLE_DATA wins on every OS', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    assert.equal(defaultDataDir({ platform, env: { PI_CONSOLE_DATA: '/x/data' }, home: '/h' }), '/x/data');
  }
});

test('Windows uses LOCALAPPDATA, else AppData\\Local under home', () => {
  assert.equal(defaultDataDir({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\L' }, home: 'C:\\H' }), 'C:\\L\\pi-console');
  assert.equal(defaultDataDir({ platform: 'win32', env: {}, home: 'C:\\H' }), 'C:\\H\\AppData\\Local\\pi-console');
});

test('macOS uses Application Support', () => {
  assert.equal(defaultDataDir({ platform: 'darwin', env: {}, home: '/Users/u' }), '/Users/u/Library/Application Support/pi-console');
});

test('Linux uses XDG_DATA_HOME, else ~/.local/share', () => {
  assert.equal(defaultDataDir({ platform: 'linux', env: { XDG_DATA_HOME: '/d' }, home: '/home/u' }), '/d/pi-console');
  assert.equal(defaultDataDir({ platform: 'linux', env: {}, home: '/home/u' }), '/home/u/.local/share/pi-console');
});

test('relative folders are refused or skipped, so the shell and the server agree on one folder', () => {
  assert.throws(() => defaultDataDir({ platform: 'linux', env: { PI_CONSOLE_DATA: 'data' }, home: '/home/u' }), /must be an absolute path/);
  assert.throws(() => defaultDataDir({ platform: 'win32', env: { PI_CONSOLE_DATA: 'data' }, home: 'C:\\H' }), /must be an absolute path/);
  assert.equal(defaultDataDir({ platform: 'linux', env: { XDG_DATA_HOME: 'rel' }, home: '/home/u' }), '/home/u/.local/share/pi-console');
  assert.equal(defaultDataDir({ platform: 'win32', env: { LOCALAPPDATA: 'rel' }, home: 'C:\\H' }), 'C:\\H\\AppData\\Local\\pi-console');
  for (const platform of ['win32', 'darwin', 'linux']) {
    assert.throws(() => defaultDataDir({ platform, env: {}, home: '' }), /No home folder/);
  }
});

test('PI_CONSOLE_PORT: default 5186, a valid port, anything else refused', () => {
  assert.equal(consolePort(undefined), 5186);
  assert.equal(consolePort(''), 5186);
  assert.equal(consolePort('5199'), 5199);
  for (const bad of ['0', '65536', 'abc', '+5186', ' 5186', '51.86', '-1', '1e3', '0x10']) {
    assert.throws(() => consolePort(bad), /PI_CONSOLE_PORT must be a port number/, bad);
  }
});
