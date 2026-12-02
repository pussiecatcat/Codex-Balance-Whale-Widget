import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSupervisorLog } from '../desktop/macos/bounded-log.mjs';

function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-bounded-log-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'macos-supervisor.log');
  const log = createSupervisorLog({ file, maxBytes: 256, clock: () => 0, stderr: null, ...options });
  return { file, log };
}
const size = file => { try { return fs.statSync(file).size; } catch { return 0; } };
const text = file => fs.readFileSync(file, 'utf8');

test('repeated writes retain recent diagnostics within one current and one backup budget', t => {
  const { file, log } = fixture(t);
  for (let i = 0; i < 1000; i++) log('event ' + i + ' ' + 'x'.repeat(40));
  assert.ok(size(file) <= 256);
  assert.ok(size(file + '.1') <= 256);
  assert.ok(size(file) + size(file + '.1') <= 512);
  assert.match(text(file), /event 999 /);
  assert.match(text(file + '.1'), /event 99[0-8] /);
  assert.equal(fs.readdirSync(path.dirname(file)).length, 2, 'rotation must not create more backup generations');
});

test('one oversized multibyte message cannot exceed the byte budget or block future records', t => {
  const { file, log } = fixture(t);
  log('鲸'.repeat(100000));
  assert.ok(size(file) <= 256, 'a record must fit even when characters use several bytes');
  assert.ok(text(file).endsWith('\n'));
  assert.equal(text(file).includes('\ufffd'), false, 'truncate only at a complete UTF-8 character');
  log('after oversized record');
  assert.match(text(file), /after oversized record/);
  assert.ok(size(file) + size(file + '.1') <= 512);
});

test('old oversized logs are reduced before the next write without retaining oversized backups', t => {
  const { file, log } = fixture(t);
  fs.writeFileSync(file, 'a'.repeat(4096) + 'recent-before-upgrade\n');
  fs.writeFileSync(file + '.1', 'b'.repeat(8192));
  log('after upgrade');
  assert.ok(size(file) <= 256);
  assert.ok(size(file + '.1') <= 256);
  assert.ok(size(file) + size(file + '.1') <= 512);
  assert.match(text(file + '.1'), /recent-before-upgrade/);
  assert.match(text(file), /after upgrade/);
});

test('rotation failure drops the record instead of appending beyond the cap and later recovers', t => {
  let blocked = true;
  const fileSystem = Object.create(fs);
  fileSystem.renameSync = (from, to) => {
    if (blocked) throw Object.assign(new Error('fixture rotation blocked'), { code: 'EPERM' });
    return fs.renameSync(from, to);
  };
  const { file, log } = fixture(t, { fs: fileSystem });
  fs.writeFileSync(file, 'x'.repeat(250));
  for (let i = 0; i < 20; i++) assert.doesNotThrow(() => log('cannot rotate yet'));
  assert.equal(size(file), 250, 'failed rotation must never fall through to append');
  assert.equal(fs.existsSync(file + '.1'), false);
  blocked = false;
  log('recovered');
  assert.match(text(file), /recovered/);
  assert.ok(size(file) + size(file + '.1') <= 512);
});

test('unwritable oversized backup stops appends until the total budget can be enforced', t => {
  let blocked = true;
  const fileSystem = Object.create(fs);
  fileSystem.openSync = (file, ...args) => {
    if (blocked && file.endsWith('.1')) throw Object.assign(new Error('fixture backup locked'), { code: 'EACCES' });
    return fs.openSync(file, ...args);
  };
  const { file, log } = fixture(t, { fs: fileSystem });
  fs.writeFileSync(file, 'original\n');
  fs.writeFileSync(file + '.1', 'b'.repeat(4096));
  assert.doesNotThrow(() => log('drop until backup can be bounded'));
  assert.equal(text(file), 'original\n');
  blocked = false;
  log('backup recovered');
  assert.match(text(file), /backup recovered/);
  assert.ok(size(file) + size(file + '.1') <= 512);
});

test('interactive terminals retain echo while non-TTY streams receive no duplicate records', t => {
  const terminal = [], daemon = [];
  const tty = fixture(t, { stderr: { isTTY: true, write: record => terminal.push(String(record)) } });
  const pipe = fixture(t, { stderr: { isTTY: false, write: record => daemon.push(String(record)) } });
  tty.log('interactive diagnostic');
  pipe.log('daemon diagnostic');
  assert.match(terminal.join(''), /interactive diagnostic/);
  assert.equal(daemon.join(''), '');
  assert.match(text(pipe.file), /daemon diagnostic/);
});
