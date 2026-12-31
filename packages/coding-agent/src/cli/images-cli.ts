import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AuthCredentialStore, AuthStorage, StoredAuthCredential } from "@oh-my-pi/pi-ai";
import { openLocalAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-broker";
import { getBundledModels } from "@oh-my-pi/pi-catalog";
import { $which, type FetchImpl, formatBytes, isEnoent, isRecord, logger } from "@oh-my-pi/pi-utils";
import {
	type BlobDestinationId,
	type BlobDestinationMetadata,
	BUILTIN_BLOB_DESTINATIONS,
} from "../blob-broker/destinations";
import type { BlobBrokerPurgeResponse, BlobBrokerStatus, BlobBrokerWorkerConfig } from "../blob-broker/protocol";
import {
	hashProviderFileCredential,
	parsePersistedProviderFileEntry,
	ProviderFileCache,
	type ProviderFileCacheEntry,
	type ProviderFileCacheStatus,
	type ProviderFileClient,
	type ProviderFileProvider,
} from "../blob-broker/provider-file-types";
import { createAnthropicFileClient } from "../blob-broker/provider-files-anthropic";
import { createGeminiProviderFileClient } from "../blob-broker/provider-files-gemini";
import { createOpenAIFileClient } from "../blob-broker/provider-files-openai";
import {
	type BlobBrokerSavingsStatus,
	blobBrokerSavingsJournalPath,
	readBlobBrokerSavingsStatus,
} from "../blob-broker/savings";
import {
	providerFileCachePath,
	queryBlobBrokerDoctor,
	queryBlobBrokerProbe,
	queryBlobBrokerPurge,
	queryBlobBrokerStatus,
	resolveBlobBrokerConfigs,
} from "../blob-broker/service";
import { cfgImagesUrlsBackends, cfgImagesUrlsEnabled } from "../blob-broker/settings";
import { createConfiguredUploader } from "../blob-broker/uploaders";
import { Settings } from "../config/settings";
import { discoverSessionAuthStorage } from "../session/auth-broker-config";

export const IMAGES_ACTIONS = ["status", "doctor", "probe", "purge"] as const;
export type ImagesAction = (typeof IMAGES_ACTIONS)[number];

export interface ImagesCommandArgs {
	readonly action: ImagesAction;
	readonly flags: {
		readonly json?: boolean;
		readonly apply?: boolean;
		readonly all?: boolean;
		readonly dir?: string;
		/** Positive request timeout in seconds. */
		readonly timeout?: number;
	};
}

export interface ImagesResolvedConfig {
	readonly enabled: boolean;
	readonly orderedBackends: readonly BlobDestinationId[];
	readonly configs: readonly BlobBrokerWorkerConfig[];
	readonly providerFileCachePath: string;
	readonly savingsJournalPath: string;
}

export interface ImagesProviderFileSnapshot {
	readonly entries: readonly ProviderFileCacheEntry[];
	readonly lastError?: string;
}

export interface ImagesDoctorCheck {
	readonly name: string;
	readonly severity: "ok" | "warn" | "error";
	readonly detail: string;
}

export interface ImagesCliDependencies {
	readonly loadSettings: (projectDir: string) => Promise<Settings>;
	readonly resolveConfig: (settings: Settings, projectDir: string) => ImagesResolvedConfig;
	readonly readSavings: typeof readBlobBrokerSavingsStatus;
	readonly readProviderFileSnapshot: (indexPath: string) => Promise<ImagesProviderFileSnapshot>;
	readonly loadProviderFileCache: (indexPath: string) => ProviderFileCache;
	readonly openAuthStorage: () => Promise<AuthStorage>;
	/** This machine's own logins, including those a configured auth broker hides from {@link openAuthStorage}. */
	readonly openLocalCredentials: () => Promise<Pick<AuthCredentialStore, "listAuthCredentials" | "close">>;
	readonly createProviderFileClient: (
		provider: ProviderFileProvider,
		credential: string,
		fetchImpl: FetchImpl,
	) => ProviderFileClient | null;
	readonly queryStatus: typeof queryBlobBrokerStatus;
	readonly queryDoctor: typeof queryBlobBrokerDoctor;
	readonly queryProbe: typeof queryBlobBrokerProbe;
	readonly queryPurge: typeof queryBlobBrokerPurge;
	readonly which: (binary: string) => string | null;
	readonly fetch: FetchImpl;
	readonly writeStdout: (text: string) => void;
	readonly writeStderr: (text: string) => void;
}

export interface SafeDaemonStatus {
	readonly state: "running" | "stopped";
	readonly baseUrl?: string;
	readonly lazy?: boolean;
	readonly metrics?: BlobBrokerStatus["metrics"];
	readonly recentFetches?: BlobBrokerStatus["recentFetches"];
}

/** Fields every completed action reports. */
interface ImagesActionResult<A extends ImagesAction, Code extends number = 0 | 1> {
	readonly action: A;
	readonly exitCode: Code;
	readonly projectDir: string;
}

export interface ImagesStatusResult extends ImagesActionResult<"status", 0> {
	readonly enabled: boolean;
	readonly backends: readonly BlobDestinationId[];
	readonly daemon: SafeDaemonStatus;
	readonly providerFiles: ProviderFileCacheStatus;
	readonly savings: BlobBrokerSavingsStatus;
}

export interface ImagesDoctorResult extends ImagesActionResult<"doctor"> {
	readonly healthy: boolean;
	readonly checks: readonly ImagesDoctorCheck[];
}

export interface ImagesProbeResult extends ImagesActionResult<"probe"> {
	readonly backend?: BlobDestinationId;
	readonly daemonState: "running" | "stopped";
	readonly ok: boolean;
	readonly durationMs?: number;
	readonly detail: string;
}

/** Daemon purge response without publication and remote-delete secrets. */
export type ImagesDaemonPurgeResult = Readonly<
	Pick<BlobBrokerPurgeResponse, "applied" | "purgedBlobs" | "reclaimedBytes" | "attempted" | "deleted" | "errors">
>;

export interface ImagesProviderPurgeResult {
	readonly selected: number;
	readonly bytes: number;
	readonly deleted: number;
	readonly skippedAuth: number;
	readonly errors: readonly string[];
}

export interface ImagesPurgeResult extends ImagesActionResult<"purge"> {
	readonly applied: boolean;
	readonly all: boolean;
	readonly daemon: ImagesDaemonPurgeResult | null;
	readonly providerFiles: ImagesProviderPurgeResult;
}

export interface ImagesErrorResult {
	readonly action: ImagesAction;
	readonly exitCode: 1 | 2;
	readonly error: string;
}

export type ImagesCommandResult =
	| ImagesStatusResult
	| ImagesDoctorResult
	| ImagesProbeResult
	| ImagesPurgeResult
	| ImagesErrorResult;

/** Everything one action needs: the resolved project, its image config, runtime seams, and CLI flags. */
interface ImagesContext {
	readonly projectDir: string;
	readonly config: ImagesResolvedConfig;
	readonly deps: ImagesCliDependencies;
	readonly flags: ImagesCommandArgs["flags"];
}

const PROVIDER_FILE_PROVIDERS = ["openai", "anthropic", "google"] as const satisfies readonly ProviderFileProvider[];

const BINARY_BY_DESTINATION: Readonly<Partial<Record<BlobDestinationId, string>>> = {
	cloudflared: "cloudflared",
	"named-cloudflared": "cloudflared",
	ngrok: "ngrok",
	tailscale: "tailscale",
	"localhost-run": "ssh",
	pinggy: "ssh",
	ssh: "ssh",
	devtunnel: "devtunnel",
	zrok: "zrok",
	bore: "bore",
};

const MALFORMED_INDEX = { entries: [], lastError: "Malformed provider file cache index" };

async function defaultReadProviderFileSnapshot(indexPath: string): Promise<ImagesProviderFileSnapshot> {
	let parsed: unknown;
	try {
		// fs.readFile keeps the Windows event loop alive until ENOENT is delivered (#13470).
		parsed = JSON.parse(await fs.readFile(indexPath, "utf8"));
	} catch (error) {
		if (isEnoent(error)) return { entries: [] };
		return error instanceof SyntaxError ? MALFORMED_INDEX : { entries: [], lastError: safeDetail(error) };
	}
	if (!isRecord(parsed)) return MALFORMED_INDEX;
	if (parsed.version !== 1 || !Array.isArray(parsed.entries)) {
		return { entries: [], lastError: "Unsupported provider file cache index" };
	}
	return { entries: parsed.entries.flatMap(value => parsePersistedProviderFileEntry(value) ?? []) };
}

const DEFAULT_DEPENDENCIES: ImagesCliDependencies = {
	loadSettings: projectDir => Settings.loadReadOnly({ cwd: projectDir }),
	resolveConfig: (settings, projectDir) => ({
		enabled: cfgImagesUrlsEnabled.get(settings),
		orderedBackends: cfgImagesUrlsBackends.get(settings),
		configs: resolveBlobBrokerConfigs(settings, projectDir),
		providerFileCachePath: providerFileCachePath(settings, projectDir),
		savingsJournalPath: blobBrokerSavingsJournalPath(settings, projectDir),
	}),
	readSavings: readBlobBrokerSavingsStatus,
	readProviderFileSnapshot: defaultReadProviderFileSnapshot,
	loadProviderFileCache: indexPath => new ProviderFileCache(indexPath),
	openAuthStorage: () => discoverSessionAuthStorage(),
	openLocalCredentials: () => openLocalAuthCredentialStore(),
	createProviderFileClient: (provider, credential, fetchImpl) => {
		const create =
			provider === "openai"
				? createOpenAIFileClient
				: provider === "anthropic"
					? createAnthropicFileClient
					: createGeminiProviderFileClient;
		for (const model of getBundledModels(provider)) {
			const client = create(model, credential, fetchImpl);
			if (client) return client;
		}
		return null;
	},
	queryStatus: queryBlobBrokerStatus,
	queryDoctor: queryBlobBrokerDoctor,
	queryProbe: queryBlobBrokerProbe,
	queryPurge: queryBlobBrokerPurge,
	which: binary => $which(binary) ?? null,
	fetch: globalThis.fetch,
	writeStdout: text => void process.stdout.write(text),
	writeStderr: text => void process.stderr.write(text),
};

/** Strips bearer tokens, credential query parameters, and URL paths from untrusted detail text. */
function safeDetail(value: unknown): string {
	const message = value instanceof Error ? value.message : String(value);
	return message
		.replace(/\bBearer\s+[^\s]+/gi, "Bearer [redacted]")
		.replace(/([?&](?:access_token|api[_-]?key|key|token)=)[^&#\s]+/gi, "$1[redacted]")
		.replace(/https?:\/\/[^\s)]+/gi, raw => URL.parse(raw)?.origin ?? "[redacted URL]")
		.slice(0, 500);
}

function publicStatus(status: BlobBrokerStatus | null): SafeDaemonStatus {
	if (!status) return { state: "stopped" };
	const baseUrl = URL.parse(status.baseUrl)?.origin;
	return {
		state: "running",
		...(baseUrl ? { baseUrl } : {}),
		lazy: status.lazy,
		metrics: status.metrics,
		recentFetches: status.recentFetches.map(({ fetcherId, corroborated, timestamp, method, found, tokenSuffix }) => ({
			fetcherId,
			corroborated,
			timestamp,
			method,
			found,
			tokenSuffix,
		})),
	};
}

function providerFileStatus(indexPath: string, snapshot: ImagesProviderFileSnapshot): ProviderFileCacheStatus {
	const providers: Record<ProviderFileProvider, number> = { openai: 0, anthropic: 0, google: 0 };
	let bytes = 0;
	let entries = 0;
	const now = Date.now();
	for (const entry of snapshot.entries) {
		if (entry.handle.expiresAt !== undefined && entry.handle.expiresAt <= now) continue;
		entries++;
		bytes += entry.handle.bytes;
		providers[entry.provider]++;
	}
	return {
		indexPath,
		entries,
		bytes,
		providers,
		dirty: false,
		...(snapshot.lastError === undefined ? {} : { lastError: snapshot.lastError }),
	};
}

async function collectStatus({ projectDir, config, deps }: ImagesContext): Promise<ImagesStatusResult> {
	const [daemon, journalSavings, snapshot] = await Promise.all([
		deps.queryStatus(projectDir),
		deps.readSavings(config.savingsJournalPath),
		deps.readProviderFileSnapshot(config.providerFileCachePath),
	]);
	return {
		action: "status",
		exitCode: 0,
		projectDir,
		enabled: config.enabled,
		backends: config.orderedBackends,
		daemon: publicStatus(daemon),
		providerFiles: providerFileStatus(config.providerFileCachePath, snapshot),
		savings: daemon?.savings ?? journalSavings,
	};
}

function check(
	name: string,
	ok: boolean,
	okDetail: string,
	failDetail: string,
	failSeverity: ImagesDoctorCheck["severity"] = "error",
): ImagesDoctorCheck {
	return { name, severity: ok ? "ok" : failSeverity, detail: ok ? okDetail : failDetail };
}

function configuredValue(value: unknown): boolean {
	return typeof value === "string" ? value.trim().length > 0 : value !== undefined;
}

/** Missing required fields or uploader construction error for a configured backend; undefined when usable. */
function backendConfigProblem(backend: BlobDestinationId, runtime: BlobBrokerWorkerConfig): string | undefined {
	const metadata: BlobDestinationMetadata = BUILTIN_BLOB_DESTINATIONS[backend];
	// Serving kinds carry their exposure settings as top-level worker-config fields, while
	// the registry describes them as option keys; a value in either place is configured.
	const serveFields: Record<string, string | number | undefined> = {
		publicBaseUrl: runtime.publicBaseUrl,
		bindHost: runtime.bindHost,
		sshTarget: runtime.sshTarget,
		sshRemotePort: runtime.sshRemotePort,
	};
	const missing = [
		...metadata.options
			.filter(field => field.required && !configuredValue(runtime.options[field.key] ?? serveFields[field.key]))
			.map(field => field.key),
		...metadata.credentials
			.filter(field => field.required && !configuredValue(runtime.credentials[field.key]))
			.map(field => field.key),
	];
	if (missing.length > 0) return `Missing required fields: ${missing.join(", ")}`;
	try {
		createConfiguredUploader(backend, runtime);
	} catch (error) {
		return safeDetail(error);
	}
	return undefined;
}

function configChecks(config: ImagesResolvedConfig, deps: ImagesCliDependencies): ImagesDoctorCheck[] {
	const checks = [check("enabled", config.enabled, "Image publication is enabled", "images.urls.enabled is false")];
	if (config.orderedBackends.length === 0) {
		checks.push({ name: "backends", severity: "error", detail: "No image publication backends are configured" });
	}
	const configByKind = new Map(config.configs.map(item => [item.kind, item]));
	for (const backend of config.orderedBackends) {
		const metadata: BlobDestinationMetadata = BUILTIN_BLOB_DESTINATIONS[backend];
		const unavailable = metadata.status === "defunct" || metadata.status === "incompatible";
		checks.push({
			name: `registry:${backend}`,
			severity: unavailable ? "error" : metadata.status === "requires-account" ? "warn" : "ok",
			detail: `${metadata.label}: ${unavailable ? (metadata.reason ?? metadata.status) : metadata.status}`,
		});
		const runtime = configByKind.get(backend);
		if (backend !== "provider-files" && runtime) {
			const problem = backendConfigProblem(backend, runtime);
			checks.push(
				check(`config:${backend}`, problem === undefined, "Required configuration is present", problem ?? ""),
			);
		}
		const binary = BINARY_BY_DESTINATION[backend];
		if (binary) {
			const found = Boolean(deps.which(binary));
			checks.push(check(`binary:${backend}`, found, `${binary} is available`, `${binary} is not on PATH`));
		}
	}
	return checks;
}

function diskChecks(config: ImagesResolvedConfig): Promise<ImagesDoctorCheck[]> {
	const directories = new Set<string>([
		path.dirname(config.providerFileCachePath),
		path.dirname(config.savingsJournalPath),
		...config.configs.flatMap(item =>
			item.persist ? [item.persist.blobsDir, path.dirname(item.persist.indexPath)] : [],
		),
	]);
	return Promise.all(
		Array.from(directories, async directory => {
			const writable = await fs.access(directory, fsConstants.R_OK | fsConstants.W_OK).then(
				() => true,
				() => false,
			);
			return check(
				"disk",
				writable,
				`Cache directory is readable and writable: ${directory}`,
				`Cache directory is absent or not writable: ${directory}`,
				"warn",
			);
		}),
	);
}

async function providerAuthCheck(deps: ImagesCliDependencies): Promise<ImagesDoctorCheck> {
	let storage: AuthStorage | undefined;
	try {
		storage = await deps.openAuthStorage();
		const keys = storage.keys;
		const authenticated = PROVIDER_FILE_PROVIDERS.filter(provider => keys.source(provider) !== undefined);
		return check(
			"config:provider-files",
			authenticated.length > 0,
			`Authentication is available for: ${authenticated.join(", ")}`,
			"No OpenAI, Anthropic, or Google authentication is available",
		);
	} catch {
		return {
			name: "config:provider-files",
			severity: "warn",
			detail: "Provider authentication storage could not be inspected",
		};
	} finally {
		storage?.close();
	}
}

async function collectDoctor({ projectDir, config, deps }: ImagesContext): Promise<ImagesDoctorResult> {
	const checks = [...configChecks(config, deps), ...(await diskChecks(config))];
	if (config.orderedBackends.includes("provider-files")) checks.push(await providerAuthCheck(deps));
	const daemon = await deps.queryDoctor(projectDir, { probe: true });
	if (!daemon) {
		checks.push({ name: "daemon", severity: "warn", detail: "Image daemon is stopped or unreachable" });
	}
	for (const daemonCheck of daemon?.checks ?? []) {
		checks.push({
			name: `daemon:${daemonCheck.name}`,
			severity: daemonCheck.status === "pass" ? "ok" : daemonCheck.status === "warn" ? "warn" : "error",
			detail: safeDetail(daemonCheck.detail),
		});
	}
	const healthy = !checks.some(item => item.severity === "error");
	return { action: "doctor", exitCode: healthy ? 0 : 1, projectDir, healthy, checks };
}

async function collectProbe({ projectDir, config, deps, flags }: ImagesContext): Promise<ImagesProbeResult> {
	const first = config.enabled ? config.configs[0] : undefined;
	if (!first) {
		return {
			action: "probe",
			exitCode: 1,
			projectDir,
			daemonState: "stopped",
			ok: false,
			detail: config.enabled ? "No URL backend is configured" : "Image publication is disabled",
		};
	}
	const timeoutMs = flags.timeout === undefined ? undefined : flags.timeout * 1000;
	const response = await deps.queryProbe(projectDir, first, { timeoutMs });
	return {
		action: "probe",
		exitCode: response?.ok ? 0 : 1,
		projectDir,
		backend: first.kind,
		daemonState: response ? "running" : "stopped",
		ok: response?.ok ?? false,
		...(response ? { durationMs: response.durationMs } : {}),
		detail: response ? safeDetail(response.detail) : "Image daemon could not be started or reached",
	};
}

/** The stored credential whose digest `entry` was uploaded with. */
function uploadCredential(rows: readonly StoredAuthCredential[], entry: ProviderFileCacheEntry): string | undefined {
	for (const { credential } of rows) {
		const secret = credential.type === "api_key" ? credential.key : credential.access;
		if (secret && hashProviderFileCredential(secret) === entry.credentialHash) return secret;
	}
	return undefined;
}

/**
 * The credential each of `entries` was uploaded with, where one is still available. This machine's logins are read
 * as stored and never refreshed: an auth broker may own their refresh tokens now. The rest come from the session's
 * credentials, whose cached broker snapshot may predate a login and is revalidated before a miss counts.
 */
async function uploadCredentials(
	deps: ImagesCliDependencies,
	entries: readonly ProviderFileCacheEntry[],
): Promise<Map<ProviderFileCacheEntry, string>> {
	const found = new Map<ProviderFileCacheEntry, string>();
	const match = (rowsOf: (provider: ProviderFileProvider) => readonly StoredAuthCredential[]): boolean => {
		for (const entry of entries) {
			const secret = found.has(entry) ? undefined : uploadCredential(rowsOf(entry.provider), entry);
			if (secret) found.set(entry, secret);
		}
		return found.size === entries.length;
	};

	try {
		const local = await deps.openLocalCredentials();
		try {
			if (match(provider => local.listAuthCredentials(provider))) return found;
		} finally {
			local.close();
		}
	} catch (error) {
		logger.debug("images purge: local credentials unavailable", { error: safeDetail(error) });
	}

	let session: AuthStorage;
	try {
		session = await deps.openAuthStorage();
	} catch (error) {
		logger.debug("images purge: session credentials unavailable", { error: safeDetail(error) });
		return found;
	}
	try {
		const listed = (provider: ProviderFileProvider) => session.credentials.list(provider);
		if (match(listed)) return found;
		try {
			await session.credentials.revalidate();
			if (match(listed)) return found;
		} catch (error) {
			logger.debug("images purge: credential revalidation failed", { error: safeDetail(error) });
		}
		for (const entry of entries) {
			if (found.has(entry)) continue;
			try {
				const resolved = await session.keys.get(entry.provider);
				if (resolved && hashProviderFileCredential(resolved) === entry.credentialHash) found.set(entry, resolved);
			} catch {
				// A failed refresh is reported as skipped authentication, never with credential detail.
			}
		}
	} finally {
		session.close();
	}
	return found;
}

async function purgeProviderFiles(
	{ config, deps }: ImagesContext,
	entries: readonly ProviderFileCacheEntry[],
	apply: boolean,
): Promise<ImagesProviderPurgeResult> {
	const result = {
		selected: entries.length,
		bytes: entries.reduce((total, entry) => total + entry.handle.bytes, 0),
		deleted: 0,
		skippedAuth: 0,
		errors: [] as string[],
	};
	if (!apply || entries.length === 0) return result;
	const cache = deps.loadProviderFileCache(config.providerFileCachePath);
	const credentials = await uploadCredentials(deps, entries);
	for (const entry of entries) {
		const credential = credentials.get(entry);
		const client = credential ? deps.createProviderFileClient(entry.provider, credential, deps.fetch) : null;
		if (!credential || !client) {
			result.skippedAuth++;
			continue;
		}
		try {
			await client.delete(entry.handle);
			cache.delete(entry.provider, credential, entry.contentHash);
			result.deleted++;
		} catch (error) {
			result.errors.push(`${entry.provider}: ${safeDetail(error)}`);
		}
	}
	if (result.deleted > 0) cache.save();
	return result;
}

async function collectPurge(context: ImagesContext): Promise<ImagesPurgeResult> {
	const { projectDir, config, deps } = context;
	const apply = context.flags.apply === true;
	const all = context.flags.all === true;
	const snapshot = await deps.readProviderFileSnapshot(config.providerFileCachePath);
	const now = Date.now();
	const selected = snapshot.entries.filter(
		entry => all || (entry.handle.expiresAt !== undefined && entry.handle.expiresAt <= now),
	);
	const [response, purged] = await Promise.all([
		deps.queryPurge(projectDir, { apply, all, expiredOnly: !all }),
		purgeProviderFiles(context, selected, apply),
	]);
	const daemon: ImagesDaemonPurgeResult | null = response && {
		applied: response.applied,
		purgedBlobs: response.purgedBlobs,
		reclaimedBytes: response.reclaimedBytes,
		attempted: response.attempted,
		deleted: response.deleted,
		errors: response.errors.map(safeDetail),
	};
	const providerFiles =
		snapshot.lastError === undefined ? purged : { ...purged, errors: [...purged.errors, snapshot.lastError] };
	const failed =
		(daemon?.errors.length ?? 0) > 0 || providerFiles.errors.length > 0 || (apply && providerFiles.skippedAuth > 0);
	return { action: "purge", exitCode: failed ? 1 : 0, projectDir, applied: apply, all, daemon, providerFiles };
}

function renderStatus({ backends, enabled, daemon, savings, providerFiles }: ImagesStatusResult): string[] {
	const lines = [
		`Image backends: ${backends.length > 0 ? backends.join(" → ") : "none"}`,
		`Enabled: ${enabled ? "yes" : "no"}`,
		`Daemon: ${daemon.state}${daemon.baseUrl ? ` (${daemon.baseUrl})` : ""}`,
	];
	const metrics = daemon.metrics;
	if (metrics) {
		lines.push(
			`Blobs: ${metrics.activeBlobs} active (${metrics.eagerBlobs} eager, ${metrics.lazyBlobs} lazy)`,
			`Storage: ${formatBytes(metrics.residentBytes)} resident, ${formatBytes(metrics.diskBytes)} disk`,
			`Fetch: ${metrics.hits} hits, ${metrics.misses} misses, ${metrics.duplicateTokenGets} duplicate GETs`,
			`Bytes served: ${formatBytes(metrics.bytesServed)}`,
		);
	}
	lines.push(
		`Bytes saved: ${formatBytes(savings.savedBytes)} (${formatBytes(savings.inlineBytes)} inline → ${formatBytes(savings.referenceBytes)} references)`,
		`Provider files: ${providerFiles.entries} active, ${formatBytes(providerFiles.bytes)}`,
	);
	for (const event of daemon.recentFetches ?? []) {
		lines.push(
			`Recent fetch: ${event.fetcherId ?? "unknown"}; corroborated=${event.corroborated ? "yes" : "no"}; ${event.method} ${event.found ? "hit" : "miss"}`,
		);
	}
	return lines;
}

function renderPurge({ applied, daemon, providerFiles }: ImagesPurgeResult): string[] {
	const lines = [
		applied ? "Image purge applied." : "Image purge dry-run; pass --apply to delete.",
		`Daemon blobs: ${daemon?.purgedBlobs ?? 0}, ${formatBytes(daemon?.reclaimedBytes ?? 0)}`,
		`Provider files: ${providerFiles.selected} selected, ${providerFiles.deleted} deleted, ${formatBytes(providerFiles.bytes)}`,
	];
	if (providerFiles.skippedAuth > 0) {
		lines.push(`Skipped ${providerFiles.skippedAuth} provider file(s): matching authentication was unavailable.`);
	}
	for (const error of daemon?.errors ?? []) lines.push(`Daemon error: ${error}`);
	for (const error of providerFiles.errors) lines.push(`Provider error: ${error}`);
	return lines;
}

function renderLines(result: Exclude<ImagesCommandResult, ImagesErrorResult>): string[] {
	switch (result.action) {
		case "status":
			return renderStatus(result);
		case "doctor":
			return [
				...result.checks.map(item => `[${item.severity.toUpperCase()}] ${item.name}: ${item.detail}`),
				result.healthy ? "Image diagnostics passed." : "Image diagnostics found errors.",
			];
		case "probe": {
			const duration = result.durationMs === undefined ? "" : ` in ${result.durationMs} ms`;
			return [`Image probe ${result.ok ? "passed" : "failed"}${duration}: ${result.detail}`];
		}
		case "purge":
			return renderPurge(result);
	}
}

const COLLECTORS: Record<ImagesAction, (context: ImagesContext) => Promise<ImagesCommandResult>> = {
	status: collectStatus,
	doctor: collectDoctor,
	probe: collectProbe,
	purge: collectPurge,
};

async function executeImagesCommand(
	{ action, flags }: ImagesCommandArgs,
	deps: ImagesCliDependencies,
): Promise<ImagesCommandResult> {
	const timeout = flags.timeout;
	if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0)) {
		return { action, exitCode: 2, error: "--timeout must be a positive integer" };
	}
	const projectDir = path.resolve(flags.dir ?? process.cwd());
	try {
		const config = deps.resolveConfig(await deps.loadSettings(projectDir), projectDir);
		return await COLLECTORS[action]({ projectDir, config, deps, flags });
	} catch (error) {
		return { action, exitCode: 1, error: safeDetail(error) };
	}
}

/** Execute one standalone images command with injectable, leak-free runtime seams. */
export async function runImagesCommand(
	args: ImagesCommandArgs,
	overrides?: Partial<ImagesCliDependencies>,
): Promise<ImagesCommandResult> {
	const deps = { ...DEFAULT_DEPENDENCIES, ...overrides };
	const result = await executeImagesCommand(args, deps);
	if (args.flags.json) deps.writeStdout(`${JSON.stringify(result)}\n`);
	else if ("error" in result) deps.writeStderr(`images ${result.action}: ${result.error}\n`);
	else deps.writeStdout(`${renderLines(result).join("\n")}\n`);
	return result;
}
