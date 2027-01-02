/**
 * The history of setting defaults that changed. A user on the defaults moves to the new one
 * silently; after the update, omp asks those whose global config explicitly sets a different value
 * whether to keep it or try the new default, recording each acknowledged default in the machine-local
 * `seen-defaults.json` state file (never dirtying user-tracked `config.yml`).
 *
 * Kept free of UI/TUI imports so the cold-launch gate in `main.ts` can check
 * {@link hasPendingDefaultChanges} without loading the setup wizard barrel.
 *
 * Changing any default shown in /settings: append an entry with the old value and what users should
 * know. Changing a released default again: append another entry and keep the old one so users who
 * skipped releases still get accurate copy. `scripts/setting-defaults.ts` (part of `bun check`)
 * fails while an entry is missing or stale.
 */
import { getSeenDefaultsPath, isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import { cfgImagesUrlsBackends } from "../blob-broker/settings";
import type { AnySetting, Setting } from "../config/registry";
import type { Settings } from "../config/settings";
import { cfgCompactionMethodOrder } from "../session/context-settings";
import { cfgSteeringTarget } from "./settings";

/**
 * What the question tells the user, beyond the setting's name and values. Each is a sentence or two
 * about what they will notice, not how it works inside.
 */
export interface ChangedDefaultCopy {
	/** What the setting decides. */
	readonly about: string;
	/** What omp does under the old default: shown when the user's own value is that one. */
	readonly before: string;
	/** What omp does under the new default. */
	readonly now: string;
	/** Why someone might want the new default. */
	readonly why: string;
}

/**
 * Why nobody is prompted for a change (e.g. a silent or internal change where asking would not
 * make sense). It also ends the history before it, so no later question describes a default that
 * old.
 */
export interface UnannouncedChange {
	readonly unannounced: string;
}

/**
 * Which users with an explicit global value are prompted:
 * - `"previous"`: only users whose global value matches a prior default in the active history
 *   (leaves custom preferences on multi-value/freeform settings undisturbed).
 * - `"any"`: any user whose global value differs from the new default, including custom values
 *   that were never a default.
 *
 * When omitted, booleans and 2-value enums default to `"any"` (equivalent to `"previous"`), and
 * 3+ enums, strings, numbers, arrays, and records default to `"previous"`.
 */
export type DefaultChangeAudience = "previous" | "any";

/** One changed default, oldest first per setting. */
export interface DefaultChange {
	readonly setting: AnySetting;
	/** The default before this change. */
	readonly previous: unknown;
	/** What the question says about the two values, or why there is no prompt. */
	readonly text: ChangedDefaultCopy | UnannouncedChange;
	/** Override the shape-derived audience (`"previous"` vs `"any"`). */
	readonly audience?: DefaultChangeAudience;
}

/** One prompt to present to the user for a changed default. */
export interface PendingDefaultChange {
	readonly setting: AnySetting;
	readonly current: unknown;
	readonly previous: unknown;
	readonly copy: ChangedDefaultCopy;
}

function changed<T>(
	setting: Setting<T>,
	previous: NoInfer<T>,
	text: ChangedDefaultCopy | UnannouncedChange,
	options?: { readonly audience?: DefaultChangeAudience },
): DefaultChange {
	return {
		setting: setting as AnySetting,
		previous,
		text,
		...(options?.audience ? { audience: options.audience } : {}),
	};
}

/** Every change, oldest first for each setting. */
export const DEFAULT_CHANGES: readonly DefaultChange[] = [
	changed(cfgSteeringTarget, "aside", {
		about: "What happens to a message you send while omp is working.",
		before: "omp answers on the side with an extra request and keeps working. Only instructions reach the task.",
		now: "Your message goes straight into the running task, and omp takes it from there.",
		why: "Every message reaches the task right away, with no side answer or extra request in between.",
	}),
	changed(cfgCompactionMethodOrder, ["remote", "snapcompact", "handoff", "spotlight", "shake", "smolscan", "soft"], {
		unannounced: "Only swaps two fallback methods; whoever set an order chose it deliberately and keeps it.",
	}),
	changed(cfgImagesUrlsBackends, ["provider-files", "tailscale", "cloudflared", "litterbox"], {
		about: "Where outgoing images are published when image URLs are enabled.",
		before: "Litterbox, a public anonymous upload host, was part of the default backend chain.",
		now: "Litterbox requires explicit opt-in; the default chain is provider files, Tailscale, and Cloudflare.",
		why: "Images should only reach a public host on purpose; when no remaining backend works, images stay inline.",
	}),
];

/** Canonical representation of a default stored in `seen-defaults.json` and `setting-defaults.json`. */
export function storedDefault(value: unknown): unknown {
	return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

/** Per-instance in-memory store: authoritative for `Settings.isolated()`, write-through overlay for disk-backed instances. */
const inMemorySeen = new WeakMap<Settings, Record<string, unknown>>();
/** Per-file write queue so rapid acknowledgements serialize cleanly without clobbering each other. */
const writeQueues = new Map<string, Promise<void>>();

async function readSeenFile(filePath: string): Promise<Record<string, unknown>> {
	try {
		const parsed: unknown = await Bun.file(filePath).json();
		return isRecord(parsed) ? parsed : {};
	} catch (error) {
		if (!isEnoent(error)) {
			logger.warn("Failed to read seen-defaults state file", { path: filePath, error: String(error) });
		}
		return {};
	}
}

/** Read acknowledged defaults for `settings` (from `seen-defaults.json`, or in-memory for isolated instances). */
export async function readSeenDefaults(settings: Settings): Promise<Readonly<Record<string, unknown>>> {
	const local = inMemorySeen.get(settings);
	if (settings.isInMemory) return local ? { ...local } : {};
	const disk = await readSeenFile(getSeenDefaultsPath(settings.getAgentDir()));
	return local ? { ...disk, ...local } : disk;
}

/** Persist one acknowledged default value for `settingId` (serialized per state file). */
export function recordSeenDefault(settings: Settings, settingId: string, value: unknown): Promise<void> {
	const token = storedDefault(value);
	let local = inMemorySeen.get(settings);
	if (!local) {
		local = {};
		inMemorySeen.set(settings, local);
	}
	local[settingId] = token;
	if (!settings.isPersisted) return Promise.resolve();
	const filePath = getSeenDefaultsPath(settings.getAgentDir());
	const prev = writeQueues.get(filePath) ?? Promise.resolve();
	const next = prev
		.then(async () => {
			const disk = await readSeenFile(filePath);
			disk[settingId] = token;
			await Bun.write(filePath, `${JSON.stringify(disk, null, "\t")}\n`);
		})
		.catch(error => {
			logger.warn("Failed to persist seen-defaults state file", { path: filePath, error: String(error) });
		});
	writeQueues.set(filePath, next);
	void next.finally(() => {
		if (writeQueues.get(filePath) === next) writeQueues.delete(filePath);
	});
	return next;
}

/** Record that the user has seen `setting`'s current default so this change is not asked again. */
export function acknowledgeDefaultChange(settings: Settings, setting: AnySetting): Promise<void> {
	return recordSeenDefault(settings, setting.id, setting.default);
}

/**
 * When `setting` has a tracked default change, mark its current default as seen. Interactive
 * config writers (`/settings`, `omp config set`, `cfg://.../save`) call this so explicitly setting
 * a value under the current version does not trigger a prompt on the next startup.
 */
export function acknowledgeDefaultIfTracked(
	settings: Settings,
	setting: AnySetting,
	changes: readonly DefaultChange[] = DEFAULT_CHANGES,
): Promise<void> {
	if (changes.some(change => change.setting === setting)) {
		return acknowledgeDefaultChange(settings, setting);
	}
	return Promise.resolve();
}

function normalizedGlobalValue(settings: Settings, setting: AnySetting): unknown {
	const raw = settings.globalValue(setting);
	if (raw === undefined) return undefined;
	const normalize = setting.definition.normalize;
	if (!normalize) return raw;
	try {
		return normalize(raw);
	} catch {
		return raw;
	}
}

function effectiveAudience(setting: AnySetting, explicit?: DefaultChangeAudience): DefaultChangeAudience {
	if (explicit) return explicit;
	if (setting.type === "boolean") return "any";
	if (setting.type === "enum" && (setting.enumValues?.length ?? 0) <= 2) return "any";
	return "previous";
}

interface AnnouncedStep {
	readonly previous: unknown;
	readonly text: ChangedDefaultCopy;
	readonly audience?: DefaultChangeAudience;
}

/** The announced steps strictly after the last `unannounced` change for a setting. */
function announcedTail(steps: readonly DefaultChange[]): AnnouncedStep[] {
	let start = 0;
	for (let i = 0; i < steps.length; i++) {
		if ("unannounced" in steps[i]!.text) start = i + 1;
	}
	const active: AnnouncedStep[] = [];
	for (let i = start; i < steps.length; i++) {
		const step = steps[i]!;
		if (!("unannounced" in step.text)) {
			active.push({ previous: step.previous, text: step.text, audience: step.audience });
		}
	}
	return active;
}

function resolveQuestion(
	setting: AnySetting,
	steps: readonly DefaultChange[],
	current: unknown,
	hasSeen: boolean,
	seenValue: unknown,
	currentDefault: unknown,
): { readonly previous: unknown; readonly copy: ChangedDefaultCopy } | undefined {
	const active = announcedTail(steps);
	if (active.length === 0) return undefined;
	const latest = active[active.length - 1]!;
	// 1. If the user's configured value matches an active prior default, compare against it directly.
	let origin: AnnouncedStep | undefined;
	for (let i = active.length - 1; i >= 0; i--) {
		if (Bun.deepEquals(active[i]!.previous, current)) {
			origin = active[i];
			break;
		}
	}
	// Under `"previous"` audience (default for multi-value/freeform settings), leave custom values alone.
	if (!origin && effectiveAudience(setting, latest.audience) === "previous") return undefined;
	// 2. Under `"any"`, if they already acknowledged an intermediate default, compare from there.
	if (!origin && hasSeen) {
		for (let i = active.length - 1; i >= 0; i--) {
			if (Bun.deepEquals(storedDefault(active[i]!.previous), seenValue)) {
				origin = active[i];
				break;
			}
		}
	}
	// 3. Otherwise compare from the oldest active change.
	origin ??= active[0]!;
	// A default that bounced back to what the user started from (without them seeing the middle) has no net change.
	if (Bun.deepEquals(origin.previous, currentDefault)) return undefined;
	return {
		previous: origin.previous,
		copy: { ...latest.text, before: origin.text.before },
	};
}

/**
 * Every setting with an unacknowledged default change whose active global value differs from the
 * new default (respecting each change's `audience`). Unset settings silently follow the new
 * default; settings currently shadowed by project config, `--config`, runtime overrides, or env
 * vars are deferred without being marked seen.
 */
export async function pendingDefaultChanges(
	settings: Settings,
	changes: readonly DefaultChange[] = DEFAULT_CHANGES,
): Promise<PendingDefaultChange[]> {
	const grouped = Map.groupBy(changes, change => change.setting);
	let seen: Readonly<Record<string, unknown>> | undefined;
	const pending: PendingDefaultChange[] = [];
	for (const [setting, steps] of grouped) {
		const current = normalizedGlobalValue(settings, setting);
		if (current === undefined || Bun.deepEquals(current, setting.default)) continue;
		// Defer while a higher layer (project, overlay, runtime, env) shadows global in this session.
		if (setting.provenance(settings) !== "global") continue;
		seen ??= await readSeenDefaults(settings);
		const token = storedDefault(setting.default);
		const hasSeen = Object.hasOwn(seen, setting.id);
		if (hasSeen && Bun.deepEquals(seen[setting.id], token)) continue;
		const question = resolveQuestion(setting, steps, current, hasSeen, seen[setting.id], setting.default);
		if (!question) continue;
		pending.push({ setting, current, ...question });
	}
	return pending;
}

/** Cheap cold-launch check: whether any changed-default prompt is waiting for the user. */
export async function hasPendingDefaultChanges(
	settings: Settings,
	changes: readonly DefaultChange[] = DEFAULT_CHANGES,
): Promise<boolean> {
	return (await pendingDefaultChanges(settings, changes)).length > 0;
}
