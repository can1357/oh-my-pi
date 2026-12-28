import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { refreshDirsFromEnv } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { SecurityStore } from "../../src/security";
import { handleSecurityCommand } from "../../src/slash-commands/helpers/security";
import type { SlashCommandRuntime } from "../../src/slash-commands/types";
import type { ToolSession } from "../../src/tools";
import { SecurityScanTool } from "../../src/tools/security-scan";

import { cfgSecurityEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const SARIF_FIXTURE = path.join(import.meta.dir, "..", "fixtures", "security", "generic-results.sarif");
let temporaryRoot = "";
let repositoryRoot = "";
let previousStateHome: string | undefined;
let settings: Settings;
let output: string[] = [];

beforeEach(async () => {
	temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-security-slash-"));
	repositoryRoot = path.join(temporaryRoot, "repo");
	await fs.mkdir(repositoryRoot);
	previousStateHome = process.env.XDG_STATE_HOME;
	process.env.XDG_STATE_HOME = path.join(temporaryRoot, "xdg-state");
	refreshDirsFromEnv();
	settings = Settings.isolated({ "security.enabled": true });
	output = [];
});

afterEach(async () => {
	settings.cancelPendingSaves();
	if (previousStateHome === undefined) delete process.env.XDG_STATE_HOME;
	else process.env.XDG_STATE_HOME = previousStateHome;
	refreshDirsFromEnv();
	await fs.rm(temporaryRoot, { recursive: true, force: true });
});

function runtime(): SlashCommandRuntime {
	return {
		session: {} as SlashCommandRuntime["session"],
		sessionManager: {} as SlashCommandRuntime["sessionManager"],
		settings,
		cwd: repositoryRoot,
		output: text => {
			output.push(text);
		},
		refreshCommands: () => undefined,
		reloadPlugins: async () => undefined,
	};
}

async function command(args: string) {
	return handleSecurityCommand({ name: "security", args, text: `/security ${args}` }, runtime());
}

/** Imports the SARIF fixture through `/security import` and returns its scan and first finding. */
async function importFixture() {
	await command(`import ${JSON.stringify(SARIF_FIXTURE)}`);
	const store = await SecurityStore.open(repositoryRoot);
	const scans = await store.listScans();
	expect(scans).toHaveLength(1);
	const scanId = scans[0]!.id;
	const bundle = await store.getBundle(scanId);
	expect(bundle?.findings).toHaveLength(2);
	return { store, scanId, finding: bundle!.findings[0]! };
}

describe("/security", () => {
	test("imports SARIF, lists it, renders it, and records dispositions explicitly", async () => {
		const { store, scanId, finding } = await importFixture();
		await command("scans");
		expect(output.at(-1)).toContain(scanId);
		await command(`show ${scanId}`);
		expect(output.at(-1)).toContain(`Security scan ${scanId}`);
		await command(`disposition ${scanId} ${finding.id} false_positive "fixture rationale"`);
		expect((await store.getFinding(scanId, finding.id))?.disposition).toMatchObject({
			status: "false_positive",
			rationale: "fixture rationale",
		});
		await command(`disposition ${scanId} ${finding.id} open`);
		const reopened = (await store.getFinding(scanId, finding.id))?.disposition;
		expect(reopened).toMatchObject({ status: "open", actor: "operator" });
		expect(reopened?.rationale).toBeUndefined();
	});

	test("enabling the tool lets status read the local operation store", async () => {
		const authStorage = createInMemoryAuthStorage();
		try {
			const tool = new SecurityScanTool({
				cwd: repositoryRoot,
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => null,
				settings,
				authStorage,
				modelRegistry: new ModelRegistry(authStorage, path.join(temporaryRoot, "models.yml")),
			});
			const request = { action: "status", operation_id: "missing-operation" } as const;
			cfgSecurityEnabled.override(settings, false);
			await expect(tool.execute("disabled", request)).rejects.toThrow(/Security is disabled/);
			cfgSecurityEnabled.override(settings, true);
			await expect(tool.execute("enabled", request)).rejects.toThrow(
				"Unknown security operation: missing-operation",
			);
		} finally {
			authStorage.close();
		}
	});

	test("validation agent result is persisted through the explicit tool mutation", async () => {
		const { store, scanId, finding } = await importFixture();
		await new SecurityScanTool({ cwd: repositoryRoot, settings } as ToolSession).execute("validation", {
			action: "validate",
			scan_id: scanId,
			finding_id: finding.id,
			validation_status: "validated",
			validation_summary: "Reproduced with the cited source flow.",
			validation_evidence: [{ label: "reproduction", explanation: "Observed the unsafe sink." }],
		});
		const updatedBundle = await store.getBundle(scanId);
		const updated = updatedBundle?.findings.find(item => item.id === finding.id);
		expect(updated?.validation).toMatchObject({
			status: "validated",
			summary: "Reproduced with the cited source flow.",
			evidenceIds: [expect.stringContaining("sece_")],
		});
		expect(updated?.evidence.at(-1)).toMatchObject({ kind: "validation", label: "reproduction" });
		const sarifRuns = updatedBundle?.sarif?.runs as Array<{
			results: Array<{ properties?: Record<string, unknown> }>;
		}>;
		const sarifResult = sarifRuns[0]?.results.find(result => result.properties?.findingId === finding.id);
		expect(sarifResult?.properties?.validation).toBe("validated");
	});

	test.skipIf(process.platform === "win32")(
		"export preserves permissions on an existing destination directory",
		async () => {
			await fs.chmod(repositoryRoot, 0o755);
			const { scanId } = await importFixture();
			await command(`export ${scanId} --output exported.sarif --format sarif`);
			expect((await fs.stat(repositoryRoot)).mode & 0o777).toBe(0o755);
			expect(JSON.parse(await Bun.file(path.join(repositoryRoot, "exported.sarif")).text())).toHaveProperty(
				"version",
			);
		},
	);

	test("validate returns a static OMP-native residual prompt", async () => {
		expect(await command("validate secscan_fixture secf_fixture")).toEqual({
			prompt: expect.stringContaining("security://scans/secscan_fixture/findings/secf_fixture"),
			typedRequest: "/security validate secscan_fixture secf_fixture",
		});
	});

	test("disabled command is refused without touching session state", async () => {
		cfgSecurityEnabled.override(settings, false);
		// A refused operation is a failed builtin: print mode exits nonzero.
		expect(await command("scans")).toEqual({ consumed: true, failed: true });
		expect(output.at(-1)).toContain("disabled");
	});
});
