/**
 * Copy stored provider credentials between machines.
 *
 * `omp auth export` prints every active credential in the local credential
 * store (`agent.db`) as JSON — API keys and OAuth logins, refresh tokens
 * included. `omp auth import <file>` merges such a file into the local store:
 * an imported OAuth login replaces the stored login of the same provider
 * account, an imported API key replaces the provider's stored API key, and
 * everything else is kept. `omp auth key` prints the master key that encrypts
 * `agent.db`; `omp auth key <key|->` installs one and re-encrypts under it.
 */
import {
	type AuthCredential,
	type AuthCredentialStore,
	AuthStorage,
	CredentialRekeyError,
	isSameOAuthAccount,
	matchesReplacementCredential,
	matchesUsageAccount,
	nextUsageResetAtMs,
	type OAuthCredential,
	REMOTE_REFRESH_SENTINEL,
	resolveCredentialIdentityKey,
	SqliteAuthCredentialStore,
	type StoredAuthCredential,
} from "@oh-my-pi/pi-ai";
import { openLocalAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-broker";
import { readCredentialMasterKey } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { formatDuration, getAgentDbPath, isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { Args, CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { authHelp as commandHelp } from "../cli/command-help";
import { Settings } from "../config/settings";
import { discoverAuthStorage } from "../sdk";
import { resolveAuthBrokerConfig } from "../session/auth-broker-config";

/** Format version of the `omp auth export` document. */
export const AUTH_EXPORT_VERSION = 1;

/** One stored credential in an `omp auth export` document. */
export interface AuthExportEntry {
	/** Provider id the credential authenticates (e.g. `anthropic`). */
	provider: string;
	/** The credential exactly as stored, OAuth refresh token included. */
	credential: AuthCredential;
}

/** The document `omp auth export` prints and `omp auth import` reads. */
export interface AuthExport {
	version: typeof AUTH_EXPORT_VERSION;
	credentials: AuthExportEntry[];
}

/** Result of {@link importAuthCredentials}. */
export interface AuthImportSummary {
	/** Number of credentials written. */
	imported: number;
	/** Providers that received credentials, in first-seen order. */
	providers: string[];
}

/** A malformed or unsupported credential export. */
export class AuthTransferError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AuthTransferError";
	}
}

/** Every active credential in `store`, in storage order. */
export function exportAuthCredentials(store: Pick<AuthCredentialStore, "listAuthCredentials">): AuthExport {
	return {
		version: AUTH_EXPORT_VERSION,
		credentials: store.listAuthCredentials().map(row => ({ provider: row.provider, credential: row.credential })),
	};
}

function parseCredential(value: unknown, where: string): AuthCredential {
	if (!isRecord(value)) throw new AuthTransferError(`${where}: credential is not an object.`);
	if (value.type === "api_key") {
		if (typeof value.key !== "string" || value.key.length === 0) {
			throw new AuthTransferError(`${where}: API key credential has no key.`);
		}
		return value.source === "login"
			? { type: "api_key", key: value.key, source: "login" }
			: { type: "api_key", key: value.key };
	}
	if (value.type === "oauth") {
		if (typeof value.access !== "string" || typeof value.refresh !== "string" || typeof value.expires !== "number") {
			throw new AuthTransferError(
				`${where}: OAuth credential needs string access/refresh tokens and a numeric expires.`,
			);
		}
		if (value.refresh === REMOTE_REFRESH_SENTINEL) {
			throw new AuthTransferError(
				`${where}: OAuth credential has no refresh token (it comes from an auth-broker snapshot).`,
			);
		}
		// Required fields are checked above; the optional identity fields are
		// carried as stored so the target store derives the same account identity.
		return value as OAuthCredential;
	}
	throw new AuthTransferError(`${where}: unknown credential type ${JSON.stringify(value.type)}.`);
}

/**
 * Parse and validate an `omp auth export` document. Throws
 * {@link AuthTransferError} naming the first offending entry.
 */
export function parseAuthExport(text: string, source = "credential file"): AuthExport {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new AuthTransferError(`${source} is not valid JSON.`);
	}
	if (!isRecord(value)) throw new AuthTransferError(`${source} is not an \`omp auth export\` document.`);
	if (value.version !== AUTH_EXPORT_VERSION) {
		throw new AuthTransferError(
			`${source} has export version ${JSON.stringify(value.version)}; this omp reads version ${AUTH_EXPORT_VERSION}.`,
		);
	}
	if (!Array.isArray(value.credentials)) throw new AuthTransferError(`${source} has no credentials array.`);
	const credentials = value.credentials.map((entry: unknown, index): AuthExportEntry => {
		const where = `${source}: credentials[${index}]`;
		if (!isRecord(entry) || typeof entry.provider !== "string" || entry.provider.length === 0) {
			throw new AuthTransferError(`${where} has no provider.`);
		}
		return {
			provider: entry.provider,
			credential: parseCredential(entry.credential, `${where} (${entry.provider})`),
		};
	});
	return { version: AUTH_EXPORT_VERSION, credentials };
}

/**
 * Whether importing `incoming` for `provider` replaces the stored `existing`
 * credential: an API key replaces the provider's API key; an OAuth login
 * replaces the stored login of the same account.
 */
function replacesCredential(provider: string, existing: AuthCredential, incoming: AuthCredential): boolean {
	if (incoming.type === "api_key") return existing.type === "api_key";
	if (existing.type !== "oauth") return false;
	return (
		matchesReplacementCredential(provider, existing, resolveCredentialIdentityKey(provider, existing), incoming) ||
		isSameOAuthAccount(existing, incoming)
	);
}

/**
 * Merge `data` into `store`, one provider at a time: stored credentials that
 * an imported one replaces (same provider and account) are swapped for it,
 * all others are kept. Each provider is written in one store transaction.
 */
export async function importAuthCredentials(
	store: Pick<AuthCredentialStore, "listAuthCredentials" | "replaceAuthCredentials">,
	data: AuthExport,
): Promise<AuthImportSummary> {
	const byProvider = new Map<string, AuthCredential[]>();
	for (const { provider, credential } of data.credentials) {
		const list = byProvider.get(provider);
		if (list) list.push(credential);
		else byProvider.set(provider, [credential]);
	}
	for (const [provider, incoming] of byProvider) {
		let merged = store.listAuthCredentials(provider).map(row => row.credential);
		for (const credential of incoming) {
			merged = merged.filter(existing => !replacesCredential(provider, existing, credential));
			merged.push(credential);
		}
		await store.replaceAuthCredentials(provider, merged);
	}
	return { imported: data.credentials.length, providers: [...byProvider.keys()] };
}

/**
 * `omp auth key`: print the credential master key from the OS vault, or, given
 * a key (or `-` to read it from stdin), make it this machine's key and re-seal
 * every encrypted credential in agent.db under it.
 */
async function runKey(value: string | undefined): Promise<void> {
	try {
		if (value === undefined) {
			const key = await readCredentialMasterKey();
			if (key === null) {
				process.stderr.write(`${chalk.red("error: this machine's credential vault holds no master key.")}\n`);
				process.exitCode = 1;
				return;
			}
			process.stderr.write(
				`${chalk.yellow("warning: this key decrypts every encrypted credential in agent.db.")}\n`,
			);
			process.stdout.write(`${key}\n`);
			return;
		}
		const text = (value === "-" ? await Bun.stdin.text() : value).trim();
		const key = Buffer.from(text, "base64");
		if (key.length !== 32 || key.toString("base64") !== text) {
			throw new Error("a master key is 32 bytes, base64-encoded, as `omp auth key` prints it");
		}
		const store = await SqliteAuthCredentialStore.open(getAgentDbPath());
		try {
			const resealed = await store.rekey(key);
			process.stderr.write(`Stored the master key; re-encrypted ${resealed} credential(s).\n`);
		} finally {
			store.close();
		}
	} catch (error) {
		if (error instanceof CredentialRekeyError) {
			process.stderr.write(
				`${chalk.red(`error: ${error.message}. Run \`omp auth key -\` with the previous key below to restore it.`)}\n`,
			);
			process.stdout.write(`${error.previousMasterKey}\n`);
			process.exitCode = 1;
			return;
		}
		process.stderr.write(`${chalk.red(`error: ${error instanceof Error ? error.message : String(error)}`)}\n`);
		process.exitCode = 1;
	}
}

const DURATION_PART_RE = /(\d+)\s*(d|h|m|s)/gi;
const DURATION_UNIT_MS: Record<string, number> = {
	s: 1_000,
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
};

/** Parse a compact relative duration such as `30m`, `2h`, `1d12h`, or `90s` into milliseconds. */
export function parsePauseDurationMs(input: string): number | undefined {
	const trimmed = input.trim();
	if (trimmed.length === 0) return undefined;
	DURATION_PART_RE.lastIndex = 0;
	let totalMs = 0;
	let consumed = "";
	for (const match of trimmed.matchAll(DURATION_PART_RE)) {
		const amount = Number(match[1]);
		const unit = match[2]!.toLowerCase();
		const unitMs = DURATION_UNIT_MS[unit];
		if (!Number.isSafeInteger(amount) || amount <= 0 || unitMs === undefined) return undefined;
		totalMs += amount * unitMs;
		consumed += match[0];
	}
	if (totalMs <= 0 || consumed.replace(/\s+/g, "") !== trimmed.replace(/\s+/g, "")) return undefined;
	return totalMs;
}

/** Parse a remaining-usage percentage threshold such as `20` or `20%` (0 to 100 inclusive). */
export function parsePausePercent(input: string): number | undefined {
	const cleaned = input.trim().replace(/%$/, "").trim();
	if (cleaned.length === 0) return undefined;
	const value = Number(cleaned);
	if (!Number.isFinite(value) || value < 0 || value > 100) return undefined;
	return value;
}

/** Parse `--until` as either a relative duration (`2h`) or an ISO/date timestamp after `nowMs`. */
export function parsePauseUntilMs(input: string, nowMs: number): number | undefined {
	const durationMs = parsePauseDurationMs(input);
	if (durationMs !== undefined) return nowMs + durationMs;
	const parsed = Date.parse(input.trim());
	if (!Number.isFinite(parsed)) return undefined;
	return parsed;
}

/** Human-readable label for a stored credential row (never includes secret bytes). */
export function formatCredentialAccountLabel(row: StoredAuthCredential): string {
	if (row.credential.type === "oauth") {
		const base =
			row.credential.email ?? row.credential.accountId ?? row.credential.projectId ?? `credential #${row.id}`;
		return row.credential.orgName ? `${base} (${row.credential.orgName})` : base;
	}
	return `api_key #${row.id}`;
}

function credentialSearchFields(row: StoredAuthCredential): string[] {
	if (row.credential.type !== "oauth") return [String(row.id)];
	return [
		row.credential.email,
		row.credential.accountId,
		row.credential.projectId,
		row.credential.orgId,
		row.credential.orgName,
	].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
}

/**
 * Resolve one stored credential row for `provider` from an id, exact identifier,
 * or unique prefix/substring match. Throws with the candidate list on 0 or >1 matches.
 */
export function resolveStoredAccountTarget(
	rows: readonly StoredAuthCredential[],
	selector: string,
	provider: string,
): StoredAuthCredential {
	const query = selector.trim();
	if (rows.length === 0) {
		throw new Error(`No stored credentials found for provider "${provider}".`);
	}
	const available = rows.map(row => `#${row.id} ${formatCredentialAccountLabel(row)}`).join(", ");
	const byId = rows.find(row => String(row.id) === query);
	if (byId) return byId;

	const needle = query.toLowerCase();
	const exact = rows.filter(row => credentialSearchFields(row).some(field => field.toLowerCase() === needle));
	if (exact.length === 1) return exact[0]!;
	if (exact.length > 1) {
		throw new Error(
			`Account selector "${selector}" matches multiple ${provider} credentials (${exact.map(row => `#${row.id} ${formatCredentialAccountLabel(row)}`).join(", ")}). Use the credential id instead.`,
		);
	}

	const prefix = rows.filter(row => credentialSearchFields(row).some(field => field.toLowerCase().startsWith(needle)));
	if (prefix.length === 1) return prefix[0]!;
	if (prefix.length > 1) {
		throw new Error(
			`Account selector "${selector}" is ambiguous for ${provider} (${prefix.map(row => `#${row.id} ${formatCredentialAccountLabel(row)}`).join(", ")}). Use a longer prefix or credential id.`,
		);
	}

	const partial = rows.filter(row => credentialSearchFields(row).some(field => field.toLowerCase().includes(needle)));
	if (partial.length === 1) return partial[0]!;
	if (partial.length > 1) {
		throw new Error(
			`Account selector "${selector}" is ambiguous for ${provider} (${partial.map(row => `#${row.id} ${formatCredentialAccountLabel(row)}`).join(", ")}). Use a longer match or credential id.`,
		);
	}

	throw new Error(`No ${provider} account matching "${selector}". Available: ${available}`);
}

function parseProviderAndAccount(
	first: string | undefined,
	second: string | undefined,
	usage: string,
): { provider: string; account: string } {
	if (!first) throw new CliUsageError(`Missing provider and account. Usage: ${usage}`);
	if (second) return { provider: first.trim().toLowerCase(), account: second.trim() };
	const slash = first.indexOf("/");
	if (slash > 0 && slash < first.length - 1) {
		return {
			provider: first.slice(0, slash).trim().toLowerCase(),
			account: first.slice(slash + 1).trim(),
		};
	}
	throw new CliUsageError(`Missing account selector. Usage: ${usage}`);
}

async function resolveResetDeadlineMs(provider: string, row: StoredAuthCredential, nowMs: number): Promise<number> {
	if (row.credential.type !== "oauth") {
		throw new Error(
			`--until reset requires an OAuth account with a usage endpoint (credential #${row.id} is an API key).`,
		);
	}
	const settings = await Settings.loadReadOnly();
	const authStorage = await discoverAuthStorage(undefined, { settings });
	try {
		const reports = (await authStorage.usage.reports({ provider })) ?? [];
		const matched = reports.find(report => matchesUsageAccount(report, { ...row.credential, provider }));
		if (!matched) {
			throw new Error(
				`Could not fetch a live usage report for ${formatCredentialAccountLabel(row)} (${provider}) to resolve --until reset.`,
			);
		}
		const resetAtMs = nextUsageResetAtMs(matched.limits, nowMs);
		if (resetAtMs === undefined) {
			throw new Error(
				`Usage report for ${formatCredentialAccountLabel(row)} (${provider}) did not include a future window reset time.`,
			);
		}
		return resetAtMs;
	} finally {
		authStorage.close();
	}
}

export default class Auth extends Command {
	static description = commandHelp.description;

	static args = {
		action: Args.string({
			description: "export, import, key, pause, or resume",
			required: true,
			options: ["export", "import", "key", "pause", "resume"],
		}),
		target: Args.string({
			description: "File or - (import); master key or - (key); provider id or <provider>/<account> (pause, resume)",
			required: false,
		}),
		account: Args.string({
			description: "Account email, id, or unique prefix (pause, resume)",
			required: false,
		}),
	};

	static flags = {
		in: Flags.string({
			description: "Delay before starting a pause, e.g. 30m or 2h (pause only)",
		}),
		until: Flags.string({
			description: "Auto-resume time: 'reset', a duration (e.g. 6h), or an ISO timestamp (pause only)",
		}),
		below: Flags.string({
			description: "Pause only when remaining usage drops to or below this percentage, e.g. 20 or 20% (pause only)",
		}),
		reason: Flags.string({
			description: "Reason recorded on the pause and shown in `omp usage` (pause only)",
		}),
	};

	static examples = [
		"# Write every stored credential to a file (keep it secret)\n  omp auth export > credentials.json",
		"# Merge them into this machine's credential store\n  omp auth import credentials.json",
		"# Copy credentials to another machine over SSH\n  omp auth export | ssh host omp auth import -",
		"# Print the master key that encrypts this machine's agent.db (keep it secret)\n  omp auth key",
		"# Give another machine the same master key, re-encrypting its stored credentials\n  omp auth key | ssh host omp auth key -",
		"# Pause an account until resumed manually (keeps login and token refresh active)\n  omp auth pause anthropic account-a@example.com",
		"# Pause an account once remaining quota drops to 20% or below\n  omp auth pause anthropic account-a@example.com --below 20",
		"# Schedule a pause to start in 2 hours\n  omp auth pause anthropic account-a@example.com --in 2h",
		"# Pause until the account's current usage window resets\n  omp auth pause anthropic account-a@example.com --until reset",
		"# Resume a paused account immediately\n  omp auth resume anthropic account-a@example.com",
	];

	async run(): Promise<void> {
		const { args, flags, argv } = await this.parse(Auth);
		const action = args.action;
		if (
			action !== "pause" &&
			(flags.in !== undefined ||
				flags.until !== undefined ||
				flags.below !== undefined ||
				flags.reason !== undefined)
		) {
			throw new CliUsageError(
				"Flags --in, --until, --below, and --reason are only supported with `omp auth pause`.",
			);
		}
		if (action === "export" && argv.length > 1) {
			throw new CliUsageError(`Unexpected argument "${argv[1]}". Usage: omp auth export`);
		}
		if (action === "import" && !args.target) {
			throw new CliUsageError("Missing credential file. Usage: omp auth import <file|->");
		}
		if (action === "import" && argv.length > 2) {
			throw new CliUsageError(`Unexpected argument "${argv[2]}". Usage: omp auth import <file|->`);
		}
		if (action === "key" && argv.length > 2) {
			throw new CliUsageError(`Unexpected argument "${argv[2]}". Usage: omp auth key [<key>|-]`);
		}
		// The master key protects this machine's agent.db, broker or not.
		if (action === "key") {
			await runKey(args.target);
			return;
		}

		const broker = await resolveAuthBrokerConfig();
		if (broker) {
			process.stderr.write(
				`${chalk.red(`error: omp uses the auth broker at ${broker.url}; credentials live there, not in this machine's agent.db.`)}\n` +
					"Run this on the broker host, or disable the broker (`omp config reset auth.broker.url`) first.\n",
			);
			process.exitCode = 1;
			return;
		}

		if (action === "pause" || action === "resume") {
			const usageStr =
				action === "pause"
					? "omp auth pause <provider> <account> [--below <pct>] [--in <duration>] [--until <reset|duration|timestamp>] [--reason <text>]"
					: "omp auth resume <provider> <account>";
			const { provider, account } = parseProviderAndAccount(args.target, args.account, usageStr);
			const store = await openLocalAuthCredentialStore();
			try {
				const rows = store.listAuthCredentials(provider);
				const target = resolveStoredAccountTarget(rows, account, provider);
				const label = formatCredentialAccountLabel(target);
				if (action === "resume") {
					const authStorage = new AuthStorage(store);
					await authStorage.credentials.reload();
					const removed = authStorage.pauses.clear(target.id);
					process.stdout.write(
						removed
							? `Resumed ${provider} account ${label} (#${target.id}).\n`
							: `${provider} account ${label} (#${target.id}) was not paused.\n`,
					);
					return;
				}

				const nowMs = Date.now();
				let startsAtMs = 0;
				if (flags.in !== undefined) {
					const delayMs = parsePauseDurationMs(flags.in);
					if (delayMs === undefined) {
						throw new CliUsageError(
							`Invalid --in duration "${flags.in}". Expected a duration such as 30m, 2h, or 1d12h.`,
						);
					}
					startsAtMs = nowMs + delayMs;
				}

				let untilMs: number | null = null;
				if (flags.until !== undefined) {
					if (flags.until.trim().toLowerCase() === "reset") {
						untilMs = await resolveResetDeadlineMs(provider, target, nowMs);
					} else {
						const parsed = parsePauseUntilMs(flags.until, nowMs);
						if (parsed === undefined || parsed <= nowMs) {
							throw new CliUsageError(
								`Invalid --until value "${flags.until}". Expected 'reset', a positive duration (e.g. 6h), or a future ISO timestamp.`,
							);
						}
						untilMs = parsed;
					}
				}

				if (untilMs !== null && startsAtMs > 0 && untilMs <= startsAtMs) {
					throw new CliUsageError("--until must be later than --in.");
				}

				let belowRemainingPct: number | null = null;
				if (flags.below !== undefined) {
					const parsedPct = parsePausePercent(flags.below);
					if (parsedPct === undefined) {
						throw new CliUsageError(
							`Invalid --below percentage "${flags.below}". Expected a number between 0 and 100 (e.g. 20 or 20%).`,
						);
					}
					belowRemainingPct = parsedPct;
				}

				const reason =
					flags.reason?.trim() ||
					(belowRemainingPct !== null ? `pause below ${belowRemainingPct}% remaining` : "paused by user");
				const authStorage = new AuthStorage(store);
				await authStorage.credentials.reload();
				authStorage.pauses.set({
					credentialId: target.id,
					startsAtMs,
					untilMs,
					belowRemainingPct,
					reason,
				});
				const thresholdDesc = belowRemainingPct !== null ? ` when remaining <= ${belowRemainingPct}%` : "";
				const startDesc =
					startsAtMs > nowMs
						? `starting in ${formatDuration(startsAtMs - nowMs)} (${new Date(startsAtMs).toISOString()})`
						: "immediately";
				const untilDesc =
					untilMs !== null
						? ` until ${new Date(untilMs).toISOString()} (${formatDuration(untilMs - nowMs)})`
						: " (until resumed manually)";
				process.stdout.write(
					`Paused ${provider} account ${label} (#${target.id})${thresholdDesc} ${startDesc}${untilDesc}.\n`,
				);
				return;
			} catch (error) {
				if (error instanceof CliUsageError) throw error;
				process.stderr.write(`${chalk.red(`error: ${error instanceof Error ? error.message : String(error)}`)}\n`);
				process.exitCode = 1;
				return;
			} finally {
				store.close();
			}
		}

		if (action === "export") {
			const store = await SqliteAuthCredentialStore.open(getAgentDbPath());
			let data: AuthExport;
			try {
				data = exportAuthCredentials(store);
			} finally {
				store.close();
			}
			const oauthCount = data.credentials.filter(entry => entry.credential.type === "oauth").length;
			if (oauthCount > 0) {
				process.stderr.write(
					`${chalk.yellow(`warning: this output holds live secrets, including ${oauthCount} OAuth refresh token(s). Providers that rotate refresh tokens on use accept only the newest one: once the importing machine refreshes, this machine may be signed out of those accounts.`)}\n`,
				);
			}
			process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
			return;
		}

		const file = args.target ?? "";
		let text: string;
		try {
			text = file === "-" ? await Bun.stdin.text() : await Bun.file(file).text();
		} catch (error) {
			if (!isEnoent(error)) throw error;
			process.stderr.write(`${chalk.red(`error: credential file not found: ${file}`)}\n`);
			process.exitCode = 1;
			return;
		}
		let data: AuthExport;
		try {
			data = parseAuthExport(text, file === "-" ? "stdin" : file);
		} catch (error) {
			if (!(error instanceof AuthTransferError)) throw error;
			process.stderr.write(`${chalk.red(`error: ${error.message}`)}\n`);
			process.exitCode = 1;
			return;
		}
		const store = await openLocalAuthCredentialStore();
		try {
			const summary = await importAuthCredentials(store, data);
			process.stderr.write(
				summary.imported === 0
					? "No credentials to import.\n"
					: `Imported ${summary.imported} credential(s) for ${summary.providers.join(", ")}.\n`,
			);
		} finally {
			store.close();
		}
	}
}
