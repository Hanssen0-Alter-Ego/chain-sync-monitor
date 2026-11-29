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
