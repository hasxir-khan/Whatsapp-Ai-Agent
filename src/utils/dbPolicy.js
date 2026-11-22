import { billingLimit } from '../services/billingLease.js';

export const DEFAULT_HOURS = 48;
export function retentionDays(history = billingLimit('history_days', null)) {
  const days = Number(process.env.PRIVACY_RETENTION_DAYS);
  if (history) return Math.min(history, days > 0 ? Math.floor(days) : history);
  return Number.isFinite(days) && days > 0 ? Math.floor(days) : 0;
}

export function outboundWindowHours() {
  const hours = Number(process.env.GETMESSAGE_HOURS);
  return Number.isFinite(hours) && hours > 0 ? Math.min(24 * 14, Math.floor(hours)) : DEFAULT_HOURS;
}

export const expiryPolicy = (now = new Date()) => ({ now, days: retentionDays(), retryHours: outboundWindowHours() });
