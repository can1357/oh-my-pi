import { afterEach, expect, it } from "bun:test";
import { BROKER_CALLBACK_PORT_ENV } from "@oh-my-pi/pi-ai/registry/engine/oauth-code";
import { remoteLoginSshArgs, runAuthBrokerCommand } from "@oh-my-pi/pi-coding-agent/cli/auth-broker-cli";
import { captureStdout } from "./helpers/t-coding-agen-41";
import { restoreEnvValue } from "./helpers/settings-test-state";

const env = "PI_ANTHROPIC_OAUTH_CALLBACK_PORT";
const original = process.env[env];
afterEach(() => restoreEnvValue(env, original));

it.each([
	["anthropic", undefined, "54545"],
	["anthropic", "54600", "54600"],
	["openai-codex", undefined, "1455"],
])("forwards the browser port for %s to the remote socket (local override: %s)", (provider, override, port) => {
	restoreEnvValue(env, override);
	const [flag, forward, failureFlag, failure, host, command] = remoteLoginSshArgs(provider, "user@broker");
	const [localPort, socketPath] = forward.split(":");
	expect([flag, failureFlag, failure, host]).toEqual(["-L", "-o", "ExitOnForwardFailure=yes", "user@broker"]);
	expect(localPort).toBe(port);
	expect(socketPath).toMatch(/^\/tmp\/omp-oauth-[0-9a-f-]+\/callback\.sock$/);
	expect(command).toContain(`${BROKER_CALLBACK_PORT_ENV}=${port} `);
	expect(command).toContain(`OMP_AUTH_BROKER_CALLBACK_SOCKET=${socketPath} omp auth-broker login ${provider}`);
});

it("passes --no-extensions on to the remote login", async () => {
	const flags = { provider: "openai-codex", via: "user@broker", dryRun: true, noExtensions: true };
	const printed = await captureStdout(() => runAuthBrokerCommand({ action: "login", flags }));
	expect(printed).toContain("omp auth-broker login openai-codex --no-extensions");
});

it("rejects a local extension file for a remote login", async () => {
	const flags = { provider: "openai-codex", via: "user@broker", dryRun: true, extensions: ["./local.ts"] };
	await expect(runAuthBrokerCommand({ action: "login", flags })).rejects.toThrow("cannot be combined with --via");
});

it("requires a concrete port for an SSH forward", () => {
	process.env[env] = "0";
	expect(() => remoteLoginSshArgs("anthropic", "user@broker")).toThrow("choose a fixed port");
});
