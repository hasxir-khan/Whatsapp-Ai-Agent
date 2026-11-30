// Never infer either origin from proxy headers. Cookies aren't isolated by port.
export function marketingConfig() {
  const requested = /^(1|true|yes|on)$/i.test(process.env.PLATFORM_ANALYTICS || '');
  const origin = (value) => {
    try {
      const u = new URL(value);
      return u.protocol === 'https:' && !u.username && !u.password && u.href === u.origin + '/' ? u : null;
    } catch {
      return null;
    }
  };
  const marketing = origin(process.env.PLATFORM_MARKETING_ORIGIN),
    app = origin(process.env.PLATFORM_PUBLIC_URL);
  const id = process.env.PLATFORM_GA_MEASUREMENT_ID || '';
  const regions = (process.env.PLATFORM_CONSENT_REGIONS || '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  const problem =
    !app || !marketing || app.hostname === marketing.hostname
      ? 'separate_https_marketing_origin_required'
      : !/^G-[A-Z0-9]{4,20}$/.test(id)
        ? 'valid_measurement_id_required'
        : !regions.every((r) => /^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/.test(r))
          ? 'invalid_consent_region'
          : null;
  return {
    requested,
    enabled: requested && !problem,
    problem: requested ? problem : null,
    id,
    regions,
    app: app?.origin,
    origin: marketing?.origin,
    host: marketing?.host,
  };
}
