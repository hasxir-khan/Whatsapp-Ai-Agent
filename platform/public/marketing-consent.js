// Self-hosted choice UI. A failed withdrawal must not resurrect a previous
// grant on reload. A failed grant must not start a tag. No visitor identifier.
(() => {
  const by = (id) => document.getElementById(id),
    s = by('marketing-state').dataset;
  if (location.origin !== s.origin) return;
  const panel = by('cookie-panel'),
    choice = by('analytics-choice'),
    notice = by('cookie-status'),
    link = by('cookie-settings');
  const gpc = () => navigator.globalPrivacyControl === true || s.gpc === 'yes';
  let frame = null,
    timer,
    until = Number(s.until),
    serial = Promise.resolve(),
    revision = 0;
  const bus = typeof BroadcastChannel === 'function' ? new BroadcastChannel('marketing-cookie-choice') : null;
  function stop() {
    clearTimeout(timer);
    if (frame) {
      try {
        frame.contentWindow?.stopMeasurement?.();
      } catch {}
      frame.remove();
      frame = null;
    }
  }
  function expire() {
    const left = until - Date.now();
    if (left <= 0) {
      stop();
      location.reload();
      return;
    }
    timer = setTimeout(expire, Math.min(left, 2147483647));
  }
  function measure() {
    if (gpc() || frame || until <= Date.now()) return;
    frame = document.createElement('iframe');
    frame.hidden = true;
    frame.title = 'Optional analytics';
    frame.src = '/platform/marketing/measurement';
    document.body.appendChild(frame);
    expire();
  }
  function locked() {
    try {
      const until = Number(localStorage.getItem('marketing-withdrawn'));
      if (until > Date.now()) return true;
      if (until) localStorage.removeItem('marketing-withdrawn');
    } catch {}
    return false;
  }
  function veto(on) {
    try {
      if (on) localStorage.setItem('marketing-withdrawn', String(Date.now() + Number(s.ttl) * 1000));
      else localStorage.removeItem('marketing-withdrawn');
    } catch {}
  }
  function localStop() {
    stop();
    choice.checked = false;
    window.measurementConsent(false);
    notice.textContent = 'Optional analytics off.';
  }
  function decide(yes) {
    const seq = ++revision,
      analytics = yes && !gpc();
    if (!analytics) {
      localStop();
      veto(true);
      bus?.postMessage('stop');
    }
    serial = serial.then(async () => {
      try {
        const r = await fetch('/platform/marketing/choice', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json', 'x-cookie-choice': '1' },
          body: JSON.stringify({ analytics }),
        });
        if (!r.ok) throw Error();
        const v = await r.json();
        if (seq !== revision) return;
        until = v.until;
        choice.checked = v.analytics && !gpc();
        veto(false);
        if (choice.checked) {
          window.measurementConsent(true);
          measure();
        } else stop();
        panel.hidden = !gpc();
        notice.textContent = gpc()
          ? 'Global Privacy Control is on. Analytics is off.'
          : choice.checked
            ? 'Analytics enabled.'
            : 'Optional analytics off.';
        if (panel.hidden) link.focus();
      } catch {
        if (seq === revision)
          notice.textContent = 'Could not save your choice. No new measurement has started. Please retry.';
      }
    });
  }
  bus?.addEventListener('message', (e) => {
    if (e.data === 'stop') {
      ++revision;
      localStop();
    }
  });
  window.addEventListener('storage', (e) => {
    if (e.key === 'marketing-withdrawn' && e.newValue) {
      ++revision;
      localStop();
    }
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) {
      stop();
      location.reload();
    }
  });
  link.addEventListener('click', (e) => {
    e.preventDefault();
    panel.hidden = false;
    by('cookie-title').focus();
  });
  by('allow').onclick = () => decide(true);
  by('deny').onclick = () => decide(false);
  by('save-choice').onclick = () => decide(choice.checked);
  if (gpc()) {
    choice.checked = false;
    choice.disabled = true;
    by('allow').disabled = true;
    notice.textContent = 'Global Privacy Control is on. Analytics is off.';
    if (s.choice === 'yes') decide(false);
  } else if (locked()) decide(false);
  else if (s.choice === 'yes') {
    window.measurementConsent(true);
    measure();
  }
})();
