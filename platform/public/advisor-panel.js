// Use text nodes even for authenticated business data. The host supplies only
// a same-origin request function; no worker credentials enter a browser.
export function advisorPanel(request) {
  const box = document.createElement('section'),
    title = document.createElement('h2'),
    help = document.createElement('p'),
    form = document.createElement('form'),
    field = document.createElement('input'),
    submit = document.createElement('button'),
    output = document.createElement('pre'),
    buttons = document.createElement('div');
  title.textContent = 'Business advisor';
  help.textContent = 'Ask about your records. Preparing a draft never sends it or changes a price.';
  field.value = '.diagnose';
  field.maxLength = 640;
  field.setAttribute('aria-label', 'Advisor question or command');
  submit.textContent = 'Get suggestions';
  output.setAttribute('aria-live', 'polite');
  output.style.whiteSpace = 'pre-wrap';
  output.style.overflowWrap = 'anywhere';
  let busy = false;
  async function run(body) {
    if (busy) return;
    busy = true;
    submit.disabled = true;
    buttons.replaceChildren();
    output.textContent = 'Checking your records…';
    try {
      const result = await request(body);
      output.textContent =
        result.text ||
        (result.error === 'worker_offline'
          ? 'The assistant is offline. Start it to read its records.'
          : 'Advisor unavailable. Check the feature, plan and worker connection.');
      for (const a of result.actions || []) {
        const b = document.createElement('button');
        b.type = 'button';
        b.textContent = 'Prepare draft: ' + a.title;
        b.onclick = () => run({ op: 'prepare', n: a.n, id: a.id });
        buttons.append(b);
      }
    } catch {
      output.textContent = 'Could not contact your assistant.';
    } finally {
      busy = false;
      submit.disabled = false;
    }
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    const s = field.value.trim();
    run({ op: 'ask', command: s.startsWith('.') ? s : '.advise ' + s });
  };
  form.append(field, submit);
  box.append(title, help, form, output, buttons);
  return box;
}
const worker = document.getElementById('owner-advisor-panel');
if (worker)
  worker.append(
    advisorPanel(async (body) =>
      (
        await fetch('/api/advisor', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      ).json(),
    ),
  );
