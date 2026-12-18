/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { type DownloadActivity, onDownloadActivity } from "@oh-my-pi/pi-coding-agent/downloads/activity";
import { ModelDownloadActivity } from "@oh-my-pi/pi-coding-agent/downloads/model-downloads";
import { ModelWorkerHost } from "@oh-my-pi/pi-coding-agent/subprocess/model-worker-host";
import { TinyTitleClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import { initTheme } from "@oh-my-pi/pi-coding-agent/ui/theme/service";
import { createRoot, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { createTestTerminal } from "@oh-my-pi/pi-tui/testing/terminal";
import { CleansePanel, CleanseRun } from "../../src/ui/overlays/panels/cleanse-panel";
import { LoginDialog, LoginDialogState } from "../../src/ui/overlays/panels/login-dialog";

beforeAll(() => initTheme());
afterEach(() => vi.restoreAllMocks());

function collectRoles(node: UiNode, out: string[] = []): string[] {
	const props = node.props() as { role?: string };
	if (typeof props.role === "string") out.push(props.role);
	for (const child of node.children()) collectRoles(child, out);
	return out;
}

function mountLoginDialog(state: LoginDialogState): { roles: () => string[]; dispose: () => void } {
	let dispose = () => {};
	let nodes: () => readonly UiNode[] = () => [];
	createRoot(d => {
		dispose = d;
		nodes = resolveChildren(() => <LoginDialog state={state} />);
	});
	return {
		roles: () => collectRoles(nodes()[0]!),
		dispose,
	};
}

describe("PR 6: downloads, /cleanse, and login dialog stuck spinners", () => {
	it("ModelDownloadActivity.failAllOpen and ModelWorkerHost.terminate mark open trackers failed", async () => {
		const activities: DownloadActivity[] = [];
		const stop = onDownloadActivity(a => activities.push(a));
		try {
			const downloads = new ModelDownloadActivity(key => `model:${key}`);
			downloads.observe({ modelKey: "a", status: "initiate", name: "pkg-a@1.0.0" });
			downloads.observe({ modelKey: "b", status: "initiate", name: "pkg-b@1.0.0" });
			downloads.failAllOpen("shutdown reason\nstack trace");

			const failed = activities.filter(a => a.state === "failed");
			expect(failed).toHaveLength(2);
			expect(failed.map(a => a.label)).toEqual(["model:a", "model:b"]);
			expect(failed.every(a => a.error === "shutdown reason")).toBe(true);

			// ModelWorkerHost.terminate() closes any open tracker left behind after an aborted download.
			activities.length = 0;
			const host = new ModelWorkerHost<
				"whisper",
				{ type: "ping"; id: string },
				{ type: "pong"; id?: string; event?: { modelKey: "whisper"; status: "initiate"; name?: string } },
				{ kind: "transcribe"; modelKey: "whisper" },
				{ modelKey: "whisper"; status: "initiate"; name?: string }
			>({
				name: "stt",
				workerArg: "__omp_worker_stt",
				modelLabel: key => `STT ${key}`,
				handleMessage: () => {},
				failRequest: () => {},
			});
			host.emitProgress({ modelKey: "whisper", status: "initiate", name: "onnxruntime-node@1.22.0" });
			await host.terminate();

			expect(activities).toEqual([
				expect.objectContaining({ label: "STT whisper", state: "running" }),
				expect.objectContaining({ label: "STT whisper", state: "failed", error: "stt worker terminated" }),
			]);

			// TinyTitleClient.terminate() delegates to failAllOpen("tiny worker terminated").
			const failAllOpenSpy = vi.spyOn(ModelDownloadActivity.prototype, "failAllOpen");
			const client = new TinyTitleClient();
			await client.terminate();
			expect(failAllOpenSpy).toHaveBeenCalledWith("tiny worker terminated");
		} finally {
			stop();
		}
	});

	it("TinyTitleClient.terminate() fails open trackers and allows subsequent use", async () => {
		const activities: DownloadActivity[] = [];
		const stopActivity = onDownloadActivity(a => activities.push(a));
		const client = new TinyTitleClient();
		const events: string[] = [];
		const stopProgress = client.onProgress(event => events.push(event.status));
		try {
			client.prewarm("qwen3-0.6b");
			await client.terminate();
			expect(events).toEqual([]);

			// Subsequent prewarm with a real TinyLocalModelKey after terminate is not suppressed.
			client.prewarm("qwen3-0.6b");
			await client.terminate();
			expect(activities.some(a => a.state === "running")).toBe(false);
		} finally {
			stopProgress();
			stopActivity();
		}
	});

	it("CleanseRun.markError and finish clear phase/checkers/repair and unmount CleanseLive", () => {
		for (const endMode of ["error", "finish"] as const) {
			const run = new CleanseRun(() => 1_000);
			run.phase("Checking files...");
			run.checkerStarted({ id: "oxlint", label: "oxlint" });
			run.agentStarted("agent-1", { index: 0, groups: [{ file: "src/a.ts" }], weight: 1 });

			const term = createTestTerminal(() => ({ layer: <CleansePanel run={run} /> }), {
				columns: 80,
				rows: 24,
			});
			try {
				term.render();
				const liveScreen = term.screen().join("\n");
				expect(liveScreen).toContain("Checking files...");
				expect(liveScreen).toContain("Repairing");
				expect(liveScreen).toContain("agent-1");

				if (endMode === "error") run.markError("checker crashed");
				else run.finish("clean");

				term.render();
				const settledScreen = term.screen().join("\n");
				expect(settledScreen).not.toContain("Checking files...");
				expect(settledScreen).not.toContain("Repairing");
				expect(settledScreen).not.toContain("agent-1");
				if (endMode === "error") expect(settledScreen).toContain("checker crashed");
				else expect(settledScreen).toContain("Clean");
			} finally {
				term.dispose();
			}
		}
	});

	it("LoginDialog renders Done instead of Live when awaiting input or showing a problem message", () => {
		const state = new LoginDialogState(
			"openai-codex",
			() => {},
			() => {},
		);
		const mounted = mountLoginDialog(state);
		try {
			// 1. Active non-problem progress renders Live (omp.login.waiting).
			state.showProgress("Exchanging authorization code...");
			expect(mounted.roles()).toContain("omp.login.waiting");

			// 2. Unanswered input step stops Live spinner and switches progress row to Done.
			void state.showManualInput("Paste code:").catch(() => {});
			expect(mounted.roles()).not.toContain("omp.login.waiting");
			expect(mounted.roles()).toContain("omp.login.done");
		} finally {
			mounted.dispose();
		}

		// 3. Problem progress message renders Done (warning), never Live spinner.
		const state2 = new LoginDialogState(
			"openai-codex",
			() => {},
			() => {},
		);
		const mounted2 = mountLoginDialog(state2);
		try {
			state2.showProgress("Authentication failed: invalid token");
			expect(mounted2.roles()).not.toContain("omp.login.waiting");
			expect(mounted2.roles()).toContain("omp.login.done");
		} finally {
			mounted2.dispose();
		}
	});

	it("LoginDialog retry showManualInput clears stale answer so prompt renders and Live stays off", async () => {
		const state = new LoginDialogState(
			"openai-codex",
			() => {},
			() => {},
		);
		const mounted = mountLoginDialog(state);
		try {
			state.showProgress("Exchanging authorization code...");
			expect(mounted.roles()).toContain("omp.login.waiting");

			const first = state.showManualInput("Paste code:");
			expect(mounted.roles()).toContain("omp.login.prompt");
			expect(mounted.roles()).not.toContain("omp.login.waiting");
			state.field()?.text.set("bad-code");
			state.submit();
			expect(await first).toBe("bad-code");
			expect(mounted.roles()).not.toContain("omp.login.prompt");

			// Retry after rejected paste: stale answer must be cleared and Live stays off.
			const retry = state.showManualInput("Paste code:");
			const retryPromise = retry.catch(() => {});
			expect(mounted.roles()).toContain("omp.login.prompt");
			expect(mounted.roles()).not.toContain("omp.login.waiting");
			state.cancel();
			await retryPromise;
		} finally {
			mounted.dispose();
		}
	});

	it("LoginDialog browser callback aborting showManualInput retires prompt and resumes Live spinner", async () => {
		const state = new LoginDialogState(
			"openai-codex",
			() => {},
			() => {},
		);
		const mounted = mountLoginDialog(state);
		try {
			const abortController = new AbortController();
			const manual = state.showManualInput("Paste code:", abortController.signal);
			const manualPromise = manual.catch(() => {});
			expect(mounted.roles()).toContain("omp.login.prompt");
			expect(mounted.roles()).not.toContain("omp.login.waiting");

			abortController.abort(new Error("Browser callback completed"));
			await manualPromise;

			state.showProgress("Finishing sign-in…");
			expect(mounted.roles()).not.toContain("omp.login.prompt");
			expect(mounted.roles()).toContain("omp.login.waiting");
		} finally {
			mounted.dispose();
		}
	});
});
