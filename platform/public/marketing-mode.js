// Only a local queue. Creating the defaults does not load a Google library or
// send even a denied-state ping. Each document (including the isolated frame)
// sets its defaults before it can queue a config, event or update.
(() => {
  const state = document.getElementById('marketing-state')?.dataset || document.body.dataset;
  if (location.origin !== state.origin) return;
  const denied = {
    analytics_storage: 'denied',
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
  };
  window.dataLayer = [];
  window.gtag = function () {
    window.dataLayer.push(arguments);
  };
  window.gtag('consent', 'default', { ...denied });
  if (state.regions) window.gtag('consent', 'default', { ...denied, region: state.regions.split(',') });
  window.measurementConsent = (yes) =>
    window.gtag('consent', 'update', { ...denied, analytics_storage: yes ? 'granted' : 'denied' });
})();
