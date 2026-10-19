import { Command } from "commander";
import { beforeEach, expect, it, vi } from "vitest";
import { encodePairingSetupCode } from "../../pairing/setup-code.js";
import { registerNodeCli } from "./register.js";

const PAIR_TLS_FINGERPRINT = "ab".repeat(32);
const EXPLICIT_TLS_FINGERPRINT = "cd".repeat(32);
const SAVED_TLS_FINGERPRINT = "ef".repeat(32);

type LoadNodeHostConfig = typeof import("../../node-host/config.js").loadNodeHostConfig;

const daemonMocks = vi.hoisted(() => ({
  defaultRuntime: {
    log: vi.fn(),
    error: vi.fn(),
    exit: vi.fn(),
  },
  loadNodeHostConfig: vi.fn<LoadNodeHostConfig>(async () => null),
  runNodeHost: vi.fn(),
  runNodeHostWorker: vi.fn(),
  runNodeDaemonInstall: vi.fn(),
  runNodeDaemonLifecycle: vi.fn(),
  runNodeDaemonStatus: vi.fn(),
}));

vi.mock("./daemon.js", () => daemonMocks);

vi.mock("../../node-host/config.js", () => ({
  loadNodeHostConfig: daemonMocks.loadNodeHostConfig,
}));

vi.mock("../../node-host/runner.js", () => ({
  runNodeHost: daemonMocks.runNodeHost,
}));

vi.mock("../../node-host/worker.js", () => ({
  runNodeHostWorker: daemonMocks.runNodeHostWorker,
}));

vi.mock("../../runtime.js", () => ({
  defaultRuntime: daemonMocks.defaultRuntime,
}));

async function run(args: string) {
  const program = new Command().exitOverride().configureOutput({
    writeErr: () => undefined,
    writeOut: () => undefined,
  });
  registerNodeCli(program);
  return program.parseAsync(["node", ...args.split(" ")], { from: "user" });
}

const expectHost = (expected: Record<string, unknown>) =>
  expect(daemonMocks.runNodeHost).toHaveBeenCalledWith(expect.objectContaining(expected));
const savedConfig = {
  version: 1 as const,
  nodeId: "node-existing",
  gateway: {
    host: "10.0.0.2",
    port: 19001,
    tls: true,
    tlsFingerprint: SAVED_TLS_FINGERPRINT,
    contextPath: "/saved",
  },
};
const pairingPayload = {
  url: "wss://paired.example:8443",
  bootstrapToken: "bootstrap-123",
  tlsFingerprint: `sha256:${PAIR_TLS_FINGERPRINT.toUpperCase()}`,
};

beforeEach(() => {
  vi.clearAllMocks();
  daemonMocks.loadNodeHostConfig.mockResolvedValue(null);
});

it("forwards the private worker's explicit desktop preference", async () => {
  await run("worker --desktop-sharing");
  expect(daemonMocks.runNodeHostWorker).toHaveBeenCalledWith({ desktopSharingEnabled: true });
});

it.each([
  ["status", daemonMocks.runNodeDaemonStatus, [{ json: true }]],
  ["uninstall", daemonMocks.runNodeDaemonLifecycle, ["uninstall", { json: true }]],
] as const)("forwards node %s --json", async (command, action, expected) => {
  await run(`${command} --json`);
  expect(action).toHaveBeenCalledWith(...expected);
});

it("accepts exact command allowlists before or after node install", async () => {
  for (const args of [
    "--commands fixture.read,fixture.list install",
    "install --commands fixture.read --commands fixture.list,fixture.read",
  ]) {
    await run(args);
    expect(daemonMocks.runNodeDaemonInstall).toHaveBeenLastCalledWith(
      expect.objectContaining({ commands: ["fixture.list", "fixture.read"] }),
    );
  }
});

it.each([
  "run --commands fixture.list,",
  "run --all-commands --commands fixture.read",
  "--all-commands run --commands fixture.read",
  "--commands fixture.read run --all-commands",
  "--commands fixture.read --all-commands run",
])("rejects invalid command selection: %s", async (args) => {
  await expect(run(args)).rejects.toThrow(
    args.includes("--all-commands") ? /--all-commands.*--commands/ : /non-empty command ids/,
  );
  expect(daemonMocks.runNodeHost).not.toHaveBeenCalled();
  expect(daemonMocks.runNodeDaemonInstall).not.toHaveBeenCalled();
  expect(daemonMocks.loadNodeHostConfig).not.toHaveBeenCalled();
});

it("hosts worker turns only on request: --ephemeral", async () => {
  const program = await run("run --ephemeral");
  expectHost({ forceWorkerRuns: true, ephemeral: true });
  expect(
    program.commands
      .find((command) => command.name() === "node")
      ?.commands.find((command) => command.name() === "run")
      ?.helpInformation(),
  ).not.toContain("--ephemeral");
  expect(daemonMocks.runNodeDaemonInstall).not.toHaveBeenCalled();
});

it("allows expired pairing as a saved-token fallback", async () => {
  const code = encodePairingSetupCode({
    url: "wss://paired.example/node",
    bootstrapToken: "expired-test-bootstrap",
    expiresAtMs: 1,
  });
  await run(`run --pair-if-needed ${code}`);
  expect(daemonMocks.defaultRuntime.error).not.toHaveBeenCalled();
  expectHost({
    gatewayHost: "paired.example",
    gatewayBootstrapToken: "expired-test-bootstrap",
    gatewayBootstrapExpiresAtMs: 1,
    preferGatewayBootstrapToken: false,
  });
});

it("lets explicit gateway flags override --pair values", async () => {
  await run(
    `run --pair ${encodePairingSetupCode(pairingPayload)} --host explicit.example --port 19000 --tls-fingerprint sha256:${EXPLICIT_TLS_FINGERPRINT}`,
  );
  expectHost({
    gatewayHost: "explicit.example",
    gatewayPort: 19000,
    gatewayTls: true,
    gatewayTlsFingerprint: EXPLICIT_TLS_FINGERPRINT,
    gatewayCandidates: undefined,
    gatewayBootstrapToken: "bootstrap-123",
    preferGatewayBootstrapToken: true,
  });
});

it.each([
  [
    `--pair ${encodePairingSetupCode({ ...pairingPayload, expiresAtMs: 1 })}`,
    "Pairing setup code has expired.",
  ],
  ["--port abc", expect.stringContaining("Invalid --port")],
  [
    `--no-tls --tls-fingerprint ${PAIR_TLS_FINGERPRINT}`,
    "--no-tls cannot be combined with --tls-fingerprint",
  ],
  ["--tls-fingerprint sha256:abc123", expect.stringContaining("Invalid TLS fingerprint")],
] as const)("rejects invalid connection flags %s before starting the host", async (args, error) => {
  await run(`run ${args}`);
  expect(daemonMocks.runNodeHost).not.toHaveBeenCalled();
  expect(daemonMocks.defaultRuntime.error).toHaveBeenCalledWith(error);
  expect(daemonMocks.defaultRuntime.exit).toHaveBeenCalledWith(1);
});

it.each([
  { args: "--port 19001", changed: false, plaintext: false },
  { args: "--port 19002", changed: true, plaintext: false },
  { args: "--no-tls", changed: false, plaintext: true },
])("inherits saved TLS only for its endpoint: $args", async ({ args, changed, plaintext }) => {
  daemonMocks.loadNodeHostConfig.mockResolvedValue(savedConfig);
  await run(`run ${args}`);
  expectHost({
    gatewayTls: plaintext ? false : changed ? undefined : true,
    gatewayTlsFingerprint: changed || plaintext ? undefined : SAVED_TLS_FINGERPRINT,
    gatewayContextPath: changed ? undefined : "/saved",
    ...(!changed ? { gatewayHost: "10.0.0.2", gatewayPort: 19001 } : {}),
  });
});
