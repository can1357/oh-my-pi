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
 * `omp auth disable <provider> <account>` takes one OAuth account out of the
 * provider's pool and keeps its login; `omp auth enable` puts it back.
 */
import {
	type AuthCredential,
	type AuthCredentialStore,
	CredentialRekeyError,
	isSameOAuthAccount,
	matchesReplacementCredential,
	type OAuthCredential,
	REMOTE_REFRESH_SENTINEL,
	resolveCredentialIdentityKey,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai";
import { openLocalAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-broker";
import { getOAuthCredentialProvider } from "@oh-my-pi/pi-ai/oauth";
import { readCredentialMasterKey } from "@oh-my-pi/pi-ai/auth/credential-cipher";
import { getAgentDbPath, isEnoent, isRecord } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { Args, CliUsageError, Command } from "@oh-my-pi/pi-utils/cli";
import { authHelp as commandHelp } from "../cli/command-help";
import { toggleAuthAccount } from "../session/auth-account-toggle";
import { providerStoredOnThisMachine, resolveAuthBrokerConfig } from "../session/auth-broker-config";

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

export default class Auth extends Command {
	static description = commandHelp.description;

	static args = {
		action: Args.string({
			description: "export, import, key, disable, or enable",
			required: true,
			options: ["export", "import", "key", "disable", "enable"],
		}),
		file: Args.string({
			description:
				"File written by `omp auth export`, or - for stdin (import); a new master key, or - for stdin (key); a provider id (disable, enable)",
			required: false,
		}),
		account: Args.string({
			description:
				"Account to disable or enable: its number in the list, email, account id, or a unique prefix (disable, enable)",
			required: false,
		}),
	};

	static examples = [
		"# Write every stored credential to a file (keep it secret)\n  omp auth export > credentials.json",
		"# Merge them into this machine's credential store\n  omp auth import credentials.json",
		"# Copy credentials to another machine over SSH\n  omp auth export | ssh host omp auth import -",
		"# Print the master key that encrypts this machine's agent.db (keep it secret)\n  omp auth key",
		"# Give another machine the same master key, re-encrypting its stored credentials\n  omp auth key | ssh host omp auth key -",
		"# List the Anthropic accounts, then stop omp from using one of them (its login is kept)\n  omp auth disable anthropic\n  omp auth disable anthropic work@example.com",
		"# Turn a disabled account back on without logging in again\n  omp auth enable anthropic work@example.com",
	];

	async run(): Promise<void> {
		const { args, argv } = await this.parse(Auth);
		const action = args.action;
		if (action === "export" && argv.length > 1) {
			throw new CliUsageError(`Unexpected argument "${argv[1]}". Usage: omp auth export`);
		}
		if (action === "import" && !args.file) {
			throw new CliUsageError("Missing credential file. Usage: omp auth import <file|->");
		}
		if (action === "import" && argv.length > 2) {
			throw new CliUsageError(`Unexpected argument "${argv[2]}". Usage: omp auth import <file|->`);
		}
		if (action === "key" && argv.length > 2) {
			throw new CliUsageError(`Unexpected argument "${argv[2]}". Usage: omp auth key [<key>|-]`);
		}
		const toggle = action === "disable" || action === "enable" ? action : undefined;
		if (toggle && !args.file) {
			throw new CliUsageError(`Missing provider. Usage: omp auth ${toggle} <provider> [account]`);
		}
		if (toggle && argv.length > 3) {
			throw new CliUsageError(`Unexpected argument "${argv[3]}". Usage: omp auth ${toggle} <provider> [account]`);
		}
		// The master key protects this machine's agent.db, broker or not.
		if (action === "key") {
			await runKey(args.file);
			return;
		}

		const broker = await resolveAuthBrokerConfig();
		// A device-bound or broker-local provider keeps its logins here even with a broker.
		const localToggle =
			toggle !== undefined && (await providerStoredOnThisMachine(getOAuthCredentialProvider(args.file ?? "")));
		if (broker && !localToggle) {
			process.stderr.write(
				`${chalk.red(`error: omp uses the auth broker at ${broker.url}; credentials live there, not in this machine's agent.db.`)}\n` +
					"Run this on the broker host, or disable the broker (`omp config reset auth.broker.url`) first.\n",
			);
			process.exitCode = 1;
			return;
		}

		if (toggle) {
			const store = await openLocalAuthCredentialStore();
			try {
				const result = await toggleAuthAccount(store, toggle, args.file ?? "", args.account);
				process.stderr.write(`${result.message}\n`);
				if (!result.changed && args.account?.trim()) process.exitCode = 1;
			} finally {
				store.close();
			}
			return;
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

		const file = args.file ?? "";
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
