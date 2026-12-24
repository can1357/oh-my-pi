/**
 * Prompts the user scheduled with `/schedule`: sent as a normal user turn once
 * due (queued behind a running turn), persisted with the session so a restart
 * or resume keeps them.
 *
 * State lives in `scheduled_prompts` custom entries, each a full snapshot; the
 * newest one in the session file wins, whatever branch it sits on, so a
 * scheduled prompt follows the session rather than one branch of it.
 *
 * A pending prompt should be sent by one session only. Copies made outside the
 * running session (`omp --fork`, `/tan`, a session that moved machines) leave it
 * with the source. While another process has the session open, a prompt both hold
 * waits here, and is sent here only if that process closes with it still pending.
 */
import { formatDuration, sanitizeText } from "@oh-my-pi/pi-utils";
import { resolveUsedFraction, type UsageLimit } from "@oh-my-pi/pi-ai";
import { TRUNCATE_LENGTHS } from "../utils/render-utils";
import { singleLine, truncateToWidth } from "../utils/text-width";
import { formatSlowModeResetClock } from "./anthropic-slow-mode";
import type { CustomEntry, FileEntry, SessionEntry } from "./session-entries";

export const SCHEDULED_PROMPTS_CUSTOM_TYPE = "scheduled_prompts";

/** Sent this long after a rate-limit reset, so the first request does not race the provider's clock. */
export const RESET_GRACE_MS = 30_000;
/** How long a due prompt waits before trying again while the session cannot take it (compaction, turn setup). */
export const BUSY_RETRY_MS = 2_000;
/** Longest wait between looks at a prompt another process holds; each look reads that session's file. */
const HELD_RETRY_MAX_MS = 60_000;
/** Longest delay `setTimeout` honours; later due times re-arm on wake. */
const MAX_TIMER_MS = 2_147_483_647;

export interface ScheduledPrompt {
	/** Session-unique number `/schedule cancel` takes. */
	readonly id: number;
	readonly text: string;
	/** Epoch ms the prompt is sent at. */
	readonly dueAt: number;
	readonly createdAt: number;
}

/** Payload of a {@link SCHEDULED_PROMPTS_CUSTOM_TYPE} entry. */
export interface ScheduledPromptsEntryData {
	readonly nextId: number;
	readonly prompts: readonly ScheduledPrompt[];
}

/** What happened to a due prompt handed to the session. */
export type ScheduledPromptDelivery =
	/** The session took it (started a turn or queued it), or refused it and handed the text back. */
	| "done"
	/** The session cannot take a prompt right now; try again shortly. */
	| "busy"
	/** Another process has the session open with the prompt pending: keep it and look again later. */
	| "held";

export interface SchedulerClock {
	now(): number;
	/** Run `fire` after `delayMs`; the returned function cancels it. */
	setTimer(fire: () => void, delayMs: number): () => void;
}

export interface PromptSchedulerHost {
	/** Every entry of the session file, oldest first. */
	entries(): readonly SessionEntry[];
	persist(data: ScheduledPromptsEntryData): void;
	deliver(prompt: ScheduledPrompt): Promise<ScheduledPromptDelivery>;
	clock?: SchedulerClock;
}

const systemClock: SchedulerClock = {
	now: () => Date.now(),
	setTimer: (fire, delayMs) => {
		const timer = setTimeout(fire, delayMs);
		timer.unref?.();
		return () => clearTimeout(timer);
	},
};

function isScheduledPrompt(value: unknown): value is ScheduledPrompt {
	if (!value || typeof value !== "object") return false;
	const prompt = value as Record<string, unknown>;
	return (
		Number.isSafeInteger(prompt.id) &&
		typeof prompt.text === "string" &&
		Number.isFinite(prompt.dueAt) &&
		Number.isFinite(prompt.createdAt)
	);
}

/** The pending prompts of a snapshot entry, malformed ones dropped; undefined for any other entry. */
export function scheduledPromptsIn(entry: FileEntry): ScheduledPrompt[] | undefined {
	if (entry.type !== "custom" || entry.customType !== SCHEDULED_PROMPTS_CUSTOM_TYPE) return undefined;
	const data = entry.data as { prompts?: unknown } | undefined;
	return Array.isArray(data?.prompts) ? data.prompts.filter(isScheduledPrompt) : [];
}

/** The newest scheduled-prompt snapshot among `entries`; malformed prompts are dropped. */
export function readScheduledPrompts(entries: readonly SessionEntry[]): ScheduledPromptsEntryData {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		const prompts = scheduledPromptsIn(entry);
		if (!prompts) continue;
		const data = (entry as CustomEntry<{ nextId?: unknown } | undefined>).data;
		const highest = prompts.reduce((max, prompt) => Math.max(max, prompt.id), 0);
		const nextId = Number.isSafeInteger(data?.nextId) ? Math.max(data?.nextId as number, highest + 1) : highest + 1;
		return { nextId, prompts };
	}
	return { nextId: 1, prompts: [] };
}

/**
 * Sends scheduled prompts when due. Inert until {@link start}: only a host that
 * can show the turn arms timers, so a headless resume never fires them.
 */
export class PromptScheduler {
	readonly #host: PromptSchedulerHost;
	readonly #clock: SchedulerClock;
	readonly #listeners = new Set<() => void>();
	#prompts: ScheduledPrompt[] = [];
	#nextId = 1;
	#started = false;
	#firing = false;
	/** Bumped by {@link reload}: a delivery that spans it belongs to the old session. */
	#generation = 0;
	/** Epoch ms before which a busy session is not offered a due prompt again. */
	#retryAt = 0;
	/** Prompts another process holds: when to look again, and the delay that led there. */
	readonly #held = new WeakMap<ScheduledPrompt, { until: number; delayMs: number }>();
	#cancelTimer: (() => void) | undefined;

	constructor(host: PromptSchedulerHost) {
		this.#host = host;
		this.#clock = host.clock ?? systemClock;
		this.reload();
	}

	/** Pending prompts, soonest first. */
	get prompts(): readonly ScheduledPrompt[] {
		return this.#prompts;
	}

	/** Whether due `prompt` waits for another process that has the session open. */
	isHeld(prompt: ScheduledPrompt): boolean {
		return this.#held.has(prompt);
	}

	/** Re-read the session's snapshot (after a resume, `/new` or a fork). */
	reload(): void {
		const data = readScheduledPrompts(this.#host.entries());
		this.#generation++;
		this.#retryAt = 0;
		this.#prompts = [...data.prompts].sort(bySoonest);
		this.#nextId = data.nextId;
		this.#changed();
	}

	/** Arm timers; overdue prompts (due while omp was closed) are sent right away. */
	start(): void {
		this.#started = true;
		this.#arm();
	}

	stop(): void {
		this.#started = false;
		this.#cancelTimer?.();
		this.#cancelTimer = undefined;
	}

	add(text: string, dueAt: number): ScheduledPrompt {
		const prompt: ScheduledPrompt = { id: this.#nextId++, text, dueAt, createdAt: this.#clock.now() };
		this.#prompts = [...this.#prompts, prompt].sort(bySoonest);
		this.#persist();
		return prompt;
	}

	/** Drop prompt `id`; false when no pending prompt has it. */
	cancel(id: number): boolean {
		const remaining = this.#prompts.filter(prompt => prompt.id !== id);
		if (remaining.length === this.#prompts.length) return false;
		this.#prompts = remaining;
		this.#persist();
		return true;
	}

	/** Drop every pending prompt; returns how many there were. */
	cancelAll(): number {
		const count = this.#prompts.length;
		if (count === 0) return 0;
		this.#prompts = [];
		this.#persist();
		return count;
	}

	/** Called after every change to the pending list or to {@link isHeld}; returns the unsubscribe. */
	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#persist(): void {
		this.#host.persist({ nextId: this.#nextId, prompts: this.#prompts });
		this.#changed();
	}

	#changed(): void {
		this.#arm();
		for (const listener of this.#listeners) listener();
	}

	/** Epoch ms `prompt` can be offered to the session at. */
	#readyAt(prompt: ScheduledPrompt): number {
		return Math.max(prompt.dueAt, this.#held.get(prompt)?.until ?? 0);
	}

	#arm(): void {
		this.#cancelTimer?.();
		this.#cancelTimer = undefined;
		if (!this.#started || this.#firing || this.#prompts.length === 0) return;
		const next = this.#prompts.reduce((at, prompt) => Math.min(at, this.#readyAt(prompt)), Number.POSITIVE_INFINITY);
		const now = this.#clock.now();
		const delay = Math.min(MAX_TIMER_MS, Math.max(0, next - now, this.#retryAt - now));
		this.#cancelTimer = this.#clock.setTimer(() => void this.#fire(), delay);
	}

	async #fire(): Promise<void> {
		this.#cancelTimer = undefined;
		if (this.#firing || !this.#started) return;
		this.#firing = true;
		const generation = this.#generation;
		try {
			for (;;) {
				const now = this.#clock.now();
				const due = this.#prompts.find(prompt => this.#readyAt(prompt) <= now);
				if (!due) break;
				const delivery = await this.#host.deliver(due);
				if (generation !== this.#generation) return;
				if (delivery === "busy") {
					this.#retryAt = this.#clock.now() + BUSY_RETRY_MS;
					break;
				}
				this.#retryAt = 0;
				if (delivery === "held") {
					const previous = this.#held.get(due);
					const delayMs = previous ? Math.min(HELD_RETRY_MAX_MS, previous.delayMs * 2) : BUSY_RETRY_MS;
					this.#held.set(due, { until: this.#clock.now() + delayMs, delayMs });
					if (!previous) for (const listener of this.#listeners) listener();
					continue;
				}
				// Cancelled while the session took it: the session already has it either way.
				if (this.#prompts.includes(due)) {
					this.#prompts = this.#prompts.filter(prompt => prompt !== due);
					this.#host.persist({ nextId: this.#nextId, prompts: this.#prompts });
					for (const listener of this.#listeners) listener();
				}
			}
		} finally {
			this.#firing = false;
			this.#arm();
		}
	}
}

function bySoonest(a: ScheduledPrompt, b: ScheduledPrompt): number {
	return a.dueAt - b.dueAt || a.id - b.id;
}

// ─── `/schedule` arguments ──────────────────────────────────────────────────

export type ScheduleCommand =
	| { readonly kind: "list" }
	| { readonly kind: "cancel"; readonly target: string }
	| { readonly kind: "add"; readonly when: string; readonly text: string };

/** `/schedule [list | cancel <id|all> | <when> <prompt…>]`; the prompt may span lines. */
export function parseScheduleCommand(args: string): ScheduleCommand {
	const trimmed = args.trim();
	const split = trimmed.search(/\s/);
	const head = split === -1 ? trimmed : trimmed.slice(0, split);
	const rest = split === -1 ? "" : trimmed.slice(split).trim();
	if (!head || head.toLowerCase() === "list") return { kind: "list" };
	if (head.toLowerCase() === "cancel") return { kind: "cancel", target: rest };
	return { kind: "add", when: head, text: rest };
}

const DURATION = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i;
const CLOCK = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i;

/** Why a `when` cannot be resolved, worded for the user. */
export type ScheduleWhenError =
	| { readonly kind: "invalid"; readonly message: string }
	| { readonly kind: "unknown-reset"; readonly message: string };

/**
 * Resolve `/schedule`'s `when` to an epoch ms: a duration (`2h30m`, `45m`, `1d`), a local clock
 * time (`14:05`, `9pm`, `7:30am`; its next occurrence), or `reset`/`limit` — when the current
 * provider's rate-limit window resets, plus {@link RESET_GRACE_MS}. `resetAt` is only consulted
 * for `reset`/`limit`.
 */
export async function resolveScheduleWhen(
	when: string,
	nowMs: number,
	resetAt: () => Promise<number | undefined>,
): Promise<{ dueAt: number } | ScheduleWhenError> {
	const token = when.trim().toLowerCase();
	if (token === "reset" || token === "limit") {
		const at = await resetAt();
		if (at === undefined || at <= nowMs) {
			return {
				kind: "unknown-reset",
				message:
					"omp does not know when the current provider's rate limit resets. Use a duration (2h30m) or a clock time (14:05).",
			};
		}
		return { dueAt: at + RESET_GRACE_MS };
	}
	const duration = DURATION.exec(token);
	if (duration && token.length > 0) {
		const [, d, h, m, s] = duration;
		const ms =
			Number(d ?? 0) * 86_400_000 + Number(h ?? 0) * 3_600_000 + Number(m ?? 0) * 60_000 + Number(s ?? 0) * 1_000;
		if (ms > 0) return { dueAt: nowMs + ms };
		return { kind: "invalid", message: "A duration must be longer than zero." };
	}
	const clock = CLOCK.exec(token);
	// A bare number is neither a duration nor a time: `/schedule 5 …` is ambiguous.
	if (clock && (clock[2] !== undefined || clock[3] !== undefined)) {
		let hour = Number(clock[1]);
		const minute = Number(clock[2] ?? 0);
		const meridiem = clock[3];
		if (meridiem) {
			if (hour < 1 || hour > 12) return invalidTime(when);
			hour = (hour % 12) + (meridiem === "pm" ? 12 : 0);
		}
		if (hour > 23 || minute > 59) return invalidTime(when);
		const at = new Date(nowMs);
		at.setHours(hour, minute, 0, 0);
		if (at.getTime() <= nowMs) {
			// Next day's date first, then the time: a DST change keeps the wall-clock time.
			at.setDate(at.getDate() + 1);
			at.setHours(hour, minute, 0, 0);
		}
		return { dueAt: at.getTime() };
	}
	return {
		kind: "invalid",
		message: `Unknown time "${sanitizeText(when)}". Use a duration (2h30m), a clock time (14:05) or reset.`,
	};
}

function invalidTime(when: string): ScheduleWhenError {
	return { kind: "invalid", message: `"${sanitizeText(when)}" is not a valid clock time.` };
}

// ─── Rate-limit reset ───────────────────────────────────────────────────────

/**
 * When the active account can send again. Known blocks (provider headers, a usage-limit error's
 * retry hint) and exhausted usage windows all have to lift, so the latest of them wins; with
 * nothing exhausted it is the soonest window reset (the 5-hour window's, usually).
 */
export function resolveRateLimitResetAt(input: {
	readonly nowMs: number;
	readonly blockedUntil: readonly (number | undefined)[];
	readonly limits: readonly UsageLimit[];
}): number | undefined {
	const { nowMs } = input;
	let blocked: number | undefined;
	for (const at of input.blockedUntil) {
		if (at !== undefined && at > nowMs && (blocked === undefined || at > blocked)) blocked = at;
	}
	let soonest: number | undefined;
	for (const limit of input.limits) {
		const at = limit.window?.resetsAt;
		if (at === undefined || !Number.isFinite(at) || at <= nowMs) continue;
		const exhausted = limit.status === "exhausted" || (resolveUsedFraction(limit) ?? 0) >= 1;
		if (exhausted) {
			if (blocked === undefined || at > blocked) blocked = at;
		} else if (soonest === undefined || at < soonest) {
			soonest = at;
		}
	}
	return blocked ?? soonest;
}

// ─── Display ────────────────────────────────────────────────────────────────

const HELD_LABEL = "waiting for the other omp process";

function countdown(ms: number): string {
	// Whole minutes above one, whole seconds below: the status refreshes on those edges.
	return ms >= 60_000 ? formatDuration(Math.ceil(ms / 60_000) * 60_000) : `${Math.ceil(ms / 1_000)}s`;
}

function clockLabel(dueAt: number, nowMs: number): string {
	return formatSlowModeResetClock(Math.round(dueAt / 1000), nowMs);
}

/** One status-line row for the pending prompts, or undefined when there are none. */
export function formatScheduledStatus(
	prompts: readonly ScheduledPrompt[],
	nowMs: number,
	isHeld: (prompt: ScheduledPrompt) => boolean,
): string | undefined {
	if (prompts.length === 0) return undefined;
	const next = prompts.find(prompt => !isHeld(prompt));
	if (!next) return `${prompts.length === 1 ? "" : `${prompts.length} `}scheduled · ${HELD_LABEL}`;
	const remaining = next.dueAt - nowMs;
	const when = remaining > 0 ? `${clockLabel(next.dueAt, nowMs)} (in ${countdown(remaining)})` : "sending";
	return prompts.length === 1 ? `scheduled ${when}` : `${prompts.length} scheduled · next ${when}`;
}

/** Delay until {@link formatScheduledStatus} reads differently. */
export function scheduledStatusRefreshMs(
	prompts: readonly ScheduledPrompt[],
	nowMs: number,
	isHeld: (prompt: ScheduledPrompt) => boolean,
): number | undefined {
	const next = prompts.find(prompt => !isHeld(prompt));
	if (!next) return undefined;
	const remaining = next.dueAt - nowMs;
	if (remaining <= 0) return undefined;
	const unit = remaining > 60_000 ? 60_000 : 1_000;
	return remaining % unit || unit;
}

/** `/schedule`'s listing. */
export function formatScheduledList(
	prompts: readonly ScheduledPrompt[],
	nowMs: number,
	isHeld: (prompt: ScheduledPrompt) => boolean,
): string {
	if (prompts.length === 0) {
		return "No scheduled prompts. Schedule one with /schedule <2h30m|14:05|reset> <prompt>.";
	}
	const rows = prompts.map(prompt => {
		const remaining = prompt.dueAt - nowMs;
		const overdue = isHeld(prompt) ? HELD_LABEL : "sending";
		const when = remaining > 0 ? `${clockLabel(prompt.dueAt, nowMs)} (in ${countdown(remaining)})` : overdue;
		const preview = truncateToWidth(singleLine(sanitizeText(prompt.text)).trim(), TRUNCATE_LENGTHS.CONTENT);
		return `#${prompt.id}  ${when}  ${preview}`;
	});
	return [...rows, "", "Cancel one with /schedule cancel <id>, or all with /schedule cancel all."].join("\n");
}

/** Confirmation after `/schedule <when> <prompt>`. */
export function formatScheduledConfirmation(prompt: ScheduledPrompt, nowMs: number): string {
	return `Scheduled prompt #${prompt.id} for ${clockLabel(prompt.dueAt, nowMs)} (in ${countdown(prompt.dueAt - nowMs)}).`;
}
