import assert from "node:assert/strict";
import { test } from "node:test";
import { startQm } from "../src/start.ts";
import { createMockAgent } from "./support/mock-agent.ts";
import { testConfig } from "./support/test-config.ts";

test("an HTTPS core without queue permissions starts and completes a turn", async (t) => {
  const config = testConfig({ publicWebUrl: "https://qm.test", allowUnauthenticatedCore: true, runWaitMs: 10_000 });
  const qm = await startQm(config, { agent: createMockAgent() });
  t.after(() => qm.stop());
  assert.equal(qm.built.webPush, undefined);
  const conversation = { kind: "dm" as const, threadRef: "start-qm" };
  const result = await qm.built.app.turn({ surface: "test", actor: { externalId: "U1" }, conversation, text: "hello" });
  assert.equal(result.status, "ok", result.reason);
});
