import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveLocalUrlToPath } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { getSettingsForTab } from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import { createSettingsHost } from "@oh-my-pi/pi-coding-agent/config/settings-ui";
import { autosaveApprovedPlan, resolvePlanAutosaveDir } from "@oh-my-pi/pi-coding-agent/plan-mode/plan-autosave";
import type { PlanModeState } from "@oh-my-pi/pi-coding-agent/plan-mode/state";
import type { PlanYolo } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { PrewalkCoordinator, type PrewalkCoordinatorHost } from "@oh-my-pi/pi-coding-agent/session/prewalk";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";

import { cfgPlanAutosave, cfgPlanEnabled } from "@oh-my-pi/pi-coding-agent/plan-mode/settings";

let tempDir: TempDir | undefined;

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	tempDir?.removeSync();
	tempDir = undefined;
	resetSettingsForTest();
});

function makeCwd(): string {
	tempDir = TempDir.createSync("pi-plan-autosave-");
	return tempDir.path();
}

describe("plan autosave settings UI", () => {
	it("gates the autosave directory on plan.autosave", () => {
		const defs = getSettingsForTab(createSettingsHost().entries, "tasks");
		const autosave = defs.find(def => def.path === "plan.autosave");
		const autosaveDir = defs.find(def => def.path === "plan.autosaveDir");
		if (!autosave?.condition || !autosaveDir?.condition) {
			throw new Error("plan autosave settings should be gated on plan mode");
		}
		// Fresh defaults: plan mode on, autosave off.
		expect(autosave.condition()).toBe(true);
		expect(autosaveDir.condition()).toBe(false);

		cfgPlanAutosave.set(Settings.instance, true);
		expect(autosaveDir.condition()).toBe(true);

		cfgPlanEnabled.set(Settings.instance, false);
		expect(autosave.condition()).toBe(false);
		expect(autosaveDir.condition()).toBe(false);
	});
});

describe("resolvePlanAutosaveDir", () => {
	it("resolves absolute, tilde, and cwd-relative custom dirs", () => {
		const cwd = makeCwd();
		const absolute = path.join(cwd, "custom");
		for (const [configured, expected] of [
			[absolute, absolute],
			["~/my-plans", path.join(os.homedir(), "my-plans")],
			["docs/plans", path.join(cwd, "docs", "plans")],
			["   ", path.join(cwd, ".omp", "plans")],
		] as const) {
			expect(resolvePlanAutosaveDir(Settings.isolated({ "plan.autosaveDir": configured }), cwd)).toBe(expected);
		}
	});
});

describe("autosaveApprovedPlan", () => {
	function saver(cwd: string, enabled = true) {
		const settings = Settings.isolated({ "plan.autosave": enabled });
		return (planContent: string) => autosaveApprovedPlan({ settings, cwd, title: "Auth storage", planContent });
	}

	it.each([false, true])("does not create a file when disabled or empty (enabled: %s)", async enabled => {
		const cwd = makeCwd();
		expect(await saver(cwd, enabled)(enabled ? "  \n" : "# Plan\n")).toBeNull();
		expect(await Bun.file(path.join(cwd, ".omp", "plans", "AUTH_STORAGE_PLAN.md")).exists()).toBe(false);
	});

	it.each([false, true])("uses unique filenames without overwriting (concurrent: %s)", async concurrent => {
		const cwd = makeCwd();
		const save = saver(cwd);
		const first = save("# v1\n");
		if (!concurrent) await first;
		const files = await Promise.all([first, save("# v2\n")]);
		const base = path.join(cwd, ".omp", "plans", "AUTH_STORAGE_PLAN");
		expect(new Set(files)).toEqual(new Set([`${base}.md`, `${base}-1.md`]));
		expect(await Promise.all(files.map(file => Bun.file(file!).text()))).toEqual(["# v1\n", "# v2\n"]);
	});
});

describe("plan-yolo approval autosave", () => {
	const target = getBundledModel("anthropic", "claude-sonnet-4-5");

	function setupPlanYolo(cwd: string, artifactsDir: string, settings: Settings) {
		const notices: Array<{ level: "info" | "warning" | "error"; message: string; source?: string }> = [];
		const modelTemporaryCalls: unknown[][] = [];
		let capturedHandler: ((title: string) => Promise<unknown>) | undefined;
		let planModeState: PlanModeState | undefined;
		const localOptions = { getArtifactsDir: () => artifactsDir, getSessionId: () => "test-session" };
		// Members the plan-yolo path does not exercise fall back to no-ops.
		const members: Partial<PrewalkCoordinatorHost> = {
			agent: { steer: () => {} } as unknown as PrewalkCoordinatorHost["agent"],
			sessionManager: { getCwd: () => cwd } as unknown as SessionManager,
			settings,
			emitNotice: (level, message, source) => {
				notices.push({ level, message, source });
			},
			setModelTemporary: async (...args: unknown[]) => {
				modelTemporaryCalls.push(args);
				return true;
			},
			setActiveToolsByName: async () => {},
			getAllToolNames: () => [],
			getActiveToolNames: () => [],
			getEnabledToolNames: () => [],
			getMountedToolCommandNames: () => [],
			getPlanModeState: () => planModeState,
			setPlanModeState: state => {
				planModeState = state;
			},
			holdStallReminderDelivery: () => ({ [Symbol.dispose]() {} }),
			getPlanReferencePath: () => "",
			setPlanProposalHandler: handler => {
				capturedHandler = handler ?? undefined;
			},
			waitForSessionMessagePersistence: async () => {},
			proposeHeadRefresh: async () => {},
			localProtocolOptions: () => localOptions,
		};
		const host = new Proxy(members, {
			get: (target, key) => (key in target ? target[key as keyof PrewalkCoordinatorHost] : () => undefined),
		}) as PrewalkCoordinatorHost;
		return { host, notices, modelTemporaryCalls, localOptions, getHandler: () => capturedHandler };
	}

	it.each([false, true])("implements the approved plan even if autosave is blocked: %s", async blocked => {
		const cwd = makeCwd();
		const blocker = path.join(cwd, "blocker");
		if (blocked) await Bun.write(blocker, "not a directory");
		const settings = Settings.isolated({
			"plan.autosave": true,
			...(blocked ? { "plan.autosaveDir": path.join(blocker, "sub") } : {}),
		});
		const t = setupPlanYolo(cwd, path.join(cwd, "artifacts"), settings);
		const coordinator = new PrewalkCoordinator(t.host, { planYolo: { target } });
		await coordinator.armPlanYoloIfNeeded();
		const plan = "# Plan\n\nYolo.\n";
		await Bun.write(resolveLocalUrlToPath("local://auth-plan.md", t.localOptions), plan);
		const handler = t.getHandler();
		if (!handler) throw new Error("expected a plan proposal handler");
		expect(await handler("auth")).toMatchObject({
			details: { planFilePath: "local://auth-plan.md", title: "auth", planExists: true },
			content: [{ type: "text", text: `Plan approved. Implementing now with ${target.id}.` }],
		});
		expect(t.modelTemporaryCalls).toHaveLength(1);
		expect(t.notices).toContainEqual({
			level: blocked ? "warning" : "info",
			message: expect.stringContaining(blocked ? "Plan autosave failed" : "Plan autosaved to"),
			source: "plan-yolo",
		});
		if (!blocked) expect(await Bun.file(path.join(cwd, ".omp", "plans", "AUTH_PLAN.md")).text()).toBe(plan);
	});

	it("leaves an extension-shadowed write out of the plan-yolo tool set (#14030)", async () => {
		const cwd = makeCwd();
		const t = setupPlanYolo(cwd, path.join(cwd, "artifacts"), Settings.isolated({}));
		const applied: string[][] = [];
		t.host.getEnabledToolNames = () => ["read", "write"];
		t.host.setActiveToolsByName = async names => {
			applied.push(names);
		};
		const coordinator = new PrewalkCoordinator(t.host, { planYolo: { target } satisfies PlanYolo });

		await coordinator.armPlanYoloIfNeeded();

		expect(applied).toEqual([["read"]]);
	});
});
