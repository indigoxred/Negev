// Inlined with an exact CSP hash: recovery must survive an older server that
// cannot serve any of this release's module URLs. No timeout on slow loads.
(() => {
  const revision = document.querySelector('meta[name="negev-client-revision"]').content;
  const prefix = '/assets/' + revision + '/';
  let failed = false;
  const onError = event => {
    const target = event.target;
    const source = target?.tagName === 'SCRIPT' ? target.src
      : target?.tagName === 'LINK' && target.rel === 'stylesheet' ? target.href : null;
    if (!source || failed) return;
    const asset = new URL(source, location.href);
    if (asset.origin !== location.origin || !asset.pathname.startsWith(prefix)) return;
    failed = true;
    const fresh = new URL(location.href);
    if (!fresh.searchParams.has('_negev_recover')) {
      fresh.searchParams.set('_negev_recover', revision);
      location.replace(fresh.href);
      return;
    }
    const showFailure = () => {
      const link = document.createElement('a');
      link.href = fresh.href;
      link.textContent = 'Try loading Negev again';
      document.getElementById('session-loading-text')?.replaceChildren(
        'Some application files could not load. ', link);
    };
    if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', showFailure, {once:true});
    else showFailure();
  };
  window.addEventListener('error', onError, true);
  window.addEventListener('load', () => {
    window.removeEventListener('error', onError, true);
    if (failed) return;
    const clean = new URL(location.href);
    if (clean.searchParams.has('_negev_recover')) {
      clean.searchParams.delete('_negev_recover');
      history.replaceState(history.state, '', clean.href);
    }
  }, {once:true});
})();
