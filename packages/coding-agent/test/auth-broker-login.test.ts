import { afterEach, expect, it } from "bun:test";
import { BROKER_CALLBACK_PORT_ENV } from "@oh-my-pi/pi-ai/registry/engine/oauth-code";
import { remoteLoginSshArgs, runAuthBrokerCommand } from "@oh-my-pi/pi-coding-agent/cli/auth-broker-cli";
import { captureStdout } from "./helpers/t-coding-agen-41";
import { restoreEnvValue } from "./helpers/settings-test-state";

const env = "PI_ANTHROPIC_OAUTH_CALLBACK_PORT";
const original = process.env[env];
afterEach(() => restoreEnvValue(env, original));

it.each([undefined, "54600"])("pins remote Anthropic login to the SSH forward (local override: %s)", override => {
	restoreEnvValue(env, override);
	const port = override ?? "54545";
	expect(remoteLoginSshArgs("anthropic", "user@broker")).toEqual([
		"-L",
		`${port}:127.0.0.1:${port}`,
		"-o",
		"ExitOnForwardFailure=yes",
		"user@broker",
		`env ${BROKER_CALLBACK_PORT_ENV}=${port} omp auth-broker login anthropic`,
	]);
});

it("pins a fixed-port remote login to its SSH forward", () => {
	expect(remoteLoginSshArgs("openai-codex", "user@broker")).toEqual([
		"-L",
		"1455:127.0.0.1:1455",
		"-o",
		"ExitOnForwardFailure=yes",
		"user@broker",
		`env ${BROKER_CALLBACK_PORT_ENV}=1455 omp auth-broker login openai-codex`,
	]);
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
