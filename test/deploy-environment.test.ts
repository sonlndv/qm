import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeployStore } from "../src/deploy/deploy-store.ts";
import { createDeployService } from "../src/deploy/deploy-service.ts";
import { createAclStore } from "../src/acl/acl-store.ts";
import { createDockerDeployProvider } from "../src/deploy/docker-deploy-provider.ts";
import { LINUX_DESKTOP_ENTRYPOINT } from "../src/deploy/linux-desktop.ts";
import { scopeId } from "../src/types.ts";
import type { DeployProvider } from "../src/deploy/deploy-provider.ts";
import type { PublishedApp, AppVersion } from "../src/deploy/deploy-store.ts";
import { singleProcessDeps } from "./support/single-process.ts";
import { testDeployBackings, testDatabaseUrl } from "./support/test-database.ts";
import { createPostgresGrantStore } from "../src/acl/postgres-grant-store.ts";
import { ambientTenant } from "../src/tenants/context.ts";
import { deployRef, encodeRef } from "../src/acl/resource-ref.ts";
const tmp = () => mkdtempSync(join(tmpdir(), "deployment-env-"));

function svc(
  appEnv?: (publishedApp: PublishedApp) => Promise<Record<string, string>>,
  deployProvider?: DeployProvider,
) {
  const deployStore = createDeployStore(testDeployBackings());
  let applied: AppVersion | undefined;
  const provider: DeployProvider = {
    profile: { managedScaleToZero: false },
    apply: async (_d, version) => {
      applied = version;
      return { host: "127.0.0.1", port: 5000 };
    },
    destroy: async () => {},
  };
  const acl = createAclStore(createPostgresGrantStore(testDatabaseUrl()));
  const service = createDeployService({
    ...singleProcessDeps(),
    deployStore,
    provider: deployProvider ?? provider,
    auditLog: { record() {}, events: async () => [], tail: async () => [] },
    acl,
    deployDir: tmp(),
    ...(appEnv ? { appEnv } : {}),
  });
  return {
    service,
    deployStore,
    acl,
    get applied() {
      return applied;
    },
  };
}

test("deploy-service: appEnv sees the app record and is merged into the version handed to the provider, never persisted", async () => {
  const s = svc(async (publishedApp) => ({
    AGENT_API_URL: "https://core",
    AGENT_CREDENTIAL_TOKEN: `tok-${publishedApp.id}-${publishedApp.createdBy}`,
  }));
  const d = await s.service.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "node x",
    files: [],
  });
  assert.equal(s.applied?.env?.AGENT_CREDENTIAL_TOKEN, `tok-${d.id}-U1`, "provider sees the publisher-bound token");
  assert.equal(s.applied?.env?.AGENT_API_URL, "https://core");
  const stored = (await s.deployStore.get(d.id))!.versions[0]!;
  assert.equal(stored.env?.AGENT_CREDENTIAL_TOKEN, undefined, "the stored version record never holds the token");
});

test("deploy-service: without appEnv the provider sees no app env", async () => {
  const s = svc();
  await s.service.deploy({ ownerScopeId: scopeId("personal", "U1"), createdBy: "U1", entrypoint: "node x", files: [] });
  assert.equal(s.applied?.env?.AGENT_CREDENTIAL_TOKEN, undefined);
});

test("deploy-service: redeploy inherits the current version's env and home files unless the input replaces them", async () => {
  const s = svc(async () => ({ VIEWER_IDENTITY_KEY: "viewer" }));
  const d = await s.service.deploy({
    ownerScopeId: scopeId("personal", "U1"),
    createdBy: "U1",
    entrypoint: "node x",
    files: [],
    homeFiles: [{ path: ".npmrc", data: "token" }],
    env: { DB_URL: "postgres://one" },
  });
  const versionAt = async (n: number) => (await s.deployStore.get(d.id))!.versions[n - 1]!;

  await s.service.redeploy(d.id, { entrypoint: "node x", files: [] });
  assert.deepEqual((await versionAt(2)).env, { DB_URL: "postgres://one" }, "omitted env inherits");
  assert.equal((await versionAt(2)).homeDir, (await versionAt(1)).homeDir, "omitted homeFiles inherit");
  assert.deepEqual(s.applied?.env, { DB_URL: "postgres://one", VIEWER_IDENTITY_KEY: "viewer" }, "appEnv on top");

  await s.service.redeploy(d.id, { entrypoint: "node x", files: [], env: { DB_URL: "postgres://two" } });
  assert.deepEqual((await versionAt(3)).env, { DB_URL: "postgres://two" }, "provided env replaces");

  await s.service.redeploy(d.id, { entrypoint: "node x", files: [], env: {}, homeFiles: [] });
  assert.deepEqual((await versionAt(4)).env, {}, "an empty env clears");
  assert.equal((await versionAt(4)).homeDir, undefined, "empty homeFiles clear");
  assert.deepEqual(s.applied?.env, { VIEWER_IDENTITY_KEY: "viewer" });

  await s.service.rollbackApp(d.id, 3);
  await s.service.redeploy(d.id, { entrypoint: "node x", files: [] });
  assert.deepEqual((await versionAt(5)).env, { DB_URL: "postgres://two" }, "inherits from the rolled-back version");

  await s.service.redeploy(d.id, { entrypoint: "node x", files: [], stampEnv: { STAMP: "s" } });
  assert.deepEqual((await versionAt(6)).env, { DB_URL: "postgres://two", STAMP: "s" }, "stampEnv merges on top");
});

test("a Linux desktop can only use its original private volume and the local Docker image", async () => {
  const owner = scopeId("personal", "U1");
  const input = {
    ownerScopeId: owner,
    createdInScope: owner,
    createdBy: "U1",
    entrypoint: LINUX_DESKTOP_ENTRYPOINT,
    files: [],
  };
  const env = async () => ({ VIEWER_IDENTITY_KEY: "test" });
  const other = svc(env);
  await assert.rejects(other.service.deploy({ ...input, name: "desk" }), /local Docker/);
  assert.equal(await other.service.getApp("desk"), null);
  let create: string[] = [];
  const docker = createDockerDeployProvider({
    basePort: 9317,
    dockerExec: async (args) => {
      if (args[0] === "create") create = args;
      return { code: 0, stdout: "", stderr: "" };
    },
  });
  await assert.rejects(
    svc(undefined, docker).service.deploy({ ...input, env: { VIEWER_IDENTITY_KEY: "self" } }),
    /signing key/,
  );
  const { service, deployStore } = svc(env, docker);
  const actor = { createdBy: "U1", signOff: async () => true };
  const recipient = scopeId("personal", "U2");
  await assert.rejects(service.deploy({ ...input, createdInScope: recipient }), /private personal/);
  const desk = await service.deploy({ ...input, name: "desk", env: { VIEWER_IDENTITY_KEY: "self", UNTRUSTED: "bad" } });
  assert.ok(create.includes("--pull=never") && create.includes("qm-linux-desktop:lease-v1"));
  assert.ok(create.includes("VIEWER_IDENTITY_KEY=test") && !create.includes("UNTRUSTED=bad"));
  assert.deepEqual(desk.endpoint, { host: "127.0.0.1", port: 9317, image: "qm-linux-desktop:lease-v1" });
  assert.deepEqual(
    (await service.privateLinuxDesktops("U1")).map((d) => d.id),
    [desk.id],
  );
  assert.deepEqual(await service.privateLinuxDesktops("U2", desk.id), []);
  assert.deepEqual(await service.privateLinuxDesktops("U1", "desk"), []);
  for (const p of ["read", "write"] as const)
    await assert.rejects(service.shareApp(desk.id, recipient, p, actor), { code: "forbidden" });
  await assert.rejects(service.setAppPublic(desk.id, true, actor), { code: "forbidden" });
  await assert.rejects(service.transferAppOwner(desk.id, recipient, { callerId: "U1" }), { code: "forbidden" });
  await assert.rejects(service.redeploy(desk.id, { entrypoint: "x", files: [] }), { code: "forbidden" });
  assert.equal((await deployStore.get(desk.id))!.currentVersion, 1);
  const ordinary = await service.deploy({ ...input, entrypoint: "x" });
  await service.shareApp(ordinary.id, recipient, "write", actor);
  await assert.rejects(service.redeploy(ordinary.id, input), { code: "forbidden" });
  assert.equal((await deployStore.get(ordinary.id))!.currentVersion, 1);
});

test("first owner access replaces a legacy local desktop, never proxies its old endpoint, and preserves its volume", async () => {
  const mounts: string[] = [];
  const docker = createDockerDeployProvider({
    basePort: 9320,
    dockerExec: async (args) => {
      if (args[0] === "create") mounts.push(args[args.indexOf("-v") + 1]!);
      return { code: 0, stdout: args[0] === "ps" ? `${args[3]!.slice(5)}\tbridge` : "", stderr: "" };
    },
  });
  const { service, deployStore, acl } = svc(async () => ({ VIEWER_IDENTITY_KEY: "test" }), docker);
  const owner = scopeId("personal", "U1");
  const desk = await deployStore.create({
    ownerScopeId: owner,
    createdInScope: owner,
    createdBy: "U1",
    entrypoint: LINUX_DESKTOP_ENTRYPOINT,
    snapshotDir: "/unused",
  });
  await deployStore.setAppliedVersion(desk.id, 1);
  await deployStore.setStatus(desk.id, "running");
  await deployStore.setEndpoint(desk.id, { host: "remote.example", port: 443 });
  assert.deepEqual(await service.privateLinuxDesktops("U1"), []);
  await deployStore.setEndpoint(desk.id, { host: "127.0.0.1", port: 10000 });
  const recipient = scopeId("personal", "U2");
  await acl.grant(ambientTenant(), {
    ownerScopeId: owner,
    ref: encodeRef(deployRef(desk.id)),
    granteeScopeId: recipient,
    permission: "write",
    grantedBy: "U1",
  });
  assert.deepEqual(await service.privateLinuxDesktops("U1"), []);
  await assert.rejects(service.redeploy(desk.id, { entrypoint: LINUX_DESKTOP_ENTRYPOINT, files: [] }), {
    code: "forbidden",
  });
  await service.shareApp(desk.id, recipient, null, { createdBy: "U1" });
  const expected = {
    status: "ok",
    id: desk.id,
    endpoint: { host: "127.0.0.1", port: 9320, image: "qm-linux-desktop:lease-v1" },
  };
  assert.equal((await service.privateLinuxDesktops("U1"))[0]?.id, desk.id);
  assert.deepEqual(await service.reachApp(desk.id, "U1"), expected);
  assert.deepEqual(await service.reachApp(desk.id, "U1"), expected);
  assert.deepEqual(mounts, [`agent-deploy-${desk.id.slice(0, 12)}-data:/data`]);
  await service.archiveApp(desk.id);
  assert.deepEqual(await service.privateLinuxDesktops("U1"), []);
  const mixed = await deployStore.addVersion(desk.id, { entrypoint: "x", snapshotDir: "/unused" });
  await deployStore.setCurrentVersion(desk.id, 1);
  await assert.rejects(service.rollbackApp(desk.id, mixed.version), { code: "forbidden" });
  assert.equal((await deployStore.get(desk.id))!.currentVersion, 1);
});
