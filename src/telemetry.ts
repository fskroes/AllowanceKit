import type { LedgerEvent, OutcomeStatus } from "./ledger.ts";

export interface TelemetryPoint {
  label: string;
  taskId: string | null;
  at: string;
  verifiedSpendMicro: string;
  selfReportedValueMicro: string;
  status: OutcomeStatus | null;
  httpStatus: number | null;
}

export interface TelemetrySummary {
  paymentCount: number;
  paid2xxCount: number;
  httpStatusKnownCount: number;
  paid2xxRate: number | null;
  verifiedSpendMicro: string;
  medianCostMicro: string | null;
  medianLatencyMs: number | null;
  uptoCount: number;
  uptoDepositMicro: string;
  uptoSavingsMicro: string;
  outcomeCount: number;
  outcomesByStatus: Record<OutcomeStatus, number>;
  selfReportedValueMicro: string;
  attributedSpendMicro: string;
  attributedTaskCount: number;
  roiRatio: number | null;
  series: TelemetryPoint[];
}

function medianBigInt(values: bigint[]): bigint | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2n;
}

function medianNumber(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

export function computeTelemetry(events: LedgerEvent[]): TelemetrySummary {
  const costs: bigint[] = [];
  const latencies: number[] = [];
  let paymentCount = 0;
  let paid2xxCount = 0;
  let httpStatusKnownCount = 0;
  let verifiedSpendMicro = 0n;
  let uptoCount = 0;
  let uptoDepositMicro = 0n;
  let uptoSavingsMicro = 0n;

  let outcomeCount = 0;
  let selfReportedValueMicro = 0n;
  const outcomesByStatus: Record<OutcomeStatus, number> = {
    succeeded: 0,
    failed: 0,
    partial: 0,
    abandoned: 0,
  };

  interface TaskBucket {
    taskId: string;
    at: string;
    spendMicro: bigint;
    valueMicro: bigint;
    status: OutcomeStatus | null;
    httpStatus: number | null;
    hasOutcome: boolean;
  }

  const tasks = new Map<string, TaskBucket>();
  const ungrouped: TelemetryPoint[] = [];

  for (const e of events) {
    if (e.t === "payment") {
      paymentCount += 1;
      const amt = BigInt(e.amountMicro);
      verifiedSpendMicro += amt;
      costs.push(amt);

      if (typeof e.httpStatus === "number") {
        httpStatusKnownCount += 1;
        if (e.httpStatus >= 200 && e.httpStatus < 300) paid2xxCount += 1;
      }
      if (typeof e.latencyMs === "number" && Number.isFinite(e.latencyMs)) {
        latencies.push(e.latencyMs);
      }
      if (e.scheme === "upto" || e.depositMicro !== undefined) {
        uptoCount += 1;
        const dep = e.depositMicro !== undefined ? BigInt(e.depositMicro) : amt;
        uptoDepositMicro += dep;
        const saved =
          e.refundMicro !== undefined ? BigInt(e.refundMicro) : dep > amt ? dep - amt : 0n;
        if (saved > 0n) uptoSavingsMicro += saved;
      }

      if (e.taskId) {
        const cur = tasks.get(e.taskId);
        if (cur) {
          cur.spendMicro += amt;
          cur.at = e.at;
          if (typeof e.httpStatus === "number") cur.httpStatus = e.httpStatus;
        } else {
          tasks.set(e.taskId, {
            taskId: e.taskId,
            at: e.at,
            spendMicro: amt,
            valueMicro: 0n,
            status: null,
            httpStatus: typeof e.httpStatus === "number" ? e.httpStatus : null,
            hasOutcome: false,
          });
        }
      } else {
        ungrouped.push({
          label: e.host,
          taskId: null,
          at: e.at,
          verifiedSpendMicro: amt.toString(),
          selfReportedValueMicro: "0",
          status: null,
          httpStatus: typeof e.httpStatus === "number" ? e.httpStatus : null,
        });
      }
    } else if (e.t === "outcome") {
      outcomeCount += 1;
      if (e.status in outcomesByStatus) outcomesByStatus[e.status] += 1;
      const val = e.valueMicro !== undefined ? BigInt(e.valueMicro) : 0n;
      selfReportedValueMicro += val;
      const cur = tasks.get(e.taskId);
      if (cur) {
        cur.valueMicro += val;
        cur.status = e.status;
        cur.at = e.at;
        cur.hasOutcome = true;
      } else {
        tasks.set(e.taskId, {
          taskId: e.taskId,
          at: e.at,
          spendMicro: 0n,
          valueMicro: val,
          status: e.status,
          httpStatus: null,
          hasOutcome: true,
        });
      }
    }
  }

  let attributedSpendMicro = 0n;
  let attributedTaskCount = 0;
  const taskPoints: TelemetryPoint[] = [];
  for (const b of tasks.values()) {
    if (b.hasOutcome) {
      attributedSpendMicro += b.spendMicro;
      attributedTaskCount += 1;
    }
    taskPoints.push({
      label: b.taskId,
      taskId: b.taskId,
      at: b.at,
      verifiedSpendMicro: b.spendMicro.toString(),
      selfReportedValueMicro: b.valueMicro.toString(),
      status: b.status,
      httpStatus: b.httpStatus,
    });
  }

  const combined = [...taskPoints, ...ungrouped]
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
    .slice(-16);

  const medCost = medianBigInt(costs);
  const roiRatio =
    attributedSpendMicro > 0n && selfReportedValueMicro > 0n
      ? Number(selfReportedValueMicro) / Number(attributedSpendMicro)
      : attributedSpendMicro > 0n && outcomeCount > 0
        ? 0
        : null;

  return {
    paymentCount,
    paid2xxCount,
    httpStatusKnownCount,
    paid2xxRate: httpStatusKnownCount > 0 ? paid2xxCount / httpStatusKnownCount : null,
    verifiedSpendMicro: verifiedSpendMicro.toString(),
    medianCostMicro: medCost === null ? null : medCost.toString(),
    medianLatencyMs: medianNumber(latencies),
    uptoCount,
    uptoDepositMicro: uptoDepositMicro.toString(),
    uptoSavingsMicro: uptoSavingsMicro.toString(),
    outcomeCount,
    outcomesByStatus,
    selfReportedValueMicro: selfReportedValueMicro.toString(),
    attributedSpendMicro: attributedSpendMicro.toString(),
    attributedTaskCount,
    roiRatio,
    series: combined,
  };
}
