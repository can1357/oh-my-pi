"use strict";

({ zlibStreamStep: rawZlibStreamStep, releaseHandle: rawReleaseHandle }, { toUint8Array, handleRegistry, installGlobals }) => {
	// ─── Minimal Web Streams + CompressionStream / DecompressionStream ─────────

	class ReadableStream {
		constructor(underlyingSource = {}) {
			this._queue = [];
			this._waiters = [];
			this._closed = false;
			this._errored = false;
			this._error = undefined;
			this._locked = false;
			this._source = underlyingSource;
			this._controller = {
				enqueue: chunk => {
					if (this._closed || this._errored) throw new TypeError("Cannot enqueue into closed/errored stream");
					if (this._waiters.length > 0) {
						this._waiters.shift().resolve({ value: chunk, done: false });
					} else {
						this._queue.push(chunk);
					}
				},
				close: () => {
					if (this._closed || this._errored) return;
					this._closed = true;
					while (this._waiters.length > 0) {
						this._waiters.shift().resolve({ value: undefined, done: true });
					}
				},
				error: err => {
					if (this._closed || this._errored) return;
					this._errored = true;
					this._error = err;
					while (this._waiters.length > 0) {
						this._waiters.shift().reject(err);
					}
				},
			};
			if (typeof underlyingSource?.start === "function") {
				try {
					const r = underlyingSource.start(this._controller);
					if (r && typeof r.then === "function") r.catch(err => this._controller.error(err));
				} catch (err) {
					this._controller.error(err);
				}
			}
		}
		get locked() {
			return this._locked;
		}
		async _readChunk() {
			if (this._queue.length > 0) return { value: this._queue.shift(), done: false };
			if (this._errored) throw this._error;
			if (this._closed) return { value: undefined, done: true };
			if (typeof this._source?.pull === "function") {
				await this._source.pull(this._controller);
				if (this._queue.length > 0) return { value: this._queue.shift(), done: false };
				if (this._errored) throw this._error;
				if (this._closed) return { value: undefined, done: true };
			}
			const { promise, resolve, reject } = Promise.withResolvers();
			this._waiters.push({ resolve, reject });
			return await promise;
		}
		getReader() {
			if (this._locked) throw new TypeError("ReadableStream is locked");
			this._locked = true;
			let released = false;
			return {
				read: async () => {
					if (released) throw new TypeError("Reader has been released");
					return await this._readChunk();
				},
				cancel: async reason => {
					if (released) return;
					await this.cancel(reason);
				},
				releaseLock: () => {
					if (!released) {
						released = true;
						this._locked = false;
					}
				},
			};
		}
		async cancel(reason) {
			if (!this._closed && !this._errored) {
				this._queue.length = 0;
				this._controller.close();
				if (typeof this._source?.cancel === "function") await this._source.cancel(reason);
			}
		}
		pipeThrough(transform) {
			if (this._locked) throw new TypeError("ReadableStream is locked");
			if (transform.writable.locked) throw new TypeError("WritableStream is locked");
			this.pipeTo(transform.writable).catch(() => {});
			return transform.readable;
		}
		async pipeTo(dest) {
			if (!dest || typeof dest.getWriter !== "function") {
				throw new TypeError("pipeTo() expects a WritableStream");
			}
			if (this._locked) throw new TypeError("ReadableStream is locked");
			if (dest.locked) throw new TypeError("WritableStream is locked");
			const writer = dest.getWriter();
			let reader;
			try {
				reader = this.getReader();
			} catch (err) {
				writer.releaseLock();
				throw err;
			}
			try {
				while (true) {
					const { value, done } = await reader.read();
					if (done) break;
					await writer.write(value);
				}
				await writer.close();
			} catch (err) {
				try {
					await writer.abort(err);
				} finally {
					await reader.cancel(err);
				}
				throw err;
			} finally {
				reader.releaseLock();
				writer.releaseLock();
			}
		}
		async *[Symbol.asyncIterator]() {
			const reader = this.getReader();
			try {
				while (true) {
					const { value, done } = await reader.read();
					if (done) return;
					yield value;
				}
			} finally {
				reader.releaseLock();
			}
		}
	}

	class WritableStream {
		constructor(underlyingSink = {}) {
			this._sink = underlyingSink;
			this._locked = false;
			this._closed = false;
			this._aborted = false;
		}
		get locked() {
			return this._locked;
		}
		getWriter() {
			if (this._locked) throw new TypeError("WritableStream is locked");
			this._locked = true;
			let released = false;
			return {
				write: async chunk => {
					if (released || this._closed || this._aborted) throw new TypeError("WritableStream cannot accept writes");
					if (typeof this._sink?.write === "function") await this._sink.write(chunk);
				},
				close: async () => {
					if (released || this._closed || this._aborted) return;
					this._closed = true;
					try {
						if (typeof this._sink?.close === "function") await this._sink.close();
					} catch (err) {
						this._closed = false;
						throw err;
					}
				},
				abort: async reason => {
					if (released || this._aborted || this._closed) return;
					this._aborted = true;
					if (typeof this._sink?.abort === "function") await this._sink.abort(reason);
				},
				releaseLock: () => {
					if (!released) {
						released = true;
						this._locked = false;
					}
				},
			};
		}
	}

	class TransformStream {
		constructor(transformer = {}) {
			let readableController;
			this.readable = new ReadableStream({
				start(controller) {
					readableController = controller;
				},
			});
			this.writable = new WritableStream({
				write: async chunk => {
					if (typeof transformer?.transform === "function") {
						await transformer.transform(chunk, readableController);
					} else {
						readableController.enqueue(chunk);
					}
				},
				close: async () => {
					if (typeof transformer?.flush === "function") {
						await transformer.flush(readableController);
					}
					readableController.close();
				},
				abort: async reason => {
					try {
						await transformer?.abort?.(reason);
					} finally {
						readableController.error(reason);
					}
				},
			});
		}
	}

	const makeZlibTransformStream = (format, compress) => {
		const fmt = String(format);
		if (fmt !== "gzip" && fmt !== "deflate" && fmt !== "deflate-raw") {
			throw new TypeError(`Unsupported compression format: ${fmt}`);
		}
		let streamId = 0;
		const token = {};
		const release = () => {
			const cur = streamId;
			streamId = 0;
			if (cur !== 0) handleRegistry.unregister(token);
			return cur;
		};
		const ts = new TransformStream({
			transform(chunk, controller) {
				const bytes = toUint8Array(chunk);
				if (!bytes) throw new TypeError("Compression/DecompressionStream expects ArrayBuffer or ArrayBufferView chunks");
				const prevId = release();
				const [ab, nextId] = rawZlibStreamStep(fmt, compress, bytes, false, prevId);
				if (nextId !== 0) {
					streamId = nextId;
					handleRegistry.register(ts.writable, nextId, token);
				}
				if (ab.byteLength > 0) controller.enqueue(new Uint8Array(ab));
			},
			flush(controller) {
				const cur = release();
				const [ab] = rawZlibStreamStep(fmt, compress, null, true, cur);
				if (ab.byteLength > 0) controller.enqueue(new Uint8Array(ab));
			},
			abort() {
				const cur = release();
				if (cur !== 0) rawReleaseHandle(cur);
			},
		});
		return ts;
	};

	class CompressionStream {
		constructor(format) {
			const ts = makeZlibTransformStream(format, true);
			this.readable = ts.readable;
			this.writable = ts.writable;
		}
	}

	class DecompressionStream {
		constructor(format) {
			const ts = makeZlibTransformStream(format, false);
			this.readable = ts.readable;
			this.writable = ts.writable;
		}
	}

	installGlobals({
		ReadableStream,
		WritableStream,
		TransformStream,
		CompressionStream,
		DecompressionStream,
	});
};
