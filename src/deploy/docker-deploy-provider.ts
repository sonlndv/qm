import type { PublishedApp, AppVersion } from "./deploy-store.ts";
import { LINUX_DESKTOP_ENTRYPOINT, privateDesktopHome } from "./linux-desktop.ts";
import type { DeployEndpoint, DeployProvider } from "./deploy-provider.ts";
import {
  connectDockerNetwork,
  dockerContainerNetworks,
  ensureDockerNetwork,
  spawnDockerExec,
  type DockerExec,
} from "../sandbox/docker-exec.ts";
import { errMessage } from "../util/errors.ts";
import {
  appBoot,
  appGone,
  appLogs,
  appReporter,
  recentAppChecks,
  waitAppReady,
  type AppErrorSink,
  type Exec,
} from "./shared-deploy-provider.ts";

const APP_PORT = 8080;
const APP_DATA_DIR = "/data";
const APP_READY_WINDOW_SEC = 60;
const RUN_TIMEOUT_MS = 300_000;
const LINUX_DESKTOP_IMAGE = "qm-linux-desktop:lease-v1";
const DAEMON_PROBE_TIMEOUT_MS = 10_000;

export interface DockerDeployProviderOptions {
  image?: string;
  docker?: string;
  basePort?: number;
  coreContainer?: string;
  dockerExec?: DockerExec;
  onError?: AppErrorSink;
}

export interface DockerDaemonProbeOptions {
  docker?: string;
  dockerExec?: DockerExec;
}

export async function dockerDaemonFailure(opts: DockerDaemonProbeOptions = {}): Promise<string | null> {
  const dexec = opts.dockerExec ?? spawnDockerExec(opts.docker ?? "docker");
  try {
    const r = await dexec(["version", "-f", "{{.Server.Version}}"], DAEMON_PROBE_TIMEOUT_MS);
    if (r.code === 0) return null;
    const stderr = r.stderr.trim();
    if (stderr) return stderr;
    return r.code < 0 ? `no response within ${DAEMON_PROBE_TIMEOUT_MS / 1000}s` : `exit ${r.code}`;
  } catch (e) {
    return errMessage(e);
  }
}

export function createDockerDeployProvider(opts: DockerDeployProviderOptions = {}): DeployProvider {
  const docker = opts.docker ?? "docker";
  const image = opts.image ?? "node:24";
  let nextPort = opts.basePort;
  const ports = new Map<string, number>();
  const freed: number[] = [];
  const allocPort = (n: string): number | undefined => {
    if (nextPort === undefined || opts.coreContainer) return undefined;
    const existing = ports.get(n);
    if (existing !== undefined) return existing;
    const port = freed.pop() ?? nextPort++;
    ports.set(n, port);
    return port;
  };
  const freePort = (n: string): void => {
    const p = ports.get(n);
    if (p !== undefined) {
      freed.push(p);
      ports.delete(n);
    }
  };

  const dexec = opts.dockerExec ?? spawnDockerExec(docker);

  const name = (d: PublishedApp) => `agent-deploy-${d.id.slice(0, 12)}`;
  const execIn =
    (d: PublishedApp): Exec =>
    (script, timeoutSec) =>
      dexec(["exec", name(d), "sh", "-c", script], timeoutSec * 1000);
  const checked = recentAppChecks();
  const network = (d: PublishedApp) => `${name(d)}-net`;
  const volume = (d: PublishedApp) => `${name(d)}-data`;
  const must = async (args: string[], what: string): Promise<string> => {
    const r = await dexec(args, RUN_TIMEOUT_MS);
    if (r.code !== 0) throw new Error(`${what} failed: ${r.stderr.trim()}`);
    return r.stdout.trim();
  };
  const release = async (d: PublishedApp): Promise<void> => {
    await dexec(["rm", "-f", name(d)]);
    if (opts.coreContainer) await dexec(["network", "disconnect", network(d), opts.coreContainer]);
    await dexec(["network", "rm", network(d)]);
    freePort(name(d));
  };
  const exists = async (d: PublishedApp): Promise<boolean> => (await dockerContainerNetworks(dexec, name(d))) !== null;
  const boundPort = async (d: PublishedApp): Promise<number> => {
    const port = Number(
      await must(
        ["inspect", "-f", `{{(index (index .NetworkSettings.Ports "${APP_PORT}/tcp") 0).HostPort}}`, name(d)],
        "inspect published port",
      ),
    );
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error("Docker returned no published port");
    return port;
  };

  return {
    profile: { managedScaleToZero: false, dataDir: APP_DATA_DIR },
    linuxDesktopImage: LINUX_DESKTOP_IMAGE,

    async apply(d: PublishedApp, version: AppVersion): Promise<DeployEndpoint> {
      const desktop = version.entrypoint === LINUX_DESKTOP_ENTRYPOINT;
      if (desktop && (!privateDesktopHome(d) || !version.env?.VIEWER_IDENTITY_KEY))
        throw new Error("Linux desktop requires a private personal app and a configured signed app gateway");
      const net = await ensureDockerNetwork(dexec, network(d));
      await dexec(["rm", "-f", name(d)]);
      let hostPort = allocPort(name(d));
      try {
        await must(
          [
            "create",
            "--restart",
            "unless-stopped",
            "--name",
            name(d),
            "--network",
            net,
            "--memory",
            "512m",
            "--cpus",
            "1",
            "--pids-limit",
            "256",
            "--cap-drop=CAP_NET_RAW",
            ...(opts.coreContainer ? [] : ["-p", `127.0.0.1:${hostPort ?? ""}:${APP_PORT}`]),
            "-v",
            `${volume(d)}:${APP_DATA_DIR}`,
            "-w",
            "/app",
            "-e",
            `PORT=${APP_PORT}`,
            "-e",
            `DATA_DIR=${APP_DATA_DIR}`,
            ...(desktop
              ? [
                  "--pull=never",
                  "--user=nobody:nogroup",
                  "--cap-drop=ALL",
                  "--security-opt=no-new-privileges",
                  "-e",
                  `QM_DESKTOP_OWNER=${d.createdBy}`,
                  "-e",
                  `VIEWER_IDENTITY_KEY=${version.env!.VIEWER_IDENTITY_KEY}`,
                  LINUX_DESKTOP_IMAGE,
                ]
              : [...Object.entries(version.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]), image]),
            "sh",
            "-c",
            appBoot(`cd /app; ${version.entrypoint}`, APP_PORT),
          ],
          "deploy create",
        );
        if (!desktop) await must(["cp", `${version.snapshotDir}/.`, `${name(d)}:/app`], "deploy copy");
        await must(["start", name(d)], "deploy start");
        if (opts.coreContainer) await connectDockerNetwork(dexec, net, opts.coreContainer);
        await waitAppReady(execIn(d), {
          appPort: APP_PORT,
          windowSec: APP_READY_WINDOW_SEC,
          report: appReporter(opts.onError, d, version.env),
        });
        if (!opts.coreContainer && hostPort === undefined) hostPort = await boundPort(d);
      } catch (e) {
        await release(d);
        throw e;
      }
      return {
        ...(hostPort === undefined ? { host: name(d), port: APP_PORT } : { host: "127.0.0.1", port: hostPort }),
        ...(desktop ? { image: LINUX_DESKTOP_IMAGE } : {}),
      };
    },

    async logs(d: PublishedApp, opts: { tailLines: number }): Promise<string | null> {
      if (!(await exists(d))) return null;
      return appLogs(execIn(d), opts.tailLines);
    },

    async destroy(d: PublishedApp): Promise<void> {
      await release(d);
    },

    async resolveEndpoint(d, version): Promise<DeployEndpoint | null> {
      if (!checked.has(d.id)) {
        if (!(await exists(d))) return null;
        if (opts.coreContainer) await connectDockerNetwork(dexec, network(d), opts.coreContainer);
        const report = appReporter(opts.onError, d, version.env);
        if (await appGone(execIn(d), { appPort: APP_PORT, report })) return null;
        checked.set(d.id, true);
      }
      if (!opts.coreContainer && opts.basePort === undefined && d.endpoint)
        return { ...d.endpoint, host: "127.0.0.1", port: await boundPort(d) };
      return d.endpoint;
    },
  };
}
