'use strict';
const form = document.getElementById('legal-review');
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const csrf = (document.cookie.match(/(?:^|;\s*)(?:__Host-)?wa_platform_csrf=([^;]+)/) || [])[1] || '';
  const accept = async (path, body) => {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-platform-csrf': decodeURIComponent(csrf) },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw Error();
  };
  try {
    if (form.querySelector('#terms'))
      await accept('/api/platform/account/accept', {
        terms: form.querySelector('#terms').checked,
        privacy: form.querySelector('#privacy').checked,
        versions: Object.fromEntries(
          ['terms', 'privacy'].map((k) => [k, document.getElementById(k).dataset.version]),
        ),
      });
    for (const box of form.querySelectorAll('[data-tenant]'))
      await accept('/api/platform/tenants/' + encodeURIComponent(box.dataset.tenant) + '/legal/dpa', {
        accepted: box.checked,
        version: box.dataset.version,
      });
    location.replace('/platform/app');
  } catch {
    document.getElementById('legal-result').textContent =
      'Could not accept. Reload and review the current versions.';
  }
});
