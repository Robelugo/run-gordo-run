// Keeps profiles the same on several devices. Each device merges what it has
// with one encrypted document stored online, found through a shared sync code.
//
// - People are matched by name ("Ana" here is "ana" there). Profiles still
//   called "Runner 1", "Runner 2"... are left alone, so two different people
//   who never typed a name are not mixed up.
// - Profile data and program settings: the copy changed last wins.
// - Workout history and the VO2 max log: both sides are combined.
// - The document is encrypted on the device with a key made from the sync
//   code, so the server only ever holds unreadable text.
//
// No DOM in here; covered by the Node tests.

import { cleanName } from './people.js';

/** Per-person settings that travel together as "program settings". */
export const PREF_KEYS = ['levels', 'custom', 'heartCustom', 'cat', 'catHolo'];
const HISTORY_CAP = 60;
const VO2_CAP = 20;

// ---------- names and codes ----------

export const nameKey = (name) => String(name ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
export const isDefaultName = (name) => /^runner \d+$/.test(nameKey(name));

// Letters and digits that are hard to mix up (no I, L, O or U).
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LENGTH = 20;
const grouped = (s) => s.match(/.{5}/g).join('-');

/** A new random sync code such as "7K2QF-9XTAM-0C4HD-WR8N1" (100 random bits). */
export function generateCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
  return grouped([...bytes].map((b) => ALPHABET[b % 32]).join(''));
}

/** Tidies a typed code (case, dashes, look-alike letters). Returns null when it cannot be a sync code. */
export function normalizeCode(text) {
  const s = String(text ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return s.length === CODE_LENGTH && [...s].every((c) => ALPHABET.includes(c)) ? grouped(s) : null;
}

// ---------- merging ----------

export const emptyVault = () => ({ v: 1, people: {}, gone: {} });

const num = (x) => (Number.isFinite(x) ? x : 0);
const complete = (p) => !!p && p.age > 0 && p.weightKg > 0 && p.heightCm > 0;

/** Of two values with timestamps, the newer; on a tie the same one whichever side asks. */
function newer(a, aAt, b, bAt, prefer = () => 0) {
  if (aAt !== bAt) return aAt > bAt ? [a, aAt] : [b, bAt];
  const lean = prefer(a) - prefer(b);
  if (lean !== 0) return lean > 0 ? [a, aAt] : [b, bAt];
  return JSON.stringify(a ?? null) >= JSON.stringify(b ?? null) ? [a, aAt] : [b, bAt];
}

/** Both lists combined, one entry per `date`; where both have one, the fuller copy is kept. */
function union(a, b) {
  const byDate = new Map();
  for (const item of [...(a ?? []), ...(b ?? [])]) {
    if (!item || !Number.isFinite(item.date)) continue;
    const seen = byDate.get(item.date);
    if (!seen || JSON.stringify(item).length > JSON.stringify(seen).length) byDate.set(item.date, item);
  }
  return [...byDate.values()];
}

/** When this person's record last changed in a way that counts as "still in use". */
export function touchedAt(person) {
  return Math.max(num(person.profileAt), num(person.prefsAt), ...(person.history ?? []).map((h) => num(h.date)));
}

export function mergePerson(a, b) {
  const [profile, profileAt] = newer(a.profile ?? null, num(a.profileAt), b.profile ?? null, num(b.profileAt), (p) => (complete(p) ? 1 : 0));
  const [prefs, prefsAt] = newer(a.prefs ?? {}, num(a.prefsAt), b.prefs ?? {}, num(b.prefsAt), (p) => Object.keys(p ?? {}).length);
  const [name] = newer(a.name, num(a.profileAt), b.name, num(b.profileAt));
  const historyClearedAt = Math.max(num(a.historyClearedAt), num(b.historyClearedAt));
  return {
    name,
    profile,
    profileAt,
    prefs,
    prefsAt,
    // Newest first, like the app's own list; anything from before a "Clear history" stays cleared.
    history: union(a.history, b.history).filter((h) => h.date > historyClearedAt).sort((x, y) => y.date - x.date).slice(0, HISTORY_CAP),
    historyClearedAt,
    vo2log: union(a.vo2log, b.vo2log).sort((x, y) => x.date - y.date).slice(-VO2_CAP),
  };
}

/**
 * Two vaults into one. The result is the same whichever way round they are
 * given, and merging it again with either changes nothing.
 * `gone` remembers deleted (or renamed-away) names: a person is dropped when
 * nothing about them is newer than their deletion.
 */
export function mergeVaults(a, b) {
  const gone = {};
  for (const [key, at] of [...Object.entries(a.gone ?? {}), ...Object.entries(b.gone ?? {})]) gone[key] = Math.max(num(gone[key]), num(at));
  const people = {};
  const keys = [...new Set([...Object.keys(a.people ?? {}), ...Object.keys(b.people ?? {})])].sort();
  for (const key of keys) {
    const mine = a.people?.[key];
    const theirs = b.people?.[key];
    const person = mine && theirs ? mergePerson(mine, theirs) : mergePerson(mine ?? theirs, mine ?? theirs);
    // Kept unless it was deleted and nothing about it is newer than the deletion.
    if (gone[key] === undefined || touchedAt(person) > gone[key]) people[key] = person;
  }
  return { v: 1, people, gone: Object.fromEntries(Object.entries(gone).sort(([x], [y]) => (x < y ? -1 : 1))) };
}

export const sameVault = (a, b) => JSON.stringify(mergeVaults(a, a)) === JSON.stringify(mergeVaults(b, b));

// ---------- this device's storage <-> a vault ----------

const SHARED_GONE = 'syncGone';

function getJson(storage, key, fallback) {
  try {
    const raw = storage.getItem(key);
    return raw === null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function setJson(storage, key, value) {
  try {
    if (value === null || value === undefined) storage.removeItem(key);
    else storage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable */
  }
}

/** Everything on this device that takes part in syncing, as a vault. */
export function readLocal(people, storage) {
  const vault = emptyVault();
  vault.gone = getJson(storage, people.keyFor(SHARED_GONE), {}) ?? {};
  for (const person of people.list) {
    if (isDefaultName(person.name)) continue;
    const get = (key, fallback) => getJson(storage, people.keyOf(person.id, key), fallback);
    const prefs = {};
    for (const key of PREF_KEYS) {
      const value = get(key, undefined);
      if (value !== undefined) prefs[key] = value;
    }
    vault.people[nameKey(person.name)] = {
      name: person.name,
      profile: get('profile', null),
      profileAt: num(get('profileAt', 0)),
      prefs,
      prefsAt: num(get('prefsAt', 0)),
      history: get('history', []) ?? [],
      historyClearedAt: num(get('historyClearedAt', 0)),
      vo2log: get('vo2log', []) ?? [],
    };
  }
  return mergeVaults(vault, vault);
}

/**
 * Brings this device in line with a merged vault: updates people it knows,
 * adds the ones it does not, and removes the ones deleted elsewhere.
 * Returns true when anything on the device changed.
 */
export function writeLocal(people, storage, vault) {
  // Merge once more with what is here now, so a change made while the sync was under way is kept.
  const before = readLocal(people, storage);
  const target = mergeVaults(before, vault);

  for (const [key, record] of Object.entries(target.people)) {
    // Names this device could not store unchanged are skipped, or they would be added again on every sync.
    if (isDefaultName(record.name) || nameKey(cleanName(record.name, '')) !== key) continue;
    let person = people.list.find((p) => nameKey(p.name) === key);
    if (!person) {
      person = people.add(record.name);
      if (!person) continue; // no room on this device
      setJson(storage, people.keyOf(person.id, 'profileAsked'), true);
    } else if (person.name !== record.name) people.rename(person.id, record.name);
    const set = (name, value) => setJson(storage, people.keyOf(person.id, name), value);
    set('profile', record.profile);
    set('profileAt', record.profileAt || null);
    for (const name of PREF_KEYS) if (record.prefs[name] !== undefined) set(name, record.prefs[name]);
    set('prefsAt', record.prefsAt || null);
    set('history', record.history);
    set('historyClearedAt', record.historyClearedAt || null);
    set('vo2log', record.vo2log);
  }
  // Deleted on another device: gone here too (the last person on a device always stays).
  for (const person of [...people.list]) {
    const key = nameKey(person.name);
    if (!isDefaultName(person.name) && !target.people[key] && target.gone[key] !== undefined) people.remove(person.id);
  }
  // A never-used "Runner 1" is only in the way once real profiles have arrived.
  for (const person of [...people.list]) {
    const unused = isDefaultName(person.name)
      && !getJson(storage, people.keyOf(person.id, 'profile'), null)
      && !(getJson(storage, people.keyOf(person.id, 'history'), []) ?? []).length;
    if (unused && people.list.length > 1) people.remove(person.id);
  }
  setJson(storage, people.keyFor(SHARED_GONE), Object.keys(target.gone).length ? target.gone : null);
  return JSON.stringify(before) !== JSON.stringify(readLocal(people, storage));
}

/** Notes that a name was deleted (or renamed away) here, so other devices drop it too. */
export function markGone(people, storage, name, now = Date.now()) {
  if (isDefaultName(name)) return;
  const gone = getJson(storage, people.keyFor(SHARED_GONE), {}) ?? {};
  gone[nameKey(name)] = now;
  setJson(storage, people.keyFor(SHARED_GONE), gone);
}

// ---------- encryption ----------

const text = new TextEncoder();
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(s) {
  const raw = atob(s);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

export const cryptoAvailable = () => !!globalThis.crypto?.subtle;

/**
 * From a sync code: the key that encrypts the vault, and the id under which the
 * server stores it. The id cannot be turned back into the code or the key.
 */
export async function deriveKeys(code) {
  const tidy = normalizeCode(code);
  if (!tidy) throw new Error('That is not a sync code.');
  const subtle = crypto.subtle;
  const material = await subtle.importKey('raw', text.encode(tidy), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(
    await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: text.encode('run-gordo-run sync v1'), iterations: 150000 }, material, 512),
  );
  const key = await subtle.importKey('raw', bits.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']);
  const id = hex(new Uint8Array(await subtle.digest('SHA-256', bits.slice(32))));
  return { key, id };
}

/** Vault -> encrypted text for the server. */
export async function seal(keys, vault) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, keys.key, text.encode(JSON.stringify(vault))));
  const packed = new Uint8Array(iv.length + body.length);
  packed.set(iv);
  packed.set(body, iv.length);
  return `v1.${toBase64(packed)}`;
}

/** Encrypted text from the server -> vault. Throws when it was not made with this code. */
export async function unseal(keys, sealed) {
  if (typeof sealed !== 'string' || !sealed.startsWith('v1.')) throw new Error('The synced data is in a format this version does not know.');
  const packed = fromBase64(sealed.slice(3));
  let plain;
  try {
    plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: packed.slice(0, 12) }, keys.key, packed.slice(12));
  } catch {
    throw new Error('The synced data could not be read with this code.');
  }
  const vault = JSON.parse(new TextDecoder().decode(plain));
  return mergeVaults(vault, emptyVault());
}

// ---------- the server ----------

/**
 * The two calls the server offers (see server/sync.sql), on a Supabase project.
 * `key` is the project's public ("publishable" or "anon") key.
 */
export function supabaseApi({ url, key }, fetchFn = (...args) => fetch(...args)) {
  const call = async (name, body) => {
    let res;
    try {
      res = await fetchFn(`${url.replace(/\/+$/, '')}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: { apikey: key, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      throw new Error('No connection to the sync server.');
    }
    if (!res.ok) throw new Error(`The sync server answered ${res.status}.`);
    return res.json();
  };
  return {
    /** { data, version } or null when nothing is stored under this id. */
    get: (id) => call('vault_get', { vault_id: id }),
    /** New version number; -1 when someone else saved in between; -2 when the server is full. */
    put: (id, data, expected) => call('vault_put', { vault_id: id, new_data: data, expected_version: expected }),
  };
}

/**
 * One round: fetch, merge with `local`, store the result if it adds anything.
 * Returns the merged vault. With `mustExist`, an unknown code is an error
 * (used when joining with a typed code, to catch typing mistakes).
 */
export async function syncVault({ api, keys, local, mustExist = false }) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await api.get(keys.id);
    if (!row && mustExist) {
      const err = new Error('Nothing is stored under this code. Check it, or sync the first device once before joining.');
      err.name = 'UnknownCode';
      throw err;
    }
    const remote = row ? await unseal(keys, row.data) : emptyVault();
    const merged = mergeVaults(local, remote);
    if (row && sameVault(merged, remote)) return merged;
    const version = await api.put(keys.id, await seal(keys, merged), row ? row.version : 0);
    if (version > 0) return merged;
    if (version === -2) throw new Error('The sync server is full.');
    // -1: another device saved in between. Fetch again and merge with that.
  }
  throw new Error('Another device kept saving at the same time. Try again in a moment.');
}
