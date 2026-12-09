/**
 * Antigravity CLI quota reporting via `agy usage --json`.
 *
 * Credentials are staged into a private temporary home directory with headless
 * file-auth mode (`agyCredentialEnv`) so the probe never reads or writes the
 * user's global `agy` login or OS keychain, and never invokes a `PATH` binary.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { quotaTierFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import { toNumber } from "@oh-my-pi/pi-catalog/utils";
import { isRecord, ptree } from "@oh-my-pi/pi-utils";
import { ProviderHttpError } from "../error/classes";
import * as agyBinary from "../providers/antigravity-cli/binary";
import { agyCredentialEnv, stageAgyCredentials } from "../providers/antigravity-cli/credentials";
import type {
	CredentialRankingContext,
	CredentialRankingStrategy,
	UsageFetchContext,
	UsageFetchParams,
	UsageLimit,
	UsageProvider,
	UsageReport,
	UsageWindow,
} from "../usage";
import { buildUsageAmount, DAY_MS, HOUR_MS, parseIsoTimestamp, usageStatus, WEEK_MS } from "./shared";

const PROVIDER = "antigravity-cli";
const COMMAND_TIMEOUT_MS = 30_000;
const CAPTURE_PREFIX = "omp-agy-usage-";
const KNOWN_COUNTERS = ["gemini", "argon", "claude-gpt"] as const;

/** Single parsed quota bucket row from `agy usage --json` (or its tab-table fallback). */
export interface AgyUsageRow {
	group: string;
	bucketId?: string;
	windowId?: string;
	windowLabel: string;
	remainingFraction: number;
	resetsAt?: number;
}

function slug(value: string): string {
	return (
		value
			.toLowerCase()
			.replace(/[^a-z0-9]+/gu, "-")
			.replace(/^-+|-+$/gu, "") || "usage"
	);
}

function clampFraction(value: unknown): number | undefined {
	const parsed = toNumber(value);
	if (parsed === undefined) return undefined;
	if (parsed < 0) return 0;
	if (parsed > 1) return 1;
	return parsed;
}

function parsePercent(value: string): number | undefined {
	if (!/^\d+(?:\.\d+)?%$/u.test(value)) return undefined;
	const percent = Number(value.slice(0, -1));
	return Number.isFinite(percent) && percent >= 0 && percent <= 100 ? percent / 100 : undefined;
}

/** Ignore epoch-zero placeholder timestamps (`1970-01-01T00:00:00Z`) emitted for untouched buckets. */
function parseResetTime(value: unknown): number | undefined {
	const parsed = parseIsoTimestamp(value);
	return parsed !== undefined && parsed > 0 ? parsed : undefined;
}

function parseBucket(bucket: Record<string, unknown>, group: string): AgyUsageRow | undefined {
	if (bucket.disabled === true) return undefined;
	const resetsAt = parseResetTime(bucket.reset_time ?? bucket.resetTime);
	// Proto3 JSON marshaling omits a 0.0 remaining_fraction on exhausted buckets while keeping reset_time.
	const remainingFraction =
		clampFraction(bucket.remaining_fraction ?? bucket.remainingFraction) ?? (resetsAt !== undefined ? 0 : undefined);
	if (remainingFraction === undefined) return undefined;
	const bucketId = typeof bucket.id === "string" && bucket.id.trim() ? bucket.id.trim() : undefined;
	const windowId = typeof bucket.window === "string" && bucket.window.trim() ? bucket.window.trim() : undefined;
	const windowLabel =
		(typeof bucket.name === "string" && bucket.name.trim()) ||
		(typeof bucket.displayName === "string" && bucket.displayName.trim()) ||
		windowId ||
		bucketId ||
		"Usage";
	return {
		group,
		...(bucketId ? { bucketId } : {}),
		...(windowId ? { windowId } : {}),
		windowLabel,
		remainingFraction,
		...(resetsAt !== undefined ? { resetsAt } : {}),
	};
}

function parseUsageTable(output: string): AgyUsageRow[] {
	const rows: AgyUsageRow[] = [];
	for (const line of output.split(/\r?\n/u)) {
		const columns = line
			.trim()
			.split("\t")
			.map(value => value.trim());
		if (columns.length < 3) continue;
		const [group, windowLabel, percent, reset] = columns;
		const remainingFraction = parsePercent(percent ?? "");
		if (!group || !windowLabel || remainingFraction === undefined) continue;
		const resetsAt = parseResetTime(reset);
		rows.push({
			group,
			windowLabel,
			remainingFraction,
			...(resetsAt !== undefined ? { resetsAt } : {}),
		});
	}
	return rows;
}

/** Parse structured `agy usage --json` output, falling back to its tab-separated response table. */
export function parseAgyUsage(output: string): AgyUsageRow[] {
	const trimmed = output.trim();
	if (!trimmed) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return parseUsageTable(trimmed);
	}
	if (!isRecord(parsed)) return [];
	if (typeof parsed.status === "string" && parsed.status.toUpperCase() !== "SUCCESS") return [];

	const command = isRecord(parsed.command) ? parsed.command : undefined;
	const data = isRecord(command?.data) ? command.data : undefined;
	const rows: AgyUsageRow[] = [];
	if (data && Array.isArray(data.groups)) {
		for (const group of data.groups) {
			if (!isRecord(group) || !Array.isArray(group.buckets)) continue;
			const groupName =
				(typeof group.name === "string" && group.name.trim()) ||
				(typeof group.displayName === "string" && group.displayName.trim()) ||
				"Usage";
			for (const bucket of group.buckets) {
				if (!isRecord(bucket)) continue;
				const row = parseBucket(bucket, groupName);
				if (row) rows.push(row);
			}
		}
	} else if (data && Array.isArray(data.buckets)) {
		for (const bucket of data.buckets) {
			if (!isRecord(bucket)) continue;
			const row = parseBucket(bucket, "Usage");
			if (row) rows.push(row);
		}
	}
	if (rows.length > 0) return rows;
	return typeof parsed.response === "string" ? parseUsageTable(parsed.response) : [];
}

function usageWindow(row: AgyUsageRow): UsageWindow {
	const source = `${row.windowId ?? ""} ${row.windowLabel}`.toLowerCase();
	if (source.includes("weekly") || source.includes("7d") || /7[\s_-]*day/u.test(source)) {
		return { id: "weekly", label: "Weekly", durationMs: WEEK_MS };
	}
	if (source.includes("5h") || source.includes("five hour") || /5[\s_-]*hour/u.test(source)) {
		return { id: "5h", label: "5 Hour", durationMs: 5 * HOUR_MS };
	}
	if (source.includes("daily") || source.includes("24h") || source.includes("day")) {
		return { id: "daily", label: "Daily", durationMs: DAY_MS };
	}
	return { id: slug(row.windowId ?? row.windowLabel), label: row.windowLabel };
}

function windowOrder(window: UsageWindow): number {
	if (window.durationMs !== undefined) return window.durationMs;
	return Number.MAX_SAFE_INTEGER;
}

function counterKey(row: AgyUsageRow): string {
	const bucketId = (row.bucketId ?? "").toLowerCase();
	const group = row.group.toLowerCase();
	if (
		bucketId.startsWith("3p-") ||
		group.includes("claude") ||
		group.includes("gpt") ||
		group.includes("third party")
	) {
		return "claude-gpt";
	}
	if (bucketId.includes("argon") || group.includes("argon")) return "argon";
	if (bucketId.startsWith("gemini-") || group.includes("gemini")) return "gemini";
	return slug(row.group);
}

function detectAgyAuthFailure(output: string): 401 | 403 | undefined {
	if (/\bUNAUTHENTICATED\b|\bcode\s+401\b|\bHTTP\s+401\b/i.test(output)) return 401;
	if (/\bcode\s+403\b|\bHTTP\s+403\b/i.test(output)) return 403;
	return undefined;
}

/** Extract structured error text from a non-SUCCESS `agy usage --json` envelope. */
function extractAgyErrorText(stdout: string): string {
	const trimmed = stdout.trim();
	if (!trimmed) return "";
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return "";
	}
	if (!isRecord(parsed)) return "";
	if (typeof parsed.status === "string" && parsed.status.toUpperCase() === "SUCCESS") return "";
	const parts: string[] = [];
	if (typeof parsed.error === "string") parts.push(parsed.error);
	if (typeof parsed.message === "string") parts.push(parsed.message);
	if (typeof parsed.response === "string") parts.push(parsed.response);
	return parts.join("\n");
}

function buildReport(params: UsageFetchParams, rows: AgyUsageRow[]): UsageReport {
	// Keep CLI group order while ordering shorter windows (5h) before longer ones (weekly) within each group.
	const groupOrder = new Map<string, number>();
	for (const row of rows) {
		if (!groupOrder.has(row.group)) groupOrder.set(row.group, groupOrder.size);
	}
	const prepared = rows.map((row, index) => ({
		row,
		index,
		key: counterKey(row),
		window: usageWindow(row),
	}));
	prepared.sort((left, right) => {
		const groupDiff = (groupOrder.get(left.row.group) ?? 0) - (groupOrder.get(right.row.group) ?? 0);
		if (groupDiff !== 0) return groupDiff;
		const durationDiff = windowOrder(left.window) - windowOrder(right.window);
		return durationDiff !== 0 ? durationDiff : left.index - right.index;
	});

	const seenIds = new Set<string>();
	const limits: UsageLimit[] = prepared.map(({ row, key, window }, index) => {
		const baseId = `${PROVIDER}:${key}:${window.id}`;
		const id = seenIds.has(baseId) ? `${baseId}:${slug(row.bucketId ?? String(index))}` : baseId;
		seenIds.add(id);
		const usedFraction = 1 - row.remainingFraction;
		const amount = buildUsageAmount({
			used: usedFraction * 100,
			limit: 100,
			remaining: row.remainingFraction * 100,
			usedFraction,
			unit: "percent",
		});
		return {
			id,
			label: row.group,
			scope: {
				provider: PROVIDER,
				...(params.credential.accountId ? { accountId: params.credential.accountId } : {}),
				// Matching `label` keeps each group isolated in `bindExhaustedUsageWindows`
				// without appending a redundant `(tier)` suffix in usage tables.
				tier: row.group,
				windowId: window.id,
			},
			window: { ...window, ...(row.resetsAt !== undefined ? { resetsAt: row.resetsAt } : {}) },
			amount,
			status: usageStatus(usedFraction),
		};
	});

	return {
		provider: PROVIDER,
		fetchedAt: Date.now(),
		limits,
		metadata: {
			endpoint: "agy usage",
			...(params.credential.email ? { email: params.credential.email } : {}),
			...(params.credential.accountId ? { accountId: params.credential.accountId } : {}),
		},
		raw: rows,
	};
}

function counterLimits(report: UsageReport, key: string): UsageLimit[] {
	const prefix = `${report.provider}:${key}:`;
	return report.limits.filter(limit => limit.id.startsWith(prefix));
}

function modelCounterKey(context: CredentialRankingContext | undefined): string | undefined {
	return context?.modelId ? quotaTierFor(PROVIDER, context.modelId) : undefined;
}

function scopeAntigravityCliLimits(report: UsageReport, context?: CredentialRankingContext): UsageLimit[] {
	const key = modelCounterKey(context);
	if (!key) return [];
	const direct = counterLimits(report, key);
	if (direct.length > 0) return direct;
	// Accounts without a separate Argon bucket share the general Gemini bucket.
	if (key === "argon") return counterLimits(report, "gemini");
	return [];
}

/** Per-bucket quota ranking and block-healing strategy for `antigravity-cli` credentials. */
export const antigravityCliRankingStrategy: CredentialRankingStrategy = {
	findWindowLimits(report, context) {
		const limits = modelCounterKey(context) ? scopeAntigravityCliLimits(report, context) : report.limits;
		return {
			primary: limits.find(limit => limit.window?.id === "5h") ?? limits.find(limit => limit.window?.id === "daily"),
			secondary: limits.find(limit => limit.window?.id === "weekly"),
		};
	},
	scopeLimits: scopeAntigravityCliLimits,
	blockScope(context) {
		return `counter:${modelCounterKey(context) ?? "unknown"}`;
	},
	blockScopes(context) {
		if (!context) return [...KNOWN_COUNTERS.map(key => `counter:${key}`), "counter:unknown"];
		return [`counter:${modelCounterKey(context) ?? "unknown"}`];
	},
	healableBlockScopes(report) {
		const keys = new Set(
			report.limits.map(limit => limit.id.split(":")[1]).filter((key): key is string => Boolean(key)),
		);
		const scopes = [...keys].map(key => ({
			blockScope: `counter:${key}`,
			limits: counterLimits(report, key),
		}));
		if (!keys.has("argon") && keys.has("gemini")) {
			scopes.push({ blockScope: "counter:argon", limits: counterLimits(report, "gemini") });
		}
		return scopes;
	},
	windowDefaults: { primaryMs: 5 * HOUR_MS, secondaryMs: WEEK_MS },
};

function isProbeableCredential(credential: UsageFetchParams["credential"]): boolean {
	return (
		credential.type === "oauth" &&
		Boolean(credential.accessToken) &&
		Boolean(credential.refreshToken) &&
		credential.expiresAt !== undefined &&
		Boolean(credential.email || credential.accountId)
	);
}

/** Probe quota through `agy usage --json`; the temporary home directory is removed afterwards. */
export async function fetchAgyUsage(params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
	const credential = params.credential;
	if (!isProbeableCredential(credential) || (credential.expiresAt ?? 0) <= Date.now()) {
		return null;
	}
	let homeDir: string | undefined;
	try {
		const binary = await agyBinary.findInstalledAgyBinary();
		if (!binary) return null;
		const apiKey = JSON.stringify({
			token: credential.accessToken,
			refreshToken: credential.refreshToken,
			expiresAt: credential.expiresAt,
			email: credential.email,
			accountId: credential.accountId,
		});
		homeDir = await fs.mkdtemp(path.join(os.tmpdir(), CAPTURE_PREFIX));
		await fs.chmod(homeDir, 0o700);
		// `agy usage` does not accept `--gemini-dir` (only `--json` / `--output-format`), so stage into `$HOME/.gemini`.
		await stageAgyCredentials(apiKey, path.join(homeDir, ".gemini"));
		const result = await ptree.exec([binary, "usage", "--json"], {
			cwd: homeDir,
			env: {
				...Bun.env,
				...agyCredentialEnv(),
				// agy only disables auto-update for the exact lowercase literal "true" ("1" is ignored).
				AGY_CLI_DISABLE_AUTO_UPDATE: "true",
				HOME: homeDir,
				USERPROFILE: homeDir,
				XDG_CONFIG_HOME: path.join(homeDir, ".config"),
			},
			timeout: COMMAND_TIMEOUT_MS,
			stderr: "full",
			allowNonZero: true,
			allowAbort: true,
			...(params.signal ? { signal: params.signal } : {}),
		});
		if (result.exitError?.aborted) return null;
		if (!result.ok) {
			const authStatus = detectAgyAuthFailure(`${result.stderr}\n${result.stdout}`);
			if (authStatus !== undefined) {
				throw new ProviderHttpError(`Antigravity CLI usage probe returned ${authStatus}`, authStatus);
			}
			ctx.logger?.warn("Antigravity CLI usage probe failed", { exitCode: result.exitCode });
			return null;
		}
		const rows = parseAgyUsage(result.stdout);
		if (rows.length === 0) {
			const authStatus = detectAgyAuthFailure(`${result.stderr}\n${extractAgyErrorText(result.stdout)}`);
			if (authStatus !== undefined) {
				throw new ProviderHttpError(`Antigravity CLI usage probe returned ${authStatus}`, authStatus);
			}
			ctx.logger?.warn("Antigravity CLI usage probe returned no quota rows");
			return null;
		}
		return buildReport(params, rows);
	} catch (error) {
		if (error instanceof ProviderHttpError) throw error;
		ctx.logger?.warn("Antigravity CLI usage probe failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	} finally {
		if (homeDir) await fs.rm(homeDir, { recursive: true, force: true }).catch(() => {});
	}
}

/** Usage provider that queries Antigravity CLI account quota via `agy usage --json`. */
export const antigravityCliUsageProvider: UsageProvider = {
	id: PROVIDER,
	cacheVersion: 1,
	validatesCredentials: true,
	fetchUsage: fetchAgyUsage,
	supports: params => params.provider === PROVIDER && isProbeableCredential(params.credential),
};
