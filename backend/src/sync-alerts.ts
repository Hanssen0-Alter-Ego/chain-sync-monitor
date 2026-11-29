import type { Kind, Service } from "../../shared/status.js";

type SyncPolicy = { reference: string; livenessOnly?: boolean };

// Probes own comparison/initial-sync checks. Only a verified, current
// syncTipLag can feed the common debounce and incident state machine.
const policies: Partial<Record<Kind, SyncPolicy>> = {
  btc: { reference: "Bitcoin Core's locally known headers" },
  ckb: { reference: "the CKB node's best-known height" },
  blockbook: { reference: "the verified Bitcoin Core tip" },
  spv: { reference: "the verified Bitcoin Core tip", livenessOnly: true },
  ckbadger: { reference: "the verified CKB tip" },
};

export const syncPolicy = (kind: Kind) => policies[kind];

export function measuredSyncGap(service: Service) {
  const gap = service.syncTipLag;
  return syncPolicy(service.kind) && gap !== undefined && Number.isSafeInteger(gap) && gap >= 0 ? gap : undefined;
}

export function sampleSync(service: Service, lagBlocks: number, previouslyMeasuredLag: boolean) {
  const policy = syncPolicy(service.kind);
  if (!policy) return "healthy";
  const gap = measuredSyncGap(service);
  if (gap === undefined) {
    // An SPV endpoint without a comparison configured can still recover from
    // a liveness incident. Never close a measured lag incident this way.
    return policy.livenessOnly && service.state === "online" && !previouslyMeasuredLag ? "healthy" : null;
  }
  if (gap <= 1) return "healthy";
  return gap >= lagBlocks ? "reachable-but-lagging" : null;
}

// Track the service's own verified height, not the size of the moving gap.
type Progress = { height: number; since: number; samples: number; seen: number; advanced: boolean };

export class StalledSync {
  private readonly progress = new Map<string, Progress>();

  sample(service: Service, lagging: boolean, now: number, maxGap: number, seconds: number, checks: number) {
    const height = service.syncTipHeight;
    if (!lagging || height === undefined || !Number.isSafeInteger(height) || height < 0) {
      this.progress.delete(service.id);
      return null;
    }
    const previous = this.progress.get(service.id);
    if (previous?.seen === now) return null;
    const last = previous && now > previous.seen && now - previous.seen <= maxGap ? previous : undefined;
    const advanced = last !== undefined && height > last.height;
    // A rollback or bounce back to an already observed height is not progress.
    const current = !last || advanced
      ? { height, since: now, samples: 1, seen: now, advanced }
      : { ...last, seen: now, samples: last.samples + 1 };
    this.progress.set(service.id, current);
    if (now - current.since >= seconds * 1000) {
      return current.samples >= Math.max(2, checks) ? { state: "reachable-but-lagging" as const, since: current.since } : null;
    }
    return current.advanced && height === current.height ? { state: "healthy" as const, since: current.since } : null;
  }
}
