/**
 * Session-scoped circuit breaker for image URL backends: a destination that
 * keeps failing is dropped instead of being sent every image again on each
 * request.
 */
import type { BlobBackend } from "./broker";
import type { BlobPublication } from "./publication";
import type { LazyBlobFetcher } from "./store";

/** Consecutive failed attempts after which a backend is dropped for the session. */
export const MAX_BACKEND_FAILURES = 3;

/**
 * Failure streak of one destination, shared by every {@link GuardedBlobBackend}
 * built for it. Attempts in flight together extend the streak once, so one
 * request with many images counts as one failure.
 */
export class BackendBreaker {
	#failures = 0;
	#onOpen: () => void;

	/** `onOpen` runs once, when the backend is dropped. */
	constructor(onOpen: () => void) {
		this.#onOpen = onOpen;
	}

	/** Whether the backend is dropped; never closes again. */
	get open(): boolean {
		return this.#failures >= MAX_BACKEND_FAILURES;
	}

	/** Start an attempt; pass the result to {@link failed}. */
	begin(): number {
		return this.#failures;
	}

	/** Record a failure, unless one that overlapped this attempt already counted. */
	failed(begun: number): void {
		if (this.open || begun !== this.#failures) return;
		this.#failures++;
		if (this.open) this.#onOpen();
	}

	/** Reset the streak after the backend published something new. */
	succeeded(): void {
		if (!this.open) this.#failures = 0;
	}
}

/** {@link BlobBackend} that stops calling `backend` once its breaker opens. */
export class GuardedBlobBackend implements BlobBackend {
	readonly supportsLazy: boolean;
	#backend: BlobBackend;
	#breaker: BackendBreaker;

	constructor(backend: BlobBackend, breaker: BackendBreaker) {
		this.supportsLazy = backend.supportsLazy;
		this.#backend = backend;
		this.#breaker = breaker;
	}

	ensureBlob(
		key: string,
		mimeType: string,
		getBytes: () => Uint8Array,
		getBase64?: () => string,
	): Promise<BlobPublication | null> {
		// Bytes are read only for a blob the backend does not have yet. A cached
		// publication says nothing about its health and must not reset the streak.
		let sent = false;
		return this.#attempt(
			() =>
				this.#backend.ensureBlob(
					key,
					mimeType,
					() => {
						sent = true;
						return getBytes();
					},
					getBase64 &&
						(() => {
							sent = true;
							return getBase64();
						}),
				),
			() => sent,
		);
	}

	ensureLazy(key: string, mimeType: string, fetcher: LazyBlobFetcher): Promise<BlobPublication | null> {
		if (!this.supportsLazy) return Promise.resolve(null);
		return this.#attempt(
			() => this.#backend.ensureLazy(key, mimeType, fetcher),
			() => true,
		);
	}

	stop(): void {
		this.#backend.stop();
	}

	async #attempt(
		publish: () => Promise<BlobPublication | null>,
		provesHealth: () => boolean,
	): Promise<BlobPublication | null> {
		if (this.#breaker.open) return null;
		const begun = this.#breaker.begin();
		let publication: BlobPublication | null = null;
		try {
			publication = await publish();
			return publication;
		} finally {
			if (!publication) this.#breaker.failed(begun);
			else if (provesHealth()) this.#breaker.succeeded();
		}
	}
}
