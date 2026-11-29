import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { runAgenticCommit } from "@oh-my-pi/pi-coding-agent/commit/agentic";
import * as agentModule from "@oh-my-pi/pi-coding-agent/commit/agentic/agent";
import * as modelSelection from "@oh-my-pi/pi-coding-agent/commit/model-selection";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";

const NUMSTAT = [{ path: "src/a.ts", added: 1, removed: 0 }];
let authStorage: AuthStorage | undefined;

function mockModelResolution() {
	vi.spyOn(sdkModule, "loadCliExtensionProviders").mockResolvedValue(undefined);
	vi.spyOn(modelSelection, "resolvePrimaryModel").mockResolvedValue({
		model: { name: "test-primary", provider: "test", id: "test" } as never,
		apiKey: "test-key",
	});
	vi.spyOn(modelSelection, "resolveSmolModel").mockResolvedValue({
		model: { name: "test-smol", provider: "test", id: "test" } as never,
		apiKey: "test-key",
		thinkingLevel: undefined,
	});
}

async function setupRepoMocks() {
	authStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
	await authStorage.credentials.reload();
	vi.spyOn(Settings, "init").mockResolvedValue(Settings.isolated());
	vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined);
	vi.spyOn(sdkModule, "discoverAuthStorage").mockResolvedValue(authStorage);
	vi.spyOn(sdkModule, "discoverContextFiles").mockResolvedValue([]);
	const commitCreateSpy = vi.fn(async () => "0123456789abcdef0123456789abcdef01234567");
	vi.spyOn(vcs, "requireGit").mockReturnValue({
		changedFiles: async () => ["src/a.ts"],
		commitCreate: commitCreateSpy,
		diffText: async () => "",
		numstat: async () => NUMSTAT,
	} as unknown as VcsGitRepo);
	return commitCreateSpy;
}

afterEach(() => {
	authStorage?.close();
	authStorage = undefined;
	vi.restoreAllMocks();
	delete process.env.PI_COMMIT_TEST_FALLBACK;
});

describe("runAgenticCommit fallback signalling (issue #7835)", () => {
	it.each(["forced", "agent throws", "no proposal", "valid proposal"] as const)(
		"reports %s to the caller",
		async scenario => {
			mockModelResolution();
			const create = await setupRepoMocks();
			const proposal = {
				analysis: { type: "fix", scope: "test", details: [], issueRefs: [] },
				summary: "fixed the thing",
				warnings: [],
			};
			if (scenario === "forced") process.env.PI_COMMIT_TEST_FALLBACK = "true";
			else if (scenario === "agent throws") {
				vi.spyOn(agentModule, "runCommitAgentSession").mockRejectedValue(new Error("model unreachable"));
			} else {
				vi.spyOn(agentModule, "runCommitAgentSession").mockImplementation(async input => {
					const state = (scenario === "valid proposal" ? { proposal } : {}) as never;
					await input.onComplete?.(state);
					return state;
				});
			}

			const result = await runAgenticCommit({ noChangelog: true, push: false, dryRun: false });
			expect(create).toHaveBeenCalledTimes(1);
			expect(result).toEqual({ usedFallback: scenario !== "valid proposal" });
		},
	);
});
