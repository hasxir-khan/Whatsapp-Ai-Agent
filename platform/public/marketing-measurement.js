// Basic Consent Mode, never Advanced/cookieless measurement. This file only
// runs inside the dedicated, server-authorized marketing-origin frame.
(() => {
  const s = document.body.dataset;
  if (
    window.parent === window ||
    location.origin !== s.origin ||
    navigator.globalPrivacyControl === true ||
    Date.now() >= Number(s.until) ||
    !/^G-[A-Z0-9]{4,20}$/.test(s.id)
  )
    return;
  const gtag = window.gtag;
  window.measurementConsent(true);
  window.stopMeasurement = () => {
    window['ga-disable-' + s.id] = true;
    window.measurementConsent(false);
  };
  gtag('js', new Date());
  gtag('config', s.id, {
    allow_google_signals: false,
    allow_ad_personalization_signals: false,
    cookie_domain: 'none',
    cookie_path: '/',
    cookie_flags: 'SameSite=Strict;Secure',
    cookie_expires: Math.min(Number(s.age), Math.max(1, Math.floor((Number(s.until) - Date.now()) / 1000))),
    cookie_update: false,
    page_location: s.origin + '/platform/marketing',
    page_referrer: '',
  });
  const script = document.createElement('script');
  script.async = true;
  script.src = 'https://www.googletagmanager.com/gtag/js?id=' + s.id;
  document.head.appendChild(script);
})();
