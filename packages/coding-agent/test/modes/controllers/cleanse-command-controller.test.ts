import { afterEach, beforeEach, expect, it, vi } from "bun:test";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import * as modelResolver from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { CleanseCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/cleanse-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import * as structured from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import { BROWSER_LIVE_VIEW_EVENT_CHANNEL } from "@oh-my-pi/pi-coding-agent/tools/browser/cloud/live-view";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { setAgentDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../../helpers/settings-test-state";

let state: SettingsTestState | undefined;
let dir: TempDir;

beforeEach(() => {
	state = beginSettingsTest();
	dir = TempDir.createSync("@omp-cleanse-controller-");
	setAgentDir(dir.path());
	setProjectDir(dir.path());
});

afterEach(() => {
	restoreSettingsTestState(state);
	dir.removeSync();
});

// Regression: a worker's cloud browser tab found no UI on its bus, so its live view link was dropped.
it("shows the user a worker's live view link, but not the worker's other frames", async () => {
	vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue();
	const { model } = createMockModel();
	vi.spyOn(modelResolver, "resolveCliModel").mockReturnValue({ model, warning: undefined, error: undefined });
	const link = { tab: "main", vendor: "Steel", session: "sess-1", url: "https://live.example/cleanse" };
	const spawn = vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async ({ session }) => {
		session.subagentEventBus?.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, { id: "worker" });
		session.subagentEventBus?.emit(BROWSER_LIVE_VIEW_EVENT_CHANNEL, link);
		throw new Error("no checker to run");
	});
	const subagentEventBus = new EventBus();
	const shown: unknown[] = [];
	for (const channel of [BROWSER_LIVE_VIEW_EVENT_CHANNEL, TASK_SUBAGENT_LIFECYCLE_CHANNEL]) {
		subagentEventBus.on(channel, data => shown.push(data));
	}
	const ctx = {
		eventBus: new EventBus(),
		subagentEventBus,
		shell: { dock: { slot: () => ({ set: () => {}, clear: () => {} }) } },
	} as unknown as InteractiveModeContext;

	await new CleanseCommandController(ctx).start("fix the types");

	expect(spawn).toHaveBeenCalledTimes(1);
	expect(shown).toEqual([link]);
});
