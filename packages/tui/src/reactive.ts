/**
 * Fine-grained reactivity for TSX components: signals, lazy computeds,
 * effects, ownership and context.
 *
 * Updates are synchronous and glitch-free. A write marks direct observers
 * dirty and their dependents "check"; queued effects then pull their sources
 * in the order they were marked (each source marks its observers in the order
 * they subscribed; one that stopped reading it and came back is last), so a
 * computed reruns only when a source actually changed
 * and every effect sees a consistent graph. Writes inside {@link batch} (or
 * inside a running effect) flush once, when the outermost batch ends.
 *
 * Ownership. Every computation created while another runs is owned by it and
 * disposed before that owner reruns; {@link createRoot} opens a detached owner
 * that lives until its `dispose` is called. {@link onCleanup} runs when the
 * current owner reruns or is disposed.
 *
 * Invalidation epochs. An owner may carry an epoch signal (a mounted
 * {@link Root} does); value computations ({@link computed}, {@link effect},
 * host prop bindings) created under it read the epoch, so bumping it
 * re-derives every themed value without recreating structure.
 *
 * Errors. A computed whose run throws caches the error and rethrows it on
 * every read until a source changes, like a value. An effect's error
 * propagates to whoever triggered it; a flush still runs every queued
 * effect, then rethrows.
 *
 * @example
 * const count = signal(1);
 * const doubled = computed(() => count() * 2);
 * effect(() => log(doubled()));
 * count.set(2); // logs 4
 */

/** A tracked read of a reactive value. */
export type Accessor<T> = () => T;

/** A value, or an accessor that yields it (a reactive binding when passed as a prop or child). */
export type Reactive<T> = T | Accessor<T>;

/** Writable reactive state: call to read (tracked), `set`/`update` to write, `peek` to read untracked. */
export interface Signal<T> extends Accessor<T> {
	set(value: T): void;
	update(fn: (value: T) => T): void;
	peek(): T;
}

/** Equality deciding whether a write (or a recomputed value) notifies observers. */
export type Equals<T> = (previous: T, next: T) => boolean;

/** Options shared by {@link signal} and {@link computed}. */
export interface ReactiveOptions<T> {
	/** `false` notifies on every write; defaults to `Object.is`. */
	equals?: Equals<T> | false;
}

const CLEAN = 0;
const CHECK = 1;
const DIRTY = 2;
type State = typeof CLEAN | typeof CHECK | typeof DIRTY;

/** Upper bound on effect reruns in one flush; exceeding it means an effect writes what it reads. */
const MAX_FLUSH_RUNS = 100_000;

const kAccessor = Symbol("jsx.accessor");

type Observers = Computation<unknown> | Set<Computation<unknown>> | null;

interface Observable {
	/** Inline single observer; promotes to an insertion-ordered Set on the second distinct observer. */
	observers: Observers;
	/** Scratch mark: the run that last tracked it, or the resubscribe pass that last visited it. */
	stamp: number;
}

/** Only computeds need pulling. Signals are always current. */
type Source = Observable & ({ state?: never } | { state: State; refresh(): void });

/** A scope that owns computations, cleanups and context values. */
export class Owner {
	owner: Owner | null;
	owned: Owner[] | null = null;
	cleanups: (() => void)[] | null = null;
	context: Map<symbol, unknown> | null = null;
	/** Invalidation epoch inherited by value computations created under this owner. */
	epoch: Accessor<number> | null;
	disposed = false;

	constructor(owner: Owner | null) {
		this.owner = owner;
		this.epoch = owner?.epoch ?? null;
	}

	/** Dispose owned scopes and run cleanups (latest first), keeping the owner usable. */
	reset(): void {
		const owned = this.owned;
		if (owned !== null) {
			this.owned = null;
			for (let i = owned.length - 1; i >= 0; i--) owned[i]!.dispose();
		}
		const cleanups = this.cleanups;
		if (cleanups !== null) {
			this.cleanups = null;
			for (let i = cleanups.length - 1; i >= 0; i--) cleanups[i]!();
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.reset();
	}
}

/** Sentinel for an initial run before its first tracked read; never mutated or stored on a computation. */
const EMPTY_SOURCES: Source[] = [];

let currentOwner: Owner | null = null;
/** Reuse the last run's sources until the first different read. Null disables tracking. */
let currentSources: Source[] | null = null;
/** Length of the matching prefix, or -1 once collecting into a new list. */
let matched = 0;
/** Source of every stamp: run ids and resubscribe marks never repeat. */
let stampClock = 0;
/** Id of the running computation's run; a source stamped with it has already been read. */
let currentRun = 0;
let batchDepth = 0;
const pendingEffects: Computation<unknown>[] = [];

function addObserver(source: Source, observer: Computation<unknown>): void {
	const observers = source.observers;
	if (observers === null) {
		source.observers = observer;
	} else if (observers instanceof Set) {
		observers.add(observer);
	} else if (observers !== observer) {
		const set = new Set<Computation<unknown>>();
		set.add(observers);
		set.add(observer);
		source.observers = set;
	}
}

function removeObserver(source: Source, observer: Computation<unknown>): void {
	const observers = source.observers;
	if (observers === observer) {
		source.observers = null;
	} else if (observers instanceof Set) {
		observers.delete(observer);
		if (observers.size === 0) source.observers = null;
	}
}

function trackDiverge(source: Source): void {
	// Keep the subscribed list intact until the run ends, including during writes and disposal.
	if (matched === 0) {
		currentSources = [source];
	} else {
		const next = currentSources!.slice(0, matched);
		next.push(source);
		currentSources = next;
	}
	matched = -1;
}

function track(source: Source): void {
	if (currentSources === null || source.stamp === currentRun) return;
	source.stamp = currentRun;
	if (matched >= 0) {
		if (currentSources[matched] === source) {
			matched++;
			return;
		}
		trackDiverge(source);
		return;
	}
	// A nested run may have restamped a source already read; `#resubscribe` drops repeats.
	currentSources.push(source);
}

function markStale(node: Computation<unknown>, state: State): void {
	if (node.state >= state) return;
	if (node.state === CLEAN && node.isEffect) pendingEffects.push(node);
	node.state = state;
	const observers = node.observers;
	if (observers !== null) {
		if (observers instanceof Set) {
			for (const observer of observers) markStale(observer, CHECK);
		} else {
			markStale(observers, CHECK);
		}
	}
}

function notify(source: Source): void {
	const observers = source.observers;
	if (observers === null) return;
	if (observers instanceof Set) {
		for (const observer of observers) markStale(observer, DIRTY);
	} else {
		markStale(observers, DIRTY);
	}
	if (batchDepth === 0) flush();
}

function flush(): void {
	if (pendingEffects.length === 0) return;
	batchDepth++;
	let errors: unknown[] | undefined;
	try {
		// Writes during a run append behind the rest of the current wave.
		for (let i = 0; i < pendingEffects.length; i++) {
			if (i === MAX_FLUSH_RUNS) {
				throw new Error("reactive flush did not settle: an effect keeps writing a signal it reads");
			}
			const effect = pendingEffects[i]!;
			if (effect.disposed) continue;
			// Keep draining: a dequeued effect left unrun stays stale, and no later write re-queues it.
			try {
				effect.refresh();
			} catch (error) {
				(errors ??= []).push(error);
			}
		}
	} finally {
		pendingEffects.length = 0;
		batchDepth--;
	}
	if (!errors) return;
	if (errors.length === 1) throw errors[0];
	throw new AggregateError(errors, "reactive effects failed");
}

class SignalNode<T> implements Observable {
	observers: Observers = null;
	stamp = 0;
	value: T;
	readonly equals: Equals<T> | false;

	constructor(value: T, equals: Equals<T> | false) {
		this.value = value;
		this.equals = equals;
	}

	read(): T {
		track(this);
		return this.value;
	}

	write(value: T): void {
		if (this.equals !== false && this.equals(this.value, value)) return;
		this.value = value;
		notify(this);
	}
}

class Computation<T> extends Owner implements Observable {
	observers: Observers = null;
	sources: Source[] | null = null;
	stamp = 0;
	state: State = DIRTY;
	value: T | undefined = undefined;
	readonly isEffect: boolean;
	/** Null once disposed: a dead computation never reruns, and must not keep what its closure captured. */
	#fn: ((previous: T | undefined) => T) | null;
	readonly #equals: Equals<T> | false;
	readonly #tracksEpoch: boolean;
	/** Whether a run completed, so `value` is a real previous value for `equals`. */
	#settled = false;
	/** The error the last run threw, rethrown by `read` until a source changes; null after a clean run. */
	#failure: { error: unknown } | null = null;

	constructor(fn: (previous: T | undefined) => T, isEffect: boolean, equals: Equals<T> | false, tracksEpoch: boolean) {
		super(currentOwner);
		this.#fn = fn;
		this.isEffect = isEffect;
		this.#equals = equals;
		this.#tracksEpoch = tracksEpoch;
		if (currentOwner) (currentOwner.owned ??= []).push(this);
	}

	read(): T {
		if (this.disposed) return this.value as T;
		if (this.state !== CLEAN) this.refresh();
		// A settled/failed computation with no sources can never become stale, so observers need not subscribe.
		if (this.sources !== null || (!this.#settled && this.#failure === null)) track(this);
		if (this.#failure) throw this.#failure.error;
		return this.value as T;
	}

	refresh(): void {
		// Disposed while stale: an observer still holding it pulls the last value, never a new run.
		if (this.state === CLEAN || this.disposed) return;
		if (this.state === CHECK) {
			const sources = this.sources;
			if (sources !== null) {
				for (let i = 0, n = sources.length; i < n; i++) {
					const source = sources[i]!;
					if (!source.state) continue;
					source.refresh();
					// A source refresh may dispose this (an owner pulling it removes an entry): stop checking
					// the stale source list and never run a dead computation.
					if (this.disposed) return;
					if ((this.state as State) === DIRTY) break;
				}
			}
			if (this.state === CHECK) {
				this.state = CLEAN;
				return;
			}
		}
		// Clean before running: a write to an own source during the run marks it dirty again.
		this.state = CLEAN;
		this.#run();
	}

	#run(): void {
		if (this.owned !== null || this.cleanups !== null) this.reset();
		// A cleanup or an owned scope's disposal may have disposed this (a root disposing itself on rerun).
		if (this.disposed) return;
		const prevOwner = currentOwner;
		const prevSources = currentSources;
		const prevMatched = matched;
		const prevRun = currentRun;
		const runId = ++stampClock;
		currentOwner = this;
		currentSources = this.sources ?? EMPTY_SOURCES;
		matched = 0;
		currentRun = runId;
		let next = this.value as T;
		let failure: { error: unknown } | null = null;
		try {
			if (this.#tracksEpoch) this.epoch?.();
			// Read after the epoch: its accessor is the caller's, and may have disposed this.
			const fn = this.#fn;
			if (fn) next = fn(this.value);
		} catch (error) {
			// An effect has no reader to rethrow to later; a computed keeps the error as its result.
			if (this.isEffect) throw error;
			failure = { error };
		} finally {
			const sources = currentSources;
			const prefix = matched;
			currentOwner = prevOwner;
			currentSources = prevSources;
			matched = prevMatched;
			currentRun = prevRun;
			// Disposed during its own run: `dispose` already left every source, so what the run read must not
			// rejoin them, and what it created after the dispose is torn down now.
			if (this.disposed) this.reset();
			else if (prefix === 0) this.#unsubscribe();
			else if (sources !== this.sources || prefix !== sources.length) {
				// A shorter run may end without a mismatching read. An outer reentrant run may
				// still be matching the old list, so never shorten it in place.
				this.#resubscribe(prefix < 0 ? sources : sources.slice(0, prefix), runId);
			}
		}
		if (this.isEffect) return;
		// Failing, or recovering from a failure, changes what a reader sees whatever the values compare as.
		const changed =
			failure !== null ||
			this.#failure !== null ||
			!this.#settled ||
			this.#equals === false ||
			!this.#equals(this.value as T, next);
		this.#failure = failure;
		if (!failure) {
			this.#settled = true;
			this.value = next;
		}
		// Observers mid-check rerun; a clean observer is the one pulling this value right now.
		const observers = this.observers;
		if (changed && observers !== null) {
			if (observers instanceof Set) {
				for (const observer of observers) if (observer.state === CHECK) observer.state = DIRTY;
			} else if (observers.state === CHECK) {
				observers.state = DIRTY;
			}
		}
	}

	/**
	 * Subscribe to the sources of the run that just ended and drop the ones it no longer read, in
	 * one pass over each list: previous sources are marked, then `next` is walked (deduplicated in
	 * place, first read kept, so the CHECK walk keeps read order), then unmarked previous ones leave.
	 */
	#resubscribe(next: Source[], runId: number): void {
		const self = this as Computation<unknown>;
		const previous = this.sources;
		// With no nested run, track's stamps already removed every duplicate.
		if (!previous && (stampClock === runId || next.length === 1)) {
			for (const source of next) addObserver(source, self);
			this.sources = next;
			return;
		}
		const kept = ++stampClock;
		if (previous) for (const source of previous) source.stamp = kept;
		const seen = ++stampClock;
		let length = 0;
		for (const source of next) {
			const stamp = source.stamp;
			if (stamp === seen) continue;
			if (stamp !== kept) addObserver(source, self);
			source.stamp = seen;
			next[length++] = source;
		}
		next.length = length;
		if (previous) {
			for (const source of previous) if (source.stamp !== seen) removeObserver(source, self);
		}
		this.sources = next;
	}

	#unsubscribe(): void {
		if (!this.sources) return;
		for (const source of this.sources) removeObserver(source, this as Computation<unknown>);
		this.sources = null;
	}

	override dispose(): void {
		if (this.disposed) return;
		// Roots created under this computation outlive it and keep it reachable through `owner`.
		// Dropped first, so a cleanup that throws below cannot leave it behind.
		this.#fn = null;
		try {
			super.dispose();
		} finally {
			this.#unsubscribe();
		}
	}
}

function brand<T extends (...args: never[]) => unknown>(fn: T): T {
	Object.defineProperty(fn, kAccessor, { value: true });
	return fn;
}

/**
 * Whether `value` is a branded accessor ({@link signal}, {@link computed},
 * {@link derived}). Hosts use this for function-typed props, where an
 * unbranded function is the prop value itself (a styler, a callback).
 */
export function isAccessor(value: unknown): value is Accessor<unknown> {
	return typeof value === "function" && kAccessor in value;
}

/** Mark `fn` as an accessor, so a function-typed prop (a styler) binds to it instead of taking it as the value. */
export function derived<T>(fn: () => T): Accessor<T> {
	return brand(() => fn());
}

/** Reactive state. */
export function signal<T>(value: T, options?: ReactiveOptions<T>): Signal<T> {
	const node = new SignalNode(value, options?.equals ?? Object.is);
	const read = brand(() => node.read()) as Signal<T>;
	read.set = next => node.write(next);
	read.update = fn => node.write(fn(node.value));
	read.peek = () => node.value;
	return read;
}

/**
 * A lazily evaluated, cached derivation: runs on first read, then only after
 * a source changed. Owned by the current owner; reads its epoch.
 */
export function computed<T>(fn: (previous: T | undefined) => T, options?: ReactiveOptions<T>): Accessor<T> {
	const node = new Computation<T>(fn, false, options?.equals ?? Object.is, true);
	return brand(() => node.read());
}

/** A lazily evaluated derivation that ignores invalidation epochs (structure, not values). */
export function structural<T>(fn: (previous: T | undefined) => T, options?: ReactiveOptions<T>): Accessor<T> {
	const node = new Computation<T>(fn, false, options?.equals ?? Object.is, false);
	return brand(() => node.read());
}

/** Run `fn` now and again after any source it read changes. Owned by the current owner; reads its epoch. */
export function effect(fn: () => void): void {
	const node = new Computation<void>(fn, true, false, true);
	node.refresh();
}

/** {@link effect} that ignores invalidation epochs (structural updates such as child lists). */
export function structuralEffect(fn: () => void): void {
	const node = new Computation<void>(fn, true, false, false);
	node.refresh();
}

/**
 * Run `fn` in a detached owner that lives until the `dispose` it receives is
 * called. Context and the invalidation epoch are inherited from the current
 * owner; disposal is not.
 */
export function createRoot<T>(fn: (dispose: () => void) => T, epoch?: Accessor<number>): T {
	const root = new Owner(currentOwner);
	if (epoch) root.epoch = epoch;
	return runWithOwner(root, () => fn(() => root.dispose()));
}

/** Register `fn` to run when the current owner reruns or is disposed. */
export function onCleanup(fn: () => void): void {
	if (currentOwner) (currentOwner.cleanups ??= []).push(fn);
}

/** Read inside `fn` without subscribing the running computation. */
export function untrack<T>(fn: () => T): T {
	const prevSources = currentSources;
	currentSources = null;
	try {
		return fn();
	} finally {
		currentSources = prevSources;
	}
}

/** Apply every write in `fn`, then flush effects once. */
export function batch<T>(fn: () => T): T {
	batchDepth++;
	try {
		return fn();
	} finally {
		batchDepth--;
		if (batchDepth === 0) flush();
	}
}

/** The owner scope new computations attach to, or null outside any. */
export function getOwner(): Owner | null {
	return currentOwner;
}

/** Run `fn` (untracked) as if created under `owner`: for callbacks that build reactive state later. */
export function runWithOwner<T>(owner: Owner | null, fn: () => T): T {
	const prevOwner = currentOwner;
	const prevSources = currentSources;
	currentOwner = owner;
	currentSources = null;
	try {
		return fn();
	} finally {
		currentOwner = prevOwner;
		currentSources = prevSources;
	}
}

/** A typed context slot resolved through the owner chain. */
export interface Context<T> {
	readonly id: symbol;
	readonly defaultValue: T;
}

/** A context slot; {@link useContext} returns `defaultValue` when no owner provides it. */
export function createContext<T>(defaultValue: T, name = "context"): Context<T> {
	return { id: Symbol(name), defaultValue };
}

/** The nearest provided value of `context`, else its default. */
export function useContext<T>(context: Context<T>): T {
	const id = context.id;
	for (let owner = currentOwner; owner; owner = owner.owner) {
		const ctx = owner.context;
		if (ctx !== null && ctx.has(id)) return ctx.get(id) as T;
	}
	return context.defaultValue;
}

/**
 * Run `fn` in a child owner that provides `value` for `context`. Elements
 * created inside `fn` see it; JSX children evaluated before the call do not.
 */
export function provide<T, R>(context: Context<T>, value: T, fn: () => R): R {
	const owner = new Owner(currentOwner);
	if (currentOwner) (currentOwner.owned ??= []).push(owner);
	owner.context = new Map([[context.id, value]]);
	const prevOwner = currentOwner;
	currentOwner = owner;
	try {
		return fn();
	} finally {
		currentOwner = prevOwner;
	}
}

/** `value`, calling it first when it is a function (any function: for value-typed props and children). */
export function read<T>(value: Reactive<T>): T {
	return typeof value === "function" ? (value as Accessor<T>)() : value;
}
