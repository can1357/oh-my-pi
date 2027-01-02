/** @jsxImportSource @oh-my-pi/pi-tui */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as tui from "@oh-my-pi/pi-tui";
import { createRoot, effect, type Host, isSettled, signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { TerminalDriverOptions } from "@oh-my-pi/pi-tui/driver/index";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { findNode } from "@oh-my-pi/pi-coding-agent/ui/node-tree";
import {
	holdSettle,
	Overlays,
	Shell,
	Transcript,
	type TranscriptBlock,
} from "@oh-my-pi/pi-coding-agent/ui/shell/index";

/** The node Tern receives for a single-node block. */
const content = (block: TranscriptBlock): UiNode => block.native()[0]!;

/** A transcript attached to a host whose `retired` set marks blocks already in scrollback. */
function attachedTranscript() {
	const transcript = new Transcript();
	const retired = new Set<UiNode>();
	let replays = 0;
	transcript.attach({
		retired: node => retired.has(node),
		contentInHistory: () => false,
		replayHistory: () => replays++,
		redescribe: () => {},
		renew: () => {},
	});
	return { transcript, retired, replays: () => replays };
}

describe("Transcript", () => {
	it("keeps borrowed rows alive on aborted repairs and disposes displaced rows only on commit", () => {
		const transcript = new Transcript();
		const a = transcript.append(() => <text text="a" />);
		const b = transcript.append(() => <text text="b" />);
		transcript.remember(a, () => "same-key");
		transcript.remember(b, () => "same-key");
		transcript.stage();
		const worker = transcript.append(() => <text text="worker" />);
		transcript.commit({ parkExcept: new Set() });

		const committed: string[] = [];
		const cancelled: string[] = [];
		transcript.stageRepair();
		expect(transcript.reuse("same-key", block => block === b)).toBe(b);
		transcript.onRepairCommit(
			b,
			() => committed.push("discarded"),
			() => cancelled.push("b"),
		);
		const draft = transcript.append(() => <text text="draft" />);
		transcript.abort();
		expect(draft.node.disposed).toBe(true);
		expect(b.node.disposed).toBe(false);
		expect(transcript.shownBlocks()).toEqual([worker]);

		transcript.stageRepair();
		transcript.reuse("same-key", block => block === a);
		transcript.onRepairCommit(
			a,
			() => committed.push("removed"),
			() => cancelled.push("a"),
		);
		transcript.remove(a);
		transcript.reuse("same-key", block => block === b);
		transcript.onRepairCommit(b, () => committed.push("kept"));
		transcript.commit();
		expect(transcript.shownBlocks()).toEqual([b]);
		expect(a.node.disposed).toBe(true);
		expect(worker.node.disposed).toBe(true);
		expect(cancelled).toEqual(["b", "a"]);
		expect(committed).toEqual(["kept"]);
		transcript.clear();
	});

	it("wraps runs of compact blocks for Tern and packs them in the terminal", () => {
		const transcript = new Transcript();
		const a = transcript.append(() => <text text="a" />);
		const c1 = transcript.append(() => <text text="c1" />, { compact: () => true });
		const c2 = transcript.append(() => <text text="c2" />, { compact: () => true });
		createRoot(() => {
			const nodes = transcript.nativeNodes();
			expect(nodes).toHaveLength(2);
			// Tern gets each block's content, not the terminal's edge-trimming wrapper.
			expect(nodes[0]).toBe(content(a));
			expect(nodes[0]!.kind).toBe("text");
			const run = nodes[1]!;
			expect(run.kind).toBe("col");
			expect(run.props()).toMatchObject({ role: "omp.compact", gap: "none" });
			expect(run.children()).toEqual([content(c1), content(c2)]);

			// The run keeps its wrapper while it grows, and settles with its last member.
			const c3 = transcript.append(() => <text text="c3" />, { compact: () => true });
			const grown = transcript.nativeNodes();
			expect(grown[1]).toBe(run);
			expect(run.children()).toEqual([content(c1), content(c2), content(c3)]);
			for (const block of [c1, c2]) transcript.settle(block);
			transcript.nativeNodes();
			expect(isSettled(run)).toBe(false);
			transcript.settle(c3);
			transcript.nativeNodes();
			expect(isSettled(run)).toBe(true);
		});
		expect(transcript.separator(c1.node, c2.node)).toBe(0);
		expect(transcript.separator(a.node, c1.node)).toBe(1);
	});

	it("puts an inline block's children in Tern's main region themselves", () => {
		const transcript = new Transcript();
		transcript.append(
			() => (
				<col role="omp.welcome.block">
					<spacer size="sm" />
					<card role="omp.welcome" />
					<spacer size="sm" />
				</col>
			),
			{ spacedBelow: true, inline: true },
		);
		createRoot(() => {
			expect(transcript.nativeNodes().map(node => node.kind)).toEqual(["spacer", "card", "spacer"]);
		});
	});

	it("reads a remounted embed whose first child evaluation registers a settle hold", () => {
		const transcript = new Transcript();
		const showEmbed = signal(false);
		const block = transcript.append(() => (
			<col role="omp.assistant">
				{() =>
					showEmbed() ? (
						<col role="omp.embeds">
							{() => {
								holdSettle(() => false);
								return <text text="preview" />;
							}}
						</col>
					) : (
						<text text="before" />
					)
				}
			</col>
		));
		try {
			transcript.settle(block);
			showEmbed.set(true);
			// The native renderer reads the new wrapper's children for the first time.
			const [embed] = content(block).children();
			expect(embed!.children()[0]!.props()).toMatchObject({ text: "preview" });
		} finally {
			transcript.clear();
		}
	});

	it("keeps a reply live when releasing its last hold mounts another pending embed", async () => {
		const transcript = new Transcript();
		const waitingForReply = signal(true);
		const waitingForEmbed = signal(true);
		const block = transcript.append(() => {
			holdSettle(waitingForReply);
			return (
				<col>
					{() => {
						if (waitingForReply()) return <text text="Loading reply" />;
						holdSettle(waitingForEmbed);
						return <text text={() => (waitingForEmbed() ? "Loading preview" : "preview")} />;
					}}
				</col>
			);
		});
		try {
			transcript.settle(block);
			expect(isSettled(block.node)).toBe(false);
			waitingForReply.set(false);
			await Promise.resolve();
			expect(isSettled(block.node)).toBe(false);
			waitingForEmbed.set(false);
			await Promise.resolve();
			expect(isSettled(block.node)).toBe(true);
			expect(content(block).children()[0]!.props()).toMatchObject({ text: "preview" });
		} finally {
			transcript.clear();
		}
	});

	it("keeps a reader's ordered snapshot intact across append, insert and removal", () => {
		const transcript = new Transcript();
		const last = transcript.append(() => <text text="tail" />);
		const snapshot = transcript.blocks();
		transcript.setInsertionPoint(last);
		const first = transcript.append(() => <text text="first" />);
		transcript.setInsertionPoint(undefined);
		const next = transcript.append(() => <text text="next" />);
		const ordered = transcript.blocks();
		transcript.remove(last);
		expect(snapshot).toEqual([last]);
		expect(ordered).toEqual([first, last, next]);
		expect(transcript.blocks()).toEqual([first, next]);
		transcript.clear();
	});

	it("leaves a lone compact block bare and follows compactness changes", () => {
		const transcript = new Transcript();
		const compact = signal(false);
		const b1 = transcript.append(() => <text text="b1" />, { compact: () => true });
		const b2 = transcript.append(() => <text text="b2" />, { compact });
		createRoot(() => {
			expect(transcript.nativeNodes()).toEqual([content(b1), content(b2)]);
			compact.set(true);
			const [run] = transcript.nativeNodes();
			expect(run!.children()).toEqual([content(b1), content(b2)]);
			compact.set(false);
			expect(transcript.nativeNodes()).toEqual([content(b1), content(b2)]);
			expect(run!.disposed).toBe(true);
		});
	});

	it("rebuilds scrollback once when removed blocks had rows there", () => {
		const { transcript, retired, replays } = attachedTranscript();
		const blocks = ["a", "b", "c"].map(t => transcript.append(() => <text text={t} />));
		retired.add(blocks[1]!.node);

		expect(transcript.truncate(blocks[2]!)).toBe(true);
		expect(replays()).toBe(0);
		expect(transcript.truncate(blocks[0]!, { replay: false })).toBe(false);
		expect(transcript.length).toBe(2);
		expect(transcript.truncate(blocks[0]!)).toBe(true);
		expect(replays()).toBe(1);
		expect(transcript.length).toBe(0);
		expect(blocks[0]!.node.disposed).toBe(true);
	});

	it("retains the kept blocks in one update of the region and replays scrollback once", () => {
		const { transcript, retired, replays } = attachedTranscript();
		const blocks = ["a", "b", "c", "d", "e"].map(t => transcript.append(() => <text text={t} />));
		retired.add(blocks[0]!.node);
		retired.add(blocks[2]!.node);
		createRoot(dispose => {
			const seen: number[] = [];
			effect(() => {
				seen.push(transcript.nodes().length);
			});
			transcript.retain(new Set([blocks[1]!, blocks[4]!]));
			// Every removal lands in one write: the main region is recomputed once, not per removed block.
			expect(seen).toEqual([5, 2]);
			// Keeping every block (one of them in scrollback) writes nothing and replays nothing.
			retired.add(blocks[1]!.node);
			transcript.retain(new Set([blocks[1]!, blocks[4]!]));
			expect(seen).toEqual([5, 2]);
			expect(replays()).toBe(1);
			dispose();
		});
		expect(transcript.blocks()).toEqual([blocks[1]!, blocks[4]!]);
		expect(replays()).toBe(1);
		expect([0, 2, 3].map(i => blocks[i]!.node.disposed)).toEqual([true, true, true]);
		expect(blocks[1]!.node.disposed).toBe(false);
	});

	it("removes a parked block even when no rebuild is staged, keeping unpark from resurrecting it", () => {
		const { transcript, retired, replays } = attachedTranscript();
		const a = transcript.append(() => <text text="a" />);
		const c1 = transcript.append(() => <text text="c1" />, { compact: () => true });
		const c2 = transcript.append(() => <text text="c2" />, { compact: () => true });
		const note = transcript.append(() => <text text="btw" />);
		retired.add(note.node);

		let run: UiNode | undefined;
		createRoot(dispose => {
			run = transcript.nativeNodes()[1];
			expect(run?.props()).toMatchObject({ role: "omp.compact" });
			dispose();
		});

		transcript.stage();
		const worker = transcript.append(() => <text text="worker" />);
		transcript.commit({ parkExcept: new Set() });
		expect(transcript.staged).toBe(false);
		expect(transcript.shownBlocks()).toEqual([worker]);

		const replaysBeforeRemove = replays();
		transcript.remove(note);
		transcript.remove(c1);
		expect(note.node.disposed).toBe(true);
		expect(c1.node.disposed).toBe(true);
		expect(run!.disposed).toBe(true);
		expect(replays()).toBe(replaysBeforeRemove);

		transcript.unpark();
		expect(transcript.shownBlocks()).toEqual([a, c2]);
		expect(a.node.disposed).toBe(false);
		expect(c2.node.disposed).toBe(false);
		transcript.clear();
	});

	it("disposes obsolete parked compact wrappers on unpark when a run shrinks to one row or two runs join", () => {
		// Case 1: removing the second member of a parked two-member compact run shrinks it to one bare block.
		{
			const transcript = new Transcript();
			const c1 = transcript.append(() => <text text="c1" />, { compact: () => true });
			const c2 = transcript.append(() => <text text="c2" />, { compact: () => true });
			createRoot(dispose => {
				const [run] = transcript.nativeNodes();
				expect(run?.props()).toMatchObject({ role: "omp.compact" });

				transcript.stage();
				const worker = transcript.append(() => <text text="worker" />);
				transcript.commit({ parkExcept: new Set() });
				// Render the worker view so NativeRuns releases main's chunks before unpark.
				expect(transcript.nativeNodes()).toEqual([content(worker)]);

				transcript.remove(c2);
				expect(c2.node.disposed).toBe(true);

				transcript.unpark();
				expect(transcript.nativeNodes()).toEqual([content(c1)]);
				expect(run!.disposed).toBe(true);
				dispose();
			});
			transcript.clear();
		}

		// Case 2: removing a parked noncompact block between two compact runs joins them and disposes the second wrapper.
		{
			const transcript = new Transcript();
			const a1 = transcript.append(() => <text text="a1" />, { compact: () => true });
			const a2 = transcript.append(() => <text text="a2" />, { compact: () => true });
			const note = transcript.append(() => <text text="btw" />);
			const b1 = transcript.append(() => <text text="b1" />, { compact: () => true });
			const b2 = transcript.append(() => <text text="b2" />, { compact: () => true });
			createRoot(dispose => {
				const [runA, noteNode, runB] = transcript.nativeNodes();
				expect(runA?.props()).toMatchObject({ role: "omp.compact" });
				expect(noteNode).toBe(content(note));
				expect(runB?.props()).toMatchObject({ role: "omp.compact" });

				transcript.stage();
				const worker = transcript.append(() => <text text="worker" />);
				transcript.commit({ parkExcept: new Set() });
				expect(transcript.nativeNodes()).toEqual([content(worker)]);

				transcript.remove(note);
				expect(note.node.disposed).toBe(true);

				transcript.unpark();
				const joined = transcript.nativeNodes();
				expect(joined).toEqual([runA!]);
				expect(runA!.children()).toEqual([content(a1), content(a2), content(b1), content(b2)]);
				expect(runA!.disposed).toBe(false);
				expect(runB!.disposed).toBe(true);
				dispose();
			});
			transcript.clear();
		}
	});
});

describe("Overlays", () => {
	function setup() {
		const focused = signal<UiNode | null>(null);
		const home = (<editor />) as UiNode;
		const overlays = new Overlays({ focused, focus: node => focused.set(node), fallback: () => home });
		focused.set(home);
		return { focused, home, overlays };
	}

	it("takes focus on open and gives it back on close", () => {
		const { focused, home, overlays } = setup();
		const first = overlays.show(() => <picker />);
		expect(focused()).toBe(first.node);
		const second = overlays.show(() => <picker />);
		second.close();
		expect(focused()).toBe(first.node);
		first.close();
		expect(focused()).toBe(home);
		expect(overlays.open()).toBe(false);
	});

	it("falls back to home when the previous holder is gone, and toasts never take focus", () => {
		const { focused, home, overlays } = setup();
		const first = overlays.show(() => <picker />);
		const second = overlays.show(
			() => (
				<overlay>
					<input key="field" />
				</overlay>
			),
			{ focus: root => root.children()[0]! },
		);
		const field = second.node.children()[0]!;
		expect(focused()).toBe(field);
		first.close();
		second.close();
		expect(focused()).toBe(home);

		let closed = 0;
		const toast = overlays.show(() => <toast text="hi" />, { focus: false, onClose: () => closed++ });
		expect(focused()).toBe(home);
		toast.close();
		toast.close();
		expect(closed).toBe(1);
	});

	it("moves focus with its selector when the focused pick leaves the tree and comes back, unless focus moved away", () => {
		const { focused, overlays } = setup();
		const shown = signal(true);
		// Built once and only re-inserted, like a draft field a dialog hides: leaving the tree does not dispose it.
		const field = (<input key="field" />) as UiNode;
		const sheet = overlays.show(
			() => (
				<overlay>
					<col key="body">{() => shown() && field}</col>
				</overlay>
			),
			{ focus: root => findNode(root, node => node.kind === "input") ?? root },
		);
		expect(focused()).toBe(field);

		shown.set(false);
		expect(field.disposed).toBe(false);
		expect(focused()).toBe(sheet.node);
		shown.set(true);
		expect(focused()).toBe(field);

		const elsewhere = (<editor />) as UiNode;
		focused.set(elsewhere);
		shown.set(false);
		expect(focused()).toBe(elsewhere);
		sheet.close();
	});
});

describe("Shell", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	async function flushMicrotasks(): Promise<void> {
		for (let i = 0; i < 10; i++) await Promise.resolve();
	}

	it("a stop issued while the host is starting settles only once that host is handed back", async () => {
		const starting = Promise.withResolvers<Host>();
		const handedBack = Promise.withResolvers<void>();
		const stopHost = vi.fn(() => handedBack.promise);
		vi.spyOn(tui, "startHost").mockReturnValue(starting.promise);
		const shell = new Shell();
		const started = shell.start({ theme: currentTheme, native: false });
		let stopped = false;
		const stopping = shell.stop().then(() => {
			stopped = true;
		});

		starting.resolve({ stop: stopHost } as unknown as Host);
		await flushMicrotasks();
		expect(stopHost).toHaveBeenCalledTimes(1);
		expect(stopped).toBe(false);

		handedBack.resolve();
		await Promise.all([started, stopping]);
		expect(shell.host).toBeUndefined();
	});

	/** A memory terminal whose final flush resolves only when `flush` (if set) does. */
	function heldTerminal(): { driver: TerminalDriverOptions; flush: { current?: () => Promise<void> } } {
		const term = memoryTerminal({ columns: 80, rows: 24 });
		const flush: { current?: () => Promise<void> } = {};
		const driver: TerminalDriverOptions = {
			...term.options,
			sink: {
				write: data => term.options.sink!.write(data),
				flush: () => flush.current?.() ?? Promise.resolve(),
			},
		};
		return { driver, flush };
	}

	it("a stop issued while a start waits on the previous hand-back stops the new host", async () => {
		const { driver, flush } = heldTerminal();
		const shell = new Shell();
		await shell.start({ theme: currentTheme, native: false, driver });

		const held = Promise.withResolvers<void>();
		flush.current = () => held.promise;
		const first = shell.stop();
		const restarted = shell.start({ theme: currentTheme, native: false, driver });
		const stopped = shell.stop();
		flush.current = undefined;
		held.resolve();
		await Promise.all([first, restarted, stopped]);

		expect(shell.host).toBeUndefined();
	});

	it("starts a new host after a hand-back that failed", async () => {
		const { driver, flush } = heldTerminal();
		const shell = new Shell();
		await shell.start({ theme: currentTheme, native: false, driver });

		flush.current = () => {
			flush.current = undefined;
			return Promise.reject(new Error("EPIPE"));
		};
		const stopped = shell.stop();
		const restarted = shell.start({ theme: currentTheme, native: false, driver });
		await expect(stopped).rejects.toThrow("EPIPE");
		await restarted;

		expect(shell.host).toBeDefined();
		await shell.stop();
	});

	it("waits for a terminal hand-back that is already in progress", async () => {
		const { driver, flush } = heldTerminal();
		const shell = new Shell();
		await shell.start({ theme: currentTheme, native: false, driver });

		const held = Promise.withResolvers<void>();
		flush.current = () => held.promise;
		const settled: string[] = [];
		void shell.stop();
		const stopped = shell.stop().then(() => settled.push("stop"));
		const restarted = shell.start({ theme: currentTheme, native: false, driver }).then(() => settled.push("start"));
		await flushMicrotasks();
		expect(settled).toEqual([]);

		flush.current = undefined;
		held.resolve();
		await Promise.all([stopped, restarted]);
		expect(settled).toEqual(["stop", "start"]);

		await shell.stop();
	});
});
