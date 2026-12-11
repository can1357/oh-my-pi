/** Owns native linter requests, including work deferred past a tool result. */
export class LspSession {
	#controller = new AbortController();
	#requests = new AbortController();
	readonly #pending = new Set<Promise<unknown>>();

	/** Report lifetime, distinct from cancellation of the current request cohort. */
	get signal(): AbortSignal {
		return this.#controller.signal;
	}

	run<T>(signal: AbortSignal | undefined, request: (signal: AbortSignal) => Promise<T>): Promise<T> {
		const combined = AbortSignal.any(
			signal ? [signal, this.signal, this.#requests.signal] : [this.signal, this.#requests.signal],
		);
		if (combined.aborted) return Promise.reject(combined.reason);
		const pending = request(combined);
		this.#pending.add(pending);
		void pending.then(
			() => this.#pending.delete(pending),
			() => this.#pending.delete(pending),
		);
		return pending;
	}

	/** Cancel the current native requests without invalidating their reports. */
	async cancelRequests(): Promise<void> {
		const pending = Promise.allSettled(this.#pending);
		const requests = this.#requests;
		this.#requests = new AbortController();
		requests.abort(new Error("LSP requests cancelled"));
		await pending;
	}

	cancel(): void {
		if (this.signal.aborted) return;
		this.#controller.abort(new Error("LSP session changed"));
		this.#controller = new AbortController();
	}

	abort(): void {
		this.#controller.abort(new Error("LSP session disposed"));
	}

	async dispose(): Promise<void> {
		this.abort();
		await Promise.allSettled(this.#pending);
	}
}

/** Modes cancel owned requests before draining accepted input on EOF. */
export const lspSessionOwners = new WeakMap<object, LspSession>();
