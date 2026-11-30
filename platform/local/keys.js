import path from 'node:path';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { encryptValue, decryptValue, keySecretProblem } from '../crypto.js';
import { PROVIDERS, keyShapeProblem } from '../models.js';
import { bytes, exclusive, atomic, encoded, json, need } from './files.js';

export function localVault(l, env, { create = true } = {}) {
  const file = path.join(l.home, 'provider-keys.json'),
    master = path.join(l.home, 'master.key');
  let secret = env.PLATFORM_KEY_SECRET || bytes(master)?.toString('utf8');
  if (!secret) {
    need(!bytes(file), 'Restore the local master secret before opening the key store.', 409);
    need(create, 'Local master secret not initialized.', 409);
    secret = randomBytes(48).toString('base64url');
    exclusive(master, secret);
  }
  need(
    !keySecretProblem(secret) && secret !== env.PLATFORM_SECRET,
    'Invalid or shared local master secret.',
    409
  );
  if (fs.existsSync(master) && process.platform !== 'win32')
    need(!(fs.statSync(master).mode & 0o077), 'The master secret needs permissions 0600.', 409);
  const read = () => json(file, {}),
    aad = (id) => `wa.local:${l.slug}:${id}`;
  function material(env, decrypt = true) {
    const records = read(),
      delivered = {},
      states = {};
    for (const { id, envPrefix } of PROVIDERS) {
      const slots = ['', '_2', '_3'].map((s) => envPrefix + s);
      if (id === 'gemini') slots.push('GOOGLE_API_KEY');
      for (const k of slots) delivered[k] = '';
      if (Object.hasOwn(records, id)) {
        if (records[id] === null) {
          states[id] = 'Disabled';
          continue;
        }
        if (decrypt) {
          const r = decryptValue(records[id], { secret, aad: aad(id) });
          need(r.ok, 'An encrypted provider key cannot be opened. Restore the matching master secret.', 409);
          delivered[envPrefix] = r.value;
        }
        states[id] = 'Encrypted local key';
      } else {
        if (decrypt) for (const k of slots) delivered[k] = env[k] || '';
        states[id] = slots.some((k) => env[k]) ? 'Environment (.env or process)' : 'Not configured';
      }
    }
    return { delivered, states };
  }
  material(env); // Never silently replace a missing/wrong master or fall through a revoked slot.
  return {
    delivery: (e) => material(e).delivered,
    status: (e) => material(e, false).states,
    change({ provider: id, action, key }) {
      need(
        PROVIDERS.some((p) => p.id === id),
        'Unknown provider.'
      );
      const records = read();
      if (action === 'store') {
        need(typeof key === 'string' && !keyShapeProblem(id, key), 'Invalid key for this provider.');
        records[id] = encryptValue(key.trim(), { secret, aad: aad(id) });
      } else if (action === 'disable') records[id] = null;
      else if (action === 'environment') delete records[id];
      else need(false, 'Unknown key action.');
      atomic(file, encoded(records));
    },
  };
}
