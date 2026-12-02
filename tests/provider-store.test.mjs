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

for (const [name, broken] of [
  ['empty object', {}],
  ['missing version', { codexApi: {}, diyModels: [] }],
  ['unsupported version', { version: 1, codexApi: {}, diyModels: [] }],
  ['non-numeric version', { version: '2', codexApi: {}, diyModels: [] }],
  ['missing API settings', { version: 2, diyModels: [] }],
  ['null API settings', { version: 2, codexApi: null, diyModels: [] }],
  ['array API settings', { version: 2, codexApi: [], diyModels: [] }],
  ['missing models', { version: 2, codexApi: {} }],
  ['non-array models', { version: 2, codexApi: {}, diyModels: {} }],
]) {
  test('a merged ' + name + ' recovers both domains without replacing the good backup', t => {
    const dir = fixture(t), file = path.join(dir, 'providers.json');
    const good = { version: 2, codexApi: { currency: 'CNY', refreshSeconds: 90 }, diyModels: [{ id: 'kept' }] };
    const backup = JSON.stringify(good);
    fs.writeFileSync(file, JSON.stringify(broken));
    fs.writeFileSync(file + '.bak', backup);

    const store = new ProviderStore({ dataDir: dir });
    assert.deepEqual(store.read(), good);
    assert.match(store.recoveryWarning, /备份恢复/);
    store.writeCodex({ currency: 'CNY', refreshSeconds: 120 });

    const restarted = new ProviderStore({ dataDir: dir });
    assert.equal(restarted.read().codexApi.refreshSeconds, 120);
    assert.deepEqual(restarted.read().diyModels, [{ id: 'kept' }]);
    assert.equal(fs.readFileSync(file + '.bak', 'utf8'), backup);
  });

  test('restoreBackup skips a merged ' + name + ' in favor of a complete legacy backup', t => {
    const dir = fixture(t), file = path.join(dir, 'providers.json');
    const legacy = { version: 2, codexApi: { refreshSeconds: 90 }, diyModels: [{ id: 'legacy-kept' }] };
    fs.writeFileSync(file, '{broken');
    fs.writeFileSync(file + '.bak', JSON.stringify(broken));
    fs.writeFileSync(path.join(dir, 'providers.legacy-backup.json'), JSON.stringify(legacy));

    const store = new ProviderStore({ dataDir: dir });
    assert.equal(store.restoreBackup(), true);
    assert.deepEqual(new ProviderStore({ dataDir: dir }).read(), legacy);
    assert.equal(fs.readFileSync(file + '.bak', 'utf8'), JSON.stringify(broken));
  });
}

test('restoreBackup leaves a good live document untouched when every backup has an invalid schema', t => {
  const dir = fixture(t), file = path.join(dir, 'providers.json');
  const good = JSON.stringify({ version: 2, codexApi: { refreshSeconds: 90 }, diyModels: [{ id: 'kept' }] });
  fs.writeFileSync(file, good);
  fs.writeFileSync(file + '.bak', JSON.stringify({ version: 2, codexApi: {} }));
  fs.writeFileSync(path.join(dir, 'providers.legacy-backup.json'), JSON.stringify({ version: 2, diyModels: [] }));

  assert.equal(new ProviderStore({ dataDir: dir }).restoreBackup(), false);
  assert.equal(fs.readFileSync(file, 'utf8'), good);
});

for (const [name, main, backup] of [
  ['invalid main schema and invalid backup schema', '{}', '{"version":2,"codexApi":{}}'],
  ['invalid main JSON and invalid backup schema', '{broken', '{"version":2,"diyModels":[]}'],
  ['invalid main schema and invalid backup JSON', '{}', '{broken'],
]) {
  test(name + ' reject saves without changing either file', t => {
    const dir = fixture(t), file = path.join(dir, 'providers.json');
    fs.writeFileSync(file, main);
    fs.writeFileSync(file + '.bak', backup);
    const store = new ProviderStore({ dataDir: dir });

    assert.throws(() => store.read(), /损坏|不可读/);
    assert.throws(() => store.writeCodex({ refreshSeconds: 120 }), /损坏|不可读/);
    assert.equal(store.recoveryWarning, '', 'an invalid backup is never reported as recovered');
    assert.equal(fs.readFileSync(file, 'utf8'), main);
    assert.equal(fs.readFileSync(file + '.bak', 'utf8'), backup);
  });
}

test('empty merged domains remain valid without a backup', t => {
  const dir = fixture(t);
  fs.writeFileSync(path.join(dir, 'providers.json'), '{"version":2,"codexApi":{},"diyModels":[]}');
  assert.deepEqual(new ProviderStore({ dataDir: dir }).read(), { version: 2, codexApi: {}, diyModels: [] });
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
