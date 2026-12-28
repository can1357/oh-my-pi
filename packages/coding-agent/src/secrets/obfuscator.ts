import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import { buildLiteralDetector, compileLiteralTest } from "@oh-my-pi/pi-utils/regex/literal-test";
import { SECRET_ID_RE } from "./id";
import { isReservedWireReferenceBase } from "../atoms/wire-reference";
import {
	buildHashBase,
	buildKeyedReplacementRun,
	buildPlaceholder,
	defaultPlaceholderKey,
	inferCaseHint,
	labelCollidesWithAnySecret,
	lookupFriendlyPlaceholderAlias,
	MIN_OBFUSCATE_SECRET_LEN,
	PLACEHOLDER_RE,
	placeholderWithoutFriendlyName,
	type ReplaceRegexScan,
	resumePlaceholderScanAfterRejectedCandidate,
	SecretValueSet,
	sanitizedLabelCollidesWithSecret,
	sanitizeForCollisionCheck,
	sanitizeSecretFriendlyName,
} from "./placeholder";
import {
	buildReplaceRegexScan,
	countOutsidePlaceholderRanges,
	deepWalkStrings,
	deobfuscateGeneratedPlaceholderRanges,
	extendPastAdjacentPlaceholders,
	firstOutsidePlaceholderRange,
	mapReplaceRegexMatch,
	outsidePlaceholderRangesAnyIndependentlyMatch,
	placeholderInnerText,
	redactWithFixedReplacementOutsidePlaceholders,
	replaceRange,
	textOutsidePlaceholderRanges,
	trailingOutsidePreservedPlaceholderChunk,
	transformOutsidePlaceholdersTracked,
} from "./placeholder-scan";
import { advanceRegexAfterEmptyMatch, compileSecretRegex, regexMayMatchWhitespace, requiredLiteral } from "./regex";
import { RegistryRevision, TrackedMap, TrackedSet } from "./registry-revision";
import {
	ensureDistinctReplacement,
	findNonMatchingReplacement,
	generateDeterministicReplacement,
	type RegexMatchContext,
	regexHasUnresolvableShortMatchFallback,
	regexRematchesInContext,
} from "./replacement";

// ═══════════════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════════════

export interface SecretEntry {
	type: "plain" | "regex";
	content: string;
	mode?: "obfuscate" | "replace";
	replacement?: string;
	flags?: string;
	friendlyName?: string;
	/**
	 * Regex entries only: literal substrings at least one of which every match
	 * contains. Text containing none is skipped without running the regex.
	 * Fail-safe: omitted means the regex always runs. Must be exhaustive for
	 * the pattern; a wrong list here lets a secret through.
	 */
	literalPrefixes?: readonly string[];
}

interface CompiledRegexEntry {
	regex: RegExp;
	mode: "obfuscate" | "replace";
	replacement?: string;
	friendlyName?: string;
	/** Gate from `literalPrefixes`, checked before every scan of this entry; null = always scan. */
	probe: RegExp | null;
	/**
	 * Literals one of which every match contains: `literalPrefixes`, else the
	 * one {@link requiredLiteral} reads from the pattern; null = none known.
	 */
	scanProbes: readonly string[] | null;
	/**
	 * Finds any of `scanProbes`. Exact only before running the regex on that
	 * same text, as value collection does: redaction matches a
	 * placeholder-expanded view, where an expanded secret can supply the
	 * literal, so it is gated by `probe` alone.
	 */
	scanProbe: RegExp | null;
	ignoreCase: boolean;
	/** A match, or what its lookahead reads, can include whitespace, so it can cross a token boundary. */
	spansWhitespace: boolean;
	/**
	 * Global search for `scanProbes` of a `spansWhitespace` entry. Its matches
	 * start at or after one (a leading or lookbehind literal), so a stream holds
	 * text from the first one no match covers yet. Null otherwise.
	 */
	streamProbe: RegExp | null;
}

/** One regex-entry match: the entry's index and the match's range. */
interface RegexMatchSpan {
	entry: number;
	start: number;
	end: number;
}

/** A regex-discovered value `obfuscateShown` masks in every text. */
interface FoundRegexValue {
	/** The first entry that matched it. */
	entry: CompiledRegexEntry;
	/** What a replace-mode entry without a fixed replacement put in its place. */
	replacement: string | undefined;
}

/**
 * The values secret patterns matched while recording is on, as `obfuscateShown` masks them. They belong to a session
 * rather than to one obfuscator: its obfuscator can be replaced while jobs that show such a value still run.
 */
export class FoundSecretValues {
	recording = false;
	/** Raised when a value or its replacement is added, and when all are dropped. */
	version = 0;
	/** Each value a regex entry matched, with the placeholders in it expanded. */
	readonly values = new Map<string, FoundRegexValue>();

	clear(): void {
		this.values.clear();
		this.version++;
	}
}

/** A regex-entry match found by `#collectRegexMatches`, with how it relates to placeholders in the text. */
interface CollectedRegexMatch {
	start: number;
	end: number;
	value: string;
	canonicalValue: string;
	scanMatchLength: number;
	recursive: boolean;
	preserveGeneratedPlaceholders: boolean;
	preserveInputPlaceholders: boolean;
	inputPlaceholderOutside: string;
	inputPlaceholderOutsideIndependentlyMatches: boolean;
	inputPlaceholderOutsideStart: number;
	inputPlaceholderOutsideChunkCount: number;
	inputPlaceholderInnerIndependentlyMatches: boolean;
	defaultReplacement: string | undefined;
	scanContext: RegexMatchContext;
}

export interface NamedSecretEntry {
	readonly id: string;
	readonly value: string;
	readonly ephemeral: boolean;
	readonly n?: number;
}

export interface SecretPlaceholderInfo {
	readonly id?: string;
	readonly n?: number;
	readonly ephemeral?: boolean;
}

interface NamedPlaceholderInfo extends SecretPlaceholderInfo {
	readonly id: string;
	readonly ephemeral: boolean;
}

interface RegisteredNamedSecret {
	readonly value: string;
	readonly placeholder: string;
	readonly info: NamedPlaceholderInfo;
}

interface DeobfuscationMapping {
	readonly secret: string;
	readonly recursive: boolean;
	/** No static or regex-scanned secret owns this token. */
	readonly namedOnly?: true;
}

const ANONYMOUS_PLACEHOLDER_INFO: SecretPlaceholderInfo = Object.freeze({});

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue | undefined };
export type JsonRecord = { [key: string]: JsonValue | undefined };

/**
 * Trailing characters a stream holds while a regex entry without probes can
 * match whitespace: a longer secret spanning several tokens can show its first
 * ones before its last one arrives.
 */
const STREAM_SPAN_WINDOW = 64;

const WHITESPACE_RE = /\s/;

/** The largest index in `floor..end` that starts a token (follows whitespace), else `floor`. */
function tokenBoundary(text: string, end: number, floor: number): number {
	for (let at = end; at > floor; at--) if (WHITESPACE_RE.test(text[at - 1]!)) return at;
	return floor;
}

/** Lower `cut` to the earliest still-arriving prefix of `literal`, never before the settled `from`. */
function arrivingStart(text: string, literal: string, ignoreCase: boolean, from: number, cut: number): number {
	const first = Math.max(0, text.length - literal.length + 1);
	if (ignoreCase) {
		const needle = literal.toLowerCase();
		for (let at = first; at < cut; at++)
			if (needle.startsWith(text.slice(at).toLowerCase())) return Math.max(at, from);
	} else {
		for (let at = first; at < cut; at++) {
			let n = 0;
			while (at + n < text.length && text.charCodeAt(at + n) === literal.charCodeAt(n)) n++;
			if (at + n === text.length) return Math.max(at, from);
		}
	}
	return cut;
}

/** Lowest start among matches one list has and the other lacks. */
function firstDifference(a: readonly RegexMatchSpan[], b: readonly RegexMatchSpan[]): number | undefined {
	const key = (match: RegexMatchSpan) => `${match.entry}:${match.start}:${match.end}`;
	const inA = new Set(a.map(key));
	const inB = new Set(b.map(key));
	let first: number | undefined;
	for (const match of a) if (!inB.has(key(match))) first = Math.min(first ?? match.start, match.start);
	for (const match of b) if (!inA.has(key(match))) first = Math.min(first ?? match.start, match.start);
	return first;
}

const EMPTY_SECRET_VALUES: ReadonlySet<string> = new Set();
/** Aggregate input code units held outside explicit batches. */
const STANDALONE_SCAN_BUDGET = 4 * 1024 * 1024;
const NON_ASCII_RE = /[^\x00-\x7F]/;

/** Distinct placeholder prefixes whose regex verdict is memoized; forged prefixes beyond this are just re-tested. */
const MAX_PREFIX_REGEX_MEMO = 4096;

/** Distinct shared-values contents remembered at once; see {@link SecretObfuscator.sharedEpoch}. */
const MAX_SHARED_EPOCHS = 64;

/**
 * Batches a {@link TextScan} may sit unread before it is dropped. A request
 * runs a few batches over the same history, so history texts stay cached
 * while texts that left the context are released.
 */
const SCAN_RETENTION_BATCHES = 8;

/**
 * Per-string results reused across {@link SecretObfuscator.batch} calls. Each
 * field records what it depends on, so a registry write invalidates only what
 * it can change.
 */
interface TextScan {
	/** Batch that last read this entry; idle entries are swept. */
	batch: number;
	/** Regex values in the raw text (a pure function of the text: regex entries never change). */
	initialValues: ReadonlySet<string>;
	/** Entries passing their declared probe gate on the unchanged input (not its expanded view). */
	redactionEntries: readonly CompiledRegexEntry[];
	hasPlaceholderCandidate: boolean;
	/** Literal-mapping version `hasLiteral` was computed under. */
	literalVersion: number;
	hasLiteral: boolean;
	/** Registry revision `collectedValues` was computed under. */
	collectedRevision: number;
	/** Standalone collection result, i.e. after replace simulation; filled on first use. */
	collectedValues: ReadonlySet<string> | undefined;
	/** Registry revision and shared-values epoch `output` was computed under. */
	outputRevision: number;
	outputEpoch: number;
	/** Last {@link SecretObfuscator.obfuscate} result for this text. */
	output: string | undefined;
}

/** History and short-lived tool/stream batches age their scans independently. */
interface BatchScans {
	entries: Map<string, TextScan>;
	generation: number;
}

interface RegexScanMemo {
	text: string;
	revision: number;
	current: ReadonlySet<string>;
	currentSize: number;
	shared: ReadonlySet<string>;
	sharedSize: number;
	ranges: Array<{ start: number; end: number }>;
	scan: ReplaceRegexScan;
}

/** Avoid hashing tiny stream deltas or inputs too large to retain. */
function cacheStandaloneScan(text: string): boolean {
	return text.length >= 1024 && text.length <= STANDALONE_SCAN_BUDGET;
}

function isUnicode(regex: RegExp): boolean {
	return regex.unicode || regex.unicodeSets;
}

/**
 * `probes` when a literal search can gate `regex`: always for a
 * case-sensitive entry; for a case-insensitive one only when every probe is
 * ASCII, where an `i`/`iu` search finds every case variant the entry itself
 * can match. Null means the entry is always scanned.
 */
function gateableProbes(regex: RegExp, probes: readonly string[]): readonly string[] | null {
	return regex.ignoreCase && probes.some(probe => NON_ASCII_RE.test(probe)) ? null : probes;
}

/** One search for any of `probes`, in `regex`'s case mode. */
function probeDetector(regex: RegExp, probes: readonly string[]): RegExp {
	return buildLiteralDetector(probes, regex.ignoreCase ? (isUnicode(regex) ? "iu" : "i") : undefined)!;
}

// ═══════════════════════════════════════════════════════════════════════════
// SecretObfuscator
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Invariant: every piece of state redaction reads either never changes after
 * construction (regex entries, a readonly field of a readonly array) or lives
 * in a collection bound to `#revision` (`TrackedMap`, `TrackedSet`,
 * `SecretValueSet` with a revision), whose writes bump it. Every reused result
 * (per-string scans and `obfuscate` outputs across batches, the regex scan
 * memo, sorted literal caches) is keyed by `#revision.value` or by the
 * narrower version it depends on, so a mint partway through can never leave a
 * stale result in use.
 */
export class SecretObfuscator {
	/** Registry version; see the class invariant. Declared first: the tracked fields below bind to it. */
	readonly #revision = new RegistryRevision();

	/** Effective reversible mappings, with named values taking priority over configured plain entries. */
	readonly #plainMappings = new TrackedMap<string, string>(this.#revision);
	readonly #namedSecrets = new TrackedMap<string, RegisteredNamedSecret>(this.#revision);
	readonly #placeholderToNamed = new TrackedMap<string, NamedPlaceholderInfo>(this.#revision);
	/** Plain state to restore after the last named owner of a value is removed. */
	readonly #namedPlainOrigins = new Map<string, { placeholder: string | undefined; configured: boolean }>();

	/** Regex entries (compiled at construction; not frozen at runtime, frozen arrays iterate measurably slower) */
	readonly #regexEntries: readonly CompiledRegexEntry[];
	/** Reusable placeholders for discovered regex values without a plain mapping. */
	readonly #regexPlaceholders = new TrackedMap<string, string>(this.#revision);

	/** Replace-mode plain mappings: secret → replacement */
	#replaceMappings = new TrackedMap<string, string>(this.#revision);

	/** Keyed tokens (and their bare aliases) available for tool execution. */
	readonly #deobfuscateMap = new TrackedMap<string, DeobfuscationMapping>(this.#revision);

	/** Deterministic replace chunks emitted by this obfuscator, used to keep re-obfuscation idempotent. */
	#generatedReplaceChunks = new TrackedSet<string>(this.#revision);

	/** Every configured plain-secret literal value (both obfuscate and replace
	 *  mode), collected before any placeholder is minted. A generated placeholder
	 *  must never equal one of these — otherwise a later-processed secret whose
	 *  raw value happens to equal an earlier secret's placeholder would be
	 *  indistinguishable from that placeholder on the NEXT obfuscate() pass (its
	 *  own plain-secret redaction already ran, sorted by length, before the
	 *  placeholder existed) and would survive verbatim in provider-visible text. */
	#configuredSecretValues = new SecretValueSet(undefined, this.#revision);

	/** Regex-discovered values; configured and named literals are tracked separately. */
	#mintedSecretValues = new SecretValueSet(undefined, this.#revision);

	/**
	 * The values regex entries matched, which {@link obfuscateShown} masks. Outside the class invariant: only that
	 * method reads them, and no result of it is reused.
	 */
	#found = new FoundSecretValues();
	/** The texts those values can appear as; stale once a value or a replace-mode literal is added. */
	#foundNeedles: readonly { needle: string; found: FoundRegexValue }[] | undefined;
	/** {@link FoundSecretValues.version} the needles were built at. */
	#foundNeedlesVersion = -1;
	/** {@link #maskedInText} of those values, for the current literals. */
	readonly #foundValuesInText = new Map<string, string>();

	/** Regex values seen in the current obfuscate input, used to keep friendly labels from exposing normalized matches that are discovered later in the same pass. */
	#currentRegexSecretValues = new SecretValueSet();

	/** Batch-wide regex values supplied by the caller for the call in progress; checked beside the current values, never copied. */
	#sharedRegexSecretValues: ReadonlySet<string> = EMPTY_SECRET_VALUES;

	/** Placeholder prefix → whether a configured regex matches it. Regex entries are fixed after construction. */
	#prefixRegexMatches = new Map<string, boolean>();

	/** Literal-derived data (sorted mappings and detectors), valid for the recorded mapping versions. */
	#sortedReplaceEntries: [string, string][] | undefined;
	#sortedPlainEntries: [string, string][] | undefined;
	/** Only whitespace-bearing literals can cross a streamed token boundary. */
	#streamLiterals: readonly string[] | undefined;
	#cleanDetector: ((text: string) => boolean) | undefined;
	/** Configured literals only, excluding the placeholder sentinel. */
	#configuredLiteralDetector: RegExp | null | undefined;
	/** Finds plain secrets containing CR in text whose line ends became LF; null when no secret has a CR. */
	#lineEndForms: { detector: RegExp; secrets: ReadonlyMap<string, string> } | null | undefined;
	#literalCachePlainVersion = -1;
	#literalCacheReplaceVersion = -1;

	/** Probes of case-sensitive probed regex entries. */
	readonly #rawProbes: readonly string[];
	readonly #caselessProbes: readonly string[];
	readonly #caselessMode: "i" | "iu";
	readonly #unprobedRegexEntries: readonly CompiledRegexEntry[];
	/** Derived probes gate raw scans only: placeholder expansion may supply the literal. */
	readonly #unprobedRedactionEntries: readonly CompiledRegexEntry[];
	readonly #hasReplaceRegex: boolean;
	/** Matches any probe of a case-sensitive / case-insensitive probed regex entry; undefined when there are none. */
	readonly #rawProbeDetector: RegExp | undefined;
	readonly #caselessProbeDetector: RegExp | undefined;

	readonly #historyScans: BatchScans = { entries: new Map(), generation: 0 };
	readonly #transientScans: BatchScans = { entries: new Map(), generation: 0 };
	/** Tool previews and direct collection/redaction pairs have no batch to own their scans. */
	readonly #standaloneScans = new LRUCache<string, TextScan>({
		max: 512,
		maxSize: STANDALONE_SCAN_BUDGET,
		sizeCalculation: (_, text) => text.length,
	});
	#batchScans: BatchScans | undefined;
	/** Shared-values {@link SecretValueSet.contentKey} → epoch, so equal sets from different batches share memoized outputs. */
	readonly #epochByContent = new Map<string, number>();
	#epochCount = 0;

	/** Placeholder ranges and expanded scan view of the last text `#collectRegexMatches` scanned. */
	#lastRegexScan: RegexScanMemo | undefined;

	/** Placeholder base-key (exact value for :M, case-folded otherwise) → base hash. */
	#placeholderBaseByKey = new TrackedMap<string, string>(this.#revision);

	/** Placeholder base hash → owner key, used to avoid ambiguous placeholders. */
	#placeholderBaseOwners = new TrackedMap<string, string>(this.#revision);

	#hasConfiguredSecrets: boolean;
	#lastEphemeralIndex = 0;

	/** Outbound obfuscation switch (`secrets.enabled`); tool substitution stays active either way. */
	#obfuscating = true;
	#forcingOutputRedaction = false;
	#projectionRevision = -1;
	#projectionKey: object | undefined;
	#forcedProjectionKey: object | undefined;

	/**
	 * Private per-install (or per-process) key for the keyed placeholder digest.
	 * Resolved lazily when the constructor received a key PROVIDER: the first
	 * placeholder mint or keyed fallback marker triggers resolution, so callers
	 * can defer persisting `secret-placeholder.key` until a dynamic regex entry
	 * actually matches session content.
	 */
	#key: string | undefined;
	#keyProvider: (() => string) | undefined;

	constructor(entries: SecretEntry[], key: string | (() => string) = defaultPlaceholderKey()) {
		if (typeof key === "function") {
			this.#keyProvider = key;
		} else {
			this.#setPlaceholderKey(key);
		}
		const regexEntries: CompiledRegexEntry[] = [];
		// Collect every configured plain-secret literal AND compile every regex
		// entry BEFORE minting any placeholder below, so a placeholder's friendly
		// name (checked against both in `#createPlaceholder`) can never embed a
		// LATER entry's raw value or regex coverage, regardless of entries[]
		// order — same reasoning as the base-collision guard below, extended to
		// the friendly-name collision guard.
		for (const entry of entries) {
			if (entry.type === "plain") {
				this.#configuredSecretValues.add(entry.content);
				continue;
			}
			try {
				const regex = compileSecretRegex(entry.content, entry.flags);
				const mode = entry.mode ?? "obfuscate";
				// A default (no custom `replacement`) replace-mode regex that can
				// never redact a 1-2 char match distinctly from itself (see
				// `regexHasUnresolvableShortMatchFallback`) is dropped rather than
				// risk a real secret round-tripping unredacted; `secrets/index.ts`
				// warns loudly for the `secrets.yml`-loaded path — this is the
				// silent backstop for direct construction.
				if (
					mode === "replace" &&
					entry.replacement === undefined &&
					regexHasUnresolvableShortMatchFallback(regex)
				) {
					continue;
				}
				const prefixes = entry.literalPrefixes;
				// An empty list would skip everything; treat it like "no metadata".
				const declared =
					prefixes !== undefined && prefixes.length > 0 && prefixes.every(prefix => prefix.length > 0)
						? gateableProbes(regex, prefixes)
						: null;
				const derived = declared === null ? requiredLiteral(regex) : undefined;
				const scanProbes = derived === undefined ? declared : gateableProbes(regex, [derived]);
				const spansWhitespace = regexMayMatchWhitespace(regex);
				const probe = declared && probeDetector(regex, declared);
				regexEntries.push({
					regex,
					mode,
					replacement: entry.replacement,
					friendlyName: entry.friendlyName,
					probe,
					scanProbes,
					scanProbe: scanProbes === declared ? probe : scanProbes && probeDetector(regex, scanProbes),
					ignoreCase: regex.ignoreCase,
					spansWhitespace,
					streamProbe:
						spansWhitespace && scanProbes
							? buildLiteralDetector(scanProbes, regex.ignoreCase ? (isUnicode(regex) ? "giu" : "gi") : "g")!
							: null,
				});
			} catch {
				// Invalid regex — skip silently (validation happens at load time)
			}
		}
		this.#regexEntries = regexEntries;
		this.#rawProbes = regexEntries.flatMap(entry => (entry.ignoreCase ? [] : (entry.scanProbes ?? [])));
		this.#rawProbeDetector = buildLiteralDetector(this.#rawProbes);
		const caseless = regexEntries.filter(entry => entry.ignoreCase && entry.scanProbes !== null);
		// `iu` folding matches a superset of what `i` does on ASCII probes, so one detector covers both kinds.
		this.#caselessProbes = caseless.flatMap(entry => entry.scanProbes!);
		this.#caselessMode = caseless.some(entry => isUnicode(entry.regex)) ? "iu" : "i";
		this.#caselessProbeDetector = buildLiteralDetector(this.#caselessProbes, this.#caselessMode);
		this.#unprobedRegexEntries = regexEntries.filter(entry => entry.scanProbe === null);
		this.#unprobedRedactionEntries = regexEntries.filter(entry => entry.probe === null);
		this.#hasReplaceRegex = regexEntries.some(entry => entry.mode === "replace");
		let hasConfiguredSecrets = regexEntries.length > 0;
		for (const entry of entries) {
			if (entry.type !== "plain") continue;
			const mode = entry.mode ?? "obfuscate";
			if (mode === "obfuscate") {
				if (entry.content.length < MIN_OBFUSCATE_SECRET_LEN) {
					// Tone down short plain secret obfuscation to avoid false matches on small words like "esp".
					continue;
				}
				const placeholder = this.#createPlaceholder(entry.content, entry.friendlyName);
				this.#plainMappings.set(entry.content, placeholder);
				hasConfiguredSecrets = true;
			} else {
				// replace mode
				const replacement = entry.replacement ?? this.#generateSecretReplacement(entry.content);
				this.#replaceMappings.set(entry.content, replacement);
				hasConfiguredSecrets = true;
			}
		}
		this.#hasConfiguredSecrets = hasConfiguredSecrets;
	}

	/**
	 * The keyed-hash key makes obfuscate-mode placeholder bases un-dictionaryable,
	 * but it can be persisted in a user-readable file (`secret-placeholder.key`).
	 * A prompt-injected tool read (read/bash) could otherwise surface it to the
	 * provider verbatim and undo that protection, so redact the key itself from
	 * obfuscated (provider-visible) output as a one-way secret.
	 */
	#setPlaceholderKey(key: string): void {
		this.#key = key;
		this.#replaceMappings.set(key, this.#generateSecretReplacement(key));
		this.#configuredSecretValues.add(key);
	}

	/** Resolve the placeholder key once, minting its self-redaction on first use. */
	#getKey(): string {
		let key = this.#key;
		if (key === undefined) {
			key = this.#keyProvider?.() ?? defaultPlaceholderKey();
			this.#keyProvider = undefined;
			this.#setPlaceholderKey(key);
		}
		return key;
	}

	/** Opaque identity for cached projections using this obfuscator's current registry and mode. */
	get projectionKey(): object {
		if (this.#projectionRevision !== this.#revision.value) {
			this.#projectionKey = undefined;
			this.#forcedProjectionKey = undefined;
			this.#projectionRevision = this.#revision.value;
		}
		return this.#forcingOutputRedaction && !this.#obfuscating
			? (this.#forcedProjectionKey ??= {})
			: (this.#projectionKey ??= {});
	}

	registerNamedSecret(id: string, value: string, options?: { ephemeral?: boolean; n?: number }): string {
		if (!SECRET_ID_RE.test(id)) throw new Error("Invalid secret ID");
		if (value.length === 0) throw new Error("A secret cannot be empty");
		if (value === this.#getKey()) {
			throw new Error("Encryption keys cannot be registered as named secrets");
		}

		const previous = this.#namedSecrets.get(id);
		const ephemeral = options?.ephemeral ?? false;
		const n =
			options?.n ??
			(ephemeral
				? ((previous?.info.ephemeral ? previous.info.n : undefined) ?? this.nextEphemeralIndex())
				: undefined);
		if (previous?.value === value && previous.info.ephemeral === ephemeral && previous.info.n === n) {
			return this.#placeholderForCurrentInput(previous.placeholder);
		}
		if (previous !== undefined) this.removeNamedSecret(id);
		if (ephemeral && n !== undefined) this.#lastEphemeralIndex = Math.max(this.#lastEphemeralIndex, n);

		if (!this.#namedPlainOrigins.has(value)) {
			this.#namedPlainOrigins.set(value, {
				placeholder: this.#plainMappings.get(value),
				configured: this.#configuredSecretValues.has(value),
			});
		}
		this.#configuredSecretValues.add(value);
		const placeholder = this.#createPlaceholder(value, ephemeral ? `SECRET${n ?? 1}` : id, false, true);
		const info = Object.freeze({ id, ephemeral, n });
		this.#plainMappings.set(value, placeholder);
		this.#namedSecrets.set(id, { value, placeholder, info });
		this.#placeholderToNamed.set(placeholder, info);
		const bare = placeholderWithoutFriendlyName(placeholder);
		if (bare !== undefined) this.#placeholderToNamed.set(bare, info);
		return placeholder;
	}

	placeholderForNamedSecret(id: string): string | undefined {
		const entry = this.#namedSecrets.get(id);
		return entry === undefined ? undefined : this.#placeholderForCurrentInput(entry.placeholder);
	}

	/** Metadata for the exact ID even if multiple names share a keyed alias. */
	describeNamedSecret(id: string): SecretPlaceholderInfo | undefined {
		return this.#namedSecrets.get(id)?.info;
	}

	/** Display metadata only: recognizing a token never exposes its underlying value. */
	describePlaceholder(placeholder: string): SecretPlaceholderInfo | undefined {
		const named = this.#placeholderToNamed.get(placeholder);
		if (named !== undefined) return named;
		if (this.#lookupLiveAlias(placeholder) === undefined) return undefined;
		const bare = placeholderWithoutFriendlyName(placeholder);
		return (bare === undefined ? undefined : this.#placeholderToNamed.get(bare)) ?? ANONYMOUS_PLACEHOLDER_INFO;
	}

	removeNamedSecret(id: string): boolean {
		const entry = this.#namedSecrets.get(id);
		if (entry === undefined) return false;
		this.#namedSecrets.delete(id);

		const remaining = this.findNamedSecretIdByValue(entry.value);
		if (remaining !== undefined) {
			this.#plainMappings.set(entry.value, this.#namedSecrets.get(remaining)!.placeholder);
		} else {
			const original = this.#namedPlainOrigins.get(entry.value)!;
			this.#namedPlainOrigins.delete(entry.value);
			if (original.placeholder !== undefined) this.#plainMappings.set(entry.value, original.placeholder);
			else this.#plainMappings.delete(entry.value);
			if (!original.configured) this.#configuredSecretValues.delete(entry.value);
		}
		this.#removeNamedToken(entry.placeholder, id);
		const bare = placeholderWithoutFriendlyName(entry.placeholder);
		if (bare !== undefined) this.#removeNamedToken(bare, id);
		return true;
	}

	#removeNamedToken(placeholder: string, id: string): void {
		if (this.#placeholderToNamed.get(placeholder)?.id !== id) return;
		let remaining: NamedPlaceholderInfo | undefined;
		for (const entry of this.#namedSecrets.values()) {
			if (entry.placeholder === placeholder || placeholderWithoutFriendlyName(entry.placeholder) === placeholder) {
				remaining = entry.info;
			}
		}
		if (remaining !== undefined) {
			this.#placeholderToNamed.set(placeholder, remaining);
		} else {
			this.#placeholderToNamed.delete(placeholder);
			if (this.#deobfuscateMap.get(placeholder)?.namedOnly) this.#deobfuscateMap.delete(placeholder);
		}
	}

	getNamedSecrets(): NamedSecretEntry[] {
		return Array.from(this.#namedSecrets.values(), ({ value, info }) => ({ ...info, value }));
	}

	hasNamedSecret(id: string): boolean {
		return this.#namedSecrets.has(id);
	}

	findNamedSecretIdByValue(value: string): string | undefined {
		let id: string | undefined;
		// Insertion order: the most recently registered name wins outbound for a shared value.
		for (const entry of this.#namedSecrets.values()) {
			if (entry.value === value) id = entry.info.id;
		}
		return id;
	}

	nextEphemeralIndex(): number {
		return ++this.#lastEphemeralIndex;
	}

	/** Drop literal-derived caches built for older literal mappings. */
	#syncLiteralCaches(): void {
		const plainVersion = this.#plainMappings.version;
		const replaceVersion = this.#replaceMappings.version;
		if (this.#literalCachePlainVersion === plainVersion && this.#literalCacheReplaceVersion === replaceVersion)
			return;
		this.#sortedReplaceEntries = undefined;
		this.#sortedPlainEntries = undefined;
		this.#cleanDetector = undefined;
		this.#streamLiterals = undefined;
		this.#configuredLiteralDetector = undefined;
		this.#lineEndForms = undefined;
		this.#foundNeedles = undefined;
		this.#foundValuesInText.clear();
		this.#literalCachePlainVersion = plainVersion;
		this.#literalCacheReplaceVersion = replaceVersion;
	}

	/** Changes whenever the plain or replace literal mappings do. */
	get #literalVersion(): number {
		return this.#plainMappings.version + this.#replaceMappings.version;
	}

	get #configuredLiterals(): string[] {
		return [...[...this.#replaceMappings.keys()].filter(secret => secret.length > 0), ...this.#plainMappings.keys()];
	}

	get #replaceEntries(): [string, string][] {
		this.#syncLiteralCaches();
		this.#sortedReplaceEntries ??= [...this.#replaceMappings].sort((a, b) => b[0].length - a[0].length);
		return this.#sortedReplaceEntries;
	}

	get #plainEntries(): [string, string][] {
		this.#syncLiteralCaches();
		this.#sortedPlainEntries ??= [...this.#plainMappings].sort((a, b) => b[0].length - a[0].length);
		return this.#sortedPlainEntries;
	}

	#hasConfiguredLiteral(text: string): boolean {
		this.#syncLiteralCaches();
		if (this.#configuredLiteralDetector === undefined) {
			this.#configuredLiteralDetector = buildLiteralDetector(this.#configuredLiterals) ?? null;
		}
		return this.#configuredLiteralDetector?.test(text) ?? false;
	}

	/**
	 * Rule out literals, placeholders and every probed regex together. Regexes
	 * without a required literal still run on a miss.
	 */
	#mayNeedRedaction(text: string): boolean {
		this.#syncLiteralCaches();
		this.#cleanDetector ??= compileLiteralTest(
			["$$", ...this.#configuredLiterals, ...this.#rawProbes],
			this.#caselessProbes,
			this.#caselessMode,
		);
		return this.#cleanDetector(text);
	}

	/** Whether this pass will mint a keyed placeholder from a regex match. */
	#willMintRegexPlaceholder(...valueSets: ReadonlySet<string>[]): boolean {
		for (const entry of this.#regexEntries) {
			if (entry.mode !== "obfuscate") continue;
			for (const secretValues of valueSets) {
				for (const value of secretValues) {
					entry.regex.lastIndex = 0;
					const matches = entry.regex.test(value);
					entry.regex.lastIndex = 0;
					if (matches) return true;
				}
			}
		}
		return false;
	}

	hasSecrets(): boolean {
		return this.#hasConfiguredSecrets || this.#namedSecrets.size > 0;
	}

	/** Whether outbound text is currently obfuscated: secrets exist and obfuscation is switched on. */
	obfuscates(): boolean {
		return (this.#obfuscating || this.#forcingOutputRedaction) && this.hasSecrets();
	}

	/**
	 * Toggle outbound obfuscation. When off, {@link obfuscate} is identity, while
	 * placeholders minted earlier keep deobfuscating so prior turns stay readable.
	 */
	setObfuscating(enabled: boolean): void {
		if (this.#obfuscating === enabled) return;
		this.#obfuscating = enabled;
		this.#revision.bump();
	}

	/**
	 * Toggle remembering the values regex entries match, which {@link obfuscateShown} masks in every text. Off by
	 * default: they are kept until this is switched off, so only an owner that shows texts side by side turns it on.
	 */
	setRecordingFoundValues(enabled: boolean): void {
		if (this.#found.recording === enabled) return;
		this.#found.recording = enabled;
		if (enabled) {
			// A cached text is not scanned again, so its values would stay unknown.
			this.#standaloneScans.clear();
		} else {
			this.#found.clear();
			this.#foundValuesInText.clear();
			this.#foundNeedles = undefined;
		}
	}

	/** The values found so far, for an obfuscator that takes this one's place. */
	get foundValues(): FoundSecretValues {
		return this.#found;
	}

	/** Mask and remember found values in `found`, shared with the obfuscators this one stands beside or replaces. */
	shareFoundValues(found: FoundSecretValues): void {
		if (this.#found === found) return;
		this.#found = found;
		this.#standaloneScans.clear();
		this.#foundValuesInText.clear();
		this.#foundNeedles = undefined;
	}

	/** Finish redacting already-dispatched output even if the outbound setting changed. Synchronous only. */
	withOutputRedaction<T>(operation: () => T): T {
		if (this.#forcingOutputRedaction) return operation();
		this.#forcingOutputRedaction = true;
		try {
			return operation();
		} finally {
			this.#forcingOutputRedaction = false;
		}
	}

	/**
	 * A clean cut point at or after `limit`: the length of the shortest prefix
	 * of `text` that {@link obfuscate} redacts exactly as it redacts that part
	 * of the whole text. No secret occurrence in the whole text (configured
	 * literal, `sharedRegexSecretValues` value, regex match) straddles the cut,
	 * and every regex entry finds the same matches in the prefix as in the
	 * whole text before it, so lookahead and other trailing context survive.
	 * A caller may therefore show any part of the redacted prefix, however much
	 * replacements shrink it. Text past the cut stays unredacted and mints
	 * nothing; the answer is `text.length` when no shorter prefix qualifies.
	 * Mints no placeholders.
	 */
	redactionPrefixEnd(text: string, limit: number, sharedRegexSecretValues?: ReadonlySet<string>): number {
		if (!this.obfuscates() || text.length <= limit) return text.length;
		const fullMatches = this.#regexMatches(text);
		const spans = fullMatches.map((match): [number, number] => [match.start, match.end]);
		const addOccurrences = (literal: string): void => {
			if (literal.length === 0) return;
			for (let at = text.indexOf(literal); at !== -1; at = text.indexOf(literal, at + 1)) {
				spans.push([at, at + literal.length]);
			}
		};
		this.#syncLiteralCaches();
		for (const literal of this.#configuredLiterals) addOccurrences(literal);
		for (const value of sharedRegexSecretValues ?? EMPTY_SECRET_VALUES) addOccurrences(value);
		const matchKey = (matches: readonly RegexMatchSpan[], before: number): string =>
			matches
				.filter(match => match.start < before)
				.map(match => `${match.entry}:${match.start}:${match.end}`)
				.join(",");
		let end = limit;
		for (;;) {
			// Step past every secret the cut would sever, until none straddles it.
			for (let moved = true; moved;) {
				moved = false;
				for (const [start, spanEnd] of spans) {
					if (start < end && end < spanEnd) {
						end = spanEnd;
						moved = true;
					}
				}
			}
			if (end >= text.length) return text.length;
			// A match can depend on context past its own end (lookahead, `\b`, `$`):
			// the prefix must reproduce the whole text's matches exactly.
			if (matchKey(this.#regexMatches(text.slice(0, end)), end) === matchKey(fullMatches, end)) return end;
			end = Math.min(text.length, end * 2);
		}
	}

	/**
	 * Where a still-growing `text` can be cut for display: the end of the
	 * longest prefix that {@link obfuscate} redacts the same way however the text
	 * goes on. The cut sits on a whitespace boundary before the trailing token
	 * (it can still grow into a secret or a placeholder), before a configured
	 * literal still arriving, and before any match it would sever or that
	 * reaches the end. A regex entry whose matches can include whitespace also
	 * holds text from the first of its probes no match covers yet, or, without
	 * probes, the last {@link STREAM_SPAN_WINDOW} characters.
	 *
	 * `from` resumes from a cut this returned for a prefix of `text`: scanning
	 * starts there and the result is never below it. Mints no placeholders.
	 */
	streamPrefixEnd(text: string, from = 0): number {
		if (!this.obfuscates()) return text.length;
		let end = tokenBoundary(text, text.length, from);
		if (end === from) return from;
		const spans: [number, number][] = [];
		this.#syncLiteralCaches();
		this.#streamLiterals ??= this.#configuredLiterals.filter(literal => WHITESPACE_RE.test(literal));
		for (const literal of this.#streamLiterals) {
			for (let at = text.indexOf(literal, from); at !== -1; at = text.indexOf(literal, at + 1)) {
				spans.push([at, at + literal.length]);
			}
			end = arrivingStart(text, literal, false, from, end);
		}
		const matches = this.#regexMatches(text, from);
		for (const match of matches) {
			spans.push([match.start, match.end]);
			// A match reaching the end can still grow.
			if (match.end === text.length) end = Math.min(end, match.start);
		}
		for (const [index, entry] of this.#regexEntries.entries()) {
			if (entry.spansWhitespace) end = this.#spanHold(index, entry, text, from, end, matches);
		}
		for (;;) {
			end = tokenBoundary(text, Math.max(end, from), from);
			const severed = spans.find(([start, spanEnd]) => start < end && end < spanEnd);
			if (severed !== undefined) {
				end = severed[0];
				continue;
			}
			if (end === from) return from;
			// A match can depend on context past its end (lookahead, `\b`, `$`):
			// the prefix must reproduce the whole text's matches before the cut.
			const differs = firstDifference(
				this.#regexMatches(text.slice(0, end), from),
				matches.filter(match => match.start < end),
			);
			if (differs === undefined) return end;
			end = differs;
		}
	}

	/** Where text a `spansWhitespace` entry may still match from begins in a stream. */
	#spanHold(
		index: number,
		entry: CompiledRegexEntry,
		text: string,
		from: number,
		cut: number,
		matches: readonly RegexMatchSpan[],
	): number {
		const probe = entry.streamProbe;
		if (probe === null) return Math.min(cut, text.length - STREAM_SPAN_WINDOW);
		let hold = cut;
		for (const literal of entry.scanProbes!) hold = arrivingStart(text, literal, entry.ignoreCase, from, hold);
		probe.lastIndex = from;
		for (let found = probe.exec(text); found !== null && found.index < hold; found = probe.exec(text)) {
			const at = found.index;
			if (!matches.some(match => match.entry === index && match.start <= at && at < match.end)) hold = at;
		}
		probe.lastIndex = 0;
		return hold;
	}

	/** Every non-empty regex-entry match in `text` starting at or after `from`, in entry order. */
	#regexMatches(text: string, from = 0): RegexMatchSpan[] {
		const matches: RegexMatchSpan[] = [];
		for (const [entry, { regex, scanProbe }] of this.#regexEntries.entries()) {
			// A lookbehind probe can precede `from`. Only gate fresh scans; resuming
			// should neither miss its context nor repeatedly search the settled prefix.
			if (from === 0 && scanProbe && !scanProbe.test(text)) continue;
			regex.lastIndex = from;
			for (;;) {
				const match = regex.exec(text);
				if (match === null) break;
				if (match[0].length === 0) {
					advanceRegexAfterEmptyMatch(regex, text);
					continue;
				}
				matches.push({ entry, start: match.index, end: match.index + match[0].length });
			}
			regex.lastIndex = 0;
		}
		return matches;
	}

	/**
	 * Obfuscate all secrets in text. Bidirectional placeholders for obfuscate mode, one-way for replace.
	 * Reuse batch and large standalone results while the registry and shared values are unchanged.
	 */
	obfuscate(text: string, sharedRegexSecretValues?: ReadonlySet<string>): string {
		if (!this.obfuscates()) return text;
		const sharedValues = sharedRegexSecretValues ?? EMPTY_SECRET_VALUES;
		const scan = this.#scanText(text);
		const revision = this.#revision.value;
		const epoch = this.#batchScans || cacheStandaloneScan(text) ? this.sharedEpoch(sharedValues) : undefined;
		if (scan.outputRevision === revision && scan.outputEpoch === epoch) return scan.output!;
		const result = this.#obfuscateNow(text, sharedValues, scan);
		// A call that minted is recomputed next time: its result may differ once the mint is known.
		// Bound standalone output retention relative to the input charged to the cache.
		if (
			epoch !== undefined &&
			this.#revision.value === revision &&
			(this.#batchScans || result.length <= text.length * 2)
		) {
			scan.output = result;
			scan.outputRevision = revision;
			scan.outputEpoch = epoch;
		}
		return result;
	}

	/**
	 * {@link obfuscate} for text that is only shown, never written back, which also masks:
	 *
	 * - a plain secret containing CR in its LF form, as the output sink leaves CRLF and lone CR line ends.
	 *   Its placeholder still stands for the secret as configured;
	 * - every value a regex entry has matched in any text while {@link setRecordingFoundValues} was on, whole, also
	 *   where the pattern does not match it.
	 *   Values shorter than {@link MIN_OBFUSCATE_SECRET_LEN} are left out: they may be ordinary words.
	 */
	obfuscateShown(text: string): string {
		if (!this.obfuscates()) return text;
		this.#syncLiteralCaches();
		if (this.#lineEndForms === undefined) this.#lineEndForms = this.#buildLineEndForms();
		if (this.#lineEndForms !== null) {
			const { detector, secrets } = this.#lineEndForms;
			text = text.replace(detector, found => secrets.get(found) ?? found);
		}
		// First, since it also finds the values in this text.
		const masked = this.obfuscate(text);
		const known = this.#maskFoundRegexValues(text);
		// Again on the result: a value found in text masked earlier holds the replacements of the secrets in it.
		return this.#maskFoundRegexValues(known === text ? masked : this.obfuscate(known));
	}

	/**
	 * `text` with every value in `#found` replaced, also where secrets inside the value are masked
	 * already. A value that overlaps other values or a configured secret is masked with them as one, so that no
	 * rest of either stays; one inside a longer configured secret or a placeholder is left to {@link obfuscate}.
	 */
	#maskFoundRegexValues(text: string): string {
		if (this.#found.values.size === 0) return text;
		// First, since building them can mint a placeholder this text already holds from an earlier obfuscator.
		const needles = this.#foundValueNeedles();
		const placeholders = text.includes("$$") ? this.#knownPlaceholderRanges(text) : [];
		const { text: view, segments } = buildReplaceRegexScan(text, placeholders, this.#deobfuscateMap);
		const spans: { start: number; end: number; found?: FoundRegexValue; placeholder?: boolean }[] = [];
		const addSpans = (needle: string, found?: FoundRegexValue): void => {
			if (needle.length === 0) return;
			for (let at = view.indexOf(needle); at !== -1; at = view.indexOf(needle, at + 1)) {
				spans.push({ start: at, end: at + needle.length, found });
			}
		};
		for (const { needle, found } of needles) addSpans(needle, found);
		if (spans.length === 0) return text;
		for (const literal of this.#configuredLiterals) addSpans(literal);
		for (const segment of segments) {
			if (segment.generatedPlaceholder) {
				spans.push({ start: segment.scanStart, end: segment.scanEnd, placeholder: true });
			}
		}
		// The widest first among those that start together: it covers the group unless a later one reaches past it.
		spans.sort((a, b) => a.start - b.start || b.end - a.end);
		let result = "";
		let cursor = 0;
		for (let i = 0; i < spans.length;) {
			const first = i;
			const start = spans[i].start;
			let end = spans[i].end;
			for (i++; i < spans.length && spans[i].start < end; i++) end = Math.max(end, spans[i].end);
			const group = spans.slice(first, i);
			let found: FoundRegexValue | undefined;
			let foundLength = 0;
			for (const span of group) {
				if (span.found === undefined || span.end - span.start <= foundLength) continue;
				found = span.found;
				foundLength = span.end - span.start;
			}
			if (found === undefined) continue;
			const holdsPlaceholder = group.some(span => span.placeholder);
			const covered = group.some(
				span =>
					span.start === start &&
					span.end === end &&
					(span.placeholder || (span.found === undefined && !holdsPlaceholder)),
			);
			if (covered) continue;
			const value = view.slice(start, end);
			// A placeholder restores its value, so it must not stand for one that holds a replace-mode match.
			const oneWay =
				found.entry.mode === "replace"
					? found.entry
					: (group.find(span => span.found?.entry.mode === "replace")?.found?.entry ??
						this.#replaceEntryMatching(value));
			const mapped = mapReplaceRegexMatch(segments, start, end);
			const canonical = this.#withReplacements(value);
			const replacement =
				oneWay === undefined
					? this.#placeholderForRegexChunk(canonical, found.entry.friendlyName, mapped.recursive)
					: (oneWay.replacement ??
						this.#found.values.get(canonical)?.replacement ??
						this.#generateRegexReplacement(canonical, oneWay.regex, { text: view, start, end }));
			result += text.slice(cursor, mapped.start) + replacement;
			cursor = mapped.end;
		}
		return cursor === 0 ? text : result + text.slice(cursor);
	}

	/**
	 * Each found value as written, and as it reads in text where the secrets in it were masked before: by
	 * {@link obfuscate}, with only the replace-mode literals replaced, and with the shorter found values replaced too.
	 */
	#foundValueNeedles(): readonly { needle: string; found: FoundRegexValue }[] {
		this.#syncLiteralCaches();
		if (this.#foundNeedles !== undefined && this.#foundNeedlesVersion === this.#found.version)
			return this.#foundNeedles;
		const replaced: [string, string][] = [];
		for (const [value, { entry, replacement = entry.replacement }] of this.#found.values) {
			if (replacement !== undefined) replaced.push([value, replacement]);
		}
		replaced.sort((a, b) => b[0].length - a[0].length);
		const needles: { needle: string; found: FoundRegexValue }[] = [];
		for (const [value, found] of this.#found.values) {
			const literalsMasked = this.#withReplacements(value);
			let allMasked = literalsMasked;
			for (const [inner, replacement] of replaced) {
				if (inner.length < value.length && allMasked.includes(inner)) {
					allMasked = allMasked.replaceAll(inner, () => replacement);
				}
			}
			for (const needle of new Set([value, this.#maskedInText(value), literalsMasked, allMasked])) {
				if (needle.length >= MIN_OBFUSCATE_SECRET_LEN) needles.push({ needle, found });
			}
		}
		this.#foundNeedles = needles;
		this.#foundNeedlesVersion = this.#found.version;
		return needles;
	}

	/**
	 * `value` as {@link obfuscate} masks the secrets in it within a longer text, placeholders expanded; `value` itself
	 * when it is masked whole there.
	 */
	#maskedInText(value: string): string {
		this.#syncLiteralCaches();
		const cached = this.#foundValuesInText.get(value);
		if (cached !== undefined) return cached;
		const recording = this.#found.recording;
		// What a pattern matches here is a part of a value that is known already.
		this.#found.recording = false;
		let form: string;
		try {
			// Between spaces, as in a command: a pattern may match only at the start or end of a text.
			const text = ` ${value} `;
			const masked = this.obfuscate(text);
			// Scanned without recording: the same text seen later must be scanned again.
			this.#standaloneScans.delete(text);
			const { text: view } = buildReplaceRegexScan(
				masked,
				this.#knownPlaceholderRanges(masked),
				this.#deobfuscateMap,
			);
			form = view.startsWith(" ") && view.endsWith(" ") ? view.slice(1, -1) : value;
			// A replacement alone holds no part of the value, and other text may show it.
			if (this.#generatedReplaceChunks.has(form) || this.#regexEntries.some(entry => entry.replacement === form)) {
				form = value;
			}
		} finally {
			this.#found.recording = recording;
		}
		this.#foundValuesInText.set(value, form);
		return form;
	}

	/** `value` with the replace-mode literals in it replaced. */
	#withReplacements(value: string): string {
		for (const [secret, replacement] of this.#replaceEntries) {
			if (secret.length > 0 && value.includes(secret)) value = value.replaceAll(secret, () => replacement);
		}
		return value;
	}

	#replaceEntryMatching(value: string): CompiledRegexEntry | undefined {
		if (!this.#hasReplaceRegex) return undefined;
		return this.#regexEntries.find(({ mode, regex }) => {
			if (mode !== "replace") return false;
			regex.lastIndex = 0;
			const matches = regex.test(value);
			regex.lastIndex = 0;
			return matches;
		});
	}

	/** Remember a value `entry` matched, for {@link obfuscateShown}. */
	#noteFoundRegexValue(value: string, entry: CompiledRegexEntry, replacement?: string): void {
		if (value.length < MIN_OBFUSCATE_SECRET_LEN) return;
		const found = this.#found.values.get(value);
		if (found !== undefined) {
			if (replacement === undefined || found.replacement !== undefined) return;
			found.replacement = replacement;
		} else {
			// The entry matched text masked earlier.
			if (value === entry.replacement || this.#generatedReplaceChunks.has(value)) return;
			// Copied: a slice would keep the whole text it was found in.
			const copy = Buffer.from(value, "utf16le").toString("utf16le");
			this.#found.values.set(copy, { entry, replacement });
		}
		this.#found.version++;
	}

	/** {@link #noteFoundRegexValue} for a match in partly masked text. */
	#noteFoundRegexMatch(match: CollectedRegexMatch, entry: CompiledRegexEntry, replacement?: string): void {
		if (!this.#found.recording) return;
		// A match clamped beside a placeholder leaves only a fragment of the value.
		if (match.canonicalValue.length !== match.scanMatchLength) return;
		this.#noteFoundRegexValue(match.canonicalValue, entry, replacement);
	}

	#buildLineEndForms(): { detector: RegExp; secrets: ReadonlyMap<string, string> } | null {
		const literals = this.#configuredLiterals;
		const configured = new Set(literals);
		const secrets = new Map<string, string>();
		for (const literal of literals) {
			if (!literal.includes("\r")) continue;
			const form = literal.replace(/\r\n?/g, "\n");
			if (!configured.has(form)) secrets.set(form, literal);
		}
		if (secrets.size === 0) return null;
		// Longest first, configured secrets included: a form inside a longer secret must not break that match.
		const found = [...literals, ...secrets.keys()].sort((a, b) => b.length - a.length);
		return { detector: new RegExp(found.map(literal => RegExp.escape(literal)).join("|"), "g"), secrets };
	}

	/**
	 * Identifies the contents of a shared-values set within this obfuscator:
	 * 0 when empty, equal for equal {@link SecretValueSet}s while cached,
	 * undefined (not memoizable) for other sets.
	 */
	sharedEpoch(values: ReadonlySet<string>): number | undefined {
		if (values.size === 0) return 0;
		if (!(values instanceof SecretValueSet)) return undefined;
		const key = values.contentKey;
		let epoch = this.#epochByContent.get(key);
		if (epoch === undefined) {
			// Epochs only grow, so a cleared key gets a fresh epoch and never aliases an old one.
			if (this.#epochByContent.size >= MAX_SHARED_EPOCHS) this.#epochByContent.clear();
			epoch = ++this.#epochCount;
			this.#epochByContent.set(key, epoch);
		}
		return epoch;
	}

	#obfuscateNow(text: string, sharedValues: ReadonlySet<string>, scan: TextScan): string {
		const currentValues = this.#collectStandalone(text, scan);
		// Resolve a lazy key before the replace phase whenever this pass will mint
		// a regex placeholder. The key registers itself as a replace-mode secret;
		// resolving it later, while processing the regex match, would expose key
		// bytes already present in this same provider-visible input.
		if (this.#keyProvider !== undefined && this.#willMintRegexPlaceholder(currentValues, sharedValues)) {
			this.#getKey();
		}
		const hasLiteral =
			scan.literalVersion === this.#literalVersion ? scan.hasLiteral : this.#hasConfiguredLiteral(text);
		// Every phase below is the identity on clean text, so skip building origin/scan state.
		if (currentValues.size === 0 && !hasLiteral && !scan.hasPlaceholderCandidate) return text;
		const previousCurrent = this.#currentRegexSecretValues;
		const previousShared = this.#sharedRegexSecretValues;
		this.#currentRegexSecretValues = new SecretValueSet(currentValues);
		this.#sharedRegexSecretValues = sharedValues;
		try {
			if (!hasLiteral && scan.hasPlaceholderCandidate && this.#isRedactionIdentity(text, scan.redactionEntries)) {
				return text;
			}
			return this.#obfuscateDirtyText(text, hasLiteral || scan.hasPlaceholderCandidate);
		} finally {
			this.#currentRegexSecretValues = previousCurrent;
			this.#sharedRegexSecretValues = previousShared;
		}
	}

	/**
	 * Whether `#obfuscateDirtyText(text)` would return `text` unchanged, decided
	 * without running it. This is the common shape of already-redacted history:
	 * text whose only redaction-relevant content is placeholders. Must run with
	 * the same current/shared values `#obfuscateDirtyText` would see. It holds
	 * exactly when:
	 * 1. the caller ruled out configured literals, so both literal phases are no-ops and
	 *    the text and its all-"I" origin reach the regex phase unchanged;
	 * 2. no placeholder candidate, at any start position, carries a friendly
	 *    prefix that is secret-shaped now. Prefix stripping is then a no-op,
	 *    and since that check is monotone in the known values, placeholder
	 *    recognition is the same in every context the dirty path scans with —
	 *    so the values it would collect are the ones already collected; and
	 * 3. every regex entry that passes its probe gate finds no match to act
	 *    on (`#collectRegexMatches` is empty), so the regex phase and the
	 *    replace-spillover stabilization rewrite nothing.
	 */
	#isRedactionIdentity(text: string, entries: readonly CompiledRegexEntry[]): boolean {
		PLACEHOLDER_RE.lastIndex = 0;
		for (;;) {
			const match = PLACEHOLDER_RE.exec(text);
			if (match === null) break;
			// Every start position, so this covers whichever candidates the
			// strip and recognition scans (each with its own resume rule) visit.
			PLACEHOLDER_RE.lastIndex = match.index + 1;
			if (placeholderWithoutFriendlyName(match[0]) === undefined) continue;
			const prefix = /^([A-Z0-9]+)_/.exec(match[0].slice(2, -2))?.[1];
			if (prefix !== undefined && this.#prefixIsSecretShaped(prefix)) {
				PLACEHOLDER_RE.lastIndex = 0;
				return false;
			}
		}
		PLACEHOLDER_RE.lastIndex = 0;

		let origin: string | undefined;
		for (const entry of entries) {
			origin ??= "I".repeat(text.length);
			entry.regex.lastIndex = 0;
			const matches = this.#collectRegexMatches(text, entry.regex, entry.mode, origin, entry.replacement);
			entry.regex.lastIndex = 0;
			if (matches.length > 0) return false;
		}
		return true;
	}

	/**
	 * Run `run` as one outbound batch (collect, then redact, over one message
	 * list) so each string is scanned once for both. Per-string scans and
	 * outputs carry to later batches, so history re-sent every request is not
	 * rescanned; strings no batch read for {@link SCAN_RETENTION_BATCHES}
	 * batches of their own kind are dropped. In particular, tool and stream
	 * batches between provider requests cannot evict the history. Nested calls
	 * join the outer batch (including a single settled assistant stream turn).
	 */
	batch<T>(run: () => T, kind: "history" | "transient" = "transient"): T {
		if (this.#batchScans) return run();
		const batch = kind === "history" ? this.#historyScans : this.#transientScans;
		this.#batchScans = batch;
		batch.generation++;
		try {
			return run();
		} finally {
			this.#batchScans = undefined;
			if (batch.generation % SCAN_RETENTION_BATCHES === 0) {
				const oldest = batch.generation - SCAN_RETENTION_BATCHES;
				for (const [text, scan] of batch.entries) {
					if (scan.batch <= oldest) batch.entries.delete(text);
				}
			}
		}
	}

	/**
	 * Placeholder ranges and the expanded scan view of `text`. Consecutive regex
	 * entries usually scan the same unchanged text, so the last result is reused
	 * while every input it depends on (registry, current and shared values) is
	 * unchanged.
	 */
	#regexScanFor(text: string): RegexScanMemo {
		const memo = this.#lastRegexScan;
		const current = this.#currentRegexSecretValues;
		const shared = this.#sharedRegexSecretValues;
		if (
			memo !== undefined &&
			memo.text === text &&
			memo.revision === this.#revision.value &&
			memo.current === current &&
			memo.currentSize === current.size &&
			memo.shared === shared &&
			memo.sharedSize === shared.size
		) {
			return memo;
		}
		const ranges = this.#knownPlaceholderRanges(text);
		const scan = buildReplaceRegexScan(text, ranges, this.#deobfuscateMap);
		this.#lastRegexScan = {
			text,
			revision: this.#revision.value,
			current,
			currentSize: current.size,
			shared,
			sharedSize: shared.size,
			ranges,
			scan,
		};
		return this.#lastRegexScan;
	}

	#obfuscateDirtyText(text: string, needsLiteralPhases: boolean): string {
		// `origin` runs parallel to `result` (one tag char per result char): "I" for
		// bytes carried from the INPUT (placeholders from a PRIOR obfuscate() call)
		// and "F" for bytes this call freshly inserted. The SDK obfuscates messages
		// in both convertToLlm and transformProviderContext, and prior-turn messages
		// re-enter every turn, so obfuscate() must be a fixed point: a regex must not
		// re-redact around a placeholder that arrived in the input (which would
		// corrupt a prior replacement marker, e.g. REDACTED -> REDACTEDDACTED).
		// Tracking by RANGE (not token value) keeps a fresh placeholder that happens
		// to equal a prior one (same secret seen raw again) eligible for cross-match.
		// 1. Process replace-mode plain secrets. Even on a literal miss, replace-mode
		// regexes can reveal additional values during simulation.
		let { text: result, origin } =
			needsLiteralPhases || this.#hasReplaceRegex
				? this.#applyReplaceLiteralsCollectingRegexValues(text, this.#currentRegexSecretValues)
				: { text, origin: "I".repeat(text.length) };

		// 2. Without a configured literal or a placeholder to strip, the raw scan
		// already proved every plain replacement is a no-op.
		if (needsLiteralPhases) {
			({ text: result, origin } = this.#stripUnsafeFriendlyPrefixes(result, origin));
			for (const [secret, placeholder] of this.#plainEntries) {
				({ text: result, origin } = this.#replaceOutsidePlaceholdersTracked(
					result,
					origin,
					secret,
					this.#placeholderForCurrentInput(placeholder),
					"F",
				));
			}
		}

		// 3. Process regex entries — discover new matches
		for (const entry of this.#regexEntries) {
			if (!this.#entryMayMatch(entry, result)) continue;
			entry.regex.lastIndex = 0;
			const matches = this.#collectRegexMatches(result, entry.regex, entry.mode, origin, entry.replacement);

			for (const match of matches) {
				if (entry.mode === "replace") {
					if (match.preserveGeneratedPlaceholders) {
						if (this.#keepsPreservedPlaceholderMatch(match, origin, entry)) continue;
						this.#noteFoundRegexMatch(match, entry);
						let replaceEnd = match.end;
						let span = result.slice(match.start, replaceEnd);
						if (entry.replacement !== undefined) {
							const trailingChunk = trailingOutsidePreservedPlaceholderChunk(span, placeholder =>
								this.#isGeneratedPlaceholder(placeholder),
							);
							if (trailingChunk.length > 0 && entry.replacement.startsWith(trailingChunk)) {
								const trailingSuffix = entry.replacement.slice(trailingChunk.length);
								if (trailingSuffix.length > 0 && result.slice(replaceEnd).startsWith(trailingSuffix)) {
									replaceEnd += trailingSuffix.length;
									span = result.slice(match.start, replaceEnd);
								}
							}
						}
						// A custom replacement is a single redaction marker for the whole
						// match, so emit it once around the preserved placeholder rather
						// than per surrounding chunk (which duplicates it, e.g.
						// `api_key=***#…#api_key=***`). Without one, each surrounding chunk
						// gets its own length-matched fixed-point marker, checked in the
						// expanded scan context so marker bytes cannot re-match beside the
						// preserved placeholder on the next pass. The origin of any placeholder
						// PRESERVED inside `span` must survive verbatim — blanket-tagging the
						// whole redacted span "I" would relabel a same-call-fresh ("F")
						// placeholder as prior-call, wrongly triggering the spillover-skip
						// above for a LATER regex entry over content this call just redacted.
						const redacted = this.#redactAroundPreservedPlaceholders(
							span,
							origin.slice(match.start, replaceEnd),
							entry,
							match,
						);
						result = replaceRange(result, match.start, replaceEnd, redacted.text);
						origin = replaceRange(origin, match.start, replaceEnd, redacted.origin);
					} else {
						const replacement = entry.replacement ?? match.defaultReplacement;
						if (replacement === undefined) {
							throw new Error("regex replace match missing a generated replacement");
						}
						this.#noteFoundRegexMatch(match, entry, replacement);
						result = replaceRange(result, match.start, match.end, replacement);
						origin = replaceRange(origin, match.start, match.end, "I".repeat(replacement.length));
					}
				} else {
					if (match.scanMatchLength < MIN_OBFUSCATE_SECRET_LEN) {
						// Tone down short regex matches to avoid obfuscating small
						// words/fragments. Measure the regex's own match length in the
						// canonical (placeholder-expanded) scan view, not the rewritten
						// source span, so the threshold reflects how much content the regex
						// actually matched.
						continue;
					}
					if (match.preserveInputPlaceholders) {
						// The match straddled a prior-call placeholder. When the placeholder's
						// own value already satisfies the regex on its own AND the surrounding
						// raw bytes do not independently match, those bytes are greedy spillover
						// (e.g. the trailing `A` in `SECRETUV→#…#A`): obfuscating them mints
						// fresh placeholders on re-obfuscation and drifts the provider-visible
						// history and prompt-cache prefix. Leave the placeholder atomic and the
						// spillover verbatim — a fixed point. Outside bytes are still obfuscated
						// when the placeholder value alone cannot match (they are structurally
						// part of the secret, e.g. an `api_key=` prefix the regex requires) or
						// when they independently match the regex on their own.
						if (
							match.inputPlaceholderInnerIndependentlyMatches &&
							!match.inputPlaceholderOutsideIndependentlyMatches
						) {
							continue;
						}
						this.#noteFoundRegexMatch(match, entry);
						const span = result.slice(match.start, match.end);
						const spanOrigin = origin.slice(match.start, match.end);
						const obfuscated = this.#obfuscateOutsidePlaceholdersTracked(span, spanOrigin, entry.friendlyName);
						result = replaceRange(result, match.start, match.end, obfuscated.text);
						origin = replaceRange(origin, match.start, match.end, obfuscated.origin);
						continue;
					}
					const placeholder = this.#placeholderForRegexChunk(
						match.canonicalValue,
						entry.friendlyName,
						match.recursive,
					);
					this.#noteFoundRegexMatch(match, entry);
					result = replaceRange(result, match.start, match.end, placeholder);
					origin = replaceRange(origin, match.start, match.end, "F".repeat(placeholder.length));
				}
			}
			if (entry.mode === "replace") {
				for (const secretValue of this.#collectRegexSecretValues(result)) {
					this.#currentRegexSecretValues.add(secretValue);
				}
			}
		}
		({ text: result, origin } = this.#stabilizeReplaceRegexPlaceholderSpillover(result, origin));

		return result;
	}

	/** Restore keyed placeholders for actual tool execution. */
	deobfuscate(text: string): string {
		return this.#deobfuscate(text);
	}

	// Reverse-direction counterpart to `#isGeneratedPlaceholder`'s guard: the
	// bare-alias fallback below intentionally accepts ANY prefix so a
	// placeholder minted under a renamed friendly name still deobfuscates
	// (see `#prefixIsSecretShaped`'s docstring for why), but unconditionally
	// stripping and ignoring an attacker-authored prefix would let a forged
	// token like `$$GITHUBPATABC123_<suffix-copied-from-any-real-placeholder>$$`
	// restore to that OTHER secret's raw value with no check at all — worse
	// than the obfuscate-direction leak, since deobfuscation is what feeds
	// tool-call arguments and provider-output restoration. Refuse the
	// fallback (leave the token as opaque, unresolved text) when the prefix
	// is itself secret-shaped; an exact full-token match is unaffected, since
	// that was minted by this instance and carries no forgery risk.
	#lookupLiveAlias(placeholder: string): DeobfuscationMapping | undefined {
		const direct = this.#deobfuscateMap.get(placeholder);
		if (direct !== undefined) return direct;
		const bare = placeholderWithoutFriendlyName(placeholder);
		if (bare === undefined || this.#prefixIsSecretShaped(placeholder.slice(2, placeholder.indexOf("_")))) {
			return undefined;
		}
		return this.#deobfuscateMap.get(bare);
	}

	#deobfuscate(text: string): string {
		if (!this.hasSecrets() || !text.includes("$$")) return text;
		let result = text;
		for (;;) {
			let shouldContinue = false;
			const next = result.replace(PLACEHOLDER_RE, match => {
				const mapped = this.#lookupLiveAlias(match);
				if (mapped !== undefined) {
					shouldContinue ||= mapped.recursive;
					return mapped.secret;
				}
				return match;
			});
			if (next === result || !shouldContinue || !next.includes("$$")) return next;
			result = next;
		}
	}

	/** Deep-walk an object, deobfuscating string values for LIVE paths (keyed placeholders only). */
	deobfuscateObject<T>(obj: T): T {
		if (!this.hasSecrets()) return obj;
		return deepWalkStrings(obj, s => this.deobfuscate(s));
	}

	/** Deep-walk an object, obfuscating all string values. */
	obfuscateObject<T>(obj: T): T {
		if (!this.obfuscates()) return obj;
		return deepWalkStrings(obj, s => this.obfuscate(s));
	}

	#generateReplacement(chunk: string): string {
		// Redact a per-chunk remainder to a marker that is a fixed point under
		// re-redaction on ANY obfuscator sharing the key, so persisted obfuscated text
		// — and the provider prompt-cache prefixes it anchors — never drifts across a
		// restart. The marker keeps the `Z`/`ZZ` sentinel prefix (already a fixed point
		// for <=2-char remainders) and, for longer remainders, a key-derived run that
		// depends ONLY on the key and length. A fresh obfuscator reproduces the
		// identical marker (so re-redacting it stays idempotent across restarts, where
		// the content-derived chunk plus the session-local `#generatedReplaceChunks`
		// were not), yet the run is unpredictable without the per-install key, so raw
		// remainder bytes that merely look sentinel-shaped (e.g. `ZZZZ`) cannot equal
		// the marker and are still redacted instead of passed through.
		const replacement =
			chunk.length <= 2
				? "Z".repeat(chunk.length)
				: `ZZ${buildKeyedReplacementRun(this.#getKey(), chunk.length - 2)}`;
		this.#generatedReplaceChunks.add(replacement);
		return replacement;
	}

	/**
	 * Replacement for a whole CONFIGURED secret value (a plain replace-mode entry
	 * or the redacted key). Unlike a per-chunk remainder redaction, the output
	 * must differ from the input so a value equal to the `Z`/`ZZ` sentinel is not
	 * emitted verbatim. A plain secret only matches its own literal, so the
	 * perturbed output stays a fixed point under re-obfuscation.
	 */
	#generateSecretReplacement(secret: string): string {
		const replacement = ensureDistinctReplacement(generateDeterministicReplacement(secret), secret);
		this.#generatedReplaceChunks.add(replacement);
		return replacement;
	}

	/**
	 * Replacement for a default (no custom replacement) regex match. The output must
	 * be a fixed point under re-obfuscation: a regex can re-match its own replacement,
	 * and a later obfuscate() pass would then re-redact it — at best churning the
	 * provider-visible text, at worst oscillating back to the raw matched value. The
	 * deterministic replacement already differs from most values, but it is
	 * all-alphanumeric and a regex may still match it, either directly (a `Z`/`ZZ`
	 * sentinel collision, or a class like `[A-Za-z0-9]+`) or only in context
	 * (lookbehind/lookahead/`\b`, e.g. `(?<=api=)[AZ]`). When it would re-match,
	 * search same-length candidates IN CONTEXT for one the regex does not re-match:
	 * that value is a stable fixed point and cannot re-leak. A single perturbation is
	 * not enough — it may also match (e.g. `B`, not `A`, for `Z|A`) — so the search
	 * tries further candidates before giving up. When no candidate avoids the regex (a
	 * pathological match-everything config such as `.`/`[\s\S]`), the content-hash
	 * deterministic value is NOT usable as a fallback: it will itself be re-matched on
	 * the next pass, and because it is derived from the bytes being replaced, rehashing
	 * those bytes (the marker itself, not the original secret) produces a DIFFERENT
	 * value — churning the redaction, and the provider prompt-cache prefix it anchors,
	 * across every re-obfuscation. Fall back instead to a marker that depends only
	 * on `this.#key` and the value's length, not its content, so re-matching and
	 * re-redacting it reproduces the IDENTICAL marker every time, which the
	 * pathological case requires since no value can escape the regex at all. This
	 * cannot reuse `#generateReplacement`'s own <=2-char branch directly: that
	 * branch is the fixed `Z`/`ZZ` sentinel, which is itself a value this fallback
	 * could be asked to replace (an input of exactly `Z` or `ZZ`), and returning it
	 * unchanged would ship the raw secret to the provider — the exact failure plain
	 * replace-mode secrets avoid via `ensureDistinctReplacement`. Neither
	 * `ensureDistinctReplacement`'s single-char flip NOR a length-changing marker is
	 * usable here: a pathological regex re-matches ANY same-length value, including
	 * a flipped one, so a value-dependent flip oscillates between the two forever;
	 * and a regex with no quantifier (matching one input character per match, e.g.
	 * `.`) re-scans a LONGER marker as several independent same-regex matches on the
	 * next pass, re-expanding each one — unbounded growth, not a fixed point. Use a
	 * SAME-LENGTH keyed run instead of the sentinel for <=2 chars: content-independent
	 * (so it is trivially its own fixed point once emitted) and no longer a public,
	 * install-independent constant, closing the specific guessable collision
	 * (`Z`/`ZZ`) the sentinel had. A same-length, content-independent marker cannot
	 * mathematically rule out equaling some pathological input by construction (the
	 * marker is itself a same-length string a match-everything regex also matches),
	 * but that residual case now requires guessing this install's private key rather
	 * than a universal constant — the same class of accepted risk
	 * `generateDeterministicReplacement`'s hash collision already carries for longer
	 * values.
	 * A regex that is UNCONDITIONALLY pathological for a length <= 2 — matching
	 * literally every candidate in isolation, independent of context, like `.`
	 * or `[\s\S]` — is now rejected at construction/config-load time instead
	 * (see `regexHasUnresolvableShortMatchFallback`), since for that narrow
	 * case the residual risk above is fully avoidable rather than merely
	 * unlikely. This branch, and the residual risk above, still applies to a
	 * length > 2 pathological config and to a length <= 2 pattern that is only
	 * pathological in a SPECIFIC match's surrounding context (the
	 * construction-time check tests the regex in isolation, not every context
	 * it could appear in).
	 */
	#generateRegexReplacement(value: string, regex: RegExp, context: RegexMatchContext): string {
		let replacement = generateDeterministicReplacement(value);
		// Verify in context, not just against the sentinel collision: the
		// deterministic replacement is all-alphanumeric and a context-sensitive regex
		// (lookbehind/lookahead/`\b`) can re-match it even when it differs from the
		// value, so a later pass would re-redact and could oscillate back to the raw
		// secret. Search for a candidate the regex does not re-match in place.
		if (replacement === value || regexRematchesInContext(replacement, regex, context)) {
			const stable = findNonMatchingReplacement(value, regex, context);
			// See docstring above: same-length keyed run for <=2 chars (never the
			// `Z`/`ZZ` sentinel, which a <=2 char value could itself be), otherwise
			// the ordinary keyed-run fallback #generateReplacement already uses.
			replacement =
				stable ??
				(value.length <= 2
					? buildKeyedReplacementRun(this.#getKey(), value.length)
					: this.#generateReplacement(value));
			regex.lastIndex = 0;
		}
		this.#generatedReplaceChunks.add(replacement);
		return replacement;
	}

	#generateRegexChunkReplacement(chunk: string, regex: RegExp, context: RegexMatchContext): string {
		let replacement = this.#generateReplacement(chunk);
		if (regexRematchesInContext(replacement, regex, context)) {
			const stable = findNonMatchingReplacement(chunk, regex, context);
			if (stable !== undefined) {
				replacement = stable;
				this.#generatedReplaceChunks.add(replacement);
			}
			regex.lastIndex = 0;
		}
		return replacement;
	}

	#redactRegexMatchOutsidePlaceholders(
		text: string,
		origin: string,
		regex: RegExp,
		context: RegexMatchContext,
	): { text: string; origin: string } {
		let scanCursor = context.start;
		return transformOutsidePlaceholdersTracked(
			text,
			origin,
			placeholder => this.#isGeneratedPlaceholder(placeholder),
			chunk => {
				const start = scanCursor;
				scanCursor += chunk.length;
				if (chunk.length === 0) return "";
				return this.#generateRegexChunkReplacement(chunk, regex, {
					text: context.text,
					start,
					end: scanCursor,
				});
			},
			placeholder => {
				scanCursor +=
					lookupFriendlyPlaceholderAlias(this.#deobfuscateMap, placeholder)?.secret.length ?? placeholder.length;
				return placeholder;
			},
		);
	}

	#stabilizeReplaceRegexPlaceholderSpillover(text: string, origin: string): { text: string; origin: string } {
		let result = text;
		let currentOrigin = origin;
		for (const entry of this.#regexEntries) {
			if (entry.mode !== "replace" || entry.replacement !== undefined) continue;
			if (!this.#entryMayMatch(entry, result)) continue;
			entry.regex.lastIndex = 0;
			const matches = this.#collectRegexMatches(result, entry.regex, entry.mode, currentOrigin, entry.replacement);
			entry.regex.lastIndex = 0;
			for (const match of matches) {
				if (!match.preserveGeneratedPlaceholders) continue;
				if (this.#keepsPreservedPlaceholderMatch(match, currentOrigin, entry)) continue;
				const span = result.slice(match.start, match.end);
				const redacted = this.#redactAroundPreservedPlaceholders(
					span,
					currentOrigin.slice(match.start, match.end),
					entry,
					match,
				);
				if (redacted.text === span) continue;
				result = replaceRange(result, match.start, match.end, redacted.text);
				currentOrigin = replaceRange(currentOrigin, match.start, match.end, redacted.origin);
			}
		}
		return { text: result, origin: currentOrigin };
	}

	/**
	 * Whether a replace-mode match that spans preserved placeholders must stay verbatim. Either its single outside chunk
	 * is a replace chunk freshly generated this call, or it is a greedy spillover: the match only reached across a
	 * prior-call placeholder because the placeholder's own value satisfies the regex, and the surrounding raw bytes do
	 * not independently match. Re-redacting those bytes drifts the deterministic scramble across passes (e.g.
	 * `…#…#ZZJ5sotJ` → `…#…#ZZpvsotJ`), invalidating prompt-cache prefixes despite no new input; leaving them is a
	 * fixed point. Structurally-required bytes (placeholder value alone cannot match) and independently-matching outside
	 * chunks still get redacted. Only prior-call (`origin "I"`) placeholders set these flags, so first-pass redaction of
	 * genuinely new bytes is intact.
	 */
	#keepsPreservedPlaceholderMatch(match: CollectedRegexMatch, origin: string, entry: CompiledRegexEntry): boolean {
		if (
			match.preserveInputPlaceholders &&
			entry.replacement === undefined &&
			match.inputPlaceholderOutsideChunkCount === 1 &&
			match.inputPlaceholderOutsideStart >= 0 &&
			origin
				.slice(
					match.inputPlaceholderOutsideStart,
					match.inputPlaceholderOutsideStart + match.inputPlaceholderOutside.length,
				)
				.includes("F") &&
			this.#generatedReplaceChunks.has(match.inputPlaceholderOutside)
		) {
			return true;
		}
		return match.inputPlaceholderInnerIndependentlyMatches && !match.inputPlaceholderOutsideIndependentlyMatches;
	}

	/** Redacts a replace-mode `span` around the generated placeholders it preserves: the entry's fixed replacement, else a regex-shaped marker per chunk. */
	#redactAroundPreservedPlaceholders(
		span: string,
		spanOrigin: string,
		entry: CompiledRegexEntry,
		match: CollectedRegexMatch,
	): { text: string; origin: string } {
		return entry.replacement !== undefined
			? redactWithFixedReplacementOutsidePlaceholders(span, spanOrigin, entry.replacement, placeholder =>
					this.#isGeneratedPlaceholder(placeholder),
				)
			: this.#redactRegexMatchOutsidePlaceholders(span, spanOrigin, entry.regex, match.scanContext);
	}

	/**
	 * Cheap literal gate before a regex scan: a text containing none of the
	 * entry's probes cannot match, and a literal search costs a fraction of a
	 * lookbehind regex over the whole provider context. Without probes the
	 * regex always runs.
	 */
	#entryMayMatch(entry: CompiledRegexEntry, text: string): boolean {
		return entry.probe === null || entry.probe.test(text);
	}

	#createPlaceholder(secret: string, friendlyName?: string, recursive = false, named = false): string {
		const hint = inferCaseHint(secret);
		// Key the base on the EXACT secret value, never a case-folded form. The
		// case hint is only a model-visible label. If two distinct secrets that
		// differ solely by ASCII case shared one case-folded base, a provider that
		// saw one placeholder could swap the hint to synthesize the sibling
		// secret's keyed token, and live deobfuscation (provider output / tool-call
		// args) would restore a value that was never provider-visible. Exact-value
		// keying gives every secret an independent base, so a sibling token cannot
		// be derived without the per-install key.
		const baseKey = secret;
		// A friendly name that embeds a configured secret's literal (or matches a
		// configured regex pattern) would bake that secret straight into a
		// LEGITIMATE, exact-registered placeholder — later scans recognize the
		// whole token as already-generated on an EXACT match, before the
		// alias-fallback prefix check above ever runs, so the embedded secret
		// would never be scanned. Drop the label for this mint rather than risk
		// it; the secret still gets a bare (unprefixed) placeholder. The collision
		// check runs against the FULL normalized label — `sanitizeForCollisionCheck`,
		// not yet capped at `MAX_FRIENDLY_NAME_LEN` — so a secret longer than the
		// 32-char display cap (or one whose sanitized form exceeds it) still gets
		// caught: a truncated `requestedFriendlyName` can never contain a longer
		// secret's full sanitized form, so checking the truncated label would let
		// the secret's first 32 (post-cap) characters leak as an accepted prefix.
		const requestedFriendlyName = friendlyName ? sanitizeSecretFriendlyName(friendlyName) : undefined;
		const sanitizedFriendlyName =
			requestedFriendlyName !== undefined &&
			friendlyName !== undefined &&
			!this.#friendlyNameCollidesWithSecret(sanitizeForCollisionCheck(friendlyName), friendlyName, secret)
				? requestedFriendlyName
				: undefined;
		const preferredBase = this.#resolvePreferredPlaceholderBase(baseKey);
		const preferredPlaceholder = buildPlaceholder(hint, preferredBase, sanitizedFriendlyName);
		if (!this.#placeholderConflicts(preferredPlaceholder, secret)) {
			this.#registerDeobfuscationAlias(preferredPlaceholder, secret, recursive, named);
			return preferredPlaceholder;
		}

		for (let attempt = 1; ; attempt++) {
			const fallbackBase = this.#reserveFallbackPlaceholderBase(baseKey, attempt);
			const placeholder = buildPlaceholder(hint, fallbackBase, sanitizedFriendlyName);
			if (!this.#placeholderConflicts(placeholder, secret)) {
				this.#registerDeobfuscationAlias(placeholder, secret, recursive, named);
				return placeholder;
			}
		}
	}

	#resolvePreferredPlaceholderBase(baseKey: string): string {
		const existing = this.#placeholderBaseByKey.get(baseKey);
		if (existing !== undefined) return existing;

		for (let attempt = 0; ; attempt++) {
			const base =
				attempt === 0
					? buildHashBase(this.#getKey(), baseKey)
					: buildHashBase(this.#getKey(), `${baseKey}\0${attempt}`);
			if (isReservedWireReferenceBase(base)) continue;
			const owner = this.#placeholderBaseOwners.get(base);
			if (owner !== undefined && owner !== baseKey) continue;
			this.#placeholderBaseOwners.set(base, baseKey);
			this.#placeholderBaseByKey.set(baseKey, base);
			return base;
		}
	}

	#reserveFallbackPlaceholderBase(baseKey: string, startAttempt: number): string {
		for (let attempt = startAttempt; ; attempt++) {
			const owner = `${baseKey}\0collision\0${attempt}`;
			const base = buildHashBase(this.#getKey(), `${baseKey}\0collision\0${attempt}`);
			if (isReservedWireReferenceBase(base) || this.#placeholderBaseOwners.has(base)) continue;
			this.#placeholderBaseOwners.set(base, owner);
			return base;
		}
	}

	#placeholderCollides(placeholder: string, secret: string): boolean {
		const existing = this.#deobfuscateMap.get(placeholder);
		return existing !== undefined && existing.secret !== secret;
	}

	// A friendly placeholder is only safe if BOTH its full token and its
	// friendly-name-independent alias are free (or already ours), AND the token
	// itself is not another configured secret's literal value. Without the
	// latter check, a placeholder minted for secret A that happens to equal
	// secret B's raw content passes silently: B's own plain-secret redaction
	// pass (sorted by length, run once per obfuscate() call) already completed
	// before A's placeholder existed in the text, so B is never redacted out of
	// it — A's placeholder becomes a verbatim, provider-visible copy of B.
	#placeholderConflicts(placeholder: string, secret: string): boolean {
		if (this.#placeholderCollides(placeholder, secret)) return true;
		if (this.#configuredSecretValues.has(placeholder) && placeholder !== secret) return true;
		const unprefixed = placeholderWithoutFriendlyName(placeholder);
		if (unprefixed === undefined) return false;
		if (this.#placeholderCollides(unprefixed, secret)) return true;
		return this.#configuredSecretValues.has(unprefixed) && unprefixed !== secret;
	}

	// A sanitized friendly name must not double as a live secret: it becomes a
	// verbatim, model-visible prefix on every placeholder minted for THIS
	// secret, baked in via an exact `#deobfuscateMap` entry rather than the
	// alias fallback — so it needs its own check independent of the scan-skip
	// alias guard in `#isGeneratedPlaceholder`. Reuses `#prefixIsSecretShaped`
	// for the sanitized-vs-sanitized comparisons (configured plain secrets,
	// every regex-discovered secret this instance has ever minted a
	// placeholder for) and the sanitized-label-vs-regex-pattern check, then
	// adds two label-specific checks `#prefixIsSecretShaped` cannot make: the
	// CURRENT secret being minted right now — which, on its first-ever mint,
	// is not yet in `#prefixIsSecretShaped`'s previously-discovered set, since
	// that set is only populated AFTER this call returns — normalized the
	// same way (catches, e.g., `friendlyName: "TOKABC123"` for a regex secret
	// whose literal match is `tok_abc123`, which the sanitized-name-vs-pattern
	// check misses when the pattern is case-sensitive/punctuated); and the RAW
	// (pre-sanitization) label against every configured regex pattern (catches
	// `friendlyName: "tok_abc123"` literally, which the SANITIZED label
	// `"TOKABC123"` could never match against that same case-sensitive
	// pattern). Any of these means the text is meant to be redacted, not
	// stamped unredacted onto every use of this secret.
	/**
	 * On a combined detector miss, only regexes without a required literal can match.
	 * For placeholder-bearing input, also retain the declared probe decisions for
	 * the identity check. A derived probe can rule out a raw match but not a match
	 * in the expanded view, so it must never prune a redaction entry.
	 */
	#collectRegexSecretValues(text: string, probesPossible = true, scan?: TextScan): ReadonlySet<string> {
		const entries = probesPossible ? this.#regexEntries : this.#unprobedRegexEntries;
		if (!entries.length) return EMPTY_SECRET_VALUES;
		let values: Set<string> | undefined;
		let placeholders: { start: number; end: number }[] | undefined;
		const rawHit = probesPossible && this.#rawProbeDetector?.test(text);
		const caselessHit = probesPossible && this.#caselessProbeDetector?.test(text);
		const candidates: CompiledRegexEntry[] | undefined =
			scan?.hasPlaceholderCandidate && (rawHit || caselessHit) ? [] : undefined;
		for (const entry of entries) {
			const passes = !entry.scanProbe || ((entry.ignoreCase ? caselessHit : rawHit) && entry.scanProbe.test(text));
			if (candidates && (entry.probe === null || passes)) candidates.push(entry);
			if (!passes) continue;
			let nextPlaceholder = 0;
			entry.regex.lastIndex = 0;
			for (;;) {
				const match = entry.regex.exec(text);
				if (match === null) break;
				if (match[0].length === 0) {
					advanceRegexAfterEmptyMatch(entry.regex, text);
					continue;
				}
				(values ??= new Set()).add(match[0]);
				// Noted here as written: the redaction phases see the value with the secrets in it already masked.
				if (!scan || !this.#found.recording) continue;
				const end = entry.regex.lastIndex;
				if (scan.hasPlaceholderCandidate) {
					placeholders ??= this.#knownPlaceholderRanges(text);
					// Recognizing a placeholder can run this regex.
					entry.regex.lastIndex = end;
					while (nextPlaceholder < placeholders.length && placeholders[nextPlaceholder].end < match.index) {
						nextPlaceholder++;
					}
					// A match that holds or stops at a placeholder is only a part of the value written there.
					if (nextPlaceholder < placeholders.length && placeholders[nextPlaceholder].start <= end) continue;
				}
				this.#noteFoundRegexValue(match[0], entry);
			}
			entry.regex.lastIndex = 0;
		}
		if (scan && candidates) scan.redactionEntries = candidates;
		return values ?? EMPTY_SECRET_VALUES;
	}

	collectRegexSecretValuesForObfuscation(text: string): ReadonlySet<string> {
		const values = this.#collectStandalone(text, this.#scanText(text));
		// Never expose a mutable cached set to callers.
		return values.size ? new Set(values) : EMPTY_SECRET_VALUES;
	}

	/** Collect shared values and report whether this text could change at the current revision. */
	collectTextForObfuscation(text: string, shared: SecretValueSet): boolean {
		const scan = this.#scanText(text);
		const values = this.#collectStandalone(text, scan);
		for (const value of values) shared.add(value);
		return values.size !== 0 || scan.hasLiteral || scan.hasPlaceholderCandidate;
	}

	/**
	 * Raw regex scan and literal check for `text`, shared by every collection
	 * and redaction of the same string within a {@link batch}.
	 */
	#scanText(text: string): TextScan {
		const literalVersion = this.#literalVersion;
		const batch = this.#batchScans;
		const entries = batch?.entries ?? (cacheStandaloneScan(text) ? this.#standaloneScans : undefined);
		const cached = entries?.get(text);
		if (cached !== undefined) {
			if (batch) cached.batch = batch.generation;
			if (cached.literalVersion !== literalVersion) {
				cached.literalVersion = literalVersion;
				cached.hasLiteral = this.#hasConfiguredLiteral(text);
			}
			return cached;
		}
		// Clean text (the common case) is ruled out in one combined pass.
		const mayNeedRedaction = this.#mayNeedRedaction(text);
		const scan: TextScan = {
			batch: batch?.generation ?? 0,
			initialValues: EMPTY_SECRET_VALUES,
			redactionEntries: this.#unprobedRedactionEntries,
			hasPlaceholderCandidate: mayNeedRedaction && text.includes("$$"),
			literalVersion,
			hasLiteral: mayNeedRedaction && this.#hasConfiguredLiteral(text),
			collectedRevision: -1,
			collectedValues: undefined,
			outputRevision: -1,
			outputEpoch: -1,
			output: undefined,
		};
		scan.initialValues = this.#collectRegexSecretValues(text, mayNeedRedaction, scan);
		entries?.set(text, scan);
		return scan;
	}

	/**
	 * Standalone collection (no current/shared values in play): the raw scan
	 * plus replace simulation. Within a batch the result is computed once per
	 * string and registry revision; the simulation can mint (e.g. resolve the
	 * key), in which case it is not reused.
	 */
	#collectStandalone(text: string, scan: TextScan): ReadonlySet<string> {
		// With no replacements to simulate, even placeholder-bearing input needs no origin string or rescan.
		if (
			!scan.hasLiteral &&
			(!this.#hasReplaceRegex || (scan.initialValues.size === 0 && !scan.hasPlaceholderCandidate))
		) {
			return scan.initialValues;
		}
		const reusable = this.#currentRegexSecretValues.size === 0 && this.#sharedRegexSecretValues.size === 0;
		if (reusable && scan.collectedValues !== undefined && scan.collectedRevision === this.#revision.value) {
			return scan.collectedValues;
		}
		const revision = this.#revision.value;
		const values = new Set(scan.initialValues);
		// Add regex values that only appear once replace-mode literals and regexes are applied.
		this.#applyReplaceLiteralsCollectingRegexValues(text, values);
		if (reusable && this.#revision.value === revision) {
			scan.collectedValues = values;
			scan.collectedRevision = revision;
		}
		return values;
	}

	/**
	 * Applies replace-mode literals to `text` (every byte tagged as input, "I") and adds to `values` each regex secret
	 * value visible in the result, including ones only replace-mode regexes reveal.
	 */
	#applyReplaceLiteralsCollectingRegexValues(text: string, values: Set<string>): { text: string; origin: string } {
		let result = text;
		let origin = "I".repeat(text.length);
		for (const [secret, replacement] of this.#replaceEntries) {
			({ text: result, origin } = this.#replaceOutsidePlaceholdersTracked(result, origin, secret, replacement, "I"));
		}
		// Both callers seed `values` from the input scan. Only replacement output can add a new value.
		if (result !== text) {
			for (const secretValue of this.#collectRegexSecretValues(result)) values.add(secretValue);
		}
		for (const secretValue of this.#collectRegexSecretValuesAfterRegexReplacements(result, origin)) {
			values.add(secretValue);
		}
		return { text: result, origin };
	}

	#collectRegexSecretValuesAfterRegexReplacements(text: string, origin: string): Set<string> {
		const values = new Set<string>();
		let simulated = text;
		let simulatedOrigin = origin;
		for (const entry of this.#regexEntries) {
			if (entry.mode !== "replace") continue;
			if (!this.#entryMayMatch(entry, simulated)) continue;
			entry.regex.lastIndex = 0;
			const matches = this.#collectRegexMatches(
				simulated,
				entry.regex,
				entry.mode,
				simulatedOrigin,
				entry.replacement,
			);
			entry.regex.lastIndex = 0;
			if (matches.length === 0) continue;
			for (const match of [...matches].sort((a, b) => b.start - a.start)) {
				const replacement = entry.replacement ?? match.defaultReplacement;
				if (replacement === undefined) continue;
				for (const secretValue of this.#collectRegexSecretValues(replacement)) {
					values.add(secretValue);
				}
				simulated = replaceRange(simulated, match.start, match.end, replacement);
				simulatedOrigin = replaceRange(simulatedOrigin, match.start, match.end, "I".repeat(replacement.length));
			}
			for (const secretValue of this.#collectRegexSecretValues(simulated)) {
				values.add(secretValue);
			}
		}
		return values;
	}

	#friendlyNameCollidesWithSecret(sanitizedName: string, rawName: string, secret: string): boolean {
		if (this.#prefixIsSecretShaped(sanitizedName)) return true;
		const sanitizedSecretValue = sanitizeForCollisionCheck(secret);
		if (sanitizedLabelCollidesWithSecret(sanitizedName, sanitizedSecretValue)) return true;
		for (const entry of this.#regexEntries) {
			entry.regex.lastIndex = 0;
			const matches = entry.regex.test(rawName);
			entry.regex.lastIndex = 0;
			if (matches) return true;
		}
		return false;
	}

	#placeholderForCurrentInput(placeholder: string): string {
		const bare = placeholderWithoutFriendlyName(placeholder);
		return bare !== undefined && this.#prefixIsSecretShaped(placeholder.slice(2, placeholder.indexOf("_")))
			? bare
			: placeholder;
	}

	#stripUnsafeFriendlyPrefixes(text: string, origin: string): { text: string; origin: string } {
		PLACEHOLDER_RE.lastIndex = 0;
		let result = "";
		let resultOrigin = "";
		let cursor = 0;
		for (;;) {
			const match = PLACEHOLDER_RE.exec(text);
			if (match === null) break;
			const placeholder = match[0];
			const replacement = this.#placeholderForCurrentInput(placeholder);
			if (replacement === placeholder) {
				resumePlaceholderScanAfterRejectedCandidate(match);
				continue;
			}
			result += text.slice(cursor, match.index);
			resultOrigin += origin.slice(cursor, match.index);
			result += replacement;
			resultOrigin += origin[match.index]?.repeat(replacement.length) ?? "";
			cursor = match.index + placeholder.length;
		}
		result += text.slice(cursor);
		resultOrigin += origin.slice(cursor);
		return { text: result, origin: resultOrigin };
	}

	stripUnsafeFriendlyPlaceholderPrefixes(text: string, sharedRegexSecretValues: ReadonlySet<string>): string {
		if (!text.includes("$$")) return text;
		const previousCurrent = this.#currentRegexSecretValues;
		const previousShared = this.#sharedRegexSecretValues;
		this.#currentRegexSecretValues = new SecretValueSet();
		this.#sharedRegexSecretValues = sharedRegexSecretValues;
		try {
			return this.#stripUnsafeFriendlyPrefixes(text, "I".repeat(text.length)).text;
		} finally {
			this.#currentRegexSecretValues = previousCurrent;
			this.#sharedRegexSecretValues = previousShared;
		}
	}

	#registerDeobfuscationAlias(placeholder: string, secret: string, recursive: boolean, named: boolean): void {
		const mapping: DeobfuscationMapping = named ? { secret, recursive, namedOnly: true } : { secret, recursive };
		this.#registerDeobfuscationToken(placeholder, mapping);
		const bare = placeholderWithoutFriendlyName(placeholder);
		if (bare !== undefined) this.#registerDeobfuscationToken(bare, mapping);
	}

	#registerDeobfuscationToken(placeholder: string, mapping: DeobfuscationMapping): void {
		const existing = this.#deobfuscateMap.get(placeholder);
		if (existing === undefined || (!mapping.namedOnly && existing.secret === mapping.secret)) {
			this.#deobfuscateMap.set(placeholder, mapping);
		}
	}

	// Whether an alnum-only, uppercase friendly-name-shaped prefix dropped from
	// a candidate placeholder token is itself something that should have been
	// redacted, rather than an arbitrary label: a sanitized form of a
	// configured plain secret's value, a sanitized form of any regex-
	// discovered secret's value this instance has ever minted a placeholder
	// for, or text a configured regex pattern matches directly. Shared by the
	// obfuscate-direction guard below and the deobfuscate-direction bare-alias
	// guard in `#deobfuscate` — both fall back to a friendly-name-independent
	// alias keyed only by the hash suffix, so both need the same defense
	// against a forged/attacker-chosen prefix.
	#prefixIsSecretShaped(prefix: string): boolean {
		if (this.#configuredSecretValues.collidesWithLabel(prefix)) return true;
		if (this.#currentRegexSecretValues.collidesWithLabel(prefix)) return true;
		if (labelCollidesWithAnySecret(prefix, this.#sharedRegexSecretValues)) return true;
		if (this.#mintedSecretValues.collidesWithLabel(prefix)) return true;
		let regexMatches = this.#prefixRegexMatches.get(prefix);
		if (regexMatches === undefined) {
			regexMatches = false;
			for (const entry of this.#regexEntries) {
				entry.regex.lastIndex = 0;
				const matches = entry.regex.test(prefix);
				entry.regex.lastIndex = 0;
				if (matches) {
					regexMatches = true;
					break;
				}
			}
			if (this.#prefixRegexMatches.size < MAX_PREFIX_REGEX_MEMO) this.#prefixRegexMatches.set(prefix, regexMatches);
		}
		return regexMatches;
	}

	// A placeholder is an exact match, or the friendly-name-independent bare
	// alias: needed so a placeholder minted under a NOW-renamed friendly name
	// (same secret, same key, different `secrets.yml` label) still round-trips
	// when older provider-visible text is re-scanned by a renamed-config
	// instance — the hash suffix is a keyed digest of the secret VALUE alone,
	// so a same-key instance recomputes it identically regardless of the
	// label. The dropped prefix is otherwise unconstrained text, though: an
	// attacker who has observed ANY live placeholder's hash suffix elsewhere
	// in the transcript could wrap it around a DIFFERENT real secret's
	// plaintext (or a normalized rendering of one) to make the whole token
	// look pre-redacted and smuggle that secret through untouched.
	// `#prefixIsSecretShaped` above guards against that, shared with the
	// deobfuscate-direction check in `#deobfuscate`.
	#isGeneratedPlaceholder(placeholder: string): boolean {
		return this.#lookupLiveAlias(placeholder) !== undefined;
	}

	// Replace `search` with `replacement` outside known generated placeholders while
	// maintaining a parallel `origin` tag string (one char per result char): kept
	// bytes keep their tag, inserted `replacement` bytes get `tag`, and preserved
	// placeholder spans keep their original tags. Lets later passes tell prior-call
	// placeholders ("I") from ones freshly inserted this call ("F") by RANGE.
	#replaceOutsidePlaceholdersTracked(
		text: string,
		origin: string,
		search: string,
		replacement: string,
		tag: string,
	): { text: string; origin: string } {
		// No occurrence: the rebuild below would reproduce both strings verbatim.
		if (search.length === 0 || !text.includes(search)) return { text, origin };
		return this.#rewriteOutsidePlaceholdersTracked(
			text,
			origin,
			placeholder => placeholder !== search,
			(from, to) => {
				let chunkText = "";
				let chunkOrigin = "";
				let last = from;
				let idx = text.indexOf(search, from);
				while (idx !== -1 && idx + search.length <= to) {
					chunkText += text.slice(last, idx) + replacement;
					chunkOrigin += origin.slice(last, idx) + tag.repeat(replacement.length);
					last = idx + search.length;
					idx = text.indexOf(search, last);
				}
				return { text: chunkText + text.slice(last, to), origin: chunkOrigin + origin.slice(last, to) };
			},
		);
	}

	/**
	 * Rebuilds `text` and its parallel `origin` tags: generated placeholders that `keep` accepts carry over verbatim with
	 * their tags, and each non-empty stretch between them becomes `chunk(from, to)`.
	 */
	#rewriteOutsidePlaceholdersTracked(
		text: string,
		origin: string,
		keep: (placeholder: string) => boolean,
		chunk: (from: number, to: number) => { text: string; origin: string },
	): { text: string; origin: string } {
		PLACEHOLDER_RE.lastIndex = 0;
		let outText = "";
		let outOrigin = "";
		let pending = 0;
		const emitChunk = (from: number, to: number): void => {
			if (from >= to) return;
			const out = chunk(from, to);
			outText += out.text;
			outOrigin += out.origin;
		};
		for (;;) {
			const match = PLACEHOLDER_RE.exec(text);
			if (match === null) break;
			if (!(this.#isGeneratedPlaceholder(match[0]) && keep(match[0]))) {
				resumePlaceholderScanAfterRejectedCandidate(match);
				continue;
			}
			emitChunk(pending, match.index);
			outText += match[0];
			outOrigin += origin.slice(match.index, match.index + match[0].length);
			pending = match.index + match[0].length;
		}
		emitChunk(pending, text.length);
		return { text: outText, origin: outOrigin };
	}

	#placeholderForRegexChunk(secret: string, friendlyName: string | undefined, recursive = false): string {
		let placeholder = this.#plainMappings.get(secret) ?? this.#regexPlaceholders.get(secret);
		if (placeholder === undefined) {
			placeholder = this.#createPlaceholder(secret, friendlyName, recursive);
			this.#regexPlaceholders.set(secret, placeholder);
			this.#mintedSecretValues.add(secret);
		}
		return this.#placeholderForCurrentInput(placeholder);
	}

	#obfuscateOutsidePlaceholdersTracked(
		text: string,
		origin: string,
		friendlyName: string | undefined,
	): { text: string; origin: string } {
		return this.#rewriteOutsidePlaceholdersTracked(
			text,
			origin,
			() => true,
			(from, to) => {
				const placeholder = this.#placeholderForRegexChunk(text.slice(from, to), friendlyName);
				return { text: placeholder, origin: "F".repeat(placeholder.length) };
			},
		);
	}

	#knownPlaceholderRanges(text: string): Array<{ start: number; end: number }> {
		PLACEHOLDER_RE.lastIndex = 0;
		const ranges: Array<{ start: number; end: number }> = [];
		for (;;) {
			const match = PLACEHOLDER_RE.exec(text);
			if (match === null) break;
			if (this.#isGeneratedPlaceholder(match[0])) {
				ranges.push({ start: match.index, end: match.index + match[0].length });
			} else {
				resumePlaceholderScanAfterRejectedCandidate(match);
			}
		}
		return ranges;
	}

	#collectRegexMatches(
		text: string,
		regex: RegExp,
		mode: "obfuscate" | "replace",
		origin: string,
		replacement: string | undefined,
	): CollectedRegexMatch[] {
		const { ranges: knownPlaceholderRanges, scan: regexScan } = this.#regexScanFor(text);
		const scanText = regexScan.text;
		regex.lastIndex = 0;
		const matches: CollectedRegexMatch[] = [];
		for (;;) {
			const match = regex.exec(scanText);
			if (match === null) break;
			if (match[0].length === 0) {
				advanceRegexAfterEmptyMatch(regex, scanText);
				continue;
			}
			let start = match.index;
			let end = match.index + match[0].length;
			let scanMatchLength = match[0].length;
			let scanMatchValue = match[0];
			let canonicalValue = "";
			let recursive = false;
			let preserveGeneratedPlaceholders = false;
			let preserveInputPlaceholders = false;
			let inputPlaceholderOutside = "";
			let inputPlaceholderOutsideIndependentlyMatches = false;
			let inputPlaceholderOutsideStart = -1;
			let inputPlaceholderOutsideChunkCount = 0;
			let inputPlaceholderInnerIndependentlyMatches = false;

			let mapped = mapReplaceRegexMatch(regexScan.segments, start, end);
			if (mapped.partialPlaceholderCut) {
				// The match straddles a generated placeholder (its boundary falls inside
				// the secret's expanded value). Rewriting across the token drops bytes
				// (obfuscate) or drifts the redaction across re-obfuscation passes
				// (replace), so the cut secret must stay as its existing placeholder.
				// But wholly-outside bytes on either side of the placeholder are still
				// provider-visible content covered by the regex. Probe the prefix against
				// the full expanded scan text so right-hand context supplied by the
				// placeholder still satisfies lookahead/alternatives, then clamp the
				// accepted match to the prefix boundary. If no prefix is available, redact
				// the outside suffix that was covered by the full-context match. Every
				// resume point computed below is chained through
				// `extendPastAdjacentPlaceholders`: a resume position that lands exactly on
				// the START of ANOTHER placeholder must skip that one too before a fresh
				// `regex.exec` attempt runs there, so a run of adjacent placeholders resolves
				// identically whether its LEADING member is raw text this call is about to
				// placeholder or is already a placeholder from a prior call/pass (see that
				// helper's doc for the cross-call drift this prevents).
				const cutResumeIndex = mapped.cutResumeIndex;
				const prefixScanEnd = mapped.firstPlaceholderScanStart;
				let handledOutside = false;
				if (prefixScanEnd > match.index) {
					regex.lastIndex = match.index;
					const prefixMatch = regex.exec(scanText);
					if (prefixMatch !== null && prefixMatch[0].length > 0 && prefixMatch.index < prefixScanEnd) {
						const prefixStart = prefixMatch.index;
						const prefixEnd = Math.min(prefixMatch.index + prefixMatch[0].length, prefixScanEnd);
						const prefixMapped = mapReplaceRegexMatch(regexScan.segments, prefixStart, prefixEnd);
						if (!prefixMapped.partialPlaceholderCut && prefixEnd > prefixStart) {
							start = prefixStart;
							end = prefixEnd;
							scanMatchValue = scanText.slice(prefixStart, prefixEnd);
							// Keep the full match length in the expanded scan view (not the
							// clamped prefix length) — the short-match guard below measures the
							// regex's own match length, so a full-size match with a short
							// outside-prefix remainder must not be undercounted as too short,
							// matching the suffix-clamp branch below.
							scanMatchLength = match[0].length;
							mapped = prefixMapped;
							regex.lastIndex = extendPastAdjacentPlaceholders(regexScan.segments, prefixEnd);
							handledOutside = true;
						}
					}
				}
				if (!handledOutside && cutResumeIndex < end) {
					const suffixStart = cutResumeIndex;
					const suffixEnd = end;
					const suffixMapped = mapReplaceRegexMatch(regexScan.segments, suffixStart, suffixEnd);
					if (!suffixMapped.partialPlaceholderCut) {
						start = suffixStart;
						end = suffixEnd;
						scanMatchValue = scanText.slice(suffixStart, suffixEnd);
						scanMatchLength = match[0].length;
						mapped = suffixMapped;
						regex.lastIndex = extendPastAdjacentPlaceholders(regexScan.segments, suffixEnd);
						handledOutside = true;
					}
				}
				if (!handledOutside) {
					regex.lastIndex = extendPastAdjacentPlaceholders(regexScan.segments, cutResumeIndex);
					continue;
				}
			}
			// Scan-space coordinates of the match (placeholders expanded). The default
			// redaction's fixed-point check must run against this expanded view — the
			// view re-obfuscation actually scans — not the literal `#…#` text, or a
			// redaction adjacent to a placeholder (e.g. an outside prefix before a cut
			// secret) could drift when the placeholder expands and connects to it.
			const scanMatchStart = start;
			const scanMatchEnd = end;
			let defaultReplacement: string | undefined;
			start = mapped.start;
			end = mapped.end;
			preserveGeneratedPlaceholders = mapped.preserveGeneratedPlaceholders;
			// A match overlapping a placeholder that arrived in the INPUT (origin tag
			// "I" — generated by a PRIOR obfuscate() call) must preserve that
			// placeholder atomically so repeated obfuscation stays a fixed point. If
			// raw bytes surround it, they still need redaction; branch-specific
			// replacement below keeps prior placeholders while covering the
			// non-placeholder chunks.
			const overlapsInputPlaceholder = knownPlaceholderRanges.some(
				range => start < range.end && end > range.start && origin[range.start] === "I",
			);
			preserveInputPlaceholders = overlapsInputPlaceholder;
			if (overlapsInputPlaceholder) {
				const firstOutside = firstOutsidePlaceholderRange(start, end, knownPlaceholderRanges);
				if (
					mode === "replace" &&
					replacement !== undefined &&
					firstOutside !== undefined &&
					text.slice(firstOutside.start, firstOutside.start + replacement.length) === replacement
				) {
					const expandedEnd = firstOutside.start + replacement.length;
					if (expandedEnd > end) {
						regex.lastIndex = Math.max(regex.lastIndex, match.index + match[0].length + expandedEnd - end);
						end = expandedEnd;
					}
				}
				inputPlaceholderOutside = textOutsidePlaceholderRanges(text, start, end, knownPlaceholderRanges);
				inputPlaceholderOutsideStart =
					firstOutsidePlaceholderRange(start, end, knownPlaceholderRanges)?.start ?? -1;
				inputPlaceholderOutsideChunkCount = countOutsidePlaceholderRanges(start, end, knownPlaceholderRanges);
				if (inputPlaceholderOutside.length === 0) continue;
				const resumeIndex = regex.lastIndex;
				// Test each outside chunk in isolation rather than the concatenation of
				// all of them: concatenating chunks that sit on either side of the
				// placeholder erases the `#…#` token boundary between them (e.g. a
				// prefix "ABCDEFGH" that independently matches `\b[A-Z]{8}\b` next to a
				// placeholder, followed by a raw "I" suffix, concatenates to "ABCDEFGHI"
				// — which does NOT match, since the boundary the placeholder provided is
				// gone). That false negative would leave a genuinely independent,
				// secret-shaped chunk unredacted. Each chunk is tested in BOTH its real
				// literal-token context (where the token's own non-word boundary can
				// complete a boundary-sensitive pattern) and the EXPANDED scan context —
				// the same view re-obfuscation's own regex scan runs against — so a
				// lookbehind/lookahead that only resolves once the neighboring
				// placeholder is expanded (e.g. `(?<=ABCDEFGH)SECRET` beside a
				// placeholder for `ABCDEFGH`) also counts as an independent match.
				inputPlaceholderOutsideIndependentlyMatches = outsidePlaceholderRangesAnyIndependentlyMatch(
					text,
					scanText,
					regexScan.segments,
					start,
					end,
					knownPlaceholderRanges,
					regex,
				);
				// Whether the placeholder's own (deobfuscated) value satisfies the regex
				// with the surrounding raw bytes dropped. When it does, those raw bytes
				// are greedy spillover the match never needed (e.g. the trailing `A` in
				// `SECRETUV→#…#A`); obfuscating them on re-obfuscation drifts the
				// provider-visible history and prompt-cache prefix. When it does NOT
				// (e.g. `api_key=` literal that the placeholder value alone cannot match),
				// the outside bytes are structurally required and must be obfuscated.
				const innerText = placeholderInnerText(text, start, end, knownPlaceholderRanges, this.#deobfuscateMap);
				regex.lastIndex = 0;
				inputPlaceholderInnerIndependentlyMatches = innerText.length > 0 && regex.test(innerText);
				regex.lastIndex = resumeIndex;
			}
			if (mode === "replace") {
				canonicalValue = scanMatchValue;
				recursive = mapped.recursive;
			} else {
				const overlappingRanges = knownPlaceholderRanges.filter(range => start < range.end && end > range.start);
				const containedByPlaceholder = overlappingRanges.some(range => start >= range.start && end <= range.end);
				if (containedByPlaceholder) {
					continue;
				}
				const canonical = deobfuscateGeneratedPlaceholderRanges(
					text,
					start,
					end,
					knownPlaceholderRanges,
					this.#deobfuscateMap,
				);
				canonicalValue = canonical.text;
				recursive = canonical.recursive;
			}

			const scanContext = {
				text: scanText,
				start: scanMatchStart,
				end: scanMatchEnd,
			};
			if (mode === "replace" && replacement === undefined && !preserveGeneratedPlaceholders) {
				const savedLastIndex = regex.lastIndex;
				defaultReplacement = this.#generateRegexReplacement(scanMatchValue, regex, scanContext);
				regex.lastIndex = savedLastIndex;
			}
			matches.push({
				start,
				end,
				value: text.slice(start, end),
				defaultReplacement,
				canonicalValue,
				scanMatchLength,
				recursive,
				preserveGeneratedPlaceholders,
				preserveInputPlaceholders,
				inputPlaceholderOutside,
				inputPlaceholderOutsideIndependentlyMatches,
				inputPlaceholderOutsideStart,
				inputPlaceholderOutsideChunkCount,
				inputPlaceholderInnerIndependentlyMatches,
				scanContext,
			});
		}
		return matches.reverse();
	}
}
