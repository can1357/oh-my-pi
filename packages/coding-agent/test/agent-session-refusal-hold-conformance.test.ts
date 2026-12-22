/**
 * Contract: every bounded order of public session actions (input entries, run refusals, retry/resume controls, queue
 * edits, session transitions, side operations, an extension's entry and provider answers) produces observations the
 * refusal-hold model in
 * `refusal-hold-model/` admits, with the provider payloads the model assembled, and the person's closing prompt always
 * ends the hold. A failing order prints its moves and full event trace.
 *
 * Bounds come from the environment: ORACLE_DEPTH (moves per schedule), ORACLE_ITEMS (entries per schedule, closing
 * prompt excluded), ORACLE_REFUSALS (refusals armed per schedule). ORACLE_SCHEDULE replays one comma-separated move
 * list and prints its events. ORACLE_DEEP=1 (the builds Job's deep bound) also offers the producer and parked-pass
 * moves and fails only on signatures that match no known item ({@link KNOWN}). ORACLE_RANDOM=1 runs seeded random walks
 * over the full move set instead ({@link walks}); ORACLE_WALK_SEED replays one walk by its seed. ORACLE_REGION=tool-open
 * bounds the enumeration to the depth-4 orders that keep a call open across a move ({@link REGION}); ORACLE_COUNT=1
 * counts the bound's orders without running them.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { SESSION_DISPOSED_DROP_REASON } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { logger } from "@oh-my-pi/pi-utils";
import {
	type Answer,
	answers,
	type ArmedSource,
	armedSources,
	Conformance,
	type ControlRoute,
	controlRoutes,
	type EntryRoute,
	entryRoutes,
	EXTENSION_ENTRY_TYPE,
	type Move,
	moveLabel,
	type PassOp,
	passOps,
	type Producer,
	producers,
	type QueueOp,
	queueOps,
	type ResetMove,
	resetMoves,
	restoreConformanceSeams,
	restoredIds,
	type SideMove,
	sideMoves,
} from "./helpers/refusal-hold-conformance";
import { disposeTestSessions, holdApiKey } from "./helpers/t-agent-session-7";

interface Bounds {
	depth: number;
	items: number;
	refusals: number;
}

function bound(name: string, fallback: number): number {
	const value = Number(Bun.env[name] ?? fallback);
	if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
	return value;
}

/**
 * The depth-4 tool-open region, selected by ORACLE_REGION=tool-open: every order `enter <k>, answer
 * tool-open, m3, m4` under the bound's items and refusals, each finished with settle and close as the bound does, its
 * subtrees dealt at depth 3. A chain repair needs a reply accepted before a live move and finished after it, so at depth
 * 4 it arises only here. ORACLE_COUNT=1 counts the selected orders instead: it walks one move short of the bound and
 * counts the moves enabled there, finishing nothing.
 */
const REGION = Bun.env.ORACLE_REGION;
if (REGION !== undefined && REGION !== "tool-open") throw new Error("ORACLE_REGION must be tool-open");
const COUNT = bound("ORACLE_COUNT", 0) > 0;

const BOUNDS: Bounds = {
	depth: REGION ? 4 : bound("ORACLE_DEPTH", 3),
	items: bound("ORACLE_ITEMS", 2),
	refusals: bound("ORACLE_REFUSALS", 1),
};

/** This process's share of the enumeration: subtrees rooted at depth {@link SPLIT}, dealt round-robin. */
const SHARD = { index: bound("ORACLE_SHARD", 0), count: Math.max(1, bound("ORACLE_SHARDS", 1)) };
if (SHARD.index >= SHARD.count) throw new Error("ORACLE_SHARD must be below ORACLE_SHARDS");
const SPLIT = REGION ? 3 : 2;
const MINIMIZE = bound("ORACLE_MINIMIZE", 1) > 0;
/** Deep mode: sessions get the producer tools and the generator also offers `produce todo` and `pass park|release`. */
const DEEP = bound("ORACLE_DEEP", 0) > 0;
/**
 * Random-walk mode: walk `i` of the shard's range [ORACLE_WALK_FIRST, ORACLE_WALK_FIRST + ORACLE_WALKS) takes its own
 * seed from ORACLE_SEED and `i` ({@link walkSeed}) and makes ORACLE_WALK_DEPTH_MIN..ORACLE_WALK_DEPTH_MAX moves, each
 * drawn from every enabled move of the full set (deep's moves plus every producer).
 */
const RANDOM = bound("ORACLE_RANDOM", 0) > 0;
const SEED = bound("ORACLE_SEED", 1);
const WALKS = { first: bound("ORACLE_WALK_FIRST", 0), count: bound("ORACLE_WALKS", 1_000) };
const WALK_DEPTH = { min: bound("ORACLE_WALK_DEPTH_MIN", 5), max: bound("ORACLE_WALK_DEPTH_MAX", 6) };
if (WALK_DEPTH.max < WALK_DEPTH.min) throw new Error("ORACLE_WALK_DEPTH_MAX must not be below ORACLE_WALK_DEPTH_MIN");
const WALK_SEED = Bun.env.ORACLE_WALK_SEED === undefined ? undefined : bound("ORACLE_WALK_SEED", 0);
/** Deep and random runs print their running stats and failure table every this many executions. */
const REPORT_EVERY = Math.max(1, bound("ORACLE_REPORT_EVERY", 200));
const TIMEOUT_MS = bound("ORACLE_TIMEOUT_MS", 600_000);
/**
 * Deep and random runs stop at this point and print their report, so a shard cut off by its time budget still yields
 * its signatures and rate before the test's own timeout kills it silently.
 */
const DEADLINE_MS = TIMEOUT_MS - Math.min(60_000, Math.max(2_000, Math.floor(TIMEOUT_MS / 10)));
/**
 * A walk still running after this long is reported as a STALL row and left behind, so one product hang cannot take a
 * shard's whole time budget; a replay and the session cleanup get the same bound.
 */
const WALK_TIMEOUT_MS = bound("ORACLE_WALK_TIMEOUT_MS", 60_000);
const STALLED = Symbol("stalled");

/**
 * `work`'s value, or {@link STALLED} once `ms` passed first; the work itself goes on, unwatched. The timer is real: it
 * watches for a product hang, which no fake clock can show.
 */
async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | typeof STALLED> {
	const stalled = Promise.withResolvers<typeof STALLED>();
	const timer = setTimeout(() => stalled.resolve(STALLED), ms);
	try {
		return await Promise.race([work, stalled.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Failure signatures already known, by their tag: deep and random runs count only the others as NEW. A HARNESS
 * signature counts as NEW too. The list is empty, so every signature counts as NEW.
 */
const KNOWN: { label: string; match: RegExp }[] = [];
/** Replays of a shortened counterexample check only that each move is still possible. */
const UNBOUNDED: Bounds = {
	depth: Number.POSITIVE_INFINITY,
	items: Number.POSITIVE_INFINITY,
	refusals: Number.POSITIVE_INFINITY,
};
const TEST_FILE = "test/agent-session-refusal-hold-conformance.test.ts";

/** The moves the schedule may take next, in a fixed order. */
function enabledMoves(c: Conformance, bounds: Bounds): Move[] {
	if (c.failure) return [];
	if (c.disposed) return refusalEntries(c, bounds);
	const moves: Move[] = [];
	const idle = !c.runActive && !c.openCall;
	if (c.itemsEntered < bounds.items) {
		for (const route of entryRoutes) {
			// A person prompt waits for an idle session; one long prompt seeds the history snapcompact needs. A prompt with
			// a follow-up enters two items.
			if (["prompt", "keyword", "custom", "long", "followUps"].includes(route) && !idle) continue;
			if (route === "long" && c.seeded) continue;
			if (route === "followUps" && c.itemsEntered + 2 > bounds.items) continue;
			moves.push({ type: "enter", route });
		}
		if (idle && c.continuableTail) for (const route of controlRoutes) moves.push({ type: "control", route });
		// The continuation the extension answers a run's stop with is an item of its own. No stop hook is scheduled
		// while an abort barrier stands.
		if (!c.stopHookArmed && !c.expected.abortBarrier) moves.push({ type: "stop-hook" });
	}
	if (c.refusalsFired < bounds.refusals && c.armed === undefined) {
		// Every arm waits for its source's next chance. Armed while idle, the usage check and the cost gate refuse the
		// next prompt's setup (a session refusal) or the next run's claim; the preparation and dequeue arms take the next
		// queued batch, an idle drain's included (dequeue-before-run). A deferred arm binds to the request written now.
		for (const source of armedSources) if (c.armEnabled(source)) moves.push({ type: "arm", source });
	}
	if (c.openCall) {
		for (const outcome of answers) if (c.answerEnabled(outcome)) moves.push({ type: "answer", outcome });
	}
	// An idle abort is offered only while something is queued, where it could disturb custody.
	if (c.runActive || c.queueTarget("clear-all") || c.stopContinuationPending) moves.push({ type: "abort" });
	for (const op of queueOps) {
		if (c.queueTarget(op) || (op === "interrupt" && c.runActive)) moves.push({ type: "queue", op });
	}
	for (const kind of resetMoves) if (c.resetEnabled(kind)) moves.push({ type: "reset", kind });
	for (const kind of sideMoves) if (c.sideEnabled(kind)) moves.push({ type: "side", kind });
	// A foreign entry at the leaf, at any quiet point, once per order.
	if (!c.moves.some(move => move.type === "append")) moves.push({ type: "append" });
	// Dispose once the order entered an item, at most once.
	if (c.disposeEnabled) moves.push({ type: "dispose" });
	if (DEEP || RANDOM) {
		if (c.session.getTodoPhases().length === 0) moves.push({ type: "produce", producer: "todo" });
		if (c.passParked) moves.push({ type: "pass", op: "release" });
		else if (!c.passParkArmed) moves.push({ type: "pass", op: "park" });
	}
	if (RANDOM) {
		const vibe = c.session.getVibeModeState()?.enabled === true;
		const plan = c.session.getPlanModeState()?.enabled === true;
		moves.push({ type: "produce", producer: vibe ? "vibe-exit" : "vibe" });
		moves.push({ type: "produce", producer: plan ? "plan-exit" : "plan" });
		if (!c.recallArmed) moves.push({ type: "produce", producer: "recall" });
	}
	return moves;
}

/**
 * The moves after a dispose: every `enter` route the bounds allow, as before it, and the side
 * moves that have a target, each refused at its entry; the parked side operation's `release` is the finish's. The
 * generator offers them only in the tool-open region ({@link scheduleMoves}).
 */
function refusalEntries(c: Conformance, bounds: Bounds): Move[] {
	const moves: Move[] = [];
	const idle = !c.runActive && !c.openCall;
	if (c.itemsEntered < bounds.items) {
		for (const route of entryRoutes) {
			if (["prompt", "keyword", "custom", "long", "followUps"].includes(route) && !idle) continue;
			if (route === "long" && c.seeded) continue;
			if (route === "followUps" && c.itemsEntered + 2 > bounds.items) continue;
			moves.push({ type: "enter", route });
		}
	}
	for (const kind of sideMoves) if (kind !== "release" && c.sideEnabled(kind)) moves.push({ type: "side", kind });
	return moves;
}

function parseMove(label: string): Move {
	const [kind, value] = label.trim().split(/\s+/);
	if (kind === "enter" && entryRoutes.includes(value as EntryRoute))
		return { type: "enter", route: value as EntryRoute };
	if (kind === "control" && controlRoutes.includes(value as ControlRoute))
		return { type: "control", route: value as ControlRoute };
	if (kind === "arm" && armedSources.includes(value as ArmedSource))
		return { type: "arm", source: value as ArmedSource };
	if (kind === "answer" && answers.includes(value as Answer)) return { type: "answer", outcome: value as Answer };
	if (kind === "abort" && value === undefined) return { type: "abort" };
	if (kind === "queue" && queueOps.includes(value as QueueOp)) return { type: "queue", op: value as QueueOp };
	if (kind === "stop-hook" && value === undefined) return { type: "stop-hook" };
	if (kind === "reset" && resetMoves.includes(value as ResetMove)) return { type: "reset", kind: value as ResetMove };
	if (kind === "side" && sideMoves.includes(value as SideMove)) return { type: "side", kind: value as SideMove };
	if (kind === "append" && value === "entry") return { type: "append" };
	if (kind === "dispose" && value === undefined) return { type: "dispose" };
	// Producers seed derived companions and `pass` holds a model-call pass open: the deep and random runs offer them,
	// the default enumeration does not.
	if (kind === "produce" && producers.includes(value as Producer))
		return { type: "produce", producer: value as Producer };
	if (kind === "pass" && passOps.includes(value as PassOp)) return { type: "pass", op: value as PassOp };
	throw new Error(`Unknown move "${label}"`);
}

interface Outcome {
	moves: Move[];
	report: string;
	signature: string;
	/** The random walk that found it. */
	seed?: number;
}

interface Exploration {
	executions: number;
	failures: Outcome[];
	millis: number[];
	/** Event classes (type, refusal source and target, control claims) and the executions that applied each. */
	coverage: Map<string, number>;
	/** The run stopped at {@link DEADLINE_MS} before its bound or walk range was done. */
	cutOff: boolean;
	/** The STALL rows of walks still running at {@link WALK_TIMEOUT_MS}, which the walk loop left behind. */
	stalls: string[];
	/** Deferred redraws: chain-repaired events, redraws a chain repair scheduled, and windows holding both schedulers. */
	redraws: { chainRepaired: number; runChain: number; shared: number };
	/** The orders a window holding a restoration and a chain repair together came from. */
	sharedWindows: string[];
	/** ORACLE_COUNT: the orders counted. */
	counted: number;
}

function eventClass(event: Conformance["events"][number]): string {
	switch (event.type) {
		case "refusal":
			return `refusal ${event.source} ${event.target}${event.accepted === false ? " late" : ""}`;
		case "claim":
			return `claim${event.controls?.length ? " control" : ""}${event.continuation ? " continuation" : ""}${event.ids.length === 0 ? " empty" : ""}`;
		case "enqueue":
			return `enqueue ${event.queue}`;
		case "entry":
			return `entry ${event.role ?? "input"} ${event.kind}`;
		case "model-call-start":
			return `model-call-start ${event.target}${event.stream ? ` ${event.stream}` : ""}${event.previousSummary ? " continued" : ""}`;
		case "queue-operation":
			return `queue-operation ${event.call.type}`;
		case "fold":
			return `fold ${event.disposition} ${event.route ?? ""}`.trim();
		case "transcript-reset":
			return `transcript-reset ${event.kind}${event.rollback ? " rollback" : ""}${event.load?.length ? " load" : ""}${event.publish ? " publish" : ""}`;
		case "side-call":
			return `side-call ${event.phase ?? event.kind}${event.compaction ? ` ${event.compaction.strategy}` : ""}`;
		case "derived":
			return `derived ${event.kind}`;
		case "hidden-take":
			return `hidden-take${event.owner ? " owned" : ""}`;
		default:
			return event.type;
	}
}

async function finish(c: Conformance): Promise<void> {
	await c.settle();
	await c.close();
}

function signatureOf(c: Conformance): string | undefined {
	if (!c.failure) return undefined;
	const failed = c.failure.event === undefined ? undefined : c.events[c.failure.event];
	return `${c.failure.class} ${c.failure.detail.replace(/\b[a-z]\d+\b/g, "#")} @${failed?.type ?? "-"}`;
}

function classOf(signature: string): string {
	return KNOWN.find(entry => entry.match.test(signature))?.label ?? "NEW";
}

async function cleanUp(): Promise<void> {
	const disposed = disposeTestSessions().catch((error: unknown) =>
		console.log(`cleanUp: disposeTestSessions rejected: ${error instanceof Error ? error.message : String(error)}`),
	);
	if ((await withDeadline(disposed, WALK_TIMEOUT_MS)) === STALLED)
		console.log(`cleanUp: disposeTestSessions still running after ${WALK_TIMEOUT_MS} ms`);
	vi.restoreAllMocks();
	restoreConformanceSeams();
	AsyncJobManager.resetForTests();
}

/** Counts one finished execution into `result`. */
function record(result: Exploration, c: Conformance, started: number, seed?: number): Outcome | undefined {
	result.executions++;
	result.millis.push(performance.now() - started);
	for (const label of new Set(c.events.map(eventClass))) {
		result.coverage.set(label, (result.coverage.get(label) ?? 0) + 1);
	}
	const order = c.moves.map(moveLabel).join(",");
	for (const event of c.events) {
		if (event.type === "chain-repaired") result.redraws.chainRepaired++;
		else if (event.type === "transcript-redrawn") {
			if (event.scheduler === "run-chain") result.redraws.runChain++;
			if (event.restorations.length > 0 && event.chainRepairs > 0) {
				result.redraws.shared++;
				result.sharedWindows.push(order);
			}
		}
	}
	const signature = signatureOf(c);
	if (!signature) return undefined;
	const outcome: Outcome = { moves: c.moves, report: c.report(), signature, ...(seed !== undefined ? { seed } : {}) };
	result.failures.push(outcome);
	return outcome;
}

function bySignature(failures: readonly Outcome[]): Map<string, Outcome[]> {
	const groups = new Map<string, Outcome[]>();
	for (const failure of failures) {
		const group = groups.get(failure.signature) ?? [];
		group.push(failure);
		groups.set(failure.signature, group);
	}
	return groups;
}

/** Executions, failures, rate, and for deep and random runs failures by class and the cut-off. */
function stats(result: Exploration): string {
	const sorted = [...result.millis].sort((a, b) => a - b);
	const mean = sorted.reduce((sum, value) => sum + value, 0) / Math.max(sorted.length, 1);
	const p90 = sorted[Math.floor(sorted.length * 0.9)] ?? 0;
	const scope = RANDOM
		? `seed ${SEED}, walks ${WALKS.first}..${WALKS.first + WALKS.count - 1}, depth ${WALK_DEPTH.min}-${WALK_DEPTH.max}`
		: `shard ${SHARD.index}/${SHARD.count}`;
	const line = `${RANDOM ? "walks" : "executions"} ${result.executions}, failures ${result.failures.length}, stalls ${result.stalls.length}, mean ${mean.toFixed(1)} ms, p90 ${p90.toFixed(1)} ms, bounds ${JSON.stringify(RANDOM ? { items: BOUNDS.items, refusals: BOUNDS.refusals } : BOUNDS)}, ${scope}`;
	if (!DEEP && !RANDOM) return line;
	const classes: Record<string, number> = {};
	for (const failure of result.failures) {
		const label = classOf(failure.signature);
		classes[label] = (classes[label] ?? 0) + 1;
	}
	return `${line}, by class ${JSON.stringify(classes)}${result.cutOff ? ", cut off at the deadline" : ""}`;
}

/** The replay commands of a failure: its order, and for a walk the walk itself by its seed. */
function replayCommands(moves: readonly Move[], seed: number | undefined): string[] {
	const order = `ORACLE_DEEP=1 ORACLE_SCHEDULE='${moves.map(moveLabel).join(",")}' bun test ${TEST_FILE}`;
	if (seed === undefined) return [order];
	return [
		order,
		`ORACLE_RANDOM=1 ORACLE_WALK_SEED=${seed} ORACLE_ITEMS=${BOUNDS.items} ORACLE_REFUSALS=${BOUNDS.refusals} ORACLE_WALK_DEPTH_MIN=${WALK_DEPTH.min} ORACLE_WALK_DEPTH_MAX=${WALK_DEPTH.max} bun test ${TEST_FILE}`,
	];
}

/**
 * The running report of a deep or random run: its stats and, per signature, the shortest order seen so far. Rows are
 * `PARTIAL`, not `FAILURE`, so a reader merging finished shards counts each signature once.
 */
function progress(result: Exploration): void {
	const rows = [...bySignature(result.failures)].map(([signature, group]) => {
		const shortest = group.reduce((best, next) => (next.moves.length < best.moves.length ? next : best));
		return [
			"PARTIAL",
			group.length,
			classOf(signature),
			signature,
			shortest.moves.map(moveLabel).join(","),
			...(shortest.seed !== undefined ? [shortest.seed] : []),
		].join("\t");
	});
	console.log([`progress: ${stats(result)}, elapsed ${(performance.now() / 1000).toFixed(0)} s`, ...rows].join("\n"));
}

/**
 * The moves the schedule may take as its move `index`, in the shape of the selected region. An order ends at its
 * dispose, but in the region, whose move 4 after a move-3 dispose takes the refused entries.
 */
function scheduleMoves(c: Conformance, bounds: Bounds, index: number): Move[] {
	if (c.disposed && REGION === undefined) return [];
	const moves = enabledMoves(c, bounds);
	if (REGION === undefined || index > 1) return moves;
	return moves.filter(move =>
		index === 0 ? move.type === "enter" : move.type === "answer" && move.outcome === "tool-open",
	);
}

/**
 * Stateless DFS: each schedule replays on a fresh session; the first enabled move continues the same session. Every
 * shard walks the first {@link SPLIT} levels the same way and explores only the subtrees dealt to it; schedules that
 * end above that depth run on shard 0. A deep run reports as it goes and stops at its deadline. An order the selected
 * region does not hold (its entry left no call to keep open) is neither run nor counted.
 */
async function explore(bounds: Bounds, deadline: number): Promise<Exploration> {
	const result: Exploration = {
		executions: 0,
		failures: [],
		millis: [],
		coverage: new Map(),
		cutOff: false,
		stalls: [],
		redraws: { chainRepaired: 0, runChain: 0, shared: 0 },
		sharedWindows: [],
		counted: 0,
	};
	const pending: { prefix: Move[]; enabled: string[] }[] = [{ prefix: [], enabled: [] }];
	let subtree = 0;
	const mine = (): boolean => subtree++ % SHARD.count === SHARD.index;
	while (pending.length > 0) {
		if (DEEP && performance.now() > deadline) {
			result.cutOff = true;
			break;
		}
		const { prefix, enabled: expectedEnabled } = pending.pop()!;
		if (prefix.length === SPLIT && !mine()) continue;
		const started = performance.now();
		const c = await Conformance.create({ producerTools: DEEP });
		let owned = prefix.length >= SPLIT;
		let dealtAway = false;
		let inRegion = REGION === undefined;
		let orders = 1;
		try {
			for (const [index, move] of prefix.entries()) {
				if (index === prefix.length - 1) {
					const enabled = scheduleMoves(c, bounds, index).map(moveLabel);
					if (JSON.stringify(enabled) !== JSON.stringify(expectedEnabled)) {
						throw new Error(`nondeterministic replay at move ${index + 1}: ${enabled} != ${expectedEnabled}`);
					}
				}
				await c.perform(move);
			}
			const moves = [...prefix];
			while (moves.length < bounds.depth && !c.failure) {
				const enabled = scheduleMoves(c, bounds, moves.length);
				// Counting stops one move short of the bound: each move enabled there ends one order. The row names the
				// subtree, which shard `index % ORACLE_SHARDS` runs; shard 0 runs every order shorter than the split.
				if (COUNT && moves.length === bounds.depth - 1) {
					orders = Math.max(1, enabled.length);
					console.log(
						`SUBTREE\t${moves.length >= SPLIT ? subtree - 1 : 0}\t${moves.map(moveLabel).join(",")}\t${orders}`,
					);
					break;
				}
				if (enabled.length === 0) break;
				const labels = enabled.map(moveLabel);
				for (const alternative of enabled.slice(1).reverse())
					pending.push({ prefix: [...moves, alternative], enabled: labels });
				moves.push(enabled[0]!);
				await c.perform(enabled[0]!);
				if (moves.length === SPLIT) {
					owned = mine();
					if (!owned) {
						dealtAway = true;
						break;
					}
				}
			}
			inRegion ||= moves.length >= 2;
			if (!dealtAway && inRegion && (owned || SHARD.index === 0) && !COUNT) await finish(c);
		} catch (error) {
			if (!c.failure)
				c.failure = { class: "HARNESS", detail: error instanceof Error ? error.message : String(error) };
		}
		// A failure is reported wherever it falls, also before the selected region begins.
		if (!dealtAway && (owned || SHARD.index === 0) && (inRegion || c.failure)) {
			if (COUNT) result.counted += orders;
			if (!COUNT || c.failure) {
				record(result, c, started);
				if (DEEP && result.executions % REPORT_EVERY === 0) progress(result);
			}
		}
		await cleanUp();
	}
	return result;
}

/** A walk's own seed: its index mixed into the base seed (a splitmix32 finalizer), so one walk replays from its seed. */
function walkSeed(index: number): number {
	let z = (SEED + Math.imul(index + 1, 0x9e3779b9)) >>> 0;
	z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
	z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
	return (z ^ (z >>> 16)) >>> 0;
}

/** mulberry32: the walk's uniform draws in [0, 1), all from its seed. */
function draws(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), state | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

/**
 * One random walk: its depth and every move are drawn from its seed, each move among those enabled at that point.
 * The enabled list follows product state, so the same seed takes the same moves only while the session behaves the
 * same way. `created` receives the walk's session at once, so a stalled walk still shows its order.
 */
async function walk(
	seed: number,
	log?: (line: string) => void,
	created?: (c: Conformance) => void,
): Promise<Conformance> {
	const draw = draws(seed);
	const depth = WALK_DEPTH.min + Math.floor(draw() * (WALK_DEPTH.max - WALK_DEPTH.min + 1));
	const c = await Conformance.create({ producerTools: true, ...(log ? { log } : {}) });
	created?.(c);
	try {
		for (let step = 0; step < depth && !c.failure; step++) {
			const enabled = enabledMoves(c, BOUNDS);
			if (enabled.length === 0) break;
			await c.perform(enabled[Math.floor(draw() * enabled.length)]!);
		}
		await finish(c);
	} catch (error) {
		if (!c.failure) c.failure = { class: "HARNESS", detail: error instanceof Error ? error.message : String(error) };
	}
	return c;
}

/** The STALL row of a walk still running at {@link WALK_TIMEOUT_MS} (its index, or `replay`), with its moves so far. */
function stallRow(index: number | "replay", seed: number, c: Conformance | undefined): string {
	return ["STALL", index, seed, `walk past ${WALK_TIMEOUT_MS} ms`, c?.moves.map(moveLabel).join(",") ?? ""].join("\t");
}

/**
 * The shard's walk range in index order, reporting as it goes: one line per walk, `WALK` (index, seed, PASS, order),
 * for a failing walk `WALK-FAILURE` (index, seed, class, signature, order), and for a walk past
 * {@link WALK_TIMEOUT_MS} `STALL` (index, seed, bound, order so far), after which the loop goes on. The range ends early
 * at the deadline, which is how a time-budgeted shard ends.
 */
async function walks(deadline: number): Promise<Exploration> {
	const result: Exploration = {
		executions: 0,
		failures: [],
		millis: [],
		coverage: new Map(),
		cutOff: false,
		stalls: [],
		redraws: { chainRepaired: 0, runChain: 0, shared: 0 },
		sharedWindows: [],
		counted: 0,
	};
	for (let index = WALKS.first; index < WALKS.first + WALKS.count; index++) {
		if (performance.now() > deadline) {
			result.cutOff = true;
			break;
		}
		const seed = walkSeed(index);
		const started = performance.now();
		let live: Conformance | undefined;
		const c = await withDeadline(
			walk(seed, undefined, created => {
				live = created;
			}),
			WALK_TIMEOUT_MS,
		);
		if (c === STALLED) {
			const row = stallRow(index, seed, live);
			result.stalls.push(row);
			console.log(row);
			await cleanUp();
			continue;
		}
		const outcome = record(result, c, started, seed);
		const order = c.moves.map(moveLabel).join(",");
		await cleanUp();
		console.log(
			outcome
				? ["WALK-FAILURE", index, seed, classOf(outcome.signature), outcome.signature, order].join("\t")
				: ["WALK", index, seed, "PASS", order].join("\t"),
		);
		if (result.executions % REPORT_EVERY === 0) progress(result);
	}
	return result;
}

/**
 * Replays `moves` and returns its failure signature and report; undefined when a move is no longer possible or the
 * replay is still running at {@link WALK_TIMEOUT_MS}.
 */
async function replay(moves: readonly Move[]): Promise<{ signature: string | undefined; report: string } | undefined> {
	const run = async (): Promise<Conformance | undefined> => {
		const c = await Conformance.create({ producerTools: DEEP || RANDOM });
		try {
			for (const move of moves) {
				if (!enabledMoves(c, UNBOUNDED).some(candidate => moveLabel(candidate) === moveLabel(move)))
					return undefined;
				await c.perform(move);
			}
			await finish(c);
		} catch (error) {
			if (!c.failure)
				c.failure = { class: "HARNESS", detail: error instanceof Error ? error.message : String(error) };
		}
		return c;
	};
	try {
		const c = await withDeadline(run(), WALK_TIMEOUT_MS);
		if (c === STALLED || c === undefined) return undefined;
		return { signature: signatureOf(c), report: c.report() };
	} finally {
		await cleanUp();
	}
}

/**
 * Greedy one-move deletion until no single deletion keeps the same failure signature, or the deadline; each replay is
 * bounded by {@link WALK_TIMEOUT_MS}.
 */
async function minimize(outcome: Outcome, deadline: number): Promise<Outcome> {
	let best = outcome;
	for (let index = 0; index < best.moves.length && performance.now() < deadline;) {
		const moves = best.moves.filter((_, at) => at !== index);
		const shorter = await replay(moves);
		if (shorter?.signature === outcome.signature)
			best = { ...best, moves, report: shorter.report, signature: outcome.signature };
		else index++;
	}
	return best;
}

/**
 * The final report: stats, coverage, one counterexample per signature (minimized while the deadline allows) and the
 * tab-separated failure table, one `FAILURE` row per signature (count, class, signature, minimal moves, and for a
 * walk its seed), followed in deep and random runs by that row's replay commands. Returns the signatures no known
 * item matches.
 */
async function finalReport(result: Exploration, deadline: number): Promise<string[]> {
	const lines = [
		`stats: ${stats(result)}`,
		`redraws: chain-repaired ${result.redraws.chainRepaired}, run-chain redraws ${result.redraws.runChain}, windows with both schedulers ${result.redraws.shared}`,
		...result.sharedWindows.map(order => `SHARED-WINDOW\t${order}`),
		...(COUNT ? [`count: ${result.counted} orders, shard ${SHARD.index}/${SHARD.count}`] : []),
		"coverage (executions applying each event class):",
		...[...result.coverage.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([label, count]) => `  ${label}: ${count}`),
	];
	// One tab-separated line per signature, which a reader merges across shards by summing counts per signature.
	const table: string[] = [...result.stalls];
	const fresh: string[] = [...result.stalls];
	for (const [signature, group] of bySignature(result.failures)) {
		const shortest = group.reduce((best, next) => (next.moves.length < best.moves.length ? next : best));
		const shown = MINIMIZE
			? await minimize(shortest, DEEP || RANDOM ? deadline : Number.POSITIVE_INFINITY)
			: shortest;
		const known = classOf(signature);
		if (known === "NEW") fresh.push(signature);
		table.push(
			[
				"FAILURE",
				group.length,
				known,
				signature,
				shown.moves.map(moveLabel).join(","),
				...(shown.seed !== undefined ? [shown.seed] : []),
			].join("\t"),
		);
		if (DEEP || RANDOM)
			for (const command of replayCommands(shown.moves, shown.seed)) table.push(`REPLAY\t${command}`);
		lines.push(
			"",
			`COUNTEREXAMPLE x${group.length}: ${signature} (minimized ${shortest.moves.length} -> ${shown.moves.length} moves)${shortest.seed !== undefined ? `, walk seed ${shortest.seed}, walk order ${shortest.moves.map(moveLabel).join(",")}` : ""}`,
			shown.report,
		);
	}
	console.log([...lines, "", "failure table (count, class, signature, minimal moves):", ...table].join("\n"));
	return fresh;
}

// The adapter's startup self-test: a seam the runtime does not show fails every run.
beforeAll(async () => {
	const failure = await Conformance.selfTest();
	if (failure) throw new Error(`HARNESS startup self-test: ${failure}`);
});
afterEach(cleanUp);

// The restoration's ids rule: a tie keeps the earliest old record.
describe("acceptance-restored ids", () => {
	it("keep the earliest old record on a tie: [X, P] -> [P, X] restores [P]", () => {
		expect(restoredIds(["X", "P"], ["P", "X"])).toEqual(["P"]);
	});
});

/** `count` `setImmediate` hops: a control's own observation window, longer than the three quiet hops readiness starts with. */
async function hops(count: number): Promise<void> {
	for (let n = 0; n < count; n++) {
		const hop = Promise.withResolvers<void>();
		setImmediate(hop.resolve);
		await hop.promise;
	}
}

/** A one-shot hold on the next model call's pre-provider hooks (agent.ts 3108), released by the control. */
function holdNextModelCall(c: Conformance): { entered: Promise<void>; release: () => void } {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let armed = true;
	c.agent.addBeforeModelCallHook(async () => {
		if (!armed) return;
		armed = false;
		entered.resolve();
		await release.promise;
	});
	return { entered: entered.promise, release: () => release.resolve() };
}

/** Whether `work` is still running. */
function running(work: Promise<unknown>): () => boolean {
	let done = false;
	const end = (): void => {
		done = true;
	};
	work.then(end, end);
	return () => !done;
}

/** Whether `id`'s input was emitted and a model call carried it. */
function emittedAndCalled(c: Conformance, id: string): boolean {
	return (
		c.events.some(event => event.type === "input-emitted" && event.ids.includes(id)) &&
		c.events.some(event => event.type === "model-call-start" && event.ids.includes(id))
	);
}

function claimed(c: Conformance, id: string): boolean {
	return c.events.some(event => event.type === "claim" && event.ids.includes(id));
}

// Readiness only at a boundary. Each row holds a step a readiness read could pass over, and fails when the move,
// settle or close it watches comes back while that step is held.
describe("readiness only at a boundary", () => {
	it("a1: a move does not return while its run's model-call preparation is held", async () => {
		const c = await Conformance.create();
		const gate = holdNextModelCall(c);
		const move = c.perform({ type: "enter", route: "prompt" });
		const pending = running(move);
		await gate.entered;
		await hops(20);
		expect(pending()).toBe(true);
		expect(c.failure).toBeUndefined();
		gate.release();
		await move;
		expect(emittedAndCalled(c, "i01")).toBe(true);
		expect(c.openCall).toBe(true);
		await finish(c);
		expect(c.failure).toBeUndefined();
	});

	it("a2: settle does not fail while a run's model-call preparation is held", async () => {
		const c = await Conformance.create();
		const gate = holdNextModelCall(c);
		const move = c.perform({ type: "enter", route: "prompt" });
		await gate.entered;
		const settled = c.settle();
		const pending = running(settled);
		await hops(20);
		expect(pending()).toBe(true);
		expect(c.failure).toBeUndefined();
		gate.release();
		await Promise.all([move, settled]);
		expect(emittedAndCalled(c, "i01")).toBe(true);
		await c.close();
		expect(c.failure).toBeUndefined();
	});

	it("a3: close waits for the closing prompt's held preparation after a job and its stop continuation", async () => {
		const c = await Conformance.create();
		await c.perform({ type: "stop-hook" });
		await c.perform({ type: "enter", route: "job" });
		await c.settle();
		const gate = holdNextModelCall(c);
		const closing = c.close();
		const pending = running(closing);
		await gate.entered;
		await hops(20);
		expect(pending()).toBe(true);
		expect(c.failure).toBeUndefined();
		gate.release();
		await closing;
		expect(emittedAndCalled(c, "c01")).toBe(true);
		expect(c.failure).toBeUndefined();
	});

	it("yield: a move does not return while the delivery's post-prompt wait is held, and claims it after", async () => {
		const c = await Conformance.create();
		const hold = c.holdScheduledWait();
		const move = c.perform({ type: "enter", route: "yield" });
		const pending = running(move);
		await hops(20);
		expect(hold.delay()).toBeDefined();
		expect(pending()).toBe(true);
		expect(c.failure).toBeUndefined();
		expect(claimed(c, "i01")).toBe(false);
		hold.release();
		await move;
		expect(claimed(c, "i01")).toBe(true);
		await finish(c);
		expect(c.failure).toBeUndefined();
	});
});

/** Plays one named order through the conformance moves, then settles and closes it as the bound does. */
async function namedOrder(order: string): Promise<Conformance> {
	const c = await Conformance.create();
	for (const label of order.split(",")) await c.perform(parseMove(label));
	await finish(c);
	return c;
}

// Chain repairs through the conformance moves, the model checking the mapping end to end. A repair
// needs a reply accepted before a live move and finished after it; `answer done` finishes an open call exactly as
// `answer tool` does, so that order adds nothing. A restoration and a chain repair cannot share one redraw window
// through the moves: after the restoration every record of its chain is saved and shown, a later save repairs only
// after another history rebuild, and readiness lets no move land while the restoration's redraw is unsent.
describe("named chain-repair orders", () => {
	it("chain only: enter prompt,answer tool-open,reset branch,answer tool", async () => {
		const c = await namedOrder("enter prompt,answer tool-open,reset branch,answer tool");
		expect(c.failure).toBeUndefined();
		expect(c.events.filter(event => event.type === "chain-repaired")).toEqual([
			{ type: "chain-repaired", ids: ["i01"] },
		]);
		expect(c.events.filter(event => event.type === "transcript-redrawn")).toEqual([
			{ type: "transcript-redrawn", scheduler: "run-chain", restorations: [], chainRepairs: 1 },
		]);
	});

	it("both schedulers in separate windows: enter prompt,answer tool-open,reset navigate,answer tool-open,reset branch", async () => {
		const c = await namedOrder("enter prompt,answer tool-open,reset navigate,answer tool-open,reset branch");
		expect(c.failure).toBeUndefined();
		expect(c.events.filter(event => event.type === "chain-repaired")).toEqual([
			{ type: "chain-repaired", ids: ["i01"] },
		]);
		expect(c.events.filter(event => event.type === "transcript-redrawn")).toEqual([
			{ type: "transcript-redrawn", scheduler: "run-chain", restorations: [], chainRepairs: 1 },
			{ type: "transcript-redrawn", scheduler: "acceptance", request: "r2", restorations: ["r2"], chainRepairs: 0 },
		]);
	});
});

// A reload renames an item only for runs built after it. The live run keeps the original i01 in
// its private context across a navigation and back (agent.ts 2928-2933, agent-loop.ts 862-866), while the rebuilt
// public transcript holds the reload l01 (agent-session.ts 21878-21891); a run started after the reload sends l01.
describe("reload aliases across a live navigation", () => {
	it("the live run keeps its own input: enter prompt,answer tool-open,reset navigate,reset navigate-back", async () => {
		const c = await namedOrder("enter prompt,answer tool-open,reset navigate,reset navigate-back");
		const r2 = observed(c).find(event => event.type === "model-call-start" && event.id === "r2");
		expect(r2).toMatchObject({ ids: [], context: ["i01"], recordContext: ["i01", "a01", "u02"] });
		expect(failurePoint(c)).toBe("none");
	});

	it("a run started after the reload sends it: enter prompt,answer done,reset navigate,reset navigate-back,enter prompt", async () => {
		const c = await namedOrder("enter prompt,answer done,reset navigate,reset navigate-back,enter prompt");
		expect(c.failure).toBeUndefined();
		const r2 = observed(c).find(event => event.type === "model-call-start" && event.id === "r2");
		expect(r2).toMatchObject({ ids: ["i02"], context: ["l01", "i02"] });
	});
});

// A manual compaction refused at its memory check writes no entry: its refusal reaches the model as the side
// operation's terminal refusal, with an identity once the session accepted it.
describe("memory-refused compaction", () => {
	it("enter prompt,answer done,arm memory,side compact", async () => {
		const c = await namedOrder("enter prompt,answer done,arm memory,side compact");
		expect(failurePoint(c)).toBe("none");
		expect(observed(c).filter(event => event.type === "refusal")).toEqual([
			{ type: "refusal", kind: "terminal", id: "f1", source: "memory", target: "side", sideId: "op01" },
		]);
	});
});

/**
 * Plays `prefix`, then `reset new` aborts the open call while disconnected; with `text` the call first streams a
 * text-only partial and stays open ({@link Conformance.openTextReply}).
 */
async function abortedReply(prefix: string, text?: { responseId?: string | null }): Promise<Conformance> {
	const c = await Conformance.create();
	for (const label of prefix.split(",")) await c.perform(parseMove(label));
	if (text) await c.openTextReply(text);
	await c.perform(parseMove("reset new"));
	await finish(c);
	return c;
}

function savedRecord(c: Conformance, id: string): Conformance["events"] {
	return c.events.filter(event => event.type === "record-saved" && event.id === id);
}

/** Where the run failed: `none`, `save <id>` for a rejected save, or the failure's class and detail. */
function failurePoint(c: Conformance): string {
	if (!c.failure) return "none";
	const event = c.failure.event === undefined ? undefined : c.events[c.failure.event];
	return event?.type === "record-saved" ? `save ${event.id}` : `${c.failure.class} ${c.failure.detail}`;
}

// A disconnected save of an aborted reply names its request: a stamped (odd) call's copy by
// the response ID the loop's copy of the streamed partial keeps, an unstamped one by the one call the disconnect's abort
// ended. The disconnect also saves the synthetic result of each call of the cut-short reply, which the model accepts.
describe("aborted reply attribution", () => {
	it("stamped, with tool calls: enter prompt,answer tool-open,reset new", async () => {
		const c = await abortedReply("enter prompt,answer tool-open");
		expect(savedRecord(c, "a01")).toMatchObject([{ record: { request: "r1", toolCalls: ["probe-r1"] } }]);
		expect(savedRecord(c, "u02")).toMatchObject([
			{ record: { role: "toolResult", request: "r1", toolCall: "probe-r1", nonblankText: true } },
		]);
		expect(failurePoint(c)).toBe("none");
	});

	it("unstamped, with tool calls: enter prompt,answer tool,answer tool-open,reset new", async () => {
		const c = await abortedReply("enter prompt,answer tool,answer tool-open");
		expect(savedRecord(c, "a03")).toMatchObject([{ record: { request: "r2", toolCalls: ["probe-r2"] } }]);
		expect(savedRecord(c, "u04")).toMatchObject([
			{ record: { role: "toolResult", request: "r2", toolCall: "probe-r2", nonblankText: true } },
		]);
		expect(failurePoint(c)).toBe("none");
	});

	it("stamped, text only: enter prompt, a text partial, reset new", async () => {
		const c = await abortedReply("enter prompt", {});
		expect(failurePoint(c)).toBe("none");
		expect(savedRecord(c, "a01")).toMatchObject([{ record: { request: "r1", text: true } }]);
	});

	it("unstamped, text only: enter prompt,answer tool, a text partial, reset new", async () => {
		const c = await abortedReply("enter prompt,answer tool", {});
		expect(failurePoint(c)).toBe("none");
		expect(savedRecord(c, "a03")).toMatchObject([{ record: { request: "r2", text: true } }]);
	});

	it("a partial whose response ID names no call fails HARNESS", async () => {
		const c = await abortedReply("enter prompt", { responseId: "response-none" });
		expect(failurePoint(c)).toBe("HARNESS saved aborted reply response-none matches no provider call");
	});

	it("an unstamped partial of a stamped call fails HARNESS", async () => {
		const c = await abortedReply("enter prompt", { responseId: null });
		expect(failurePoint(c)).toBe("HARNESS saved aborted reply with no response id matches no unstamped aborted call");
	});
});

function extensionEntries(c: Conformance): number[] {
	return c.events.flatMap((event, index) =>
		event.type === "entry-appended" && event.row.type === "custom" && event.row.customType === EXTENSION_ENTRY_TYPE
			? [index]
			: [],
	);
}

// An extension's custom entry at the leaf mid-run, through the public `appendEntry`: the chain repair
// keeps its order and leaf rules, once at a quiet point (the move) and once while the reply's save is queued.
describe("extension entry at the leaf", () => {
	it("enter prompt,answer tool-open,append entry,reset branch,answer tool", async () => {
		const c = await namedOrder("enter prompt,answer tool-open,append entry,reset branch,answer tool");
		expect(failurePoint(c)).toBe("none");
		expect(extensionEntries(c)).toHaveLength(1);
		expect(c.events.filter(event => event.type === "chain-repaired")).toEqual([
			{ type: "chain-repaired", ids: ["i01"] },
		]);
	});

	it("enter prompt,answer tool-open,reset branch,answer tool, the entry appended while the reply's save is queued", async () => {
		const c = await Conformance.create();
		for (const label of ["enter prompt", "answer tool-open", "reset branch"]) await c.perform(parseMove(label));
		c.appendEntryAtNextMessageEnd();
		await c.perform(parseMove("answer tool"));
		await finish(c);
		expect(failurePoint(c)).toBe("none");
		const [entry] = extensionEntries(c);
		const save = c.events.findIndex(event => event.type === "record-saved" && event.id === "a01");
		expect(entry).toBeLessThan(save);
		expect(c.events.filter(event => event.type === "chain-repaired")).toEqual([
			{ type: "chain-repaired", ids: ["i01"] },
		]);
	});
});

/** The events of `c` loosely typed, for the events the model's typed unions do not name. */
function observed(c: Conformance): readonly Record<string, unknown>[] {
	return c.events as unknown as readonly Record<string, unknown>[];
}

/** The index of the first event of `type`, or -1. */
function first(c: Conformance, type: string): number {
	return observed(c).findIndex(event => event.type === type);
}

/** Events of `type` from index `from` on. */
function after(c: Conformance, from: number, ...types: string[]): Record<string, unknown>[] {
	return observed(c)
		.slice(Math.max(from, 0))
		.filter(event => types.includes(event.type as string));
}

/** The last `entry-refused` of `c`. */
function lastRefusal(c: Conformance): Record<string, unknown> | undefined {
	return observed(c).findLast(event => event.type === "entry-refused");
}

/** Nothing journaled and no provider call after the seal, and no main provider call after the onset. */
function quietAfterDispose(c: Conformance): void {
	expect(after(c, first(c, "dispose-sealed"), "entry-appended", "record-saved")).toEqual([]);
	expect(after(c, first(c, "dispose-begun"), "model-call-start")).toEqual([]);
}

/** The `model_usage` rows of `c` with their places among its events: the adapter normalizes them to `other` rows. */
function usageRows(c: Conformance): { at: number; event: Record<string, unknown> }[] {
	return observed(c).flatMap((event, at) => {
		const row = event.row as { type?: string; entryType?: string } | undefined;
		return event.type === "entry-appended" && row?.type === "other" && row.entryType === "model_usage"
			? [{ at, event }]
			: [];
	});
}

/**
 * `enter prompt,answer done`, then side move `side` whose next request a row holds across dispose's onset and
 * releases in the dispose pause. Returns the held request's ID.
 */
async function sideRequestAcrossOnset(side: string): Promise<{ c: Conformance; request: string }> {
	const c = await Conformance.create();
	for (const label of ["enter prompt", "answer done"]) await c.perform(parseMove(label));
	const pause = c.armDisposePause();
	const hold = c.holdNextSideRequest();
	const running = c.perform(parseMove(side));
	const request = await hold.reached;
	const disposing = c.perform({ type: "dispose" });
	await pause.reached;
	hold.release();
	await Promise.all([running, disposing]);
	await pause.release();
	await finish(c);
	return { c, request };
}

// The dispose move's lifecycle orders: onset, the open call's own abort, the saves
// of the drain, then the seal and the final release; the order ends sealed with no closing prompt.
describe("dispose move", () => {
	it("N9: enter prompt,dispose ends the written, unstarted call as stopped", async () => {
		const c = await namedOrder("enter prompt,dispose");
		expect(failurePoint(c)).toBe("none");
		expect(after(c, first(c, "dispose-begun"), "request-end", "call-aborted")).toEqual([
			{ type: "request-end", request: "r1", outcome: "stopped" },
		]);
		quietAfterDispose(c);
	});

	it("partial reply: enter prompt,answer tool-open,dispose saves the aborted reply and its result before the seal", async () => {
		const c = await namedOrder("enter prompt,answer tool-open,dispose");
		expect(failurePoint(c)).toBe("none");
		const begun = first(c, "dispose-begun");
		const aborted = observed(c).findIndex(event => event.type === "call-aborted" && event.request === "r1");
		const sealed = first(c, "dispose-sealed");
		expect(begun).toBeGreaterThanOrEqual(0);
		expect(aborted).toBeGreaterThan(begun);
		expect(sealed).toBeGreaterThan(aborted);
		for (const id of ["a01", "u02"]) {
			const save = observed(c).findIndex(event => event.type === "record-saved" && event.id === id);
			expect(save).toBeGreaterThan(aborted);
			expect(save).toBeLessThan(sealed);
		}
		// No assistant message or pending tool call is saved on the branch yet: no session exit entry.
		expect(
			after(c, begun, "entry-appended").filter(event => JSON.stringify(event.row).includes("session_exit")),
		).toEqual([]);
		quietAfterDispose(c);
	});

	it("N6: enter prompt,answer tool,answer tool-open,dispose saves the aborted reply under the session exit entry", async () => {
		const c = await namedOrder("enter prompt,answer tool,answer tool-open,dispose");
		expect(failurePoint(c)).toBe("none");
		const begun = first(c, "dispose-begun");
		const [exit] = after(c, begun, "entry-appended").filter(event =>
			JSON.stringify(event.row).includes("session_exit"),
		);
		expect(exit).toBeDefined();
		expect(observed(c).some(event => event.type === "call-aborted" && event.request === "r2")).toBe(true);
		const reply = after(c, begun, "entry-appended").find(
			event => (event.binding as { id?: string } | null)?.id === "a03",
		);
		expect(reply?.parent).toBe(exit?.entry);
		quietAfterDispose(c);
	});

	it("N3: enter prompt,answer tool-open,enter followUp,dispose clears the queued follow-up at the onset", async () => {
		const c = await namedOrder("enter prompt,answer tool-open,enter followUp,dispose");
		expect(failurePoint(c)).toBe("none");
		expect(c.agent.peekFollowUpQueue()).toEqual([]);
		quietAfterDispose(c);
	});

	it("N7: arm admission,enter prompt,dispose ends sealed with the hold standing and no closing prompt", async () => {
		const c = await namedOrder("arm admission,enter prompt,dispose");
		expect(failurePoint(c)).toBe("none");
		expect(JSON.stringify(c.events)).not.toContain("c01");
		expect(first(c, "dispose-sealed")).toBeGreaterThan(first(c, "dispose-begun"));
	});

	// N5: a side turn parked before dispose may finish the request it already has open;
	// after the seal its release lets that request complete, and the check before the turn's next round refuses it
	// with the disposed error (agent-session.ts 20422-20424, 20196): `side-call{phase:"disposed"}`, no
	// further side request, nothing saved. The turn passes no `purpose`, so it journals no usage (20236-20237).
	it("N5: a side turn parked before dispose completes its open request after the seal, then its next round is refused", async () => {
		const c = await namedOrder("enter prompt,answer done,side ephemeral-hold,dispose,side release");
		expect(failurePoint(c)).toBe("none");
		expect(after(c, first(c, "dispose-sealed"), "take", "side-call", "model-call-start")).toMatchObject([
			{ type: "take" },
			{ type: "side-call", kind: "ephemeral-turn", phase: "disposed", message: DISPOSED },
		]);
		expect(usageRows(c)).toEqual([]);
		quietAfterDispose(c);
	});

	// U: a /btw request open at dispose's onset settles in the dispose pause, where the turn
	// journals its usage (agent-session.ts 20343-20345, 20391): one `model_usage` row before the seal, bound
	// to that request, its operation and its driven call. A /btw turn has one round here, since its read tools are not
	// the harness factory's (20240-20245), so what the disposed check refuses next is its promotion (21391).
	it("U: a /btw request open at the onset settles in the dispose pause: one usage row before the seal, then its promotion is refused", async () => {
		const { c, request } = await sideRequestAcrossOnset("side btw");
		expect(failurePoint(c)).toBe("none");
		const begun = first(c, "dispose-begun");
		const start = observed(c).findIndex(event => event.type === "model-call-start" && event.id === request);
		expect(start).toBeGreaterThanOrEqual(0);
		expect(start).toBeLessThan(begun);
		const call = observed(c).find(event => event.type === "driven-call-start" && event.kind === "btw")?.call;
		const [row, ...more] = usageRows(c);
		expect(more).toEqual([]);
		expect(row?.event).toMatchObject({
			usageRequest: request,
			usageSideId: observed(c)[start]?.sideId,
			usageCall: call,
		});
		expect(row?.at).toBeGreaterThan(begun);
		expect(row?.at).toBeLessThan(first(c, "dispose-sealed"));
		expect(after(c, row?.at ?? 0, "side-call", "model-call-start")).toMatchObject([
			{ type: "side-call", kind: "ephemeral-turn", phase: "disposed", message: DISPOSED },
		]);
		quietAfterDispose(c);
	});

	// A compaction or handoff dispose cancels before its entry. Its first request, held
	// across the onset, settles in the dispose pause and journals its usage (session-maintenance.ts 5195-5204,
	// compaction/handoff.ts 196-200) as a forward row; the owner check then refuses the closing session
	// (session-maintenance.ts 998-999, 1005-1008), so it throws CompactionCancelledError and writes no entry. Its end
	// is reported: the side-call unscoped with its silent call, its buffered requests in their real order, the
	// disposed close, then the call's end. No compact-history and no record-saved.
	for (const kind of ["compact", "handoff"] as const) {
		it(`${kind} cancelled by dispose: one usage row before the seal, then its end in order, no entry`, async () => {
			const { c, request } = await sideRequestAcrossOnset(`side ${kind}`);
			expect(failurePoint(c)).toBe("none");
			const begun = first(c, "dispose-begun");
			const sealed = first(c, "dispose-sealed");
			const [row, ...more] = usageRows(c);
			expect(more).toEqual([]);
			expect(row?.at).toBeGreaterThan(begun);
			expect(row?.at).toBeLessThan(sealed);
			const { usageRequest, usageSideId: sideId, usageCall: call } = row?.event ?? {};
			expect(usageRequest).toBe(request);
			expect(call).toBeDefined();
			const ending = observed(c)
				.slice((row?.at ?? 0) + 1)
				.filter(
					event =>
						event.id === sideId || event.sideId === sideId || event.request === request || event.call === call,
				);
			expect(ending).toEqual([
				{
					type: "side-call",
					id: sideId,
					kind: "compaction",
					compactionOwner: "manual",
					compactionRoute: "direct",
					call,
					startedDisposed: false,
				},
				expect.objectContaining({ type: "model-call-start", id: request, sideId, startedDisposed: false }),
				expect.objectContaining({ type: "payload-sent", request }),
				expect.objectContaining({ type: "take", request }),
				{ type: "side-call", id: sideId, kind: "compaction", phase: "disposed", message: "Compaction cancelled" },
				{ type: "driven-call-end", call },
			]);
			expect(
				after(c, 0, "entry-appended").filter(event => (event.row as { type?: string }).type === "compaction"),
			).toEqual([]);
			expect(after(c, begun, "entry")).toEqual([]);
			expect(after(c, sealed, "entry-appended", "record-saved", "model-call-start")).toEqual([]);
		});
	}

	// A branch summary whose request is held across dispose's onset. The onset
	// aborts the summary (agent-session.ts 10076), but the fake provider, like a stream that ignores the
	// signal, answers the request normally in the dispose pause, where it journals its usage (21759). The result check
	// (21765) ends the navigation with {cancelled:true, aborted:true}: the tree stays as it was and no summary is saved.
	// The op closes as disposed, with no message.
	it("branch summary aborted by dispose: one usage row before the seal, tree unchanged, op closed disposed", async () => {
		const { c, request } = await sideRequestAcrossOnset("side branch-summary");
		expect(failurePoint(c)).toBe("none");
		const begun = first(c, "dispose-begun");
		const [row, ...more] = usageRows(c);
		expect(more).toEqual([]);
		expect(row?.at).toBeGreaterThan(begun);
		expect(row?.at).toBeLessThan(first(c, "dispose-sealed"));
		const { usageRequest, usageSideId: sideId, usageCall: call } = row?.event ?? {};
		expect(usageRequest).toBe(request);
		expect(call).toBe(
			observed(c).find(event => event.type === "driven-call-start" && event.kind === "branch-summary")?.call,
		);
		expect(
			after(c, row?.at ?? 0, "side-call", "driven-call-end", "transcript-reset").filter(
				event => event.id === sideId || event.call === call || event.type === "transcript-reset",
			),
		).toEqual([
			{ type: "side-call", id: sideId, kind: "branch-summary", call, phase: "disposed" },
			{ type: "driven-call-end", call },
		]);
		expect(
			after(c, 0, "entry-appended").filter(event => (event.row as { type?: string }).type === "branch_summary"),
		).toEqual([]);
		quietAfterDispose(c);
	});

	// A person's cancel of a branch summary whose request is held: the cancel seam reports
	// `abort{target:"sides"}` and calls `abortBranchSummary()` (agent-session.ts 19168-19170), as the TUI's
	// interrupt key does, with no session abort. The held request then answers normally, as a stream that ignores the
	// signal would, and journals its usage (21759); the result check (21765) ends the navigation with
	// {cancelled:true, aborted:true}: the tree stays as it was and no summary is saved. The op closes as cancelled.
	it("branch summary cancelled by its user: one usage row, tree unchanged, op closed cancelled", async () => {
		const c = await Conformance.create();
		for (const label of ["enter prompt", "answer done"]) await c.perform(parseMove(label));
		const hold = c.holdNextSideRequest();
		const summarizing = c.perform(parseMove("side branch-summary"));
		const request = await hold.reached;
		c.cancelBranchSummary();
		hold.release();
		await summarizing;
		await finish(c);
		expect(failurePoint(c)).toBe("none");
		const start = observed(c).findIndex(event => event.type === "model-call-start" && event.id === request);
		const cancel = observed(c).findIndex(event => event.type === "abort" && event.target === "sides");
		expect(start).toBeGreaterThanOrEqual(0);
		expect(cancel).toBeGreaterThan(start);
		const sideId = observed(c)[start]?.sideId;
		expect(observed(c)[cancel]).toEqual({ type: "abort", target: "sides", sideIds: [sideId] });
		const call = observed(c).find(
			event => event.type === "driven-call-start" && event.kind === "branch-summary",
		)?.call;
		const [row, ...more] = usageRows(c);
		expect(more).toEqual([]);
		expect(row?.event).toMatchObject({ usageRequest: request, usageSideId: sideId, usageCall: call });
		expect(row?.at).toBeGreaterThan(cancel);
		expect(
			after(c, row?.at ?? 0, "side-call", "driven-call-end", "transcript-reset").filter(
				event => event.id === sideId || event.call === call || event.type === "transcript-reset",
			),
		).toEqual([
			{ type: "side-call", id: sideId, kind: "branch-summary", call, phase: "cancelled" },
			{ type: "driven-call-end", call },
		]);
		expect(after(c, 0, "transcript-reset")).toEqual([]);
		expect(
			after(c, 0, "entry-appended").filter(event => (event.row as { type?: string }).type === "branch_summary"),
		).toEqual([]);
		expect(after(c, 0, "abort-requested")).toEqual([]);
	});

	it("N1a: a person prompt in the dispose's own step is refused at its entry", async () => {
		const c = await Conformance.create();
		for (const label of ["enter prompt", "answer done"]) await c.perform(parseMove(label));
		await c.disposeWith("prompt");
		await finish(c);
		expect(failurePoint(c)).toBe("none");
		expect(lastRefusal(c)).toMatchObject({ completion: { kind: "return", value: true }, handBack: {} });
		quietAfterDispose(c);
	});

	it("N1d: with the old call open, a prompt in the dispose's own step is refused, not busy", async () => {
		const c = await Conformance.create();
		for (const label of ["enter prompt", "answer tool-open"]) await c.perform(parseMove(label));
		await c.disposeWith("prompt");
		await finish(c);
		expect(failurePoint(c)).toBe("none");
		expect(lastRefusal(c)).toMatchObject({ completion: { kind: "return", value: true }, handBack: {} });
		quietAfterDispose(c);
	});
});

/** `enter prompt,answer done`, the dispose held at its pause while `act` runs, then the pause's release (N1, N11). */
async function duringPause(act: (c: Conformance) => Promise<void>): Promise<Conformance> {
	const c = await Conformance.create();
	for (const label of ["enter prompt", "answer done"]) await c.perform(parseMove(label));
	const pause = c.armDisposePause();
	await c.perform({ type: "dispose" });
	await pause.reached;
	await act(c);
	await pause.release();
	await finish(c);
	return c;
}

/** `enter prompt,answer done,dispose`, then `act` after the seal (N10, N11). */
async function afterSeal(act: (c: Conformance) => Promise<void>): Promise<Conformance> {
	const c = await Conformance.create();
	for (const label of ["enter prompt", "answer done", "dispose"]) await c.perform(parseMove(label));
	await act(c);
	await finish(c);
	return c;
}

const DISPOSED = "Session is disposed.";
const move = (label: string) => (c: Conformance) => c.perform(parseMove(label));
const refuse = (entry: Parameters<Conformance["refuse"]>[0]) => (c: Conformance) => c.refuse(entry);

/**
 * Each public entry after dispose's onset and the result the product gives it once disposed: the
 * `enter` routes and side moves as the region's move 4 makes them, the other calls through {@link Conformance.refuse}.
 */
const refusalRows: {
	name: string;
	act: (c: Conformance) => Promise<void>;
	completion: Record<string, unknown>;
	handBack?: Record<string, unknown>;
	check?: (c: Conformance, refusal: Record<string, unknown>) => void;
}[] = [
	{ name: "enter prompt", act: move("enter prompt"), completion: { kind: "return", value: true }, handBack: {} },
	{ name: "enter keyword", act: move("enter keyword"), completion: { kind: "return", value: true }, handBack: {} },
	{ name: "enter long", act: move("enter long"), completion: { kind: "return", value: true }, handBack: {} },
	{
		name: "enter followUps",
		act: move("enter followUps"),
		completion: { kind: "return", value: true },
		handBack: { followUps: [expect.any(String)] },
	},
	{
		name: "prompt with throwOnDrop",
		act: refuse({ api: "prompt", throwOnDrop: true }),
		completion: { kind: "reject", name: "PromptDroppedError" },
		handBack: {},
	},
	{ name: "enter custom", act: move("enter custom"), completion: { kind: "return", value: true }, handBack: {} },
	{
		name: "promptCustomMessage with throwOnDrop",
		act: refuse({ api: "promptCustomMessage", throwOnDrop: true }),
		completion: { kind: "reject", name: "PromptDroppedError" },
		handBack: {},
	},
	{ name: "enter followUp", act: move("enter followUp"), completion: { kind: "return-void" }, handBack: {} },
	{ name: "steer", act: refuse({ api: "steer" }), completion: { kind: "return-void" }, handBack: {} },
	{ name: "resume", act: refuse({ api: "resume" }), completion: { kind: "reject", name: "PromptDroppedError" } },
	{ name: "retry", act: refuse({ api: "retry" }), completion: { kind: "return", value: false } },
	{ name: "joinActiveTurn", act: refuse({ api: "joinActiveTurn" }), completion: { kind: "return", value: false } },
	{ name: "enter ext", act: move("enter ext"), completion: { kind: "reject", name: "PromptDroppedError" } },
	{ name: "enter own", act: move("enter own"), completion: { kind: "reject", name: "PromptDroppedError" } },
	...(["steer", "followUp", "aside"] as const).map(deliverAs => ({
		name: `sendUserMessage deliverAs ${deliverAs}`,
		act: refuse({ api: "sendUserMessage", deliverAs }),
		completion: { kind: "reject", name: "PromptDroppedError" },
	})),
	...([undefined, "steer", "followUp", "nextTurn", "aside"] as const).flatMap(deliverAs =>
		[true, false].map(triggerTurn => ({
			name: `sendCustomMessage deliverAs ${deliverAs ?? "none"} triggerTurn ${triggerTurn}`,
			act: refuse({ api: "sendCustomMessage", triggerTurn, ...(deliverAs ? { deliverAs } : {}) }),
			completion: { kind: "reject", name: "PromptDroppedError" },
		})),
	),
	{
		name: "sendCustomMessage through the extension",
		act: refuse({ api: "sendCustomMessage", triggerTurn: true, extension: true }),
		completion: { kind: "reject", name: "PromptDroppedError" },
		check: c =>
			expect(c.sendErrors).toMatchObject([{ action: "extension_send", error: { name: "PromptDroppedError" } }]),
	},
	{ name: "queueDeferredMessage", act: refuse({ api: "queueDeferredMessage" }), completion: { kind: "return-void" } },
	{
		name: "enter irc",
		act: move("enter irc"),
		completion: { kind: "reject", name: "Error", message: "Recipient session is disposed." },
	},
	{ name: "generateTitle", act: refuse({ api: "generateTitle" }), completion: { kind: "return", value: null } },
	...(["enter yield", "enter job"] as const).map(label => ({
		name: label,
		act: move(label),
		completion: { kind: "reject", name: "Error" },
		// The receipt's reason names its path.
		check: (_c: Conformance, refusal: Record<string, unknown>) =>
			expect((refusal.completion as { message: string }).message).toMatch(
				/^(Session is disposed\.|Yield queue entry became stale: oracle-e\d+)$/,
			),
	})),
	...(["side ephemeral", "side ephemeral-hold", "side btw", "side branch-summary"] as const).map(label => ({
		name: label,
		act: move(label),
		completion: { kind: "reject", name: "Error", message: DISPOSED },
	})),
	...(["side compact", "side snapcompact", "side handoff"] as const).map(label => ({
		name: label,
		act: move(label),
		completion: { kind: "reject", name: "CompactionCancelledError", message: DISPOSED },
	})),
	{
		name: "branchFromBtw",
		act: refuse({ api: "branchFromBtw" }),
		completion: { kind: "reject", name: "Error", message: DISPOSED },
	},
];

// Every public entry after dispose's onset is refused at its entry: during the pause the onset holds (N1b, N1c, N1e,
// N1f, N11) and after the seal (N10, N11), each with the result the model names, no provider call and nothing journaled
// after the seal.
describe("entries after dispose's onset", () => {
	for (const row of refusalRows) {
		for (const [when, play] of [
			["during the dispose pause", duringPause],
			["after the seal", afterSeal],
		] as const) {
			it(`${row.name} ${when}`, async () => {
				const c = await play(row.act);
				expect(failurePoint(c)).toBe("none");
				const refusal = lastRefusal(c);
				expect(refusal).toMatchObject({ completion: row.completion });
				if (row.handBack) expect(refusal?.handBack).toMatchObject(row.handBack);
				else expect(refusal?.handBack).toBeUndefined();
				if (refusal) row.check?.(c, refusal);
				quietAfterDispose(c);
			});
		}
	}
});

/** Waits by `setImmediate` hops until `ready()` holds; past `limit` hops the row fails, naming `what`. */
async function until(ready: () => boolean, what: string, limit = 5_000): Promise<void> {
	for (let n = 0; !ready(); n++) {
		if (n >= limit) throw new Error(`${what} did not come within ${limit} hops`);
		await hops(1);
	}
}

/** `id` was dropped in its setup: its own result says so, no claim names it, and nothing follows the onset. */
function expectSetupDropped(c: Conformance, id: string): void {
	expect(failurePoint(c)).toBe("none");
	expect(observed(c).find(event => event.type === "input-result" && event.id === id)).toMatchObject({
		outcome: "dropped",
	});
	expect(claimed(c, id)).toBe(false);
	quietAfterDispose(c);
}

// N2: input entered before dispose's onset whose setup is still running ends there. Its setup is
// held at the API key read (agent-session.ts 14662) and resumes after the onset, where the stale check right after it
// stops it (14663): the caller sees the drop, no claim names it and no model call follows.
describe("setup in progress at dispose's onset (N2)", () => {
	for (const route of ["prompt", "custom", "own", "ext"] as const) {
		it(`enter ${route}: its setup resumes during the dispose pause`, async () => {
			const c = await Conformance.create();
			const pause = c.armDisposePause();
			const setup = holdApiKey(c.session.modelRegistry);
			const entering = c.perform(parseMove(`enter ${route}`));
			await setup.reached;
			const disposing = c.perform({ type: "dispose" });
			await pause.reached;
			setup.release();
			await Promise.all([entering, disposing]);
			await pause.release();
			await finish(c);
			expectSetupDropped(c, "i01");
		});

		it(`enter ${route}: its setup resumes after the seal`, async () => {
			const c = await Conformance.create();
			const setup = holdApiKey(c.session.modelRegistry);
			const entering = c.perform(parseMove(`enter ${route}`));
			await setup.reached;
			const disposing = c.perform({ type: "dispose" });
			await until(() => first(c, "dispose-sealed") >= 0, "the seal with the setup held");
			setup.release();
			await Promise.all([entering, disposing]);
			await finish(c);
			expectSetupDropped(c, "i01");
		});
	}

	// The drop reason while disposed: a dropped custom prompt that owns follow-ups reports
	// `dropReason` SESSION_DISPOSED_DROP_REASON (agent-session.ts 899), which the product passes with that hand-back
	// (14019). Its follow-up goes back with it, and is never queued or claimed.
	it("custom prompt with follow-ups: its setup resumes after the seal, dropped with the disposed reason and its follow-up", async () => {
		const c = await Conformance.create();
		const setup = holdApiKey(c.session.modelRegistry);
		const entering = c.enterCustomWithFollowUps();
		await setup.reached;
		const disposing = c.perform({ type: "dispose" });
		await until(() => first(c, "dispose-sealed") >= 0, "the seal with the setup held");
		setup.release();
		await Promise.all([entering, disposing]);
		await finish(c);
		expectSetupDropped(c, "i01");
		expect(observed(c).find(event => event.type === "entry" && event.id === "i01")).toMatchObject({
			submission: { api: "custom", followUps: true },
		});
		expect(observed(c).find(event => event.type === "input-result" && event.id === "i01")).toMatchObject({
			dropReason: SESSION_DISPOSED_DROP_REASON,
		});
		expect(c.handedBackFollowUps("i01")).toEqual(["i02"]);
		expect(observed(c).filter(event => event.type === "enqueue" && event.id === "i02")).toEqual([]);
		expect(claimed(c, "i02")).toBe(false);
	});
});

// N4: a run started before dispose makes no model call after the onset. The probe tool's execution
// is held after its reply ended, across the dispose pause.
describe("old run across dispose's onset (N4)", () => {
	it("N4a: the tool ends during the pause, and the session gate stops the run's next call", async () => {
		const c = await Conformance.create();
		await c.perform(parseMove("enter prompt"));
		const pause = c.armDisposePause();
		const tool = c.holdNextToolExecution();
		const answering = c.perform(parseMove("answer tool"));
		await tool.reached;
		const disposing = c.perform({ type: "dispose" });
		await pause.reached;
		tool.release();
		await Promise.all([answering, disposing]);
		await pause.release();
		await finish(c);
		expect(failurePoint(c)).toBe("none");
		quietAfterDispose(c);
	});

	it("N4b: the Agent's abort reaches the running tool, and the run ends before another request", async () => {
		const c = await Conformance.create();
		await c.perform(parseMove("enter prompt"));
		const pause = c.armDisposePause();
		const tool = c.holdNextToolExecution();
		const answering = c.perform(parseMove("answer tool"));
		await tool.reached;
		const disposing = c.perform({ type: "dispose" });
		await pause.reached;
		const releasing = pause.release();
		await tool.aborted;
		tool.release();
		await Promise.all([answering, disposing, releasing]);
		await finish(c);
		expect(failurePoint(c)).toBe("none");
		quietAfterDispose(c);
	});
});

/** The write stayed held from before dispose's onset until after its seal, so what landed between them landed held. */
function heldThroughDrain(c: Conformance, report: ReturnType<Conformance["holdNextReportWrite"]>): void {
	const { reached, released } = report.span();
	expect(reached ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(first(c, "dispose-begun"));
	expect(released ?? -1).toBeGreaterThan(first(c, "dispose-sealed"));
}

/** Dispose sealed while the row still held the write: the row releases it only now. */
function releaseAfterSeal(c: Conformance, report: ReturnType<Conformance["holdNextReportWrite"]>): void {
	expect(first(c, "dispose-sealed")).toBeGreaterThanOrEqual(0);
	expect(report.span().released).toBeUndefined();
	report.release();
}

/** The `record-saved` events between dispose's onset and its seal, both of which must have come. */
function drainedSaves(c: Conformance): Record<string, unknown>[] {
	const begun = first(c, "dispose-begun");
	const sealed = first(c, "dispose-sealed");
	expect(begun).toBeGreaterThanOrEqual(0);
	expect(sealed).toBeGreaterThan(begun);
	return observed(c)
		.slice(begun, sealed)
		.filter(event => event.type === "record-saved");
}

/** The `record-saved` events of `id` in the whole order. */
function savesOf(c: Conformance, id: string): Record<string, unknown>[] {
	return observed(c).filter(event => event.type === "record-saved" && event.id === id);
}

/** The product's warning when a refusal report's write fails or its wait ends (agent-session.ts 7004). */
const REPORT_FAILED = "Failed to save refusal diagnostics";
/** The error of the write's own bound: the `timeout` literal (agent-session.ts 7000) withTimeout throws (async.ts 69). */
const REPORT_TIMED_OUT = "Timed out saving refusal diagnostics";

/**
 * The error message a reason-less abort gives through withTimeout (utils/src/async.ts 76, or 59 when the signal is
 * already aborted): the signal's reason when it is an Error, else the literal "Aborted". The onset's `abort()`
 * (agent-session.ts 10050) passes no reason, so the reason is the runtime's AbortError. The product logs only the
 * error's message (agent-session.ts 7004), so the name is checked here, on the row's own abort, not on the logged error.
 */
function abortMessage(): string {
	const controller = new AbortController();
	controller.abort();
	const reason: unknown = controller.signal.reason;
	expect(reason).toBeInstanceOf(Error);
	expect((reason as Error).name).toBe("AbortError");
	return (reason as Error).message;
}

/** A spy on the product logger's warn for one row: the `error` of each warning with `message`, or of every warning. */
function spyOnWarnings(): { errors: (message?: string) => unknown[]; restore: () => void } {
	const warn = vi.spyOn(logger, "warn");
	return {
		errors: message =>
			warn.mock.calls
				.filter(([text]) => message === undefined || text === message)
				.map(([, context]) => context?.error),
		restore: () => warn.mockRestore(),
	};
}

/** The onset's cancel ended the write's wait, not the write's own bound: one warning with the abort's error. */
function cancelEndedWait(warnings: ReturnType<typeof spyOnWarnings>): void {
	expect(warnings.errors(REPORT_FAILED)).toEqual([abortMessage()]);
	expect(warnings.errors()).not.toContain(REPORT_TIMED_OUT);
}

// N8 (D5): saves kept through the drain. A classifier refusal's report write (agent-session.ts 6561, its mkdir at 6991)
// is held, so every save queued behind it on the persistence tail (#queuePersistence, 6271-6281) waits. The onset
// cancels that wait (10050, the signal of the write's withTimeout at 7001), and the saves land in the drain, which awaits
// the tail (10375) before the seal (10413). Each held row keeps the write held until after the seal, so the saves of the
// drain land while it is held. The write's own bound (6989-7002) would also let the tail go with the mkdir held, so the
// row tells the two exits apart by the error of the product's warning (7004): the abort's, never the timeout's. The
// warning carries only the error's message, so the AbortError name is checked on the row's own abort.
describe("saves kept through dispose's drain (N8)", () => {
	// N8a: the plain classifier arm refuses with no tool
	// call, so the report is written and held. The refusal ends its run without draining asides (agent-loop.ts
	// 2071-2105), so the IRC message i02 is still pending at the onset: beginDispose's flush (10078; irc-bridge.ts
	// 409-414) records it as the onset's `dispose-irc` fold, and its save journals it (7403, 6540-6541) behind the held
	// write. The drain saves exactly [i02].
	it("N8a: saves queued behind a held refusal-report write land once, before the seal", async () => {
		const warnings = spyOnWarnings();
		try {
			const c = await Conformance.create();
			for (const label of ["enter prompt", "arm deferred-classifier"]) await c.perform(parseMove(label));
			const report = c.holdNextReportWrite();
			const firing = c.perform(parseMove("enter irc"));
			await report.writing;
			await c.perform({ type: "dispose" });
			await firing;
			releaseAfterSeal(c, report);
			await finish(c);
			expect(failurePoint(c)).toBe("none");
			heldThroughDrain(c, report);
			cancelEndedWait(warnings);
			expect(drainedSaves(c).map(event => event.id)).toEqual(["i02"]);
			expect(savesOf(c, "i02")).toHaveLength(1);
			quietAfterDispose(c);
		} finally {
			warnings.restore();
		}
	});

	// N8b: the onset's flush (10078) records the IRC message pending at the onset without a turn,
	// exactly once. Its save is queued inside beginDispose and runs on a later microtask, after `dispose-begun`; the
	// save's generation check (6529) passes because beginDispose moves the prompt and abort generations together
	// (10038-10039), and an IRC record is no one-run instruction (1327-1334, 6584).
	it("N8b: an IRC message pending at the onset is recorded by its flush, once, before the seal", async () => {
		const c = await namedOrder("enter prompt,enter irc,dispose");
		expect(failurePoint(c)).toBe("none");
		expect(savesOf(c, "i02")).toHaveLength(1);
		expect(drainedSaves(c).filter(event => event.id === "i02")).toHaveLength(1);
		quietAfterDispose(c);
	});

	// N8c: an acceptance after a live move queues its restoration behind the held write,
	// with the plain classifier arm as in N8a. The refusal ends run 1 (agent-loop.ts 2071-2105) and the queued follow-up
	// i02 starts run 2 while the write is held. With r2 written, `reset branch` moves the history live and marks i02 as
	// moved input (agent-session.ts 21300-21302, 6664-6673). `answer tool-open` has r2 accepted: i02's held events settle
	// (agent.ts 2346), their save returns at 6539, and onInputSent (agent.ts 2359) queues the restoration
	// (agent-session.ts 11017, 6711), which saves i02 (6724-6732). So behind the held write wait, in order: i02's event
	// save (no record), the restoration. It lands between the onset and the seal, ahead of the saves of r2's aborted
	// reply that dispose's abort (10298) queues later.
	it("N8c: a restoration queued behind a held refusal-report write lands once, in queue order, before the seal", async () => {
		const warnings = spyOnWarnings();
		try {
			const c = await Conformance.create();
			for (const label of ["enter prompt", "arm deferred-classifier"]) await c.perform(parseMove(label));
			const report = c.holdNextReportWrite();
			const firing = c.perform(parseMove("enter followUp"));
			await report.writing;
			await firing;
			for (const label of ["reset branch", "answer tool-open"]) await c.perform(parseMove(label));
			// The row's premise: r2 was accepted after the move, its restoration has not landed, and the write is still held.
			expect(failurePoint(c)).toBe("none");
			expect(observed(c).some(event => event.type === "take" && event.request === "r2")).toBe(true);
			expect(first(c, "acceptance-restored")).toBe(-1);
			expect(report.span().reached).toBeDefined();
			expect(report.span().released).toBeUndefined();
			await c.perform({ type: "dispose" });
			releaseAfterSeal(c, report);
			await finish(c);
			expect(failurePoint(c)).toBe("none");
			heldThroughDrain(c, report);
			cancelEndedWait(warnings);
			const restored = first(c, "acceptance-restored");
			expect(observed(c)[restored]).toMatchObject({ request: "r2" });
			expect(restored).toBeGreaterThan(first(c, "dispose-begun"));
			expect(restored).toBeLessThan(first(c, "dispose-sealed"));
			const saves = drainedSaves(c);
			const ids = saves.map(event => event.id);
			expect(new Set(ids).size).toBe(ids.length);
			const restoration = saves.filter(event => event.restoredFor === "r2");
			expect(restoration.map(event => event.id)).toContain("i02");
			expect(saves.slice(0, restoration.length)).toEqual(restoration);
			expect(savesOf(c, "i02")).toHaveLength(1);
			quietAfterDispose(c);
		} finally {
			warnings.restore();
		}
	});

	// W: an IRC wake that dispose's onset overtakes keeps its records without a turn
	// (agent-session.ts 2861-2864). Delivered and disposed in one step, the record would still wait in the
	// bridge (idle: the idle-wake queue, 2638; live: its interrupts, irc-bridge.ts 384) for the onset's flush (10078), as
	// in N8b. So the session is idle, the idle delivery window's wait is held, and the dispose starts inside the wake
	// once the window's close took the record (2703-2704, 2859): no run, the record kept once, before the seal.
	it("W: an IRC wake the onset overtakes keeps its record once, without a run, before the seal", async () => {
		const c = await Conformance.create();
		for (const label of ["enter prompt", "answer done"]) await c.perform(parseMove(label));
		const window = c.holdScheduledWait();
		const entering = c.perform(parseMove("enter irc"));
		await until(() => window.delay() !== undefined, "the idle delivery window");
		c.disposeAtNextIrcWake();
		window.release();
		await entering;
		await finish(c);
		expect(failurePoint(c)).toBe("none");
		expect(after(c, first(c, "dispose-begun"), "fold")).toMatchObject([
			{ ids: ["i02"], disposition: "record", route: "disposed-wake" },
		]);
		expect(claimed(c, "i02")).toBe(false);
		expect(savesOf(c, "i02")).toHaveLength(1);
		expect(drainedSaves(c).filter(event => event.id === "i02")).toHaveLength(1);
		quietAfterDispose(c);
	});
});

/**
 * One entry prepared across dispose's onset (rows Q, S, M, A): `prefix` played, the preparation held by `hold`, the
 * dispose started at the hold, then the hold released. Returns the order and the entry's completion.
 */
async function preparedAcrossOnset(
	prefix: string,
	route: Parameters<Conformance["enterPrepared"]>[0],
	hold: (c: Conformance) => { reached: Promise<void>; release: () => void },
): Promise<{ c: Conformance; completion: Record<string, unknown> }> {
	const c = await Conformance.create();
	for (const label of prefix.split(",")) await c.perform(parseMove(label));
	const held = hold(c);
	const entering = c.enterPrepared(route);
	await held.reached;
	const disposing = c.perform({ type: "dispose" });
	held.release();
	const completion = await entering;
	await disposing;
	await finish(c);
	return { c, completion };
}

/** The prepared entry `id` was dropped silently: no queue, no claim, no save, no call after the onset. */
function expectPreparedDropped(c: Conformance, id: string): void {
	expect(failurePoint(c)).toBe("none");
	expect(observed(c).filter(event => event.type === "enqueue" && event.id === id)).toEqual([]);
	expect(claimed(c, id)).toBe(false);
	expect(savesOf(c, id)).toEqual([]);
	quietAfterDispose(c);
}

// Input prepared across dispose's onset: each entry's preparation is held, dispose begins, and the
// release lets it resume; the session drops it silently. The model checks the cancelled setup, no run, no model or
// side call and nothing saved. No submission reports these routes' results, so each row asserts the caller's
// documented result from source.
describe("input prepared across dispose's onset (Q, S, M, A)", () => {
	const image = (c: Conformance) => c.holdNextImagePreparation();

	// Q: `steer` awaits `#queueUserMessage`, which returns false once disposed (agent-session.ts 15624-15631); `steer`
	// ignores that result and resolves void (15296-15301).
	it("Q: a person steer whose image preparation spans the onset resolves void and is never queued", async () => {
		const { c, completion } = await preparedAcrossOnset("enter prompt", "steer", image);
		expect(completion).toEqual({ kind: "return-void" });
		expectPreparedDropped(c, "i02");
	});

	// S: the synthetic branch of `followUp` returns once disposed (agent-session.ts 15372-15373): void.
	it("S: a synthetic follow-up whose image preparation spans the onset resolves void and is never queued", async () => {
		const { c, completion } = await preparedAcrossOnset("enter prompt", "synthetic-followUp", image);
		expect(completion).toEqual({ kind: "return-void" });
		expectPreparedDropped(c, "i02");
	});

	// M: `#dispatchCustomMessage` returns false once disposed (agent-session.ts 16617-16618). `PromptDroppedError` is
	// only for a call that starts after the onset (16458).
	it("M: a custom message whose image preparation spans the onset resolves false, not PromptDroppedError", async () => {
		const { c, completion } = await preparedAcrossOnset("enter prompt", "custom", image);
		expect(completion).toEqual({ kind: "return", value: false });
		expectPreparedDropped(c, "i02");
	});

	// A: a user-authored custom message that asks for a turn, held in its usage check (agent-session.ts 16244). The onset
	// aborts that check (10074), which then ends with false, so `#promptAgentInitiatedMessage` returns
	// "superseded" (16244) and `sendCustomMessage` redelivers it (16768), whose session-gone check returns false on the
	// closing session (16546, 16517-16523): no turn starts.
	it("A: a user-authored wake held in its usage check across the onset resolves false with no turn", async () => {
		const { c, completion } = await preparedAcrossOnset("enter prompt,answer done", "user-wake", d =>
			d.holdNextUsageCheck(),
		);
		expect(completion).toEqual({ kind: "return", value: false });
		expectPreparedDropped(c, "i02");
	});
});

describe("refusal-hold model conformance over the public session API", () => {
	const schedule = Bun.env.ORACLE_SCHEDULE;

	it.skipIf(schedule === undefined)("replays ORACLE_SCHEDULE and prints its events", async () => {
		const lines: string[] = [];
		// The boundary producers' tools join the session for a schedule that uses them, and for every deep-mode replay.
		const producerTools = DEEP || RANDOM || /\b(produce todo|answer edits|answer eval)\b/.test(schedule ?? "");
		const c = await Conformance.create({ log: line => lines.push(line), producerTools });
		for (const label of (schedule ?? "").split(",").filter(Boolean)) await c.perform(parseMove(label));
		await finish(c);
		// A deep-mode replay passes on a known signature, as its shard does.
		const signature = signatureOf(c);
		const known = signature === undefined ? undefined : KNOWN.find(entry => entry.match.test(signature))?.label;
		console.log(
			[...lines, "", c.report(), "", `classified: ${signature === undefined ? "PASS" : (known ?? "NEW")}`].join(
				"\n",
			),
		);
		if ((DEEP || RANDOM) && signature !== undefined) expect(known).toBeDefined();
		else expect(c.failure).toBeUndefined();
	});

	it.skipIf(!RANDOM || WALK_SEED === undefined || schedule !== undefined)(
		"replays the random walk of ORACLE_WALK_SEED and prints its events",
		async () => {
			const lines: string[] = [];
			let live: Conformance | undefined;
			const c = await withDeadline(
				walk(
					WALK_SEED ?? 0,
					line => lines.push(line),
					created => {
						live = created;
					},
				),
				WALK_TIMEOUT_MS,
			);
			if (c === STALLED) {
				console.log([...lines, "", stallRow("replay", WALK_SEED ?? 0, live)].join("\n"));
				expect(c).not.toBe(STALLED);
				return;
			}
			const signature = signatureOf(c);
			console.log(
				[
					...lines,
					"",
					`walk seed ${WALK_SEED}, order ${c.moves.map(moveLabel).join(",")}`,
					c.report(),
					"",
					`classified: ${signature === undefined ? "PASS" : classOf(signature)}`,
				].join("\n"),
			);
			if (signature !== undefined) expect(classOf(signature)).not.toBe("NEW");
		},
		TIMEOUT_MS,
	);

	// Failure mode: some order of person prompts, extension sends, IRC and background input, run refusals and
	// retry/resume sends a held item without its explicit owner, twice, out of order or not at all, or the session's
	// payloads, transcript or queues drift from what the hold allows.
	it.skipIf(schedule !== undefined || RANDOM || (Bun.env.ORACLE_DEPTH === undefined && REGION === undefined))(
		`every order${REGION ? ` of the ${REGION} region` : ""} up to depth ${BOUNDS.depth}, ${BOUNDS.items} items and ${BOUNDS.refusals} refusals conforms (set ORACLE_DEPTH or ORACLE_REGION)`,
		async () => {
			const deadline = performance.now() + DEADLINE_MS;
			const result = await explore(BOUNDS, deadline);
			const fresh = await finalReport(result, deadline);
			expect(DEEP ? fresh : [...bySignature(result.failures).keys()]).toEqual([]);
			// A deep shard the deadline cut off did not cover its bound.
			expect(result.cutOff).toBe(false);
		},
		TIMEOUT_MS,
	);

	it.skipIf(!RANDOM || WALK_SEED !== undefined || schedule !== undefined)(
		`random walks of ${WALK_DEPTH.min}-${WALK_DEPTH.max} moves conform`,
		async () => {
			const deadline = performance.now() + DEADLINE_MS;
			const result = await walks(deadline);
			expect(await finalReport(result, deadline)).toEqual([]);
		},
		TIMEOUT_MS,
	);
});
