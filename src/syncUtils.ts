export interface SyncableEntry {
  id: string;
  updatedAt?: string | number;
  deleted?: boolean;
  [key: string]: unknown;
}

export interface SyncConflict<T extends SyncableEntry = SyncableEntry> {
  id: string;
  local: T;
  remote: T;
  newer: "local" | "remote" | "tie";
}

export interface MergeResult<T extends SyncableEntry = SyncableEntry> {
  merged: T[];
  conflicts: SyncConflict<T>[];
}

function toMs(v?: string | number): number {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const t = Date.parse(v);
    return Number.isNaN(t) ? 0 : t;
  }
  return 0;
}

function sameContent<T extends SyncableEntry>(a: T, b: T): boolean {
  const { updatedAt: _ua, ...restA } = a;
  const { updatedAt: _ub, ...restB } = b;
  return JSON.stringify(restA) === JSON.stringify(restB);
}

export function detectConflicts<T extends SyncableEntry>(
  local: T[],
  remote: T[]
): MergeResult<T> {
  const localMap = new Map(local.map((e) => [e.id, e]));
  const remoteMap = new Map(remote.map((e) => [e.id, e]));
  const allIds = new Set([...localMap.keys(), ...remoteMap.keys()]);

  const merged: T[] = [];
  const conflicts: SyncConflict<T>[] = [];

  for (const id of allIds) {
    const l = localMap.get(id);
    const r = remoteMap.get(id);

    if (l && !r) {
      if (!l.deleted) merged.push(l);
      continue;
    }
    if (!l && r) {
      if (!r.deleted) merged.push(r);
      continue;
    }
    if (l && r) {
      if (sameContent(l, r)) {
        const winner = toMs(r.updatedAt) > toMs(l.updatedAt) ? r : l;
        if (!winner.deleted) merged.push(winner);
      } else {
        const lMs = toMs(l.updatedAt);
        const rMs = toMs(r.updatedAt);
        const newer = lMs === rMs ? "tie" : rMs > lMs ? "remote" : "local";
        conflicts.push({ id, local: l, remote: r, newer });
      }
    }
  }

  return { merged, conflicts };
}

export function applyResolutions<T extends SyncableEntry>(
  merged: T[],
  conflicts: SyncConflict<T>[],
  choices: Record<string, "local" | "remote">
): T[] {
  const out = [...merged];
  for (const c of conflicts) {
    const pick = choices[c.id] === "remote" ? c.remote : c.local;
    if (!pick.deleted) out.push(pick);
  }
  return out;
}

export function shouldShowChangelog(currentVersion: string): boolean {
  if (!currentVersion) return false;
  return localStorage.getItem("et_last_seen_version") !== currentVersion;
}

export function markChangelogSeen(currentVersion: string): void {
  if (currentVersion) {
    localStorage.setItem("et_last_seen_version", currentVersion);
  }
}

export function compareVersions(a: string, b: string): number {
  const clean = (v: string) => v.trim().replace(/^v/i, "");
  const [coreA, preA] = clean(a).split("-", 2);
  const [coreB, preB] = clean(b).split("-", 2);

  const numsA = coreA.split(".").map((n) => parseInt(n, 10) || 0);
  const numsB = coreB.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(numsA.length, numsB.length); i++) {
    const diff = (numsA[i] || 0) - (numsB[i] || 0);
    if (diff !== 0) return diff;
  }

  if (!preA && !preB) return 0;
  if (!preA) return 1;
  if (!preB) return -1;

  const partsA = preA.split(".");
  const partsB = preB.split(".");
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
    const pa = partsA[i];
    const pb = partsB[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    const na = Number(pa);
    const nb = Number(pb);
    const isNumA = !Number.isNaN(na) && /^\d+$/.test(pa);
    const isNumB = !Number.isNaN(nb) && /^\d+$/.test(pb);
    if (isNumA && isNumB) {
      if (na !== nb) return na - nb;
    } else if (isNumA !== isNumB) {
      return isNumA ? -1 : 1;
    } else {
      const cmp = pa.localeCompare(pb);
      if (cmp !== 0) return cmp;
    }
  }
  return 0;
}
