import test from 'node:test';
import assert from 'node:assert/strict';

import { People } from '../js/people.js';
import {
  deriveKeys, emptyVault, generateCode, isDefaultName, markGone, mergePerson, mergeVaults, nameKey, normalizeCode,
  readLocal, sameVault, seal, supabaseApi, syncVault, unseal, writeLocal,
} from '../js/sync.js';

function fakeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => void data.set(k, String(v)),
    removeItem: (k) => void data.delete(k),
  };
}

/** A device: its own storage and list of people, with helpers to act like the app. */
function device() {
  const storage = fakeStorage();
  const people = new People(storage);
  const set = (name, key, value) => storage.setItem(people.keyOf(people.list.find((p) => p.name === name).id, key), JSON.stringify(value));
  const get = (name, key) => {
    const person = people.list.find((p) => p.name === name);
    const raw = person ? storage.getItem(people.keyOf(person.id, key)) : null;
    return raw === null ? null : JSON.parse(raw);
  };
  return { storage, people, set, get, names: () => people.list.map((p) => p.name).sort() };
}

/** The server's two calls (server/sync.sql), in memory. */
function fakeServer() {
  const rows = new Map();
  const api = {
    rows,
    calls: [],
    async get(id) {
      api.calls.push('get');
      const row = rows.get(id);
      return row ? { ...row } : null;
    },
    async put(id, data, expected) {
      api.calls.push('put');
      const row = rows.get(id);
      if ((row?.version ?? 0) !== expected) return -1;
      rows.set(id, { data, version: expected + 1 });
      return expected + 1;
    },
  };
  return api;
}

const workout = (date, extra = {}) => ({ date, seconds: 600, metres: 1500, kcal: 100, ...extra });
const profile = (age) => ({ sex: 'female', age, weightKg: 60, heightCm: 165 });
const person = (name, fields = {}) => ({ name, profile: null, profileAt: 0, prefs: {}, prefsAt: 0, history: [], historyClearedAt: 0, vo2log: [], ...fields });

let keysOnce;
const keys = async () => (keysOnce ??= await deriveKeys('7K2QF-9XTAM-0C4HD-WR8N1'));

async function sync(dev, api, options = {}) {
  const merged = await syncVault({ api, keys: await keys(), local: readLocal(dev.people, dev.storage), ...options });
  return writeLocal(dev.people, dev.storage, merged);
}

test('names match whatever their case or spacing, and default names are recognised', () => {
  assert.equal(nameKey('  Ana   María '), 'ana maría');
  assert.equal(nameKey('ANA'), nameKey('ana'));
  assert.ok(isDefaultName('Runner 1') && isDefaultName(' runner 12 '));
  assert.ok(!isDefaultName('Runner') && !isDefaultName('Ana'));
});

test('sync codes are random, easy to type and tolerant of look-alike letters', () => {
  const code = generateCode();
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
  assert.notEqual(code, generateCode());
  assert.equal(normalizeCode(code.toLowerCase().replaceAll('-', ' ')), code);
  assert.equal(normalizeCode('7k2qf9xtamOc4hdwr8nl'), '7K2QF-9XTAM-0C4HD-WR8N1', 'O is read as 0 and L as 1');
  assert.equal(normalizeCode('too short'), null);
  assert.equal(normalizeCode('UUUUU-UUUUU-UUUUU-UUUUU'), null);
});

test('one person on two devices: newest profile wins, histories are combined', () => {
  const phone = person('Ana', { profile: profile(30), profileAt: 100, history: [workout(3000), workout(1000)], vo2log: [{ date: 1000, value: 38 }] });
  const tablet = person('ana', { profile: profile(31), profileAt: 200, history: [workout(2000), workout(1000, { report: { vo2max: 39 } })], vo2log: [{ date: 2000, value: 39 }] });
  const merged = mergePerson(phone, tablet);
  assert.equal(merged.profile.age, 31);
  assert.equal(merged.name, 'ana', 'the name comes with the newer profile');
  assert.deepEqual(merged.history.map((h) => h.date), [3000, 2000, 1000]);
  assert.ok(merged.history[2].report, 'of two copies of one workout the fuller is kept');
  assert.deepEqual(merged.vo2log.map((v) => v.value), [38, 39]);
  assert.deepEqual(mergePerson(tablet, phone), merged, 'the same whichever way round');
  assert.deepEqual(mergePerson(merged, phone), merged, 'and merging again changes nothing');
});

test('program settings follow the copy changed last, and clearing history sticks', () => {
  const a = person('Ana', { prefs: { levels: { run: 9 }, cat: 'tabby' }, prefsAt: 50, history: [workout(1000), workout(5000)], historyClearedAt: 2000 });
  const b = person('Ana', { prefs: { levels: { run: 11 } }, prefsAt: 60, history: [workout(1000), workout(1500)] });
  const merged = mergePerson(a, b);
  assert.deepEqual(merged.prefs, { levels: { run: 11 } });
  assert.deepEqual(merged.history.map((h) => h.date), [5000], 'workouts from before the clearing do not come back');
});

test('history keeps the newest 60 workouts', () => {
  const a = person('Ana', { history: Array.from({ length: 50 }, (_, i) => workout(1000 + i)) });
  const b = person('Ana', { history: Array.from({ length: 50 }, (_, i) => workout(2000 + i)) });
  const merged = mergePerson(a, b);
  assert.equal(merged.history.length, 60);
  assert.equal(merged.history[0].date, 2049);
  assert.equal(merged.history.at(-1).date, 1040);
});

test('a deleted person stays deleted unless used again afterwards', () => {
  const withAna = { v: 1, people: { ana: person('Ana', { profileAt: 100, history: [workout(500)] }) }, gone: {} };
  const deleted = { v: 1, people: {}, gone: { ana: 1000 } };
  assert.deepEqual(Object.keys(mergeVaults(withAna, deleted).people), []);
  const usedAgain = { v: 1, people: { ana: person('Ana', { profileAt: 100, history: [workout(2000)] }) }, gone: {} };
  assert.deepEqual(Object.keys(mergeVaults(usedAgain, deleted).people), ['ana']);
  assert.ok(sameVault(mergeVaults(withAna, deleted), mergeVaults(deleted, withAna)));
  // A profile from before syncing existed has no dates at all; it must still be kept.
  const old = { v: 1, people: { luis: person('Luis') }, gone: {} };
  assert.deepEqual(Object.keys(mergeVaults(old, emptyVault()).people), ['luis']);
});

test('the vault is unreadable without the code', async () => {
  const k = await keys();
  assert.match(k.id, /^[0-9a-f]{64}$/);
  const vault = { v: 1, people: { ana: person('Ana', { profile: profile(30), profileAt: 5 }) }, gone: {} };
  const sealed = await seal(k, vault);
  assert.ok(sealed.startsWith('v1.') && !sealed.includes('Ana') && !sealed.includes('weightKg'));
  assert.notEqual(sealed, await seal(k, vault), 'encrypted differently every time');
  assert.deepEqual((await unseal(k, sealed)).people.ana.profile, profile(30));

  const other = await deriveKeys(generateCode());
  assert.notEqual(other.id, k.id);
  await assert.rejects(unseal(other, sealed), /could not be read/);
  await assert.rejects(unseal(k, 'something else'), /format/);
  await assert.rejects(deriveKeys('nonsense'), /not a sync code/);
  assert.equal((await deriveKeys('7k2qf 9xtam 0c4hd wr8n1')).id, k.id, 'typed loosely, it is the same code');
});

test('two devices end up with the same people, profiles and history', async () => {
  const api = fakeServer();
  const phone = device();
  phone.people.rename('p1', 'Sam');
  phone.set('Sam', 'profile', profile(40));
  phone.set('Sam', 'profileAt', 100);
  phone.set('Sam', 'history', [workout(2000), workout(1000)]);
  phone.set('Sam', 'levels', { walk: 5, jog: 8, run: 11 });
  phone.set('Sam', 'prefsAt', 100);

  const tablet = device();
  tablet.people.rename('p1', 'sam'); // same person, typed differently
  tablet.set('sam', 'history', [workout(3000)]);
  tablet.people.add('Ana');
  tablet.set('Ana', 'profile', profile(30));
  tablet.set('Ana', 'profileAt', 150);

  await sync(phone, api); // creates the vault
  assert.equal(api.rows.size, 1);
  assert.ok(![...api.rows.values()][0].data.includes('Sam'), 'nothing readable on the server');

  assert.ok(await sync(tablet, api, { mustExist: true }), 'the tablet received something');
  assert.deepEqual(tablet.names(), ['Ana', 'Sam']);
  assert.deepEqual(tablet.get('Sam', 'history').map((h) => h.date), [3000, 2000, 1000]);
  assert.deepEqual(tablet.get('Sam', 'profile'), profile(40));
  assert.deepEqual(tablet.get('Sam', 'levels'), { walk: 5, jog: 8, run: 11 });

  assert.ok(await sync(phone, api));
  assert.deepEqual(phone.names(), ['Ana', 'Sam']);
  assert.deepEqual(phone.get('Sam', 'history').map((h) => h.date), [3000, 2000, 1000]);
  assert.deepEqual(phone.get('Ana', 'profile'), profile(30));
  assert.equal(phone.get('Ana', 'profileAsked'), true, 'a person who arrives by sync is not asked for a profile again');

  // Once both agree, a further round neither changes the device nor writes to the server.
  api.calls.length = 0;
  assert.equal(await sync(phone, api), false);
  assert.equal(await sync(tablet, api), false);
  assert.ok(!api.calls.includes('put'));
});

test('profiles still called Runner 1 are not synced, and an unused one makes way', async () => {
  const api = fakeServer();
  const phone = device(); // only "Runner 1", with data
  phone.set('Runner 1', 'history', [workout(1000)]);
  await sync(phone, api);
  const stored = await unseal(await keys(), [...api.rows.values()][0].data);
  assert.deepEqual(stored.people, {});

  const named = device();
  named.people.rename('p1', 'Ana');
  named.set('Ana', 'profile', profile(30));
  await sync(named, api);

  await sync(phone, api);
  assert.deepEqual(phone.names(), ['Ana', 'Runner 1'], 'a used Runner 1 stays');

  const fresh = device(); // an untouched "Runner 1"
  await sync(fresh, api);
  assert.deepEqual(fresh.names(), ['Ana']);
  assert.equal(fresh.people.active.name, 'Ana');
});

test('deleting or renaming on one device carries over to the other', async () => {
  const api = fakeServer();
  const phone = device();
  phone.people.rename('p1', 'Sam');
  phone.set('Sam', 'profileAt', 100);
  const ana = phone.people.add('Ana');
  phone.set('Ana', 'history', [workout(1000)]);
  const tablet = device();
  await sync(phone, api);
  await sync(tablet, api);
  assert.deepEqual(tablet.names(), ['Ana', 'Sam']);

  // Delete Ana on the phone.
  markGone(phone.people, phone.storage, 'Ana', 5000);
  phone.people.remove(ana.id);
  await sync(phone, api);
  await sync(tablet, api);
  assert.deepEqual(tablet.names(), ['Sam']);

  // Rename Sam to Samuel on the tablet: the old name goes, the new one arrives with the data.
  markGone(tablet.people, tablet.storage, 'Sam', 6000);
  tablet.people.rename(tablet.people.list[0].id, 'Samuel');
  tablet.set('Samuel', 'profileAt', 6001);
  await sync(tablet, api);
  await sync(phone, api);
  assert.deepEqual(phone.names(), ['Samuel']);
  assert.equal(phone.get('Samuel', 'profileAt'), 6001);
});

test('a change made on the device while a sync is under way is not lost', async () => {
  const api = fakeServer();
  const phone = device();
  phone.people.rename('p1', 'Sam');
  phone.set('Sam', 'history', [workout(1000)]);
  const merged = await syncVault({ api, keys: await keys(), local: readLocal(phone.people, phone.storage) });
  phone.set('Sam', 'history', [workout(2000), workout(1000)]); // a workout ends before the result is applied
  writeLocal(phone.people, phone.storage, merged);
  assert.deepEqual(phone.get('Sam', 'history').map((h) => h.date), [2000, 1000]);
});

test('two devices saving at the same moment both get through', async () => {
  const api = fakeServer();
  const k = await keys();
  const a = { v: 1, people: { ana: person('Ana', { history: [workout(1000)] }) }, gone: {} };
  const b = { v: 1, people: { sam: person('Sam', { history: [workout(2000)] }) }, gone: {} };
  await syncVault({ api, keys: k, local: emptyVault() });
  // Device B saves between A's fetch and A's save.
  const realGet = api.get;
  let sneaked = false;
  api.get = async (id) => {
    const row = await realGet(id);
    if (!sneaked) {
      sneaked = true;
      await syncVault({ api: { get: realGet, put: api.put }, keys: k, local: b });
    }
    return row;
  };
  const merged = await syncVault({ api, keys: k, local: a });
  assert.deepEqual(Object.keys(merged.people), ['ana', 'sam']);
  assert.deepEqual(Object.keys((await unseal(k, [...api.rows.values()][0].data)).people), ['ana', 'sam']);
});

test('joining with a code nobody has used is refused', async () => {
  await assert.rejects(syncVault({ api: fakeServer(), keys: await keys(), local: emptyVault(), mustExist: true }), { name: 'UnknownCode' });
});

test('the server is called the way Supabase expects', async () => {
  const seen = [];
  const reply = (body, ok = true, status = 200) => ({ ok, status, json: async () => body });
  const api = supabaseApi({ url: 'https://example.supabase.co/', key: 'public-key' }, async (url, init) => {
    seen.push({ url, init });
    return url.endsWith('vault_get') ? reply({ data: 'v1.x', version: 3 }) : reply(4);
  });
  assert.deepEqual(await api.get('abc'), { data: 'v1.x', version: 3 });
  assert.equal(await api.put('abc', 'v1.y', 3), 4);
  assert.equal(seen[0].url, 'https://example.supabase.co/rest/v1/rpc/vault_get');
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers.apikey, 'public-key');
  assert.deepEqual(JSON.parse(seen[0].init.body), { vault_id: 'abc' });
  assert.deepEqual(JSON.parse(seen[1].init.body), { vault_id: 'abc', new_data: 'v1.y', expected_version: 3 });

  const down = supabaseApi({ url: 'https://example.supabase.co', key: 'k' }, async () => {
    throw new TypeError('offline');
  });
  await assert.rejects(down.get('abc'), /No connection/);
  const paused = supabaseApi({ url: 'https://example.supabase.co', key: 'k' }, async () => reply(null, false, 540));
  await assert.rejects(paused.get('abc'), /answered 540/);
});
