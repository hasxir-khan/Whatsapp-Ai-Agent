import { page, esc } from '../views.js';
import { titles, urlFor } from './templates.js';
import { active, byVersion, checksum, draft, placeholders, production } from './store.js';
import { sendHtml, PLATFORM_HEADERS } from '../http.js';
export function legalPublic(req, res, pathname) {
  const match = /^\/platform\/legal(?:\/(en|ur))?(?:\/([a-z]+)(?:\/(v[1-9]\d*))?)?\/?$/.exec(pathname);
  if (!['GET', 'HEAD'].includes(req.method)) return sendHtml(res, 405, 'Method not allowed');
  if (!match || (match[2] && !Object.hasOwn(titles, match[2]))) return sendHtml(res, 404, 'Not found');
  const [, requested = 'en', key, ver] = match;
  let release = ver ? byVersion(ver) : active();
  if (ver && !release) return sendHtml(res, 404, 'Version not found');
  if (production() && (!release || placeholders([release.documents, release.changelog]).length))
    return sendHtml(res, 503, 'Legal documents are not available for publication.');
  if (!release)
    release = {
      version: 'Unpublished template',
      effective_on: '[[EFFECTIVE_DATE]]',
      changelog: 'Initial template for legal review; not yet published.',
      documents: draft().documents,
    };
  const locale = Object.hasOwn(release.documents, requested) ? requested : 'en';
  const title = titles[key] || 'Legal documents';
  const html = page({
    title,
    lang: locale,
    body: `<main class="wrap"><p>Assistant platform / Legal</p><h1>${title}</h1><p>Version: ${esc(release.version)} · Effective date (UTC): ${esc(release.effective_on)} · ${locale === 'en' ? 'English' : 'Urdu'}</p>${requested !== locale ? '<p>This version has no reviewed Urdu translation. Showing the English document.</p>' : ''}${
      key
        ? release.documents[locale][key]
            .map(([h, p]) => `<section><h2>${esc(h)}</h2><p>${esc(p)}</p></section>`)
            .join('')
        : `<ul>${Object.entries(titles)
            .map(([k, t]) => `<li><a href="${urlFor(k)}">${esc(t)}</a></li>`)
            .join('')}</ul>`
    }<h2>Changelog</h2><p>${esc(release.changelog)}</p>${key && !ver && release.revision ? `<a href="${urlFor(key, release.version)}">Permanent link to this version</a>` : ''}</main>`,
  });
  const etag = '"' + checksum(html) + '"',
    headers = {
      ...PLATFORM_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Language': locale,
      'Cache-Control': 'public, max-age=0, must-revalidate',
      ETag: etag,
    };
  const same = String(req.headers['if-none-match'] || '')
    .split(',')
    .some((x) => x.trim().replace(/^W\//, '') === etag);
  res.writeHead(same ? 304 : 200, headers);
  res.end(same || req.method === 'HEAD' ? undefined : html);
}
export function reviewPage(status) {
  return page({
    title: 'Review and accept',
    body: `<main class="wrap narrow"><h1>Review and accept</h1><p>The legal documents have changed. Review both before continuing. Your earlier acceptances are kept.</p><form id="legal-review" method="post">${[
      'terms',
      'privacy',
    ]
      .filter(() => status.missing.length)
      .map(
        (k) =>
          `<label><input type="checkbox" id="${k}" data-version="${esc(status.versions[k])}" required> I accept the <a href="${urlFor(k, status.versions[k])}">${titles[k]}</a> (${esc(status.versions[k])}).</label>`,
      )
      .join(
        '',
      )}${status.dpaMissing.map((slug) => `<label><input type="checkbox" required data-tenant="${esc(slug)}" data-version="${esc(status.versions.dpa)}"> As owner of ${esc(slug)} I accept the <a href="${urlFor('dpa', status.versions.dpa)}">Data Processing Addendum</a> (${esc(status.versions.dpa)}).</label>`).join('')}<button>Accept and continue</button></form><p role="status" id="legal-result"></p></main>`,
    script: '<script defer src="/platform/legal-review.js"></script>',
  });
}
