/**
 * Speculative subagent launch for streamed batch `task` calls.
 *
 * While a `{ context, tasks[] }` call streams, {@link TaskLaunchSession} starts
 * each item's subagent as soon as that item's JSON object closes, instead of
 * waiting for the whole call. Dispatch refuses a batch call with a top-level
 * `isolated`, so once that key streams no new run is constructed and a start
 * still in progress (its run not constructed yet) is cancelled. A run
 * constructed before a trailing key, one waiting for a concurrency permit
 * included, can still begin executing before the call finishes; it is aborted
 * when the call finishes, and dispatch does not run it again. While the
 * session can isolate a child, an item with no `isolated` of its own waits for
 * the whole call ({@link TaskLaunchSessionOptions.isolationEnabled}). When the
 * call finishes streaming:
 *
 * - invalid call (parse/validation error) → every launched run is aborted;
 * - launched items differ from the finished call → every launched run is aborted;
 * - otherwise every item not launched yet starts too.
 *
 * Dispatch then adopts the runs whose spawn params still match
 * ({@link TaskLaunchSession.adopt}); anything unadopted is aborted when the
 * agent loop discards the session (blocked call, changed arguments, aborted
 * turn). Launches require host authorization (`authorizeLaunch`), which denies
 * whenever approval is not auto-allow or extension lifecycle handlers could
 * veto the call.
 */
import {
	canonicalJson,
	type AgentToolCall,
	type SpeculativeOperationSink,
	type SpeculativeToolReference,
	type ToolSpeculationAssessmentContext,
	type ToolSpeculationStreamSession,
} from "@oh-my-pi/pi-agent-core";
import type { TaskParams } from "./task-details";
import type { SpawnRun } from "./spawn-run";

/**
 * Incremental scanner over streamed batch-task argument JSON. Extracts the
 * top-level `context` string once it closes and every `tasks[]` element whose
 * object has closed; never parses the unfinished tail.
 */
export class BatchArgsScanner {
	#raw = "";
	#pos = 0;
	#depth = 0;
	#inString = false;
	#escaped = false;
	#stringStart = -1;
	/** At depth 1, the next string is a key (after `{` or `,`) rather than a value (after `:`). */
	#expectKey = false;
	#key: string | undefined;
	#inTasks = false;
	#itemStart = -1;
	#context: string | undefined;
	#items: Record<string, unknown>[] = [];
	#itemsOpened = 0;
	#malformed = false;
	#keys = new Set<string>();

	/** Shared `context`, once its string has closed. */
	get context(): string | undefined {
		return this.#context;
	}

	/** Closed `tasks[]` elements, in order. */
	get items(): readonly Record<string, unknown>[] {
		return this.#items;
	}

	/** `tasks[]` elements whose `{` has streamed, closed or not: the batch's spawn count so far. */
	get itemsOpened(): number {
		return this.#itemsOpened;
	}

	/** Input left the batch shape (non-object items, non-array `tasks`, unparsable item). */
	get malformed(): boolean {
		return this.#malformed;
	}

	/** Top-level keys whose name has closed, in any position. */
	get keys(): ReadonlySet<string> {
		return this.#keys;
	}

	/** Scan the streamed buffer; a buffer that does not extend the previous one restarts the scan. */
	feed(raw: string): void {
		if (!raw.startsWith(this.#raw)) this.#reset();
		this.#raw = raw;
		this.#scan(raw.slice(this.#pos));
	}

	/**
	 * Scan the next streamed chunk: {@link feed} of the buffer so far plus `delta`, without
	 * re-reading the buffer, so a whole stream costs time linear in its length.
	 */
	append(delta: string): void {
		this.#raw += delta;
		this.#scan(delta);
	}

	/** Scan `chunk`, the part of the buffer past the last scanned position. */
	#scan(chunk: string): void {
		const base = this.#pos;
		for (let offset = 0; offset < chunk.length && !this.#malformed; offset++) {
			const char = chunk[offset];
			const i = base + offset;
			if (this.#inString) {
				if (this.#escaped) this.#escaped = false;
				else if (char === "\\") this.#escaped = true;
				else if (char === '"') {
					this.#inString = false;
					// Only top-level strings matter; slicing a streamed (rope) buffer copies it.
					if (this.#depth === 1) this.#closeString(this.#raw.slice(this.#stringStart, i + 1));
				}
				continue;
			}
			const atItemLevel = this.#inTasks && this.#depth === 2;
			switch (char) {
				case '"':
					if (atItemLevel) this.#malformed = true;
					this.#inString = true;
					this.#stringStart = i;
					break;
				case "{":
				case "[":
					if (this.#depth === 0 && char !== "{") this.#malformed = true;
					if (this.#depth === 1 && !this.#expectKey && this.#key === "tasks") {
						if (char === "[") this.#inTasks = true;
						else this.#malformed = true;
					}
					if (atItemLevel) {
						if (char === "{") {
							this.#itemStart = i;
							this.#itemsOpened++;
						} else this.#malformed = true;
					}
					this.#depth++;
					if (this.#depth === 1) this.#expectKey = true;
					break;
				case "}":
				case "]":
					this.#depth--;
					if (this.#inTasks && this.#depth === 2 && char === "}")
						this.#closeItem(this.#raw.slice(this.#itemStart, i + 1));
					else if (this.#inTasks && this.#depth === 1) this.#inTasks = false;
					break;
				case ":":
					if (this.#depth === 1) this.#expectKey = false;
					break;
				case ",":
					if (this.#depth === 1) this.#expectKey = true;
					break;
				case " ":
				case "\n":
				case "\r":
				case "\t":
					break;
				default:
					// Scalars are only legal as values nested inside an item or beside `tasks`.
					if (atItemLevel) this.#malformed = true;
			}
		}
		this.#pos = this.#raw.length;
	}

	#closeString(literal: string): void {
		let value: unknown;
		try {
			value = JSON.parse(literal);
		} catch {
			this.#malformed = true;
			return;
		}
		if (this.#expectKey) {
			this.#key = typeof value === "string" ? value : undefined;
			if (this.#key !== undefined) this.#keys.add(this.#key);
		} else if (this.#key === "context" && typeof value === "string") {
			this.#context = value;
		}
	}

	#closeItem(literal: string): void {
		try {
			this.#items.push(JSON.parse(literal) as Record<string, unknown>);
		} catch {
			this.#malformed = true;
		}
	}

	#reset(): void {
		this.#pos = 0;
		this.#depth = 0;
		this.#inString = false;
		this.#escaped = false;
		this.#stringStart = -1;
		this.#expectKey = false;
		this.#key = undefined;
		this.#inTasks = false;
		this.#itemStart = -1;
		this.#context = undefined;
		this.#items = [];
		this.#itemsOpened = 0;
		this.#malformed = false;
		this.#keys = new Set();
	}
}

/** Task-tool operations a {@link TaskLaunchSession} drives. */
export interface TaskLauncher {
	/** Per-spawn params of a batch call (or streamed prefix), or undefined when it fails validation. */
	spawns(args: unknown): TaskParams[] | undefined;
	/** Preflight and start one spawn; undefined when it may not start early, or when `signal` aborted before its run was constructed. */
	start(toolCallId: string, spawn: TaskParams, index: number, signal: AbortSignal): Promise<SpawnRun | undefined>;
}

export interface TaskLaunchSessionOptions {
	sink: SpeculativeOperationSink;
	tool: SpeculativeToolReference;
	launcher: TaskLauncher;
	/**
	 * Whether this session could isolate a child (`task.isolation.enabled`, outside plan mode).
	 *
	 * While it can, only an item that carries its own `isolated` starts early. An item that leaves
	 * the field out is isolated or not by what the finished call says, and the launcher cannot read
	 * a top-level `isolated` that has not streamed yet: it rebuilds each prefix as
	 * `{ context, tasks }`. Starting such an item early writes in the user's checkout for a call
	 * that may be asking for isolation, so it starts at `finalize`, once the whole call has streamed.
	 */
	isolationEnabled: boolean;
	/** Called once when the session stops owning launches (adopted or discarded). */
	onClose: () => void;
}

/** One streamed `task` call's speculative launches; see the module docs. */
export class TaskLaunchSession implements ToolSpeculationStreamSession {
	/** The task tool routes adoption through its own session map, not the tool context. */
	readonly contextIndependent = true;
	readonly #options: TaskLaunchSessionOptions;
	readonly #scanner = new BatchArgsScanner();
	/** Canonical spawn params per planned index, set synchronously so reconciliation covers in-flight launches. */
	readonly #planned = new Map<number, string>();
	readonly #runs = new Map<number, SpawnRun>();
	/** Cancels starts still in progress: on close, and when a top-level `isolated` halts the call. */
	readonly #controller = new AbortController();
	#queue: Promise<void> = Promise.resolve();
	/** Launching stopped for good: authorization, preflight, or start refused an item, or the call carries a top-level `isolated`. */
	#halted = false;
	#closed = false;

	constructor(options: TaskLaunchSessionOptions) {
		this.#options = options;
	}

	update(toolCall: AgentToolCall, partialJson?: string): void {
		if (this.#closed || this.#halted || partialJson === undefined) return;
		const scanner = this.#scanner;
		scanner.feed(partialJson);
		// The rebuilt `{ context, tasks }` prefix below cannot carry a top-level `isolated`, which
		// dispatch refuses on a batch call: planning without it would start children unisolated. A
		// launch already past authorization may still be inside `launcher.start`, so the start signal
		// is aborted too; a run that already started is left for `finalize` to abort.
		if (scanner.keys.has("isolated")) {
			this.#halted = true;
			this.#controller.abort();
			return;
		}
		// Items are launchable only once `context` closed before them: every
		// spawn carries it, and a later `context` would change launched params.
		const context = scanner.context;
		if (scanner.malformed || context === undefined) return;
		const items = scanner.items;
		for (let index = 0; index < items.length; index++) {
			// The loop starts at 0 on every chunk, because an earlier item may still be waiting (see
			// `isolationEnabled`); an item already planned must not be planned again.
			if (this.#planned.has(index)) continue;
			// See `isolationEnabled`: an item that names no `isolated` of its own starts at `finalize`.
			if (this.#options.isolationEnabled && items[index]?.isolated === undefined) continue;
			const batch = { context, tasks: items.slice(0, index + 1) };
			const spawn = this.#options.launcher.spawns(batch)?.[index];
			if (!spawn) {
				this.#halted = true;
				return;
			}
			this.#schedule(toolCall, batch, spawn, index);
		}
	}

	/** The call finished streaming: abort on error or delta, else launch the remainder. */
	finalize(context: ToolSpeculationAssessmentContext): void {
		if (this.#closed) return;
		const spawns = this.#options.launcher.spawns(context.args);
		if (!spawns) {
			this.discard("finished task call is invalid");
			return;
		}
		if (!this.#matches(spawns)) {
			this.discard("finished task call differs from launched items");
			return;
		}
		if (this.#halted) return;
		// Every item the stream did not launch, which with `isolationEnabled` is every item that
		// carried no `isolated` of its own.
		for (let index = 0; index < spawns.length; index++) {
			if (this.#planned.has(index)) continue;
			this.#schedule(context.toolCall, context.args, spawns[index], index);
		}
	}

	matchesFinalArgs(args: Readonly<Record<string, unknown>>): boolean {
		const spawns = this.#options.launcher.spawns(args);
		return spawns !== undefined && this.#matches(spawns);
	}

	/**
	 * Hand every launched run whose spawn params equal `spawns[index]` to the
	 * dispatching call and abort the rest. Closes the session.
	 */
	async adopt(spawns: readonly TaskParams[]): Promise<Map<number, SpawnRun>> {
		await this.#queue;
		const adopted = new Map<number, SpawnRun>();
		if (this.#closed) return adopted;
		this.#close();
		for (const [index, run] of this.#runs) {
			const spawn = spawns[index];
			if (spawn && canonicalJson(spawn) === this.#planned.get(index)) adopted.set(index, run);
			else run.discard("task call changed after speculative launch");
		}
		this.#runs.clear();
		return adopted;
	}

	/** Dispatch finished without adopting: nothing launched may keep running. */
	commit(): void {
		this.discard("task call committed without adopting speculative launches");
	}

	discard(reason: string): void {
		if (this.#closed) return;
		this.#close();
		for (const run of this.#runs.values()) run.discard(reason);
		this.#runs.clear();
	}

	#close(): void {
		this.#closed = true;
		this.#controller.abort();
		this.#options.onClose();
	}

	#matches(spawns: readonly TaskParams[]): boolean {
		for (const [index, planned] of this.#planned) {
			const spawn = spawns[index];
			if (!spawn || canonicalJson(spawn) !== planned) return false;
		}
		return true;
	}

	/** Plan `index` now; authorize and start it behind the launches already queued, so ids and permits follow planning order. */
	#schedule(toolCall: AgentToolCall, args: Readonly<Record<string, unknown>>, spawn: TaskParams, index: number): void {
		this.#planned.set(index, canonicalJson(spawn));
		this.#queue = this.#queue.then(() => this.#launch(toolCall, args, spawn, index));
	}

	async #launch(
		toolCall: AgentToolCall,
		args: Readonly<Record<string, unknown>>,
		spawn: TaskParams,
		index: number,
	): Promise<void> {
		if (this.#closed || this.#halted) return;
		const { sink, tool, launcher } = this.#options;
		const authorization = (await sink.authorizeLaunch?.({ tool, toolCall, args })) ?? { allowed: false };
		// The wait is where a later chunk arrives: `update` may have halted the session since.
		if (this.#closed || this.#halted) return;
		if (!authorization.allowed) {
			this.#halted = true;
			return;
		}
		let run: SpawnRun | undefined;
		try {
			run = await launcher.start(toolCall.id, spawn, index, this.#controller.signal);
		} catch {
			run = undefined;
		}
		if (!run) {
			this.#halted = true;
			return;
		}
		if (this.#closed) {
			run.discard("speculative task launch closed while starting");
			return;
		}
		this.#runs.set(index, run);
	}
}
