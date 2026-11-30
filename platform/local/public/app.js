'use strict';
const el = (id) => document.getElementById(id),
  make = (tag, text) => {
    const n = document.createElement(tag);
    if (text != null) n.textContent = text;
    return n;
  };
let me = {},
  rev = null,
  readers = new Map(),
  poll = null,
  generation = 0;
const say = (t) => (el('notice').textContent = t);
async function api(op, body) {
  const r = await fetch('/api/platform/local/' + op, {
    method: body ? 'POST' : 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: body ? { 'content-type': 'application/json', 'x-platform-csrf': me.csrf || '' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json();
  if (!r.ok) throw Error(data.error || 'Request failed.');
  return data;
}
const action = (fn) => async (e) => {
  const b = e.currentTarget;
  b.disabled = true;
  try {
    await fn();
  } catch (err) {
    say(err.message);
  } finally {
    b.disabled = false;
  }
};
function button(t, fn) {
  const b = make('button', t);
  b.type = 'button';
  b.onclick = action(fn);
  return b;
}
function labeled(t, input) {
  const l = make('label', t);
  l.append(input);
  return l;
}
const pretty = (s) =>
  s
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, (x) => x.toUpperCase());
function input(type, v, options) {
  const n = make(type === 'enum' ? 'select' : type === 'json' ? 'textarea' : 'input');
  if (type === 'enum') {
    for (const val of [...new Set([...(options || []), ...(v ? [v] : [])])]) {
      const o = make('option', val);
      o.value = val;
      n.append(o);
    }
    n.value = v;
  } else if (type === 'bool') {
    n.type = 'checkbox';
    n.checked = v === true;
  } else {
    if (type !== 'json') n.type = type === 'number' ? 'number' : type === 'phone' ? 'tel' : 'text';
    if (type === 'number') n.step = 'any';
    n.value =
      type === 'json' ? JSON.stringify(v, null, 2) : type === 'list' ? (v || []).join(', ') : (v ?? '');
  }
  const read = () =>
    type === 'bool'
      ? n.checked
      : type === 'number'
        ? n.value === ''
          ? null
          : Number(n.value)
        : type === 'list'
          ? n.value
              .split(',')
              .map((v) => v.trim())
              .filter(Boolean)
          : type === 'json'
            ? JSON.parse(n.value || 'null')
            : n.value;
  return { n, read };
}
function rowEditor(f, mark) {
  const box = make('div');
  let rows = structuredClone(f.value);
  const draw = () => {
    box.replaceChildren();
    rows.forEach((raw, i) => {
      const row = typeof raw === 'string' ? { number: raw } : raw,
        frame = make('fieldset'),
        inputs = make('div');
      inputs.className = 'row-inputs';
      frame.append(make('legend', row.name || row.label || row.id || 'Entry ' + (i + 1)));
      for (const desc of f.columns) {
        const [k, t = 'text'] = desc.split(':'),
          type = { bool: 'bool', num: 'number', list: 'list', json: 'json' }[t] || t;
        const { n, read } = input(type, row[k], []);
        n.oninput = () => {
          mark(() => {
            return rows;
          });
          try {
            const val = read();
            if (val == null || val === '') delete row[k];
            else row[k] = val;
            rows[i] = row;
            n.setCustomValidity('');
          } catch {
            n.setCustomValidity('Enter valid JSON.');
          }
        };
        inputs.append(labeled(pretty(k), n));
      }
      frame.append(
        inputs,
        button('Remove entry', () => {
          rows.splice(i, 1);
          mark(() => rows);
          draw();
        })
      );
      box.append(frame);
    });
    box.append(
      button('Add entry', () => {
        rows.push({});
        mark(() => rows);
        draw();
      })
    );
  };
  draw();
  return box;
}
async function settings() {
  const r = await api('settings');
  rev = r.rev;
  readers = new Map();
  el('target').textContent =
    'Changes are backed up and saved to ' +
    r.target +
    '. Restart the worker to use them. Environment preferences apply only in local control.';
  const root = el('fields');
  root.replaceChildren();
  const groups = new Map();
  for (const f of r.fields) {
    if (!groups.has(f.group)) {
      const g = make('details');
      g.append(make('summary', f.group));
      groups.set(f.group, g);
      root.append(g);
    }
    const g = groups.get(f.group),
      wrap = make('div');
    wrap.className = 'field';
    const title = f.label || pretty(f.path.split('.').slice(-2).join(' · '));
    const mark = (fn) => readers.set(f.path, fn);
    if (f.type === 'rows') {
      wrap.append(make('h3', title), rowEditor(f, mark));
    } else {
      const { n, read } = input(f.type, f.value, f.options);
      n.oninput = () => mark(read);
      n.dataset.field = f.path;
      if (f.min != null) n.min = f.min;
      if (f.max != null) n.max = f.max;
      wrap.append(labeled(title, n));
    }
    wrap.dataset.search = (title + ' ' + f.path + ' ' + f.group).toLowerCase();
    wrap.append(
      make(
        'small',
        `${f.help ? f.help + ' · ' : ''}${f.type === 'list' ? 'Comma-separated · ' : ''}${f.path} · ${f.source}`
      )
    );
    g.append(wrap);
  }
  filter();
}
function filter() {
  const q = el('filter').value.trim().toLowerCase();
  for (const g of el('fields').children) {
    let any = false;
    for (const n of g.querySelectorAll('.field')) {
      n.hidden = !n.dataset.search.includes(q);
      any ||= !n.hidden;
    }
    g.hidden = !any;
    if (q && any) g.open = true;
  }
}
el('filter').oninput = filter;
el('save').onclick = action(async () => {
  if (!readers.size) return say('Nothing changed.');
  for (const n of el('fields').querySelectorAll('input,textarea,select')) if (!n.reportValidity()) return;
  const patch = {};
  for (const [key, fn] of readers) {
    try {
      patch[key] = fn();
    } catch {
      throw Error('Check the value for ' + key);
    }
  }
  const r = await api('settings', { patch, rev });
  await settings();
  await refresh();
  say('Saved with a backup. ' + (r.warnings?.[0] || 'Restart the worker to apply.'));
});
el('undo').onclick = action(async () => {
  if (confirm('Restore the profile before the last local save?')) {
    await api('undo', {});
    await settings();
    await refresh();
    say('Save undone. Restart a running worker.');
  }
});
el('reload').onclick = action(async () => {
  if (!readers.size || confirm('Discard unsaved edits and reload?')) await settings();
});
function providers() {
  const box = el('providers');
  box.replaceChildren();
  for (const id of ['groq', 'gemini', 'openrouter']) {
    const g = make('div'),
      head = make('div'),
      v = make('input'),
      buttons = make('div'),
      source = make('small');
    v.type = 'password';
    v.autocomplete = 'off';
    source.id = 'source-' + id;
    g.className = 'key-block';
    buttons.className = 'actions';
    head.append(make('h3', pretty(id)), source);
    const change = async (op) => {
      if (op !== 'store' && !confirm('Change the active provider key source?')) return;
      const key = v.value;
      v.value = '';
      await api('key', { provider: id, action: op, ...(op === 'store' ? { key } : {}) });
      await refresh();
      say('Key source updated.');
    };
    buttons.append(
      button('Save encrypted key', () => change('store')),
      button('Disable', () => change('disable')),
      button('Use environment', () => change('environment'))
    );
    g.append(head, labeled(pretty(id) + ' replacement key', v), buttons);
    box.append(g);
  }
}
let policyView, recoveryView;
function checklist(check) {
  el('session-state').textContent = check.session;
  const key = [check.identity, check.respondMode, check.confirmation].join(':');
  if (key !== policyView) el('confirm-mode').checked = false;
  policyView = key;
  el('start-check').hidden = !check.confirmation;
  el('policy-help').textContent =
    (check.identity === 'owner'
      ? 'This is also the owner’s WhatsApp number.'
      : check.identity === 'other'
        ? 'Review who this account may answer.'
        : 'The connected phone cannot be verified here.') +
    ' For first tests, use business.respond.mode = allowlist and add only your test chats in settings.';
  el('policy-confirm').textContent =
    'I confirm the current reply policy: business.respond.mode = ' + check.respondMode;
  el('confirm-mode').value = check.respondMode;
}
function recovery(db) {
  el('database').hidden = !db.attention;
  if (!db.attention) {
    recoveryView = null;
    return;
  }
  el('db-reason').textContent =
    db.reason +
    (db.revision && !db.fresh
      ? ' A privacy fence prevents a blank reset; use a verified copy that preserves opt-outs.'
      : '');
  if (recoveryView && JSON.stringify(recoveryView) === JSON.stringify(db)) return;
  recoveryView = db;
  const select = el('db-choice');
  select.replaceChildren(new Option('Select a recovery action…', ''));
  for (const v of db.choices)
    select.add(new Option(v.label + (v.at ? ' · ' + new Date(v.at).toLocaleString() : ''), v.id));
  if (db.fresh) select.add(new Option('Start fresh — discard live history; quarantine original', 'fresh'));
  select.onchange = () => {
    el('db-confirm').value = '';
    el('db-prompt').textContent = select.value
      ? 'Type ' + (select.value === 'fresh' ? 'START FRESH' : 'RESTORE') + ' to confirm.'
      : select.options.length === 1
        ? 'No safe action available. Preserve the volume; see docs/tenant-database-safety.md.'
        : 'Select an action first.';
    el('db-recover').disabled = !select.value;
  };
  select.onchange();
}
el('db-check').onclick = action(async () => {
  await api('db-check', {});
  await refresh();
});
el('db-recover').onclick = action(async () => {
  await api('db-recover', {
    revision: recoveryView?.revision,
    choice: el('db-choice').value,
    confirm: el('db-confirm').value,
  });
  await refresh();
  say('Database verified. Worker remains stopped.');
});
async function refresh() {
  const gen = generation,
    r = await api('status');
  if (gen !== generation) return;
  const advisor = el('local-advisor');
  if (r.advisor && !advisor.firstChild) {
    const { advisorPanel } = await import('/platform/advisor-panel.js');
    if (gen !== generation) return;
    advisor.append(advisorPanel(body => api('advisor', body)));
  }
  if (!r.advisor) advisor.replaceChildren();
  advisor.hidden = !r.advisor;
  checklist(r.checklist);
  recovery(r.database);
  for (const btn of document.querySelectorAll(
    '[data-action="start"],[data-action="restart"],[data-action="qr"],[data-action="pair"]'
  ))
    btn.disabled = r.database.attention;
  el('worker-log').textContent = r.logPath;
  el('exit-detail').textContent = r.lastExit
    ? `Code ${r.lastExit.code ?? 'none'}, signal ${r.lastExit.signal ?? 'none'}: ${r.lastExit.cause}`
    : 'None this run';
  el('state').textContent = r.state + (r.mode === 'link' ? ' · link only' : '');
  el('last').textContent = r.lastMessageAt
    ? new Date(r.lastMessageAt).toLocaleString()
    : 'No incoming message observed';
  el('transport').textContent =
    r.transport === 'cloud' ? 'Official Cloud API · webhook' : 'WhatsApp linked device · unofficial client';
  el('alerts').textContent =
    [...(r.sessionConflict ? ['Another worker owns this session.'] : []), ...r.alerts].join(' · ') ||
    (r.running ? 'No reported alerts' : 'Worker is not reporting');
  el('pending').hidden = !r.restartRequired;
  for (const [k, v] of Object.entries(r.keys))
    el('source-' + k).textContent =
      v + (r.providerHealth?.[k]?.length ? ' · ' + r.providerHealth[k].join(', ') : '');
  el('baileys').hidden = r.transport === 'cloud';
  if (r.transport === 'cloud')
    el('link-help').textContent = 'Cloud API uses the signed worker webhook, not a QR or pairing code.';
  if (r.state.startsWith('waiting')) {
    const link = await api('link');
    if (gen !== generation) return;
    el('qr').hidden = !link.qr;
    if (link.qr && el('qr').getAttribute('src') !== link.qr) el('qr').src = link.qr;
    el('code').textContent = link.code ? 'Pairing code: ' + link.code : '';
  } else {
    el('qr').hidden = true;
    el('qr').removeAttribute('src');
    el('code').textContent = '';
  }
}
for (const b of document.querySelectorAll('[data-action]'))
  b.onclick = action(async () => {
    const op = b.dataset.action,
      body = {};
    if (['start', 'restart'].includes(op) && !el('start-check').hidden) {
      if (!el('confirm-mode').checked) {
        say('Review the reply policy checklist before starting.');
        return;
      }
      body.confirmMode = el('confirm-mode').value;
      el('confirm-mode').checked = false;
    }
    if (op === 'pair') body.number = el('pair-number').value.trim();
    if (op === 'disconnect' || op === 'relink') {
      if (
        !confirm(
          'Unlink this local device? Its WhatsApp login will be cleared. Messages and business data are kept. Remove it on your phone in Linked devices too.'
        )
      )
        return;
      body.confirm = 'UNLINK';
    }
    await api(op, body);
    await refresh();
    say(op === 'pair' || op === 'qr' ? 'Waiting for the device link…' : 'Worker control updated.');
  });
async function screen() {
  clearTimeout(poll);
  generation++;
  me = await api('me');
  el('warning').hidden = !me.remote;
  const ready = me.signedIn && !me.needsPassword;
  el('desk').hidden = !ready;
  el('auth').hidden = ready;
  el('logout').hidden = !ready;
  if (!ready) {
    el('local-advisor').replaceChildren();
    el('auth-heading').textContent = me.needsPassword ? 'Create your local owner password' : 'Owner sign-in';
    el('auth-hint').textContent = me.needsPassword
      ? 'Choose at least ten characters. No email or verification code is needed.'
      : me.configured
        ? 'Use your local password, or open a fresh link from your private console.'
        : 'Open the one-use login link from your private console to set the first password.';
    el('login').hidden = !me.needsPassword && !me.configured;
    el('submit').textContent = me.needsPassword ? 'Create password' : 'Sign in';
    el('password').autocomplete = me.needsPassword ? 'new-password' : 'current-password';
    el('token-label').hidden = !me.remote;
    return;
  }
  providers();
  await settings();
  const gen = generation;
  const tick = async () => {
    try {
      await refresh();
    } catch {
      if (gen === generation) say('Control connection unavailable. Reload to sign in or reconnect.');
    }
    if (gen === generation) poll = setTimeout(tick, 2500);
  };
  await tick();
}
el('login').onsubmit = async (e) => {
  e.preventDefault();
  el('submit').disabled = true;
  const password = el('password').value,
    token = el('token').value;
  el('password').value = '';
  el('token').value = '';
  try {
    await api(me.needsPassword ? 'password' : 'login', { password, token });
    say('');
    await screen();
  } catch (err) {
    say(err.message);
  } finally {
    el('submit').disabled = false;
  }
};
el('logout').onclick = action(async () => {
  await api('logout', {});
  location.replace('/platform/app');
});
(async () => {
  const ticket = new URLSearchParams(location.hash.slice(1)).get('login');
  if (ticket) {
    history.replaceState(null, '', location.pathname);
    try {
      await api('exchange', { ticket });
    } catch (e) {
      say(e.message);
    }
  }
  await screen();
})().catch(() => say('Cannot open local control. Reload and check the launcher.'));
