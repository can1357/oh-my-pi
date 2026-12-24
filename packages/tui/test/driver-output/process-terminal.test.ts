import { describe, expect, it, mock, onTestFinished } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const DRIVER_MODULE = JSON.stringify(path.resolve(import.meta.dir, "../../src/driver/index.ts"));
const GUARD_MODULE = JSON.stringify(Bun.resolveSync("@oh-my-pi/pi-utils/terminal-output-guard", import.meta.dir));

/** The driver's keyboard-protocol, DA1 and cursor queries. */
const QUERIES = ["\x1b[?u", "\x1b[c", "\x1b[6n"];

/** What a terminal answers to one of {@link QUERIES}. */
function replyTo(query: string): string {
	return query === "\x1b[?u" ? "\x1b[?0u" : query === "\x1b[c" ? "\x1b[?62;22c" : "\x1b[1;1R";
}

/** The end of `text` that may still grow into a query, or "". */
function unfinishedQuery(text: string): string {
	for (let length = Math.min(text.length, 3); length > 0; length--) {
		const tail = text.slice(-length);
		if (QUERIES.some(query => query.startsWith(tail))) return tail;
	}
	return "";
}

/**
 * A terminal's side of the queries over a byte stream, which may split a query between chunks: it answers each
 * complete query once.
 */
function responder(): (chunk: string) => string {
	let pending = "";
	return chunk => {
		pending += chunk;
		let reply = "";
		let consumed = 0;
		for (const match of pending.matchAll(/\x1b\[(?:\?u|c|6n)/g)) {
			reply += replyTo(match[0]);
			consumed = match.index + match[0].length;
		}
		pending = unfinishedQuery(pending.slice(consumed));
		return reply;
	};
}

/** What the probe takes from outside, so a control can hold its write and watch its spawn. */
interface ProbeIo {
	readonly write: (file: string, source: string) => Promise<unknown>;
	readonly spawn: (file: string, root: string) => Bun.Subprocess;
}

/** Bun does not cancel a timed-out body: the case claims each resource before awaiting it. */
class ProbeCase {
	#ended = false;
	#root: Promise<string> | undefined;
	#written: Promise<unknown> | undefined;
	#child: Bun.Subprocess | undefined;
	#cleanup: Promise<void> | undefined;

	constructor() {
		// Registered before the case claims anything, so a timeout cleans up too.
		onTestFinished(() => this.finish());
	}

	/** A body the case outlived stops here, before its next step. */
	async #wait<T>(pending: Promise<T>): Promise<T> {
		const result = await pending;
		if (this.#ended) throw new Error("the case ended before the probe started");
		return result;
	}

	async start(source: string, io: ProbeIo): Promise<Bun.Subprocess> {
		this.#root = fs.mkdtemp(path.join(os.tmpdir(), "pi-tui-guard-handoff-"));
		const probe = path.join(await this.#wait(this.#root), "probe.ts");
		this.#written = io.write(probe, source);
		await this.#wait(this.#written);
		this.#child = io.spawn(probe, path.dirname(probe));
		return this.#child;
	}

	finish(): Promise<void> {
		this.#ended = true;
		this.#cleanup ??= (async () => {
			const child = this.#child;
			if (child) {
				if (child.exitCode === null && child.signalCode === null) child.kill();
				await child.exited;
				child.terminal?.close();
			}
			// A write still pending could create the probe again: the directory goes once it settled.
			const root = await this.#root?.catch(() => undefined);
			await Promise.allSettled([this.#written]);
			if (root) await fs.rm(root, { recursive: true, force: true });
		})();
		return this.#cleanup;
	}
}

describe("process terminal driver", () => {
	it("answers each terminal query once however the byte stream splits it", () => {
		const stream = "\x1b[?2004h\x1b[?u\x1b[c\x1b[>0q\x1b[6n";
		const expected = "\x1b[?0u\x1b[?62;22c\x1b[1;1R";
		for (let at = 0; at <= stream.length; at++) {
			const answer = responder();
			expect(answer(stream.slice(0, at)) + answer(stream.slice(at))).toBe(expected);
		}
		const answer = responder();
		expect([...stream].map(byte => answer(byte)).join("")).toBe(expected);
	});

	// The descriptor guard redirects POSIX descriptors; a Windows console keeps fd 1.
	it.skipIf(process.platform === "win32")(
		"keeps the descriptor guard of a driver that a capability listener starts inside the previous driver's release",
		async () => {
			// The terminal answered the keyboard query, so the first driver's input resets its capabilities when it
			// stops, inside its release(), and the listener starts the second driver there. The test adds the listener
			// only after the keyboard reply has landed: the stop's reset is then the one update left to call it.
			const source = `
				import * as fs from "node:fs";
				import { createTerminalDriver } from ${DRIVER_MODULE};
				import { isTerminalOutputGuarded } from ${GUARD_MODULE};
				const first = createTerminalDriver();
				await first.start();
				if (!first.capabilities.kittyKeyboard) {
					const reported = Promise.withResolvers();
					const off = first.onCapabilities(next => {
						if (next.kittyKeyboard) reported.resolve();
					});
					await reported.promise;
					off();
				}
				let phase = "running";
				let listenerPhase;
				let second;
				let secondStarting;
				first.onCapabilities(() => {
					listenerPhase ??= phase;
					second ??= createTerminalDriver();
					secondStarting ??= second.start();
				});
				phase = "stopping";
				await first.stop();
				phase = "stopped";
				const guardedAfterFirst = isTerminalOutputGuarded("stderr");
				await secondStarting;
				const secondHolds = second?.holdsTerminal() ?? false;
				await second?.stop();
				const report = {
					listenerPhase,
					guardedAfterFirst,
					secondHolds,
					guardedAfterSecond: isTerminalOutputGuarded("stderr"),
				};
				fs.writeSync(1, "\\nREPORT " + JSON.stringify(report) + "\\n");
				`;
			const chunks: string[] = [];
			const answer = responder();
			const closed = Promise.withResolvers<void>();
			// The child's probes follow its environment (TERM, TMUX, TERM_PROGRAM): give it a fixed one.
			const child = await new ProbeCase().start(source, {
				write: (file, text) => Bun.write(file, text),
				spawn: (file, root) =>
					Bun.spawn([process.execPath, file], {
						env: { PATH: process.env.PATH ?? "", HOME: root, TERM: "xterm-256color" },
						timeout: 20_000,
						terminal: {
							cols: 80,
							rows: 24,
							data(terminal, data) {
								const text = Buffer.from(data).toString("latin1");
								chunks.push(text);
								const reply = answer(text);
								if (reply) terminal.write(reply);
							},
							exit() {
								closed.resolve();
							},
						},
					}),
			});
			expect(await child.exited).toBe(0);
			await closed.promise;
			const report = chunks.join("").match(/REPORT (\{.*\})/)?.[1];
			expect(JSON.parse(report ?? "null")).toEqual({
				listenerPhase: "stopping",
				guardedAfterFirst: true,
				secondHolds: true,
				guardedAfterSecond: false,
			});
		},
	);

	it("starts no probe child and removes the probe directory when its case ends while the probe is being written", async () => {
		const probeCase = new ProbeCase();
		const writing = Promise.withResolvers<string>();
		const release = Promise.withResolvers<void>();
		const spawn = mock((): Bun.Subprocess => {
			throw new Error("the probe spawned");
		});
		const started = probeCase.start("", {
			write: async (file, text) => {
				writing.resolve(file);
				await release.promise;
				return Bun.write(file, text);
			},
			spawn,
		});
		const probe = await writing.promise;
		const ended = probeCase.finish();
		release.resolve();
		await expect(started).rejects.toThrow("the case ended before the probe started");
		await ended;
		expect(spawn).not.toHaveBeenCalled();
		await expect(fs.access(path.dirname(probe))).rejects.toThrow();
	});
});
