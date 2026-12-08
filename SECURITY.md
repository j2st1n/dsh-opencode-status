# Security notes

## Credentials

- Each provider's API key is stored only in the host credentials store — `OPENCODE_GO_API_KEY` and `COMMANDCODE_GOAT_API_KEY` by default (or the key ref configured for that provider); API responses never return the full key, only a `••••` + last-4 hint. The two keys are independent: saving or clearing one never rewrites or clears the other.
- Keys are only attached as `Authorization: Bearer <key>` on the outbound requests listed below. The plugin never logs them, and upstream response bodies are never returned to the browser or written to logs.

## Outbound targets

The plugin talks to two upstream services, both over HTTPS at their defaults and both used **read-only `GET`**:

| Provider | Origin | Requests |
| --- | --- | --- |
| OpenCode GO | `https://opencode.ai/zen/go` (default; overridable per provider) | `GET /v1/usage` |
| Command Code | `https://api.commandcode.ai` (default; overridable per provider) | `GET /alpha/billing/credits`, `GET /alpha/billing/subscriptions`, `GET /alpha/usage/summary` |

- The `alpha` prefix marks interfaces used internally by the official Command Code CLI, not a published stable API. Field names and shapes may change without notice; the plugin treats every field as optional and degrades per window (the window is shown as "data unavailable" with a stable warning code) rather than throwing or fabricating numbers. An unrecognised `planId` yields `PLAN_UNKNOWN` and falls back to live-measured caps.
- The three Command Code requests carry the same Bearer credential and are issued in parallel; if one fails, the others still populate their windows. A failed response body is never surfaced — errors expose only `code` / `message` / `status` / `endpoint`.
- The Command Code base URL accepts the host root; a mistyped `/provider/v1` or `/alpha` suffix is stripped before requests are built, so credentials are never sent to a different path than the ones above.
- Upstream requests use a 10-second `AbortController` timeout, and successful usage responses are cached for 30 seconds to reduce gateway load. The cache is keyed by `provider | baseUrl | keyRef`, so the two providers' responses never mix.

## Host routes

- Host routes are local to the DSH web server (`Cache-Control: no-store`) and return allowlisted usage fields only.
- Host routes are guarded against untrusted origins. All routes are registered with `kind: 'exact'`, which bypasses the host's `/api` prefix admission, so the plugin applies an equivalent fence itself: the Host header must be loopback, the listener bind address, or listed in `connection.trustedHosts`; `Sec-Fetch-Site: cross-site` is rejected; a supplied Origin must match the same authority. Forged Host (DNS rebinding), cross-site and mismatched-origin requests get 403 instead of data. Write requests additionally require `application/json` (415 otherwise) and are fenced before the body is parsed.
  - The fence tolerates a missing `connection` service: a real host returns `null` from `ctx.get('connection')`, in which case the plugin falls back to its equivalent local implementation and still rejects untrusted origins with 403 (regression covered by tests).
  - Boundary: the fence blocks **browser origins** and DNS rebinding only. It does **not** authenticate same-host processes that can reach the loopback port.
- The provider selector (`?provider=` on reads, `provider` in a write body) is an allowlist of `opencode` / `commandcode`; any other value returns `400 INVALID` before credentials or configuration are touched. It only chooses a data source — it can never point the plugin at an arbitrary origin, because the base URL always comes from configuration.
