import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import type { MnemopiOptions } from "@oh-my-pi/pi-mnemopi";
import { $envExact, getMemoriesDir, logger, withLoopPhase } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { expandTilde } from "../tools/path-utils";

import {
	cfgMnemopiAutoRecall,
	cfgMnemopiAutoRetain,
	cfgMnemopiBank,
	cfgMnemopiDbPath,
	cfgMnemopiDebug,
	cfgMnemopiDenseMinCosine,
	cfgMnemopiEmbeddingApiKey,
	cfgMnemopiEmbeddingApiUrl,
	cfgMnemopiEmbeddingInputType,
	cfgMnemopiEmbeddingModel,
	cfgMnemopiEmbeddingQueryPrefix,
	cfgMnemopiEmbeddingVariant,
	cfgMnemopiEnhancedRecall,
	cfgMnemopiInjectionTokenLimit,
	cfgMnemopiLlmApiKey,
	cfgMnemopiLlmBaseUrl,
	cfgMnemopiLlmMode,
	cfgMnemopiLlmModel,
	cfgMnemopiNoEmbeddings,
	cfgMnemopiPolyphonicRecall,
	cfgMnemopiProactiveLinking,
	cfgMnemopiRecallContextTurns,
	cfgMnemopiRecallLimit,
	cfgMnemopiRecallMaxQueryChars,
	cfgMnemopiRetainEveryNTurns,
	cfgMnemopiScoping,
} from "./settings";

export type MnemopiLlmMode = "none" | "smol" | "remote";

export type MnemopiScoping = "global" | "per-project" | "per-project-tagged";

export type MnemopiProviderOptions = Pick<
	MnemopiOptions,
	"noEmbeddings" | "embeddings" | "embeddingModel" | "embeddingApiUrl" | "embeddingApiKey" | "llm" | "debug"
>;

export interface MnemopiBackendConfig {
	dbPath: string;
	baseBank?: string;
	bank: string;
	globalBank?: string;
	retainBank?: string;
	recallBanks?: readonly string[];
	scoping?: MnemopiScoping;
	autoRecall: boolean;
	autoRetain: boolean;
	polyphonicRecall: boolean;
	enhancedRecall: boolean;
	proactiveLinking: boolean;
	retainEveryNTurns: number;
	recallLimit: number;
	recallContextTurns: number;
	recallMaxQueryChars: number;
	injectionTokenLimit: number;
	debug: boolean;
	providerOptions: MnemopiProviderOptions;
	llmMode: MnemopiLlmMode;
	llmBaseUrl?: string;
	llmApiKey?: string;
	llmModel?: string;
}

/** The embedding model memory search uses: the configured override, else the variant's model. */
export function configuredEmbeddingModel(settings: Settings): string {
	// Map the variant explicitly rather than indexing an object with the raw config
	// value (which could resolve an inherited property like `__proto__`); any value
	// other than the multilingual variant falls back to the English default.
	const variantModel =
		cfgMnemopiEmbeddingVariant.get(settings) === "multilingual"
			? "intfloat/multilingual-e5-large"
			: "BAAI/bge-base-en-v1.5";
	return cfgMnemopiEmbeddingModel.get(settings)?.trim() || variantModel;
}

export function loadMnemopiConfig(settings: Settings, agentDir: string): MnemopiBackendConfig {
	const configuredDbPath = cfgMnemopiDbPath.get(settings);
	const cwd = settings.getCwd();
	const scoping = cfgMnemopiScoping.get(settings);
	// Separators only: `path.normalize` would also collapse `..`, which names another directory after a symlink.
	const dbPath = configuredDbPath?.trim()
		? expandTilde(configuredDbPath.trim()).replaceAll("/", path.sep)
		: path.join(getMemoriesDir(agentDir), "mnemopi", "mnemopi.db");
	const scope = computeMnemopiBankScope(cfgMnemopiBank.get(settings), cwd, scoping);
	const recallBanks =
		scoping === "global" ? scope.recallBanks : extendRecallWithLegacyBanks(scope.recallBanks, dbPath, cwd);
	const llmMode = cfgMnemopiLlmMode.get(settings);
	const embeddingModel = configuredEmbeddingModel(settings);
	return {
		dbPath,
		baseBank: scope.baseBank,
		bank: scope.bank,
		globalBank: scope.globalBank,
		retainBank: scope.retainBank,
		recallBanks,
		scoping,
		autoRecall: cfgMnemopiAutoRecall.get(settings),
		autoRetain: cfgMnemopiAutoRetain.get(settings),
		polyphonicRecall: cfgMnemopiPolyphonicRecall.get(settings),
		enhancedRecall: cfgMnemopiEnhancedRecall.get(settings),
		proactiveLinking: cfgMnemopiProactiveLinking.get(settings),
		retainEveryNTurns: Math.max(1, Math.floor(cfgMnemopiRetainEveryNTurns.get(settings))),
		recallLimit: Math.max(1, Math.floor(cfgMnemopiRecallLimit.get(settings))),
		recallContextTurns: Math.max(1, Math.floor(cfgMnemopiRecallContextTurns.get(settings))),
		recallMaxQueryChars: Math.max(256, Math.floor(cfgMnemopiRecallMaxQueryChars.get(settings))),
		injectionTokenLimit: Math.max(256, Math.floor(cfgMnemopiInjectionTokenLimit.get(settings))),
		debug: cfgMnemopiDebug.get(settings),
		providerOptions: {
			noEmbeddings: cfgMnemopiNoEmbeddings.get(settings),
			debug: cfgMnemopiDebug.get(settings),
			embeddingModel,
			embeddingApiUrl: cfgMnemopiEmbeddingApiUrl.get(settings),
			embeddingApiKey: resolveKeyReference(cfgMnemopiEmbeddingApiKey.get(settings)),
			embeddings: {
				// A blank prefix is unset; a set one keeps its whitespace (`query: `).
				queryPrefix: cfgMnemopiEmbeddingQueryPrefix.get(settings) || undefined,
				inputType: cfgMnemopiEmbeddingInputType.get(settings),
				// Pass through as-is: mnemopi ignores a non-positive floor and falls back to the env or model default.
				denseMinCosine: cfgMnemopiDenseMinCosine.get(settings),
			},
			llm:
				llmMode === "remote"
					? {
							baseUrl: cfgMnemopiLlmBaseUrl.get(settings),
							apiKey: resolveKeyReference(cfgMnemopiLlmApiKey.get(settings)),
							model: cfgMnemopiLlmModel.get(settings),
						}
					: false,
		},
		llmMode,
		llmBaseUrl: cfgMnemopiLlmBaseUrl.get(settings),
		llmApiKey: resolveKeyReference(cfgMnemopiLlmApiKey.get(settings)),
		llmModel: cfgMnemopiLlmModel.get(settings),
	};
}

const DEFAULT_SHARED_BANK = "default";

// Cap legacy-bank scanning at session start so a pathological banks/
// directory cannot dominate startup latency.
const LEGACY_BANK_SCAN_LIMIT = 64;

export interface MnemopiBankScope {
	baseBank: string;
	bank: string;
	globalBank: string;
	retainBank: string;
	recallBanks: readonly string[];
}

/**
 * Resolve write/recall banks for a session.
 *
 * Mnemopi has no tag-filtered recall, so `per-project-tagged` maps to a
 * project-local write bank plus a shared recall-visible bank. The project
 * bank is derived purely from {@link cwd} — see {@link projectBank} for the
 * stability contract.
 */
export function computeMnemopiBankScope(
	configured: string | undefined,
	cwd: string,
	scoping: MnemopiScoping,
): MnemopiBankScope {
	const project = projectBank(configured, cwd);
	const globalBank = sharedBank(configured);
	switch (scoping) {
		case "global":
			return {
				baseBank: globalBank,
				bank: globalBank,
				globalBank,
				retainBank: globalBank,
				recallBanks: [globalBank],
			};
		case "per-project":
			return {
				baseBank: globalBank,
				bank: project,
				globalBank,
				retainBank: project,
				recallBanks: [project],
			};
		case "per-project-tagged":
			return {
				baseBank: globalBank,
				bank: project,
				globalBank,
				retainBank: project,
				recallBanks: project === globalBank ? [project] : [project, globalBank],
			};
	}
}

function sharedBank(configured: string | undefined): string {
	return sanitizeBankName(configured) ?? DEFAULT_SHARED_BANK;
}

/**
 * Derive the per-project bank id from `cwd` alone.
 *
 * Earlier versions resolved the enclosing git root before hashing, which
 * made the bank id unstable: removing or adding a `.git` anywhere above the
 * cwd repointed the same conversation directory to a different bank and
 * fragmented memories (#2412). The git lookup is gone here; the rescue path
 * for already-fragmented installs lives in {@link extendRecallWithLegacyBanks}.
 */
function projectBank(configured: string | undefined, cwd: string): string {
	const projectRoot = path.resolve(cwd || ".");
	const project = projectBankSegment(projectRoot);
	const base = sanitizeBankName(configured);
	return limitBankName(base ? `${base}-${project}` : project);
}

/**
 * Stable project-identity segment derived from an absolute project root:
 * `<sanitized-basename>-<Bun.hash(projectRoot).toString(36)>`, clamped to the
 * bank-name limit. Shared by mnemopi bank scoping and the sharpshooter
 * project store so both subsystems key the same directory identically.
 */
export function projectBankSegment(projectRoot: string): string {
	const project = sanitizeBankName(path.basename(projectRoot)) ?? "default";
	return limitBankName(`${project}-${Bun.hash(projectRoot).toString(36)}`);
}

/**
 * Discover sibling banks under `<dbDir>/banks/` whose `working_memory` rows
 * all carry the active `cwd` in `metadata_json.$.cwd`, and add those safe
 * single-cwd banks to the recall set. This rescues memories stranded by a
 * previous, less-stable bank derivation (#2412) without recalling mixed-cwd
 * legacy banks wholesale under per-project isolation.
 *
 * Robust by design: a missing banks directory, unreadable bank dir, or
 * corrupt SQLite file is silently skipped. Scanning is capped at
 * {@link LEGACY_BANK_SCAN_LIMIT} to bound startup cost.
 */
export function extendRecallWithLegacyBanks(
	resolved: readonly string[],
	dbPath: string,
	cwd: string,
): readonly string[] {
	return withLoopPhase("mnemopi.open", () => {
		const banksDir = path.join(path.dirname(dbPath), "banks");
		const cwdAbs = path.resolve(cwd || ".");
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(banksDir, { withFileTypes: true });
		} catch {
			return resolved;
		}
		const have = new Set(resolved);
		const extras: string[] = [];
		let scanned = 0;
		for (const entry of entries) {
			if (!entry.isDirectory() || have.has(entry.name)) continue;
			if (scanned >= LEGACY_BANK_SCAN_LIMIT) break;
			scanned++;
			const candidate = path.join(banksDir, entry.name, "mnemopi.db");
			if (bankOnlyHasCwd(candidate, cwdAbs)) extras.push(entry.name);
		}
		return extras.length === 0 ? resolved : [...resolved, ...extras];
	});
}

function bankOnlyHasCwd(dbPath: string, cwd: string): boolean {
	try {
		try {
			return probeBankCwd(dbPath, cwd, true);
		} catch (error) {
			if (!(error instanceof Error) || !("code" in error) || error.code !== "SQLITE_CANTOPEN") throw error;
			// Recreate missing WAL sidecars without ignoring concurrent WAL rows or
			// creating a database that has disappeared since directory enumeration.
			return probeBankCwd(dbPath, cwd, false);
		}
	} catch (error) {
		logger.debug("Mnemopi: legacy bank probe failed", { dbPath, error: String(error) });
		return false;
	}
}

function probeBankCwd(dbPath: string, cwd: string, readonly: boolean): boolean {
	const db = new Database(dbPath, readonly ? { readonly: true } : { readwrite: true, create: false });
	try {
		// "Safe" = no row with a different/missing cwd AND at least one matching row. Both probes stop at
		// the first hit, and CASE skips the matching probe once an unsafe row disqualifies the bank.
		using statement = db.prepare<{ safe: number }, [string]>(`
				SELECT CASE
					WHEN EXISTS(SELECT 1 FROM working_memory WHERE json_extract(metadata_json, '$.cwd') IS NOT ?1) THEN 0
					ELSE EXISTS(SELECT 1 FROM working_memory WHERE json_extract(metadata_json, '$.cwd') = ?1)
				END AS safe
		`);
		const row = statement.get(cwd);
		return row?.safe === 1;
	} finally {
		db.close();
	}
}

function sanitizeBankName(value: string | undefined): string | undefined {
	const raw = value?.trim();
	if (!raw) return undefined;
	const sanitized = raw.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
	return sanitized ? limitBankName(sanitized) : undefined;
}

function limitBankName(name: string): string {
	if (name.length <= 64) return name;
	const hash = Bun.hash(name).toString(36);
	const prefixLength = Math.max(1, 63 - hash.length);
	const prefix = name.slice(0, prefixLength).replace(/-+$/g, "") || "bank";
	return `${prefix}-${hash}`;
}

export function truncateApproxTokens(text: string, tokenLimit: number): string {
	const maxChars = Math.max(0, tokenLimit * 4);
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/** Resolve an API key setting that names an environment variable, like `models.yml` `apiKey`; literals pass through. */
function resolveKeyReference(value: string | undefined): string | undefined {
	if (!value) return value;
	return $envExact(value) || value;
}
