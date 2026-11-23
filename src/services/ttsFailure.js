// Only these codes may cross the provider boundary; no request, header, voice
// input, URL or raw provider response is ever logged or sent to the owner.
const reasons = new Set([
  'network',
  'handshake_auth',
  'clock_skew',
  'unsupported_voice',
  'model_terms',
  'quota',
  'invalid_audio',
  'conversion',
  'breaker',
  'provider_error',
]);
export const ttsFault = (reason) => Object.assign(new Error(reason), { code: reason });
export function ttsReason(err, status = err?.status) {
  if (reasons.has(err?.code)) return err.code;
  const hint = `${err?.code || ''} ${err?.message || ''} ${err?.cause?.code || ''}`.toLowerCase();
  if (/terms|agreement|model_terms/.test(hint)) return 'model_terms';
  if (/clock.?skew|timestamp.*(?:expired|invalid)|clock.*sync/.test(hint)) return 'clock_skew';
  if (status === 429 || /quota|rate.?limit|insufficient.?credit/.test(hint)) return 'quota';
  if (/voice.*(?:invalid|unknown|unsupported|not found)|(?:invalid|unsupported|unknown).*voice/.test(hint))
    return 'unsupported_voice';
  if ([401, 403].includes(status) || /handshake|certificate|unauthori[sz]ed|forbidden/.test(hint))
    return 'handshake_auth';
  if (
    status >= 500 ||
    /network|fetch failed|socket|econn|timed?\s*out|timeout|enotfound|eai_again|closed before|abort/.test(hint)
  )
    return 'network';
  if (/no audio|empty/.test(hint)) return 'invalid_audio';
  return 'provider_error';
}

export const ttsPausedLine = (reason) =>
  `Voice replies paused for ten minutes (${reasons.has(reason) ? reason : 'provider_error'}). Customers will get text.`;
