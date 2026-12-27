import { vi } from "bun:test";
import type { KernelExecuteResult, KernelShutdownResult } from "@oh-my-pi/pi-coding-agent/eval/py/kernel";

export const OK_RESULT: KernelExecuteResult = {
	status: "ok",
	cancelled: false,
	timedOut: false,
	stdinRequested: false,
};

/** Stands in for `PythonKernel`: `die()` ends it, and `whenDead()` resolves then. */
export class FakeKernel {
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
