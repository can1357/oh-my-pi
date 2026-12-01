import { afterEach, expect, it } from "bun:test";
import { discoverAuthStorage } from "@oh-my-pi/pi-coding-agent/sdk";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { getDbBusyTimeoutMs, setInteractiveHost, TempDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "./helpers/settings-test-state";

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => {
	clearOmpExtensionCliRoots();
});

it("classifies an interactive host before opening auth storage", async () => {
	const previous = setInteractiveHost(false);
	const stop = new Error("stop after auth classification");
	let observedTimeout: number | undefined;
	const parsed = parseArgs([]);
	parsed.noExtensions = true;
	// An interactive launch needs a terminal on stdin; without one it exits 2.
	const originalIsTTY = process.stdin.isTTY;
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

	try {
		await expect(
			runRootCommand(parsed, [], {
				discoverAuthStorage: async () => {
					observedTimeout = getDbBusyTimeoutMs();
					throw stop;
				},
			}),
		).rejects.toBe(stop);
	} finally {
		Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
		setInteractiveHost(previous);
	}

	expect(observedTimeout).toBe(5000);
});

it("standalone auth discovery routes by PI_CONFIG_FILES policy over main config", async () => {
	using tempDir = TempDir.createSync("@omp-standalone-policy-");
	const overlayPath = tempDir.join("policy.yml");
	await Bun.write(
		tempDir.join("config.yml"),
		"auth:\n  accountPolicies:\n    - provider: test-provider\n      unsupported: true\n",
	);
	await Bun.write(
		overlayPath,
		`auth:
  accountPolicies:
    - provider: test-provider
      account:
        email: preferred@example.test
      priority: 70
`,
	);
	const previousOverlay = process.env.PI_CONFIG_FILES;
	process.env.PI_CONFIG_FILES = overlayPath;
	resetSettingsForTest();
	try {
		const storage = await discoverAuthStorage(tempDir.path(), { cwd: tempDir.path() });
		try {
			await storage.credentials.set(
				"test-provider",
				["other", "preferred"].map(name => ({
					type: "oauth",
					access: `${name}-token`,
					refresh: `${name}-refresh`,
					expires: Date.now() + 3_600_000,
					email: `${name}@example.test`,
				})),
			);
			expect(await storage.keys.get("test-provider", "standalone-policy-session")).toBe("preferred-token");
		} finally {
			storage.close();
		}
	} finally {
		restoreEnvValue("PI_CONFIG_FILES", previousOverlay);
		resetSettingsForTest();
	}
});
