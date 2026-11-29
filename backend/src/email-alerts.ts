import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Service } from "../../shared/status.js";
import { record, type AlertOverrides, type AlertThresholds, type EmailAlertsConfig } from "./config.js";
import { measuredSyncGap, sampleSync, StalledSync, syncPolicy } from "./sync-alerts.js";

const retryDelays = [30_000, 120_000, 600_000] as const;
const retention = 7 * 24 * 60 * 60 * 1000;
type EventKind = "OPEN" | "CHANGED" | "RECOVERED";
type Fault = "offline" | "degraded" | "reachable-but-lagging";
type Sample = Fault | "healthy" | null;
type EventRow = { id: string; subject: string; text: string; attempts: number };
type ServiceState = {
  incident: string | null; confirmed: Fault | null; first_bad: number | null;
  candidate: Sample; since: number; samples: number; last_seen: number | null;
  lag: number | null; lag_at: number | null; policy_key: string | null;
};
type Delivery = { ok: true } | { ok: false; retry: boolean; reason: string };

export async function sendCloudflareEmail(
  config: EmailAlertsConfig, mail: Pick<EventRow, "subject" | "text">, request = fetch,
): Promise<Delivery> {
  try {
    const response = await request(`https://api.cloudflare.com/client/v4/accounts/${config.accountId}/email/sending/send`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${config.apiToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: config.from, to: config.to, subject: mail.subject, text: mail.text }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, retry: response.status === 429 || response.status >= 500, reason: `HTTP ${response.status}` };
    }
    const payload = record(await response.json());
    const result = record(payload?.result);
    const contains = (key: string) => {
      const values = result?.[key];
      return Array.isArray(values) && values.includes(config.to);
    };
    if (contains("permanent_bounces") || contains("suppressed_recipients")) {
      return { ok: false, retry: false, reason: "recipient bounced or is suppressed" };
    }
    return payload?.success === true && (contains("delivered") || contains("queued"))
      ? { ok: true } : { ok: false, retry: false, reason: "API did not accept the recipient" };
  } catch {
    // Never log errors containing request data, URLs, or credentials.
    return { ok: false, retry: true, reason: "request or response failed" };
  }
}

type AlertPolicy = AlertThresholds & { availability: boolean; syncLag: boolean; lagMode?: "stalled" };
type AlertClass = "availability" | "syncLag";

function faultClass(fault: string | null): AlertClass {
  return fault === "reachable-but-lagging" ? "syncLag" : "availability";
}

function observation(service: Service, policy: AlertPolicy, previouslyMeasuredLag: boolean): Sample {
  if (service.state === "offline" || service.state === "degraded") return policy.availability ? service.state : null;
  if (!service.probeAvailable || !["synced", "online", "syncing"].includes(service.state)) return null;
  if (!policy.syncLag) return "healthy";
  return sampleSync(service, policy.lagBlocks, previouslyMeasuredLag);
}

function reason(state: string, service: Service, stalled: boolean) {
  const policy = syncPolicy(service.kind);
  if (state === "reachable-but-lagging" && policy) return stalled
    ? `Sync behind ${policy.reference} with no block height progress` : `Sync persistently behind ${policy.reference}`;
  if (state === "syncing" && stalled) return "Verified block height progress resumed";
  if (state === "synced" && policy) return `Sync within one block of ${policy.reference}`;
  return service.note ?? `Probe reports ${service.state}`;
}

function mailFor(
  service: Service, kind: EventKind, incident: string, firstBad: number, observedAt: number,
  last: ServiceState | undefined, state: string, since: number, statusUrl?: string, stalled = false,
) {
  const suffix = kind === "CHANGED" ? `changed:${randomUUID()}` : kind.toLowerCase();
  const id = `${incident}:${suffix}`;
  const iso = (ts: number) => new Date(ts).toISOString();
  const lines = [
    "schema: chain-sync-monitor/1",
    `event: ${kind}`,
    `event_id: ${id}`,
    `incident_id: ${incident}`,
    `service_id: ${service.id}`,
    `service: ${service.label}`,
    `network: ${service.network ?? "none"}`,
    `kind: ${service.kind}`,
    `state: ${state}`,
    `previous_state: ${last?.confirmed ?? (kind === "OPEN" ? "none" : "unknown")}`,
    `probe_state: ${service.state}`,
    `reason: ${reason(state, service, stalled)}`,
    `state_observed_since: ${iso(since)}`,
    `first_bad_at: ${iso(firstBad)}`,
    `observed_at: ${iso(observedAt)}`,
    ...(service.syncTipLag === undefined ? [] : [`tip_lag_blocks: ${service.syncTipLag}`]),
    ...(last?.confirmed === "reachable-but-lagging" && last.lag !== null && last.lag_at !== null
      ? [`previous_tip_lag_blocks: ${last.lag}`, `previous_lag_observed_at: ${iso(last.lag_at)}`] : []),
    ...(statusUrl ? [`status_url: ${statusUrl}`] : []),
    "",
    "Probe details:",
    ...(service.note ? [service.note] : []),
    ...service.metrics.map(metric => `${metric.label}: ${metric.value}${metric.unit ? ` ${metric.unit}` : ""}`),
  ];
  return { id, subject: `[Monitor Alert] ${kind} ${service.id}`, text: lines.join("\n") };
}

function initialize(db: DatabaseSync) {
  db.exec("BEGIN IMMEDIATE");
  db.exec(`CREATE TABLE IF NOT EXISTS email_alert_outbox (
    id TEXT PRIMARY KEY, service TEXT NOT NULL, subject TEXT NOT NULL, text TEXT NOT NULL,
    created INTEGER NOT NULL, next_try INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
    finished INTEGER
  ) STRICT`);
  const legacy = db.prepare("PRAGMA table_info(email_alert_state)").all().some(col => col.name === "bad");
  if (legacy) db.exec("ALTER TABLE email_alert_state RENAME TO email_alert_state_legacy");
  db.exec(`CREATE TABLE IF NOT EXISTS email_alert_state (
    service TEXT PRIMARY KEY, incident TEXT, confirmed TEXT, first_bad INTEGER,
    candidate TEXT, since INTEGER NOT NULL, samples INTEGER NOT NULL, last_seen INTEGER, lag INTEGER, lag_at INTEGER, policy_key TEXT
  ) STRICT`);
  if (!db.prepare("PRAGMA table_info(email_alert_state)").all().some(col => col.name === "policy_key")) {
    db.exec("ALTER TABLE email_alert_state ADD COLUMN policy_key TEXT");
  }
  if (legacy) {
    // Old streaks did not distinguish fault types or verify recovery. Keep active incidents
    // and recover the last confirmed fault from their OPEN event when it is still retained.
    const insert = db.prepare(`INSERT INTO email_alert_state
      (service, incident, confirmed, first_bad, since, samples) VALUES (?, ?, ?, ?, 0, 0)`);
    for (const row of db.prepare(`SELECT s.service, s.incident, s.first_bad, o.text
      FROM email_alert_state_legacy s LEFT JOIN email_alert_outbox o ON o.id = s.incident || ':open'
      WHERE s.incident IS NOT NULL`).all()) {
      const confirmed = String(row.text ?? "").split("\n\n")[0].match(/^state: (offline|degraded)$/m)?.[1];
      insert.run(row.service, row.incident, confirmed ?? null, row.first_bad);
    }
    db.exec("DROP TABLE email_alert_state_legacy");
  }
  db.exec("COMMIT");
}

export class EmailAlerts {
  private sending?: Promise<void>;
  private initialized = false;
  private readonly stalledSync = new StalledSync();
  constructor(
    private readonly dbPath: string,
    private readonly config: EmailAlertsConfig,
    private readonly send = sendCloudflareEmail,
    private readonly maxSampleGapMs = 45_000,
    private readonly overrides: ReadonlyMap<string, AlertOverrides> = new Map(),
  ) {}

  private policy(id: string): AlertPolicy {
    const local = this.overrides.get(id);
    const enabled = local?.enabled !== false;
    return {
      availability: enabled && local?.availability !== false,
      syncLag: enabled && local?.syncLag !== false,
      failureChecks: local?.failureChecks ?? this.config.failureChecks,
      recoveryChecks: local?.recoveryChecks ?? this.config.recoveryChecks,
      lagBlocks: local?.lagBlocks ?? this.config.lagBlocks,
      lagSeconds: local?.lagSeconds ?? this.config.lagSeconds,
      lagMode: local?.lagMode === "stalled" ? "stalled" : undefined,
    };
  }

  describePolicy(id: string, kind: Service["kind"]) {
    const policy = this.policy(id);
    const syncLag = policy.syncLag && syncPolicy(kind) !== undefined;
    return {
      service_id: id, availability: policy.availability, sync_lag: syncLag,
      ...(policy.availability || syncLag ? { failure_checks: policy.failureChecks, recovery_checks: policy.recoveryChecks } : {}),
      ...(syncLag ? {
        lag_mode: policy.lagMode ?? "gap", lag_blocks: policy.lagBlocks, lag_seconds: policy.lagSeconds,
        lag_failure_checks: Math.max(2, policy.failureChecks), lag_recovery_checks: Math.max(2, policy.recoveryChecks),
      } : {}),
    };
  }

  private discardMuted(db: DatabaseSync) {
    for (const id of this.overrides.keys()) {
      const policy = this.policy(id);
      if (policy.availability && policy.syncLag) continue;
      const state = db.prepare("SELECT incident, confirmed FROM email_alert_state WHERE service = ?")
        .get(id) as Pick<ServiceState, "incident" | "confirmed"> | undefined;
      const mutedIncident = state?.incident && !policy[faultClass(state.confirmed)] ? state.incident : undefined;
      if (mutedIncident || (!policy.availability && !policy.syncLag)) {
        db.prepare("DELETE FROM email_alert_state WHERE service = ?").run(id);
      }
      const pending = db.prepare("SELECT id, text FROM email_alert_outbox WHERE service = ? AND finished IS NULL")
        .all(id) as Pick<EventRow, "id" | "text">[];
      const discardIncidents = new Set(mutedIncident ? [mutedIncident] : []);
      const incident = (row: Pick<EventRow, "id">) => row.id.split(":", 1)[0];
      const muted = (row: Pick<EventRow, "id" | "text">) => {
        const field = row.id.endsWith(":recovered") ? "previous_state" : "state";
        const meta = row.text.split("\n\n", 1)[0];
        const fault = meta.split("\n").find(line => line.startsWith(field + ": "))?.slice(field.length + 2) ?? null;
        return !policy[faultClass(fault)];
      };
      // If its opening was never sent, do not deliver later changes or recovery in isolation.
      for (const row of pending) if (row.id.endsWith(":open") && muted(row)) discardIncidents.add(incident(row));
      const remove = db.prepare("DELETE FROM email_alert_outbox WHERE id = ?");
      for (const row of pending) if (discardIncidents.has(incident(row)) || muted(row)) remove.run(row.id);
      if (state?.incident && discardIncidents.has(state.incident)) {
        db.prepare("DELETE FROM email_alert_state WHERE service = ?").run(id);
      }
    }
  }

  private withDb<T>(operation: (db: DatabaseSync) => T) {
    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 1000;");
      if (!this.initialized) {
        initialize(db);
        db.exec("BEGIN IMMEDIATE");
        this.discardMuted(db);
        db.exec("COMMIT;");
        this.initialized = true;
      }
      return operation(db);
    } finally { db.close(); }
  }

  observe(services: Service[], now = Date.now()) {
    const events = this.withDb(db => {
      const queued = [];
      db.exec("BEGIN IMMEDIATE;");
      const read = db.prepare("SELECT * FROM email_alert_state WHERE service = ?");
      const save = db.prepare(`INSERT OR REPLACE INTO email_alert_state
        (service, incident, confirmed, first_bad, candidate, since, samples, last_seen, lag, lag_at, policy_key)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const clear = db.prepare("DELETE FROM email_alert_state WHERE service = ?");
      const enqueue = db.prepare("INSERT INTO email_alert_outbox (id, service, subject, text, created, next_try) VALUES (?, ?, ?, ?, ?, ?)");
      for (const service of services) {
        const policy = this.policy(service.id);
        if (!policy.availability && !policy.syncLag) continue;
        const key = JSON.stringify(policy);
        const last = read.get(service.id) as ServiceState | undefined;
        const policyChanged = last?.policy_key == null ? this.overrides.has(service.id) : last.policy_key !== key;
        if (!policyChanged && now === last?.last_seen) continue;
        const raw = observation(service, policy, last?.lag_at != null);
        const stalled = policy.lagMode === "stalled";
        const progress = stalled ? this.stalledSync.sample(service, raw === "reachable-but-lagging",
          now, this.maxSampleGapMs, policy.lagSeconds, policy.failureChecks) : null;
        const sample = stalled && raw === "reachable-but-lagging" ? progress?.state ?? null : raw;
        const progressionRecovery = raw === "reachable-but-lagging" && sample === "healthy";
        let incident = last?.incident ?? null, confirmed = last?.confirmed ?? null;
        if (!incident && (!sample || sample === "healthy")) {
          if (last) clear.run(service.id);
          continue;
        }
        const timely = !policyChanged && last && last.last_seen !== null && now > last.last_seen && now - last.last_seen <= this.maxSampleGapMs;
        const same = timely && last.candidate === sample;
        // Preserve OPEN on consecutive failures even if HTTP failure and transport failure alternate.
        const continuingFailure = timely && !incident && (sample === "offline" || sample === "degraded")
          && (last.candidate === "offline" || last.candidate === "degraded");
        const since = sample === "reachable-but-lagging" && progress ? progress.since : same ? last.since : now;
        const samples = same || continuingFailure ? last.samples + 1 : 1;
        const firstBad = incident || continuingFailure ? last?.first_bad ?? since : since;
        const recovering = sample === "healthy";
        const verifiedSync = policy.syncLag && measuredSyncGap(service) !== undefined;
        const checks = recovering ? Math.max(verifiedSync ? 2 : 1, policy.recoveryChecks)
          : policy.failureChecks;
        const sustained = sample !== "reachable-but-lagging" || (samples >= 2 && now - since >= policy.lagSeconds * 1000);
        // StalledSync has already counted consecutive verified samples over the timeout.
        const ready = sample === "reachable-but-lagging" && stalled ? true : samples >= checks && sustained;
        if (sample && sample !== confirmed && ready) {
          // With an expired legacy OPEN, confirming offline/degraded establishes the
          // missing baseline. Neither state proves the fault changed since that OPEN.
          const baseline = incident && !confirmed && (sample === "offline" || sample === "degraded");
          if (!baseline) {
            const event = recovering ? "RECOVERED" : incident ? "CHANGED" : "OPEN";
            incident ??= randomUUID();
            const state = recovering ? (progressionRecovery ? "syncing" : verifiedSync ? "synced" : policy.syncLag ? service.state : "online") : sample;
            const mail = mailFor(service, event, incident, firstBad, now, last, state, since, this.config.statusUrl, stalled);
            enqueue.run(mail.id, service.id, mail.subject, mail.text, now, now);
            queued.push({ event, event_id: mail.id, service_id: service.id, state });
          }
          if (recovering) {
            clear.run(service.id);
            continue;
          }
          confirmed = sample;
        }
        const lagging = sample === "reachable-but-lagging";
        save.run(service.id, incident, confirmed, firstBad, sample, since, samples, now,
          lagging ? service.syncTipLag! : last?.lag ?? null, lagging ? now : last?.lag_at ?? null, key);
      }
      db.prepare("DELETE FROM email_alert_outbox WHERE finished < ?").run(now - retention);
      db.exec("COMMIT;");
      return queued;
    });
    for (const event of events) {
      console.info(JSON.stringify({ message: "Monitor incident", ...event }));
    }
  }

  /** Keep network I/O outside the probe loop, with one sender per monitor process. */
  flush(now = Date.now()) {
    return this.sending ??= this.drain(now).finally(() => { this.sending = undefined; });
  }

  private async drain(now: number) {
    for (let sent = 0; sent < 8; sent++) {
      const entry = this.withDb(db => db.prepare(`
        SELECT id, service, subject, text, attempts FROM email_alert_outbox AS candidate
        WHERE finished IS NULL AND next_try <= ?
          AND NOT EXISTS (SELECT 1 FROM email_alert_outbox AS prior
            WHERE prior.service = candidate.service AND prior.finished IS NULL AND prior.rowid < candidate.rowid)
        ORDER BY rowid LIMIT 1
      `).get(now)) as (EventRow & { service: string }) | undefined;
      if (!entry) break;
      const result = await this.send(this.config, entry);
      const delay = retryDelays[entry.attempts];
      const retry = !result.ok && result.retry && delay !== undefined;
      this.withDb(db => {
        if (retry) {
          db.prepare("UPDATE email_alert_outbox SET attempts = attempts+1, next_try = ? WHERE id = ?").run(now + delay, entry.id);
        } else db.prepare("UPDATE email_alert_outbox SET finished = ? WHERE id = ?").run(now, entry.id);
      });
      const log = { message: "Monitor alert email", event_id: entry.id, service_id: entry.service, attempt: entry.attempts + 1 };
      if (result.ok) console.info(JSON.stringify({ ...log, outcome: "accepted" }));
      else console.error(JSON.stringify({ ...log, outcome: retry ? "retrying" : "failed", reason: result.reason }));
    }
  }
}
