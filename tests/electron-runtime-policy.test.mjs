import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const readRuntime = name => JSON.parse(fs.readFileSync(new URL('../desktop/electron-runtime/' + name, import.meta.url), 'utf8'));

test('the shipped desktop runtime includes the known Electron 44 security fixes', () => {
  const pin = readRuntime('package.json').dependencies.electron;
  const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(pin);
  assert.ok(stable, 'the desktop runtime must pin an exact stable Electron version');
  const [, major, minor] = stable.map(Number);
  assert.equal(major, 44, 'a runtime major upgrade requires separate compatibility acceptance');
  // 44.10.0 includes the certificate fixes in GHSA-jr5w-w6x2-84p9
  // and the protocol/ASAR fixes in GHSA-5q23-9fhh-mfv4 / GHSA-296p-m29w-w257.
  assert.ok(minor >= 10, 'the shipped Electron 44 runtime must include the fixes released by 44.10.0');
});

test('the desktop install lock resolves the exact audited runtime artifact', () => {
  const pin = readRuntime('package.json').dependencies.electron;
  const lock = readRuntime('package-lock.json');
  const runtime = lock.packages['node_modules/electron'];
  assert.equal(lock.packages[''].dependencies.electron, pin, 'npm ci must install the manifest pin');
  assert.equal(runtime.version, pin, 'the resolved runtime must match the manifest pin');
  const artifact = new URL(runtime.resolved);
  assert.equal(artifact.protocol, 'https:');
  assert.equal(artifact.pathname, '/electron/-/electron-' + pin + '.tgz', 'the tarball must belong to the pinned runtime');
  assert.match(runtime.integrity, /^sha512-[A-Za-z0-9+/]+={0,2}$/);
  assert.equal(Buffer.from(runtime.integrity.slice('sha512-'.length), 'base64').length, 64,
    'the artifact must carry a complete SHA-512 digest for npm integrity verification');
});
