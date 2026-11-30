// Platform SQL is application-owned; values never enter this compiler. Keep the
// public '?' API and adapt the small number of engine-specific read expressions.
export const tables =
  `accounts sessions otp_codes consents plans tenants memberships tenant_secrets wizard_drafts usage_events platform_audit platform_notifications trial_numbers tenant_keys compatibility_runs settings_undo operator_guard number_identity_salt report_schema r_days r_people r_facts r_cards r_state r_usage r_meter r_cursor b_plan b_config b_sub b_event b_transition b_sequence b_invoice b_review b_payment b_reversal b_proof b_refund b_delivery b_provider_event b_churn b_anonymous legal_config legal_releases legal_acceptances`.split(
    ' ',
  );
const names = new Set([...tables, 'b_card', 'b_confirmed', 'schema_migrations', 'db_canary']);
const literals = /(?:'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n]*|\/\*[\s\S]*?\*\/)/g;
export function placeholders(sql) {
  let i = 0;
  return sql.replace(new RegExp(literals.source + '|\\?', 'g'), (t) => (t === '?' ? `$${++i}` : t));
}
const camel =
  /\b(inputTokens|outputTokens|latencySeconds|paidOrders|lastUsed|handledByBot|ownerTouched|botReplied|firstResponseMinutes|afterHoursCovered|botBookings|botOrders|botRevenue)\b/g;
const cache = new Map();
export function pgSql(source) {
  if (cache.has(source)) return cache.get(source);
  let s = source
    // Shared impactMetrics contact CTE has an anonymous derived table; PG15
    // requires an alias. Keep the bot's shared SQLite expression unchanged.
    .replace(/\)\s*\), contacts AS/i, ') AS observations), contacts AS')
    .replace(/json_extract\(data,'\$\.hour'\)/gi, "(data->>'hour')::int")
    .replace(/CAST\(strftime\('%w',day\) AS INTEGER\)/gi, 'EXTRACT(DOW FROM day::date)::integer')
    .replace(
      /GROUP_CONCAT\(DISTINCT NULLIF\(category,''\)\)/gi,
      "string_agg(DISTINCT NULLIF(category,''),',')",
    )
    .replace(/GROUP_CONCAT\(DISTINCT error_category\)/gi, "string_agg(DISTINCT error_category,',')")
    .replace(/substr\(((?:r\.)?at|confirmed),1,7\)/gi, "to_char($1 AT TIME ZONE 'UTC','YYYY-MM')")
    .replace(/MAX\(first_at IS NOT NULL\)/gi, 'MAX((first_at IS NOT NULL)::integer)')
    .replace(/ROUND\(AVG\(response_ms\)\/60000,1\)/gi, 'ROUND(AVG(response_ms)::numeric/60000,1)')
    .replace(/ROUND\(latencySeconds,1\)/gi, 'ROUND(latencySeconds::numeric,1)');
  s = s.replace(
    new RegExp(literals.source + '|\\b(?:FROM|JOIN|INTO|UPDATE)\\s+(\\w+)|\\browid\\b|' + camel.source, 'gi'),
    (m, table) => {
      if (table) return names.has(table.toLowerCase()) ? m.slice(0, -table.length) + 'platform.' + table : m;
      if (m.toLowerCase() === 'rowid') return 'insertion_order';
      return /^[a-z]+[A-Z]/.test(m) ? '"' + m + '"' : m;
    },
  );
  s = placeholders(s);
  if (cache.size > 2048) cache.clear();
  cache.set(source, s);
  return s;
}
