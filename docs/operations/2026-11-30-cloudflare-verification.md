# Cloudflare verification — 30 November 2026

Cloudflare was automatically adding its analytics beacon to Negev through an
enabled domain-wide Real User Measurements setting and wildcard measurement rule.
Negev did not include that script in its source; its strict CSP blocked it.

Negev now has a deployed “Don't Measure” exclusion for `anime.negev.red`, all paths,
and an active configuration rule named **Negev — analytics off**:

```text
(http.host eq "anime.negev.red")
Disable Real User Monitoring (RUM): enabled
```

The first sample after the measurement exclusion still contained a beacon; after
the explicit configuration rule, public checks showed none. This does not isolate
propagation time from rule interaction. Cloudflare documents that configuration
rules override Web Analytics rules, so the explicit rule preserves the intended
policy. The domain-wide setting and other sites were left enabled.
[Cloudflare rule precedence](https://developers.cloudflare.com/rules/configuration-rules/settings/#disable-real-user-monitoring-rum).

Verified results:

- PC and NAS public HTML contain no analytics marker; strict CSP remains intact.
- Discover, Airing, Library, Requests, Title and Admin each loaded a fresh document
  with zero beacon scripts and zero captured console errors.
- A separate site's existing beacon remains present: the change is scoped to Negev.
- Eight anonymous URL variants return 401/404 from both PC and NAS.
- All 36 focused proxy and URL-boundary regressions pass, with zero skips/failures.
- The exact anime hostname routes to the existing Negev listener through the
  healthy tunnel. There is no path or Host-header override. No routing was changed.
- No custom request-header transforms, URL rewrites, legacy Page Rules, snippet
  rules or Worker routes alter Negev. Cloudflare incoming URL normalization is on;
  normalization sent to origin is off. Managed visitor-IP removal is off.
- Negev intentionally ignores forwarded client-IP headers. Existing account
  budgets isolate members behind the tunnel; the shared peer cap still bounds
  abuse. Another account can sign in after five failures against one username,
  while changing forwarding headers cannot evade limits. No proxy trust, listener,
  application code, CSP or tunnel token rotation was required.
- Negev remains healthy on v0.0.343; the tunnel is running. No app redeployment
  was needed for this Cloudflare-only configuration change.

The available history, including a 2 September–30 November dashboard query and
this session's logged changes, did not establish who originally enabled analytics
or when. The original “errors on every page” claim is also not established by
today's successful tests. Those historical questions remain incomplete, while the
current beacon problem is fixed. Cloudflare's dashboard history has a shorter
window than its full retained history.
[Audit-history limits](https://developers.cloudflare.com/fundamentals/account/account-security/audit-logs/#retention).

The [current checklist](../superpowers/plans/2026-11-30-review-remediation-checklist.md)
records 90 complete, six not required, three deferred and four incomplete items,
including the separately added item 103. No historical claim is marked complete
solely because the current site passes.
