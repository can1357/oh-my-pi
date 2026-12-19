/**
 * A configured-but-unreachable auth broker stays fatal (it replaces the local credential store), but startup must
 * surface recovery guidance and a clean `process.exit(1)`, not a raw uncaught `AuthBrokerError`.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { AuthBrokerError, MissingApiKeyError } from "@oh-my-pi/pi-ai/error";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import {
	describeAuthBrokerStartupError,
	getAuthBrokerTokenFilePath,
} from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { setInteractiveHost } from "@oh-my-pi/pi-utils";

class ProcessExitSignal extends Error {
	constructor(readonly code: number) {
		super(`process.exit(${code})`);
		this.name = "ProcessExitSignal";
	}
}

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => clearOmpExtensionCliRoots());

describe("describeAuthBrokerStartupError", () => {
	it("turns a broker connection failure into recovery guidance and leaves other errors to the caller", async () => {
		const message = await describeAuthBrokerStartupError(
			new AuthBrokerError("Auth broker request failed after 2 attempt(s)"),
		);
		expect(message).toContain("Auth broker request failed after 2 attempt(s)");
		// Both recovery routes: start it, or disable it.
		expect(message).toContain("omp auth-broker serve");
		expect(message).toContain("omp config reset auth.broker.url");
		expect(message).toContain("OMP_AUTH_BROKER_URL");
		// A missing-token message passes through unchanged; unrelated errors return null so the caller rethrows.
		const err = new MissingApiKeyError(undefined, "OMP_AUTH_BROKER_URL is set but no bearer token is available.");
		expect(await describeAuthBrokerStartupError(err)).toBe(err.message);
		expect(await describeAuthBrokerStartupError(new TypeError("nope"))).toBeNull();
	});

	it.each([401, 403])("points a %d rejection at the token, not at starting the broker", async status => {
		const message = await describeAuthBrokerStartupError(
			new AuthBrokerError(`Auth broker request failed: ${status} Unauthorized`, { status }),
		);
		expect(message).not.toBeNull();
		expect(message).toContain("rejected the configured bearer token");
		expect(message).not.toContain("is unreachable");
		expect(message).not.toContain("omp auth-broker serve");
		// Every place the token is read from, plus how to obtain the current one.
		expect(message).toContain("omp auth-broker token");
		expect(message).toContain("OMP_AUTH_BROKER_TOKEN");
		expect(message).toContain("auth.broker.token");
		expect(message).toContain(getAuthBrokerTokenFilePath());
		// Disabling the broker stays a valid way out.
		expect(message).toContain("omp config reset auth.broker.url");
	});

	it("treats other HTTP failures as an unreachable broker", async () => {
		const message = await describeAuthBrokerStartupError(
			new AuthBrokerError("Auth broker request failed: 503 Service Unavailable", { status: 503 }),
		);
		expect(message).toContain("is unreachable");
		expect(message).toContain("omp auth-broker serve");
	});
});

describe("runRootCommand — unreachable auth broker at startup", () => {
	it("exits 1 with an actionable message instead of an uncaught AuthBrokerError", async () => {
		const previous = setInteractiveHost(false);
		const parsed = parseArgs([]);
		parsed.noExtensions = true;
		// An interactive launch needs a terminal on stdin; without one it exits 2.
		const originalIsTTY = process.stdin.isTTY;
		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });

		const exitCodes: number[] = [];
		let stderr = "";
		vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			exitCodes.push(code ?? 0);
			throw new ProcessExitSignal(code ?? 0);
		}) as typeof process.exit);
		vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
			stderr += String(chunk);
			return true;
		});

		let thrown: unknown;
		try {
			await runRootCommand(parsed, [], {
				discoverAuthStorage: async () => {
					throw new AuthBrokerError("Auth broker request failed after 2 attempt(s)");
				},
			});
		} catch (err) {
			thrown = err;
		} finally {
			vi.restoreAllMocks();
			Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
			setInteractiveHost(previous);
		}

		expect(thrown).toBeInstanceOf(ProcessExitSignal);
		expect(exitCodes).toEqual([1]);
		expect(stderr).toContain("Auth broker request failed after 2 attempt(s)");
		expect(stderr).toContain("omp auth-broker serve");
	}, 15_000);
});
