'use strict';
const facts = document.getElementById('legal-facts'),
  form = document.getElementById('publication'),
  publish = document.getElementById('publish'),
  notice = document.getElementById('legal-notice');
let digest = null;
async function post(path, data) {
  const r = await fetch('/api/platform/operator/legal/' + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-operator-csrf': facts.dataset.csrf },
    body: JSON.stringify(data),
  });
  const v = await r.json();
  if (!r.ok) throw Error(v.error || 'request_failed');
  return v;
}
function reset() {
  digest = null;
  publish.disabled = true;
}
const proposal = () => ({
  effective_on: form.elements.effective_on.value,
  changelog: form.elements.changelog.value,
  material: form.elements.material.checked,
});
form.oninput = facts.oninput = reset;
facts.onsubmit = async (e) => {
  e.preventDefault();
  reset();
  try {
    await post('facts', { base: facts.dataset.base, facts: Object.fromEntries(new FormData(facts)) });
    location.reload();
  } catch (e) {
    notice.textContent = e.message;
  }
};
form.onsubmit = async (e) => {
  e.preventDefault();
  reset();
  try {
    const p = await post('preview', proposal());
    digest = p.digest;
    document.getElementById('diff').textContent =
      p.diff
        .map(
          (d) =>
            d.document +
            '\nBEFORE\n' +
            d.before.map((s) => s.join('\n')).join('\n') +
            '\nAFTER\n' +
            d.after.map((s) => s.join('\n')).join('\n'),
        )
        .join('\n\n') || 'No document text changed.';
    notice.textContent = p.version + ' · ' + (p.unresolved.join(', ') || 'No unresolved placeholders');
    publish.disabled = false;
  } catch (e) {
    notice.textContent = e.message;
  }
};
publish.onclick = async () => {
  const reviewed = digest;
  reset();
  try {
    await post('publish', { ...proposal(), digest: reviewed });
    location.reload();
  } catch (e) {
    notice.textContent = e.message;
  }
};
