// A test is opt-in, private to this staff member's direct chat and ends on
// timeout, .testmode off, or worker restart. It grants no command permissions.
import { config, isTeam } from '../config/env.js';
const until = new Map();
export const staff = (n) => n === config.owner.number || isTeam(n);
export function testActive(number, now = Date.now()) {
  if (!staff(number) || !(until.get(number) > Number(now))) {
    until.delete(number);
    return false;
  }
  return true;
}
export function testCommand(number, text, now = Date.now()) {
  if (!staff(number) || !/^\.testmode(?:\s|$)/i.test(text)) return null;
  const arg = text.trim().split(/\s+/);
  if (arg.length === 2 && /^(?:off|0)$/i.test(arg[1])) {
    until.delete(number);
    return 'Customer test mode off.';
  }
  const n = Number(arg[1]);
  if (arg.length !== 2 || !/^\d+$/.test(arg[1]) || n < 1 || n > 120)
    return 'Use .testmode 1–120 (minutes), or .testmode off.';
  until.set(number, Number(now) + n * 60000);
  return `Customer test mode for ${n} minutes in this chat. Send .testmode off to stop.`;
}
