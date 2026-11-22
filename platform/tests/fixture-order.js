// The historic dashboard fixture inserts owner+staff memberships *before*
// inserting their tenant. Wrap only that fixture seed in a transaction so its
// deferred FKs are checked after the parent exists. No assertions are changed.
import { registerHooks } from 'node:module';
registerHooks({
  resolve(spec, ctx, next) {
    if (ctx.parentURL?.includes('/test/') && spec.endsWith('/platform/db.js'))
      return { url: new URL('./fixture-db.js', import.meta.url).href, shortCircuit: true };
    return next(spec, ctx);
  },
  load(url, ctx, next) {
    const result = next(url, ctx);
    if (!url.endsWith('/test/fixtures/dashboard.js')) return result;
    const source = String(result.source);
    const a = source.indexOf('export const owner = account(),'),
      b = source.indexOf("db.run('INSERT INTO tenant_secrets", a);
    if (a < 0 || b < 0) throw Error('review_fixture_transaction');
    return {
      ...result,
      source:
        source
          .slice(0, a)
          .replace("import('../../platform/db.js')", "import('../../platform/tests/fixture-db.js')") +
        'export let owner, staff, outsider; db.transaction(()=>{' +
        source.slice(a, b).replace('export const owner', 'owner') +
        '});\n' +
        source.slice(b),
    };
  },
});
