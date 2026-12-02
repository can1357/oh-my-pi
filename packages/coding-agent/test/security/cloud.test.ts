import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import type { CodexSecurityCloudFetch } from "../../src/security";
import {
	CodexSecurityCloudClient,
	CodexSecurityCloudHttpError,
	pullCodexSecurityCloudResults,
	SecurityStore,
} from "../../src/security";
import type { AuthStorage } from "../../src/session/auth-storage";

const ACCOUNT = { provider: "openai-codex", credentialId: 42, accountId: "workspace-a" } as const;
const REPO_URL = "https://github.com/example/repository";

const jwt = (subject = "user-a") =>
	`header.${Buffer.from(JSON.stringify({ sub: subject })).toString("base64url")}.signature`;
const json = (value: unknown, status = 200) =>
	new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });

function authStorage(accessToken = jwt()): AuthStorage {
	return {
		oauth: {
			accessById: async (_provider: string, credentialId: number) => ({
				ok: true as const,
				accessToken,
				credentialId,
				accountId: "workspace-a",
			}),
		},
	} as unknown as AuthStorage;
}

const client = (fetch: CodexSecurityCloudFetch, storage = authStorage()) =>
	new CodexSecurityCloudClient({
		authStorage: storage,
		account: ACCOUNT,
		baseUrl: "https://example.test/backend-api/aardvark",
		fetch,
	});

/** Answers each request by the first route whose key ends its path; any other request fails the test. */
function routes(table: Record<string, (url: URL) => unknown>): CodexSecurityCloudFetch {
	return async input => {
		const url = new URL(String(input));
		for (const suffix in table) if (url.pathname.endsWith(suffix)) return json(table[suffix](url));
		throw new Error(`Unexpected request: ${url}`);
	};
}

const configuration = () => ({
	id: "config-source",
	hid: "config-public",
	created_at: "2026-07-29T00:00:00.000Z",
	updated_at: "2026-07-29T00:05:00.000Z",
	current_step: "waiting_for_new_commits",
	scans_remaining: 4,
	total_scans: 5,
	scan_input: { environment_id: "env-a", repo_id: "repo-a", repo_url: REPO_URL, state: "enabled" },
});
const configurationRoutes = (stats: Record<string, unknown> = {}) => ({
	"/scan_configurations": () => ({ items: [configuration()], total_in_account: 1 }),
	"/scan_configurations/config-public/stats": () => ({
		config_id: "config-source",
		current_step: "waiting_for_new_commits",
		pending_commits: 0,
		finished_commits: 1,
		failed_commits: 0,
		...stats,
	}),
});

const tempDirs: string[] = [];
afterEach(async () => {
	for (const dir of tempDirs.splice(0)) await removeWithRetries(dir);
});

/** A security store for a fresh repository whose `origin` is `origin` (none when undefined). */
async function repositoryStore(origin: string | undefined): Promise<SecurityStore> {
	const repositoryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cloud-security-repo-"));
	const stateRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cloud-security-state-"));
	tempDirs.push(repositoryRoot, stateRoot);
	if (origin) {
		await $`git init --initial-branch=main`.cwd(repositoryRoot).quiet();
		await $`git remote add origin ${origin}`.cwd(repositoryRoot).quiet();
	}
	return SecurityStore.open(repositoryRoot, { stateRoot });
}

describe("Codex Security cloud client", () => {
	test("pins one account and refreshes the same credential once after a 401", async () => {
		const resolutions: Array<{ forceRefresh: boolean; refreshReason?: string }> = [];
		const requests: Array<{ authorization: string | null; accountId: string | null }> = [];
		const storage = {
			oauth: {
				accessById: async (
					_provider: string,
					credentialId: number,
					{ forceRefresh, refreshReason }: { forceRefresh: boolean; refreshReason?: string },
				) => {
					resolutions.push({ forceRefresh, refreshReason });
					const accessToken = forceRefresh ? "refreshed-token" : "initial-token";
					return { ok: true as const, accessToken, credentialId, accountId: "workspace-a" };
				},
			},
		} as unknown as AuthStorage;
		const page = await client(async (_input, init) => {
			const headers = new Headers(init?.headers);
			requests.push({ authorization: headers.get("Authorization"), accountId: headers.get("ChatGPT-Account-Id") });
			return requests.length === 1 ? json({}, 401) : json({ items: [configuration()], total_in_account: 1 });
		}, storage).listConfigurations();
		expect(resolutions).toEqual([
			{ forceRefresh: false, refreshReason: undefined },
			{ forceRefresh: true, refreshReason: "auth-recovery" },
		]);
		expect(requests).toEqual([
			{ authorization: "Bearer initial-token", accountId: "workspace-a" },
			{ authorization: "Bearer refreshed-token", accountId: "workspace-a" },
		]);
		expect(page.items[0]).toMatchObject({
			id: "config-public",
			sourceId: "config-source",
			repositoryId: "repo-a",
			environmentId: "env-a",
			remainingScans: 4,
		});
	});

	test("creates the documented cloud scan configuration without runtime attribution spoofing", async () => {
		let requestUrl = "";
		let requestBody: unknown;
		await client(
			async (input, init) => {
				requestUrl = String(input);
				requestBody = JSON.parse(String(init?.body));
				return json(configuration());
			},
			authStorage(jwt("user-exact")),
		).startScan({
			repositoryId: "repo-a",
			repositoryUrl: REPO_URL,
			environmentId: "env-a",
			lookbackDays: "all",
		});
		expect(requestUrl).toBe("https://example.test/backend-api/aardvark/scan_configurations");
		expect(requestBody).toEqual({
			scan_input: {
				environment_id: "env-a",
				lookback_days: null,
				notification_rules: [],
				owner_id: "user-exact",
				repo_id: "repo-a",
				repo_url: REPO_URL,
				share_targets: [],
				state: "enabled",
			},
		});
		expect(JSON.stringify(requestBody)).not.toContain("codex_sdk_ts");
	});

	test("imports cloud findings into the canonical store and SARIF", async () => {
		const store = await repositoryStore(`${REPO_URL}.git`);
		const fetch = routes({
			...configurationRoutes({ finished_commits: 3, high_findings: 1, last_scanned_commit_hash: "abc123" }),
			"/scan-findings": url => {
				expect(url.searchParams.get("status")).toBe(
					"new,triaged,in_progress,fixed,wontfix,duplicate,false_positive",
				);
				return {
					items: [{ id: "finding-source", hid: "finding-public", configured_scan_id: "config-source" }],
					next_cursor: null,
				};
			},
			"/scan-findings/finding-public": () => ({
				id: "finding-source",
				hid: "finding-public",
				configured_scan_id: "config-source",
				scan_id: "cloud-scan-a",
				job_id: "cloud-job-a",
				created_at: "2026-07-29T00:02:00.000Z",
				updated_at: "2026-07-29T00:03:00.000Z",
				criticality: "high",
				criticality_reason: "Attacker-controlled data reaches a command sink.",
				status: "new",
				version: 2,
				commit_analysis: {
					title: "Command injection",
					description: "Untrusted input reaches shell execution.",
					commit_hash: "abc123",
					validated: true,
					validation_confidence: 1,
					validation_method: "crash",
					validation_finished_at: "2026-07-29T00:03:00.000Z",
					validation_report: "The exploit reproduced in an isolated environment.",
					proposed_patch: "Use argument-array process execution.",
					relevant_lines: [
						{
							path: "src/command.ts",
							start_line_number: 7,
							end_line_number: 9,
							content: "exec(input)",
							comment: "Untrusted input is interpolated into a shell command.",
						},
					],
				},
			}),
		});
		const bundle = await pullCodexSecurityCloudResults({
			client: client(fetch),
			configurationId: "config-public",
			store,
		});
		expect(bundle.scan.producer.kind).toBe("codex-security-cloud");
		expect(bundle.scan.target.revision).toBe("abc123");
		expect(bundle.findings).toHaveLength(1);
		expect(bundle.findings[0]).toMatchObject({
			title: "Command injection",
			severity: { level: "high" },
			confidence: { level: "high" },
			validation: { status: "validated" },
			disposition: { status: "open" },
			remediation: "Use argument-array process execution.",
		});
		expect(bundle.findings[0]!.occurrences[0]!.locations[0]).toEqual({
			path: "src/command.ts",
			startLine: 7,
			endLine: 9,
		});
		expect(bundle.findings[0]!.evidence.map(item => item.kind)).toEqual(["code", "validation"]);
		expect(bundle.sarif?.runs).toBeArray();
		expect((await store.getBundle(bundle.scan.id))?.findings[0]?.provenance.sourceIds).toMatchObject({
			cloudConfigurationId: "config-public",
			cloudFindingId: "finding-public",
			cloudScanId: "cloud-scan-a",
		});
		expect(JSON.stringify(bundle)).not.toContain("workspace-a");
	});

	test("drops finding details attributed to another cloud configuration", async () => {
		const details = await client(
			routes({
				"/scan-findings": () => ({ items: [{ hid: "finding-public" }] }),
				"/scan-findings/finding-public": () => ({ hid: "finding-public", configured_scan_id: "different-config" }),
			}),
		).listFindingDetails(REPO_URL, {
			id: "config-public",
			sourceId: "config-source",
			repositoryId: "repo-a",
			repositoryUrl: REPO_URL,
			environmentId: "env-a",
		});
		expect(details).toEqual([]);
	});

	// Finding data must not be fetched before the repository identity matches: any finding request fails.
	test.each([
		["cannot be verified", undefined, "has no 'origin' remote"],
		[
			"names another repository",
			"https://github.com/example/different-repository.git",
			"does not match this project's origin remote",
		],
	])("refuses cloud imports when the repository identity %s", async (_label, origin, error) => {
		const store = await repositoryStore(origin);
		await expect(
			pullCodexSecurityCloudResults({
				client: client(routes(configurationRoutes())),
				configurationId: "config-public",
				store,
			}),
		).rejects.toThrow(error);
	});

	test("returns a sanitized error without reflecting response bodies", async () => {
		const error = await client(async () => new Response("secret backend detail", { status: 403 }))
			.listConfigurations()
			.then(
				() => undefined,
				(caught: unknown) => caught,
			);
		expect(error).toBeInstanceOf(CodexSecurityCloudHttpError);
		expect((error as Error).message).not.toContain("secret backend detail");
	});
});
