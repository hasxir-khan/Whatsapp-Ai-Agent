// Single source for first-party Set-Cookie names, lifetimes and policy text.
import { secureOrigin, sessionMinutes } from '../env.js';
import { COOKIE as adminCookie, CSRF_COOKIE as adminCsrf } from '../../src/services/adminPanel.js';
import { COOKIE as workerCookie, SESSION_MINUTES } from '../../src/services/webAuth.js';
export const OP_SECONDS = 15 * 60,
  CHOICE_SECONDS = 180 * 86400;
export const jar = {
  session: {
    base: 'wa_platform',
    purpose: 'Sign in to the customer platform',
    age: () => sessionMinutes() * 60,
    httpOnly: true,
  },
  csrf: {
    base: 'wa_platform_csrf',
    purpose: 'Protect account changes against forged requests',
    age: () => sessionMinutes() * 60,
  },
  operator: {
    base: 'wa_operator',
    purpose: 'Separate, short-lived operator sign-in',
    age: () => OP_SECONDS,
    httpOnly: true,
  },
  choice: {
    base: 'wa_cookie_choice',
    purpose: 'Remember a marketing-site privacy choice, including rejection',
    age: () => CHOICE_SECONDS,
  },
};
export const cookieName = (key, secure = secureOrigin()) => (secure ? '__Host-' : '') + jar[key].base;
export function cookieLine(key, value, { clear = false, secure = secureOrigin() } = {}) {
  return `${cookieName(key, secure)}=${encodeURIComponent(value)}; Path=/${jar[key].httpOnly ? '; HttpOnly' : ''}; SameSite=Strict; Max-Age=${clear ? 0 : jar[key].age()}${secure ? '; Secure' : ''}`;
}
export const measurementNames = (id) => ['_ga', '_ga_' + id.slice(2)];
export const clearMeasurement = (id, seen = {}) =>
  [
    ...new Set([
      ...(id ? measurementNames(id) : []),
      ...Object.keys(seen).filter((n) => /^_ga(?:_[A-Z0-9]{4,20})?$/.test(n)),
    ]),
  ].map((n) => `${n}=; Path=/; Max-Age=0; SameSite=Strict; Secure`);
export function inventory(marketing = false, id = null) {
  const entries = Object.keys(jar)
    .filter((k) => marketing || k !== 'choice')
    .map((k) => ({
      name: cookieName(k, k === 'choice' || secureOrigin()),
      purpose: jar[k].purpose,
      category: 'Necessary',
      seconds: jar[k].age(),
    }));
  entries.push(
    { name: adminCookie, purpose: 'Optional worker admin sign-in', category: 'Necessary', seconds: null },
    {
      name: adminCsrf,
      purpose: 'Optional worker admin request integrity',
      category: 'Necessary',
      seconds: null,
    },
    {
      name: workerCookie,
      purpose: 'Optional worker dashboard token exchange (server token may expire sooner)',
      category: 'Necessary',
      seconds: SESSION_MINUTES * 60,
    },
  );
  if (marketing)
    entries.push(
      ...(id ? measurementNames(id) : ['_ga', '_ga_<measurement suffix>']).map((name) => ({
        name,
        purpose: 'Consented marketing-site visit measurement only',
        category: 'Analytics (optional)',
        seconds: CHOICE_SECONDS,
      })),
    );
  return entries;
}
// All platform HTTP emissions pass here. The optional external library may
// create GA cookies in the consented marketing frame; our server only deletes them.
export function cookieHeaders(value, { secure = secureOrigin() } = {}) {
  for (const line of [value].flat()) {
    const name = String(line).split('=')[0];
    const known = Object.keys(jar).some((k) => name === cookieName(k, k === 'choice' || secure));
    if (
      /[\r\n]/.test(line) ||
      (!known && !/^_ga(?:_[A-Z0-9]{4,20})?=; Path=\/; Max-Age=0; SameSite=Strict; Secure$/.test(line))
    )
      throw Error('unlisted_cookie_write');
  }
  return { 'Set-Cookie': value };
}
