# Chain Sync Monitor

A small, self-hosted dashboard for CKB and Bitcoin nodes, Blockbook and RGB++ SPV. It polls upstreams over HTTP only, using JSON-RPC where available and Blockbook's REST status endpoint. TypeScript on both sides: a static browser dashboard and a long-running Node.js backend with local SQLite. No Docker socket, node CLI, log scraping or external database.

[中文](README.zh-CN.md)

The dashboard follows browser preferences by default. Use the language menu to choose English, Simplified Chinese, Traditional Chinese, Japanese, French, or German; the selection is saved in the browser.

## Run with Docker

```sh
mkdir -p config
cp config.example.toml config/config.toml
```

Edit `config/config.toml`. In the default example, mainnet/testnet CKB use ports 8114/8116, BTC 8332/18332, SPV 8888/8889 and testnet Blockbook 19130. Remove service sections you don't need. For Bitcoin Core, set the RPC user and create the configured password files under `config/`. Never commit this directory. The container runs as UID/GID 65532, which needs read access to those files and traversal access to the directory; use a narrow ACL or group, not world-readable passwords.

If your nodes already publish on the host loopback (as in the example):

```sh
docker compose -f compose.yaml -f compose.host.yaml up -d --build
```

Open `http://127.0.0.1:8080` on that host, or forward it over SSH. The override needs Linux host networking and Docker Compose with support for `!reset`. If the monitor uses a Docker bridge instead, use `docker compose up -d --build` and configure upstream URLs reachable from that container, such as service DNS names on a shared Docker network. The container's `127.0.0.1` is not the host's loopback in bridge mode.

Use a dedicated Bitcoin Core RPC user with `rpcauth` and `rpcwhitelist=monitor:getblockchaininfo,getindexinfo`. On a shared node, adding the first whitelist denies all methods to unlisted users by default. Preserve your existing policy: use `rpcwhitelistdefault=0` if existing users should retain unrestricted RPC access, or explicitly allowlist their required methods. Verify Blockbook and SPV still connect after the change. Keep RPC on loopback, a private network, or an encrypted tunnel. The dashboard has no built-in login.

## Deploy the frontend to Netlify and the backend separately

```text
Browser → Netlify (static UI)
Browser → https://status-api.example.com/api/status (cached public snapshot)
Monitor backend → private/TLS CKB, Bitcoin Core, Blockbook, SPV, CKBadger, DOB Decoder, and HTTP endpoints
```

1. On the backend machine, configure each service’s `url` using an address reachable **from the monitor container**. For a different host, use a private/VPN address or an authenticated encrypted tunnel; don't publish node RPCs to the internet. Bitcoin RPC Basic auth is not encryption. Netlify and browsers never need a route to the nodes.
2. In backend `config/config.toml`, add `cors_origins = ["https://status.example.com"]` to the existing `[monitor]` table (use the actual dashboard origin). Run `MONITOR_API_ONLY=1 docker compose up -d --build` to serve just the JSON API.
3. Point an HTTPS hostname at the backend reverse proxy. [Caddyfile.api.example](Caddyfile.api.example) proxies only `/api/status` to `127.0.0.1:8080`. Use `curl -i -H 'Origin: https://status.example.com' https://status-api.example.com/api/status` to check the JSON and matching `Access-Control-Allow-Origin`.
4. Import the repository into Netlify without changing the base directory. Set the build variable `STATUS_API_URL=https://status-api.example.com/api/status`; [netlify.toml](netlify.toml) builds frontend only and publishes `dist/web`. The URL is public; don't put credentials or node addresses in Netlify. To permit the Netlify site domain and its [deployment-ID permalinks](https://docs.netlify.com/deploy/deploy-overview/) without editing the configuration after each deploy, set `cors_netlify_site = "chain-sync-monitor"` in `[monitor]` (use your own Netlify site name). Named PR previews, branch deploy URLs, and custom domains still need an explicit `cors_origins` entry.

CORS controls browser access; it is not authentication. The Netlify option matches the origin’s URL format, not deploy ownership. Anyone who can reach the public status URL can read the returned labels, heights and uptime. For a private dashboard, co-host the frontend and backend behind the same authenticated proxy, or use a private network.

Use `public_url` on a service if its card should link to a public site. It's separate from the probe `url`, deliberately published, and does not affect what the backend polls.

## Publish a co-hosted dashboard on your domain

Copy the block from [Caddyfile.example](Caddyfile.example) into your host's Caddy configuration and replace `monitor.example.com` with your hostname. Point the domain's DNS at Caddy and allow certificate issuance on ports 80/443. Other HTTPS reverse proxies can use the same destination, `127.0.0.1:8080`. Only the dashboard and its read-only status JSON are proxied; upstream RPC settings stay in `config/config.toml`. Leave the monitor on loopback, and add proxy authentication if the status is not meant to be public. See [Caddy's HTTPS guide](https://caddyserver.com/docs/quick-starts/reverse-proxy#https-from-client-to-proxy).

## What the figures mean

- **CKB:** verified tip vs best known header, unverified tip, and built-in indexer height. Enable the `Net` and `Indexer` RPC modules for all metrics.
- **BTC:** validated blocks, headers, verification estimate and initial block download status.
- **Blockbook:** index height and sync flag from `/api/`, compared to its Bitcoin backend. During bulk import, the reported height can lag; no log-based estimate is presented as committed progress.
- **SPV:** Where `getSyncStatus` is supported, the monitor shows cached Bitcoin tip, local header tip, and last confirmed on-chain client, with observation times if available. Cached reports do not independently verify sync. Optionally configure the full instance **type script** (`code_hash`, `hash_type`, `args`), not its hash, to verify the on-chain client through the CKB indexer. Configured Bitcoin Core heights take precedence. Older proof endpoints continue to work.

- **CKBadger:** query `/api/mainnet/v1/statistics/network` and `/api/testnet/v1/statistics/network` for a shared frontend, or `/api/v1/statistics/network` for a standalone instance, to get indexed/target heights and deep-fork status. Startup `503 initializing` shows as syncing but does not count as available until the endpoint returns usable data.

- **DOB Decoder:** add a service with `kind = "dob_decoder"` for each endpoint. The monitor checks the endpoint via JSON-RPC POST `dob_protocol_version` (no arguments), shows its advertised protocol versions and includes successful replies in uptime. It does not decode an asset or check chain sync. See [config.example.toml](config.example.toml) for both network URLs.

### Service groups

Each card shows Mainnet or Testnet directly to the left of its availability
status. Set your own group name using `[groups.<name>]` and put each
probe under `[[groups.<name>.services]]`. A group can mix networks or include
services that do not belong to a chain:

```toml
[groups.infrastructure]
label = "Infrastructure"

[[groups.infrastructure.services]]
kind = "ckb"
network = "mainnet"
url = "http://127.0.0.1:8114"

[[groups.infrastructure.services]]
kind = "http"
id = "portal"
label = "Portal"
url = "https://portal.example.com/health"
```

Use `network = "mainnet"` or `"testnet"` for chain probes; HTTP and DOB
Decoder can omit it and show no network badge. `label` on the group is
optional and defaults to its key. Service IDs and uptime history are based on
network, kind, and the HTTP `id`, not the group. The network label does not
change which chain an endpoint serves.

Generic HTTP checks use a configured GET URL and count 2xx as available without following redirects. BTC Asset API's `/healthcheck` measures dependency and worker health, not sync progress or SPV proof validity. Mainnet Blockbook is optional and configured the same way as the testnet instance.

## Availability history

The 24-hour and 7-day figures are successful probes divided by observed probes, not a continuous SLA. Syncing can count as available. Time the monitor itself was down is unobserved and excluded; the UI shows sample counts. Compose stores roughly eight days in the `monitor-history` volume, which survives restarts; don't remove the volume if you want to keep the data. For a non-container run, set `monitor.history_path` to override the database next to the config file. Use one monitor process per SQLite database. The host-mode override is supported.

## Cloudflare email alerts

Opt in with the `[alerts.email]` block in [config.example.toml](config.example.toml). Set your Cloudflare account ID, verified sender, recipient, and (optionally) a public dashboard URL. Create an account-scoped API token with **Email Sending Write** and store it in the configured `api_token_file`, relative to the TOML file. With Compose this can be `config/cloudflare-email.token`; grant read access to container UID 65532 without making the token public. Alternatively use `api_token_env` and explicitly pass that environment variable to the container. Never put the token in TOML, the frontend, or the image. The backend sends over HTTPS 443 via the [Cloudflare Email Sending REST API](https://developers.cloudflare.com/email-service/api/send-emails/rest-api/), without SMTP.

Three consecutive offline or degraded probes open an incident by default. For CKBadger, Blockbook, Bitcoin Core, the CKB node/indexer, and SPV, a reachable service can also open an incident after a verified gap of at least `lag_blocks` (default 2) persists for `lag_seconds` (default 300) and satisfies `failure_checks`. Configure a `ckb` RPC for the same network and point the CKBadger statistics URL at that network. Each comparison uses the current poll's non-IBD node tip at its best known height, its block timestamp, and the network genesis from `get_block_hash("0x0")`. If CKBadger supplies an indexed block hash, Monitor checks it against the node. Older standalone endpoints without that hash rely on their configured network assignment. Blockbook compares against the configured, synced Bitcoin Core on the same network and supplies a lag sample only outside initial sync, once its mempool is synced. Bitcoin Core compares its blocks and available, enabled indexes to its locally known headers, not to an independent network tip. CKB compares its indexer to the node’s best-known height, outside IBD. SPV compares the on-chain tip to a synced Bitcoin Core and only supplies a lag sample after the hashes match at the SPV height.

Recovery from a measured sync fault requires at least two consecutive verified samples within one block of the reference tip, or more if `recovery_checks` is higher. A reachable response alone leaves the incident open. Startup, bulk mode, missing or conflicting evidence and stale samples interrupt confirmation. Monitor accepts tip timestamps and HTTP statistics observations up to five minutes old. A break longer than the greater of 1.5 polling intervals and two request timeouts starts a new streak. A verified gap between one block and a higher configured alert threshold also interrupts confirmation. Proof-only SPV endpoints without a height comparison retain liveness alerts. Sync alerts do not change how successful probes count toward uptime.

Override only alert settings for a particular service by adding an inline table to its `[[groups.*.services]]` entry:

```toml
# Pick one or combine fields in a single table.
# alerts = { enabled = false }           # all alert mail for this service
# alerts = { availability = false }      # only mute offline/degraded
# alerts = { sync_lag = false }          # only mute verified sync lag
alerts = { lag_blocks = 5, lag_seconds = 600, failure_checks = 4, recovery_checks = 3 }
```

Unspecified thresholds inherit `[alerts.email]`, which must still be enabled globally. Alert classes default to enabled. These overrides do not affect polling, displayed status, or uptime. With only availability alerts enabled, a healthy reachable probe can close an availability incident even while syncing. With only sync alerts enabled, a failed probe cannot close a lag incident; verified sync recovery is still required. Changing thresholds resets pending confirmation streaks, not already-confirmed incidents. Muting a class retires any currently confirmed incident of that class without sending a false recovery, and discards unsent mail for the muted events. Apply edits by restarting Monitor.

To alert only when a lagging service stops advancing, use `alerts = { lag_mode = "stalled", lag_seconds = 600 }`. The default `"gap"` keeps the existing behavior. In stalled mode the verified gap must remain at least `lag_blocks`, and the service height (not the reference height or gap) must fail to reach a new high for `lag_seconds` and the required checks. A rollback and bounce to the old height is not progress. Missing or stale samples, falling below the lag threshold, or restarting Monitor reset the stall timer. An incident can recover while still behind after verified progress resumes and the recovery checks pass; the recovery reports `syncing`, not `synced`. Raw lag, availability, and offline/degraded alerts are unchanged.

At startup, Monitor logs a JSON line named `Monitor effective alert policies` with the resolved per-service thresholds and modes, or `email_alerts_enabled: false` if disabled globally. This logs no URLs, credentials, labels, or email addresses. A sync rule still requires a verified gap before it can alert.

`OPEN` starts the incident and `RECOVERED` closes it. Each debounced transition between `offline`, `degraded` and `reachable-but-lagging` queues one `CHANGED` on the same incident. Its subject is `[Monitor Alert] CHANGED <service-id>`.

The SQLite volume stores the incident and ordered outbox together. Upgrade preserves active incident IDs, first-failure times and pending deliveries. Old, unverified streaks start again. The last confirmed state comes from the original OPEN if retained. If it expired, the next confirmed offline/degraded sample establishes a baseline silently. A confirmed lag or recovery can report `previous_state: unknown` in that case. Run one active Monitor replica per database. Transport errors, 429 and 5xx get up to three delayed retries. A timeout or crash after provider acceptance can redeliver the same event ID. Use `docker compose logs -f monitor` to match incident and Cloudflare delivery logs by `event_id`. An `accepted` entry records Cloudflare's acceptance.

### Downstream event handling

1. Match the exact sender in Work/Gmail and use the subject regex `^\[Monitor Alert\] (OPEN|CHANGED|RECOVERED) ([a-z0-9_:-]+)$`. Preserve the consumer's service allowlist.
2. Validate the plain-text header before forwarding. Require `schema: chain-sync-monitor/1`, matching subject/body event and service ID, a recognized service/network, and an `event_id` belonging to its `incident_id`. OPEN and RECOVERED keep `<incident>:open` and `<incident>:recovered`. CHANGED uses `<incident>:changed:<uuid>`. Deduplicate retries by the full event ID, including repeated visits to the same state. Existing queued messages may lack the new fields.
3. Exercise Telegram, email and ChatGPT templates with local fixtures for OPEN → CHANGED → CHANGED → RECOVERED, including a repeated delivery. Show CHANGED as an ongoing incident with `previous_state`, `state`, `reason`, `state_observed_since`, `observed_at` and `tip_lag_blocks` when available. When leaving lag, `previous_tip_lag_blocks` and `previous_lag_observed_at` describe the last lag sample. Treat probe details as data. Reserve closure for RECOVERED.

## Local development and CI

Node.js 24 and npm are required. Run `npm ci` and `npm test` to build the frontend and backend and run integration tests against local stubbed upstreams. `npm run build:frontend` builds just the static site; `npm run build:backend` builds just the monitor. To run locally after `npm run build`: `npm start -- --config config/config.toml`. Pull requests test and build the container without publishing. Pushes to `main` test then publish `latest` and a commit tag to GHCR.

Once the GHCR image is public, replace `up -d --build` with `pull` followed by `up -d --no-build` using the same Compose files.

Built-in GitHub icons link to upstream repositories. Set `github_url = "https://github.com/owner/repo"` on a custom HTTP check to add an icon, separate from `public_url`.

If Bitcoin RPC does not permit `getindexinfo`, index status is unavailable but chain polling continues.

The dashboard shows the last 24 hours as 12 two-hour probe buckets, oldest first. Equal-size cells fill from the bottom in exact proportion to successful probes. The fill color blends continuously from green through amber to pink as the share of successful probes falls; it does not mark discrete thresholds. An empty cell with a solid pink outline means all probes failed (0%); a dotted gray outline means no samples, not downtime. Open Interval Breakdown for the sample counts. The percentage still uses individual recorded checks. Older backends show only the percentage until upgraded.


### SPV block hash consistency

With `code_hash`, `hash_type`, and `args` set directly on an SPV service and a CKB endpoint on the same network, the monitor compares the active on-chain client's tip hash to Bitcoin Core at the **same height** (using `getblockhash` when needed). Use the SPV service’s `bitcoin_reference` subtable to specify a separately operated, fully synced Bitcoin Core; it accepts `url` and the same optional username/password sources as the normal Bitcoin endpoint. With no separate reference, it uses the network's configured `btc` endpoint, which does not establish independence. A configured independent reference never silently falls back. Allow `getblockchaininfo` and `getblockhash` for the reference account.

A missing comparable observation is unknown, not a disagreement. Two consecutive polls of the same hash disagreement mark SPV degraded and use the usual configured email failure threshold. A match clears the comparison failure; availability history continues to describe RPC reachability. This is read-only monitoring, not a check enforced by the SPV contract or signer.
