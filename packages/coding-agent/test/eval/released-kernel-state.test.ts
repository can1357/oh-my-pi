import * as path from "node:path";

import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { namespaceSessionId as namespaceJsSessionId } from "@oh-my-pi/pi-coding-agent/eval/js/index";
import { disposeAllVmContexts, disposeVmContextsByOwner } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import { namespaceSessionId as namespacePythonSessionId } from "@oh-my-pi/pi-coding-agent/eval/py/index";
import {
	disposeAllKernelSessions,
	disposeKernelSessionsByOwner,
	executePython,
} from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import type {
	KernelExecuteResult,
	KernelShutdownResult,
	PythonKernel as PythonKernelInstance,
} from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import * as pythonKernel from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import { PythonKernel } from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import { formatEvalStateContext, getEvalState } from "@oh-my-pi/pi-coding-agent/eval/state";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const OWNER = "released-kernel-owner";

const OK_RESULT: KernelExecuteResult = {
	status: "ok",
	cancelled: false,
	timedOut: false,
	stdinRequested: false,
};

class FakeKernel {
	readonly pythonPath = "/managed/bin/python";
	readonly #death = Promise.withResolvers<void>();
	alive = true;
	execute = vi.fn(async () => OK_RESULT);
	shutdown = vi.fn(async (): Promise<KernelShutdownResult> => {
		this.die();
		return { confirmed: true };
	});

	constructor(readonly id: string) {}

	isAlive(): boolean {
		return this.alive;
	}

	whenDead(): Promise<void> {
		return this.#death.promise;
	}

	die(): void {
		this.alive = false;
		this.#death.resolve();
	}
}

/** One tool session whose eval session id changes in place, as `/new` and `/resume` do. */
function switchableSession(name: string) {
	const cwd = path.resolve(`/tmp/${name}`);
	let id = `${name}-a`;
	const session = {
		cwd,
		hasUI: false,
		settings: Settings.isolated(),
		getSessionFile: () => null,
		getEvalSessionId: () => id,
		getEvalKernelOwnerId: () => OWNER,
	} as unknown as ToolSession;
	return {
		cwd,
		session,
		a: `${name}-a`,
		b: `${name}-b`,
		switchTo(next: string) {
			id = next;
		},
	};
}

function fakeKernels(...kernels: FakeKernel[]): void {
	vi.spyOn(pythonKernel, "checkPythonKernelAvailability").mockResolvedValue({ ok: true });
	const start = vi.spyOn(PythonKernel, "start");
	for (const kernel of kernels) start.mockResolvedValueOnce(kernel as unknown as PythonKernelInstance);
}

function runPython(session: ToolSession, sessionId: string) {
	return executePython("receipt = 42", {
		cwd: session.cwd,
		sessionId: namespacePythonSessionId(sessionId),
		kernelMode: "session",
		kernelOwnerId: OWNER,
		toolSession: session,
		bridge: { url: "http://127.0.0.1:1", token: "test" },
	});
}

async function runJs(session: ToolSession, sessionId: string) {
	const result = await executeJs("globalThis.receipt = 42", {
		cwd: session.cwd,
		sessionId: namespaceJsSessionId(sessionId),
		kernelOwnerId: OWNER,
		session,
	});
	expect(result.exitCode).toBe(0);
}

afterEach(async () => {
	await Promise.all([disposeAllKernelSessions(), disposeAllVmContexts()]);
	vi.restoreAllMocks();
});

describe("eval state after a session switch releases a kernel", () => {
	it("reports the released Python kernel dead on return and leaves the new session's kernel alive", async () => {
		const first = new FakeKernel("released-py-a");
		const second = new FakeKernel("released-py-b");
		fakeKernels(first, second);
		const { session, a, b, switchTo } = switchableSession("released-python");
		await runPython(session, a);

		switchTo(b);
		await runPython(session, b);
		await disposeKernelSessionsByOwner(OWNER, { keepSessionId: namespacePythonSessionId(b) });
		await first.whenDead();

		expect(formatEvalStateContext(session)).toContain("- Python: alive; generation=1; kernel=released-py-b");

		switchTo(a);
		const context = formatEvalStateContext(session);
		expect(context).toContain("- Python: dead; state is unavailable; generation=1; kernel=released-py-a");
		expect(context).not.toContain("Python: alive");
	});

	it("reports the released JavaScript context dead on return and leaves the new session's context alive", async () => {
		const { session, a, b, switchTo } = switchableSession("released-js");
		await runJs(session, a);
		const released = getEvalState(session)?.runtimes[0]?.kernelId;

		switchTo(b);
		await runJs(session, b);
		await disposeVmContextsByOwner(OWNER, { keepSessionId: namespaceJsSessionId(b) });

		expect(formatEvalStateContext(session)).toContain("- JavaScript: alive; generation=1");

		switchTo(a);
		const context = formatEvalStateContext(session);
		expect(context).toContain(`- JavaScript: dead; state is unavailable; generation=1; kernel=${released}`);
		expect(context).not.toContain("JavaScript: alive");
	});

	it("keeps a replacement Python kernel alive when the old one's death arrives after a switch", async () => {
		const old = new FakeKernel("late-py-old");
		old.shutdown.mockResolvedValue({ confirmed: true });
		const replacement = new FakeKernel("late-py-new");
		fakeKernels(old, replacement);
		const { session, a, b, switchTo } = switchableSession("late-python");
		await runPython(session, a);
		old.alive = false;
		await runPython(session, a);

		switchTo(b);
		old.die();
		await old.whenDead();
		switchTo(a);

		expect(getEvalState(session)?.runtimes).toEqual([
			expect.objectContaining({ kernelId: "late-py-new", generation: 2, alive: true }),
		]);
	});
});
