import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigStore } from '../runtime/config.mjs';
import { ApiModelRegistry } from '../runtime/api-models.mjs';
import { ProviderStore } from '../runtime/provider-store.mjs';

const fixture = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whale-provider-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('legacy settings and models merge into one file without losing either side', t => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, 'api-settings.json'), JSON.stringify({ provider: 'deepseek', currency: 'CNY', keyEnv: 'DEEPSEEK_API_KEY' }));
  fs.writeFileSync(path.join(dir, 'api-models.json'), JSON.stringify({ version: 1, models: [
    { id: 'deep', template: 'deepseek', name: 'DeepSeek', currency: 'CNY', keyEnv: 'DEEPSEEK_API_KEY' },
  ] }));
  const store = new ProviderStore({ dataDir: dir });
  const config = new ConfigStore({ dataDir: dir, store, codexHome: dir, env: {} });
  const models = new ApiModelRegistry({ dataDir: dir, store, env: {} });
  assert.equal(config.load().provider, 'deepseek');
  assert.equal(models.list().models.length, 1);

  config.save({ refreshSeconds: 90 });
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'providers.json'), 'utf8'));
  assert.equal(saved.codexApi.provider, 'deepseek');
  assert.equal(saved.diyModels.length, 1);
  assert.equal(saved.codexApi.refreshSeconds, 90);

  models.save({ id: 'second', template: 'openrouter' });
  const afterModel = JSON.parse(fs.readFileSync(path.join(dir, 'providers.json'), 'utf8'));
  assert.equal(afterModel.codexApi.provider, 'deepseek');
  assert.equal(afterModel.diyModels.length, 2);

  assert.equal(fs.existsSync(path.join(dir, 'api-settings.json')), true, 'legacy files stay readable');
  const backup = JSON.parse(fs.readFileSync(path.join(dir, 'providers.legacy-backup.json'), 'utf8'));
  assert.equal(backup.codexApi.provider, 'deepseek');
  assert.equal(backup.diyModels.length, 1);
});

test('a saved config and a saved model cannot overwrite each other', t => {
  const dir = fixture(t), store = new ProviderStore({ dataDir: dir });
  const config = new ConfigStore({ dataDir: dir, store, codexHome: dir, env: {} });
  const models = new ApiModelRegistry({ dataDir: dir, store, env: {} });
  models.save({ id: 'one', template: 'deepseek' });
  config.save({ currency: 'CNY' });
  models.save({ id: 'two', template: 'openrouter' });
  config.save({ refreshSeconds: 120 });
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'providers.json'), 'utf8'));
  assert.deepEqual(saved.diyModels.map(item => item.id), ['one', 'two']);
  assert.equal(saved.codexApi.currency, 'CNY');
  assert.equal(saved.codexApi.refreshSeconds, 120);
});

test('a corrupt merged file fails closed instead of silently starting empty', t => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, 'providers.json'), '{not json');
  const store = new ProviderStore({ dataDir: dir });
  const config = new ConfigStore({ dataDir: dir, store, codexHome: dir, env: {} });
  assert.throws(() => config.load(), /损坏|不可读/);
  assert.throws(() => new ApiModelRegistry({ dataDir: dir, store, env: {} }).list(), /损坏|不可读/);
});

test('a corrupt merged file recovers from the backup and does not rotate it away', t => {
  const dir = fixture(t), store = new ProviderStore({ dataDir: dir });
  store.writeCodex({ provider: 'deepseek', currency: 'CNY' });
  const file = path.join(dir, 'providers.json');
  fs.copyFileSync(file, file + '.bak');
  fs.writeFileSync(file, '{broken');

  const recovered = new ProviderStore({ dataDir: dir });
  const config = new ConfigStore({ dataDir: dir, store: recovered, codexHome: dir, env: {} });
  assert.equal(config.load().provider, 'deepseek');
  assert.match(recovered.recoveryWarning, /备份恢复/);

  config.save({ refreshSeconds: 90 });
  const backup = JSON.parse(fs.readFileSync(file + '.bak', 'utf8'));
  assert.equal(backup.codexApi.provider, 'deepseek', 'the corrupt live file must not overwrite the good backup');
  assert.equal(backup.codexApi.refreshSeconds ?? 60, 60);
});

test('identity fallback survives a corrupt merged file and its backup', t => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, 'providers.json'), '{broken');
  fs.writeFileSync(path.join(dir, 'providers.json.bak'), '{also-broken');
  const store = new ProviderStore({ dataDir: dir });
  const config = new ConfigStore({ dataDir: dir, store, codexHome: dir, env: {} });
  assert.throws(() => config.load(), /损坏|不可读/);
  const context = config.identityContext();
  assert.equal(context.degraded, true);
  assert.equal(context.configBroken, true);
  assert.equal(context.setting.currency, 'USD');
  assert.ok(context.accountId);
  assert.equal(config.publicInfo().configBroken, true);
});

test('restoreBackup restores both halves and a failed save does not leak into the cache', t => {
  const dir = fixture(t), store = new ProviderStore({ dataDir: dir });
  store.writeCodex({ provider: 'deepseek', currency: 'CNY' });
  store.writeModels([{ id: 'kept', template: 'deepseek' }]);
  const file = path.join(dir, 'providers.json');
  fs.copyFileSync(file, file + '.bak');
  fs.writeFileSync(file, '{broken');
  assert.equal(store.restoreBackup(), true);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.codexApi.provider, 'deepseek');
  assert.deepEqual(saved.diyModels.map(item => item.id), ['kept']);

  const registry = new ApiModelRegistry({ dataDir: dir, store, env: {} });
  store.writeModels = () => { throw new Error('disk full'); };
  assert.throws(() => registry.save({ id: 'lost', template: 'openrouter' }), /disk full/);
  assert.equal(registry.list().models.some(item => item.id === 'lost'), false, 'a failed save must not stay in memory');
});

test('startup migration merges legacy files once, even for read-only users', t => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, 'api-settings.json'), JSON.stringify({ provider: 'deepseek', currency: 'CNY' }));
  fs.writeFileSync(path.join(dir, 'api-models.json'), JSON.stringify({ version: 1, models: [{ id: 'legacy', template: 'deepseek' }] }));
  const store = new ProviderStore({ dataDir: dir });
  assert.equal(store.migrateLegacy(), true);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'providers.json'), 'utf8'));
  assert.equal(saved.codexApi.provider, 'deepseek');
  assert.equal(saved.diyModels[0].id, 'legacy');
  assert.equal(store.migrateLegacy(), false, 'a second startup is a no-op');
  assert.equal(fs.existsSync(path.join(dir, 'providers.legacy-backup.json')), true);
});

const validProviders = { version: 2, codexApi: { currency: 'USD' }, diyModels: [{ id: 'kept', template: 'deepseek' }] };

test('merged storage validates both domains before accepting or rotating a snapshot', t => {
  for (const broken of [{}, { ...validProviders, codexApi: [] }, { ...validProviders, diyModels: {} },
    { ...validProviders, diyModels: [null] }, { version: 2, codexApi: {} }]) {
    const store = new ProviderStore({ dataDir: fixture(t) });
    fs.writeFileSync(store.file, JSON.stringify(broken));
    const backup = '\uFEFF' + JSON.stringify(validProviders);
    fs.writeFileSync(store.file + '.bak', backup);
    assert.deepEqual(store.read(), validProviders);
    assert.match(store.recoveryWarning, /恢复/);
    store.writeCodex({ currency: 'CNY' });
    assert.equal(fs.readFileSync(store.file + '.bak', 'utf8'), backup);
    assert.deepEqual(new ProviderStore({ dataDir: store.dataDir }).read().diyModels, validProviders.diyModels);
    store.writeCodex({ currency: 'USD' });
    assert.equal(JSON.parse(fs.readFileSync(store.file + '.bak', 'utf8')).codexApi.currency, 'CNY');
  }
});

test('invalid primary plus invalid backup cannot be normalized, saved or restored', t => {
  const store = new ProviderStore({ dataDir: fixture(t) });
  const primary = JSON.stringify({ version: 2, codexApi: null, diyModels: [] });
  const backup = JSON.stringify({ version: 2, codexApi: {} });
  fs.writeFileSync(store.file, primary);
  fs.writeFileSync(store.file + '.bak', backup);
  assert.throws(() => store.writeCodex({}), /损坏/);
  assert.throws(() => store.write(validProviders), /损坏/);
  assert.equal(store.restoreBackup(), false);
  assert.equal(fs.readFileSync(store.file, 'utf8'), primary);
  assert.equal(fs.readFileSync(store.file + '.bak', 'utf8'), backup);
});

test('a higher provider schema stays intact even with cached data and a valid v2 backup', t => {
  const store = new ProviderStore({ dataDir: fixture(t) });
  store.write(validProviders);
  const future = JSON.stringify({ ...validProviders, version: 3, unknown: 'retain' });
  const backup = JSON.stringify(validProviders);
  fs.writeFileSync(store.file + '.bak', backup);
  fs.writeFileSync(store.file, future);
  for (const call of [() => store.read(), () => store.writeModels([]), () => store.write(validProviders),
    () => store.restoreBackup(), () => store.writeCodex({})]) {
    assert.throws(call, /版本/);
    assert.equal(fs.readFileSync(store.file, 'utf8'), future);
    assert.equal(fs.readFileSync(store.file + '.bak', 'utf8'), backup);
  }
});

test('a future backup and malformed updates also fail closed', t => {
  const store = new ProviderStore({ dataDir: fixture(t) });
  assert.throws(() => store.write({ ...validProviders, diyModels: false }), /损坏/);
  assert.equal(fs.existsSync(store.file), false);
  const backup = JSON.stringify({ ...validProviders, version: 3, unsupported: true });
  fs.writeFileSync(store.file, '{broken');
  fs.writeFileSync(store.file + '.bak', backup);
  assert.throws(() => store.writeModels([]), /版本/);
  assert.equal(fs.readFileSync(store.file + '.bak', 'utf8'), backup);
  assert.equal(fs.readFileSync(store.file, 'utf8'), '{broken');
});

test('a healthy v2 primary cannot rotate over a future backup and a missing primary uses its own backup first', t => {
  const store = new ProviderStore({ dataDir: fixture(t) });
  const v2 = JSON.stringify({ ...validProviders, extension: { retained: true } });
  const v3 = JSON.stringify({ ...validProviders, version: 3, extension: { future: true } });
  fs.writeFileSync(store.file, v2);
  fs.writeFileSync(store.file + '.bak', v3);
  assert.equal(store.read().version, 2);
  assert.throws(() => store.writeModels([]), /版本/);
  assert.equal(fs.readFileSync(store.file, 'utf8'), v2);
  assert.equal(fs.readFileSync(store.file + '.bak', 'utf8'), v3);

  fs.unlinkSync(store.file);
  fs.writeFileSync(store.configFile, JSON.stringify({ currency: 'CNY' }));
  assert.equal(store.migrateLegacy(), false);
  assert.throws(() => store.writeCodex({}), /版本/);
  assert.equal(fs.existsSync(store.file), false);
  fs.writeFileSync(store.file + '.bak', v2);
  assert.deepEqual(store.read().diyModels, validProviders.diyModels);
  store.writeCodex({ currency: 'CNY' });
  assert.equal(store.read().extension.retained, true);
  assert.equal(fs.readFileSync(store.file + '.bak', 'utf8'), v2);
});

test('a warm account resolution follows replacement of the recovery file and fails closed on a future schema', t => {
  const dir = fixture(t);
  const store = new ProviderStore({ dataDir: dir });
  const config = new ConfigStore({ dataDir: dir, store, codexHome: dir, env: { FIRST: 'fixture-a', NEXT_ACCOUNT: 'fixture-b' } });
  fs.writeFileSync(store.file, '{"version":2,"codexApi":[],"diyModels":[]}');
  const replace = (keyEnv, version = 2) => fs.writeFileSync(store.file + '.bak',
    JSON.stringify({ version, codexApi: { keyEnv }, diyModels: [] }));
  replace('FIRST');
  const first = config.resolve().accountId;
  assert.equal(config.resolve().accountId, first);
  assert.equal(config.resolve().accountId, first);
  replace('NEXT_ACCOUNT');
  const next = config.resolve();
  assert.notEqual(next.accountId, first);
  assert.equal(next.setting.keyEnv, 'NEXT_ACCOUNT');
  config.resolve();
  replace('FIRST', 3);
  assert.throws(() => config.resolve(), /版本/);
  assert.equal(JSON.parse(fs.readFileSync(store.file + '.bak', 'utf8')).version, 3);
});
