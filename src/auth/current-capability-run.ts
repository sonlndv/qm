import type { CapabilityClaims } from "./capability-token.ts";
import { samePerson } from "../directory/person.ts";
import type { RunStore } from "../runs/run-store.ts";

export async function currentCapabilityRun(
  claims: Pick<CapabilityClaims, "runId" | "runLeaseToken" | "runAttempt" | "threadRef" | "actorId">,
  runs: RunStore | undefined,
) {
  const run = claims.runId && claims.runLeaseToken ? await runs?.get(claims.runId) : null;
  return run?.status === "running" &&
    run.leaseToken === claims.runLeaseToken &&
    run.attempts === claims.runAttempt &&
    run.sessionId === claims.threadRef &&
    samePerson(run.request.actor.id, claims.actorId) &&
    (run.leaseExpiresAt ?? 0) > Date.now()
    ? run
    : null;
}
