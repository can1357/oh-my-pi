/**
 * CLIProxyAPI Credentials
 *
 * Lends the Claude and Codex logins a CLIProxyAPI server holds to omp's
 * `anthropic` and `openai-codex` pools, beside the logins omp stores or its
 * auth broker serves. Requests go straight to the provider; CLIProxyAPI only
 * hands out tokens through its management API. omp never refreshes these
 * logins: CLIProxyAPI keeps their refresh tokens, and omp downloads a login
 * again when its access token nears expiry or the provider rejects it.
 *
 * Environment (omp also reads these from `~/.env`):
 * - `OMP_CLIPROXY_URL`: server root, e.g. `http://127.0.0.1:8317` (a trailing `/v1` is ignored).
 * - `OMP_CLIPROXY_MANAGEMENT_KEY`: the management key, not the `/v1` API key. A
 *   remote server needs `management.allow-remote: true`. Five wrong keys in a
 *   row ban the client IP for about 30 minutes.
 */
import type { CredentialSource, SourcedCredential, SourcedOAuthCredential } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const REQUEST_TIMEOUT_MS = 15_000;
/** Both providers' sources list in the same poll; one listing serves them. */
const LISTING_REUSE_MS = 5_000;

type Json = Record<string, unknown>;

/** A CLIProxyAPI credential `type`, the omp provider it lends to, and its account fields as that provider's `/login` stores them. */
interface Lending {
	type: string;
	provider: string;
	identity(file: Json): Partial<SourcedOAuthCredential>;
}

const LENDINGS: readonly Lending[] = [
	{
		type: "claude",
		provider: "anthropic",
		identity: file => ({
			accountId: text(file, "account_uuid"),
			orgId: text(file, "organization_uuid"),
			orgName: text(file, "organization_name"),
		}),
	},
	{
		type: "codex",
		provider: "openai-codex",
		identity: file => ({ accountId: text(file, "account_id"), orgId: text(file, "account_id") }),
	},
];

function isJson(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A non-empty string field of a CLIProxyAPI JSON object. */
function text(record: Json, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** The tokens of a downloaded auth file, or `null` when it is disabled or holds none. */
function toCredential(lending: Lending, file: Json): SourcedOAuthCredential | null {
	const access = text(file, "access_token");
	const expires = Date.parse(text(file, "expired") ?? "");
	if (file.disabled === true || !access || !Number.isFinite(expires)) return null;
	return { access, expires, email: text(file, "email"), ...lending.identity(file) };
}

export default function cliproxyCredentials(pi: ExtensionAPI) {
	const root = process.env.OMP_CLIPROXY_URL?.replace(/\/+$/, "").replace(/\/v1$/, "");
	const key = process.env.OMP_CLIPROXY_MANAGEMENT_KEY;
	if (!root || !key) {
		pi.logger.debug("cliproxy-credentials: OMP_CLIPROXY_URL or OMP_CLIPROXY_MANAGEMENT_KEY unset; lending nothing");
		return;
	}

	async function get(path: string, signal?: AbortSignal): Promise<Response> {
		const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
		const response = await fetch(`${root}/v8/management${path}`, {
			headers: { Authorization: `Bearer ${key}` },
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		if (!response.ok && response.status !== 404) {
			throw new Error(`CLIProxyAPI ${path.split("?")[0]}: HTTP ${response.status}`);
		}
		return response;
	}

	let listing: { at: number; files: Promise<Json[]> } | undefined;
	/** `GET /credentials`, shared by both sources for {@link LISTING_REUSE_MS}. */
	function listFiles(): Promise<Json[]> {
		if (listing && Date.now() - listing.at < LISTING_REUSE_MS) return listing.files;
		const current = {
			at: Date.now(),
			files: get("/credentials").then(async response => {
				const body: unknown = await response.json();
				return isJson(body) && Array.isArray(body.files) ? body.files.filter(isJson) : [];
			}),
		};
		listing = current;
		current.files.catch(() => {
			if (listing === current) listing = undefined;
		});
		return current.files;
	}

	/** `GET /credentials/download`, or `null` once the file is gone. */
	async function download(name: string, signal?: AbortSignal): Promise<Json | null> {
		const response = await get(`/credentials/download?name=${encodeURIComponent(name)}`, signal);
		if (response.status === 404) return null;
		const body: unknown = await response.json();
		if (!isJson(body)) throw new Error(`CLIProxyAPI auth file ${name} is not a JSON object`);
		return body;
	}

	function source(lending: Lending): CredentialSource {
		/** Last tokens per file; a listing re-downloads only files whose token expiry moved. */
		const held = new Map<string, SourcedOAuthCredential>();
		return {
			async list(signal) {
				const files = (await listFiles()).filter(
					file =>
						file.provider === lending.type &&
						file.disabled !== true &&
						file.unavailable !== true &&
						file.runtime_only !== true &&
						typeof file.name === "string",
				);
				const listed = await Promise.all(
					files.map(async (file): Promise<SourcedCredential | undefined> => {
						const name = String(file.name);
						let credential: SourcedOAuthCredential | null | undefined = held.get(name);
						// The listing names each file's token expiry; download only the files whose token changed.
						if (credential?.expires !== Date.parse(text(file, "access_token_expires_at") ?? "")) {
							const downloaded = await download(name, signal);
							credential = downloaded && toCredential(lending, downloaded);
						}
						return credential ? { key: name, credential } : undefined;
					}),
				);
				const lent = listed.filter(entry => entry !== undefined);
				held.clear();
				for (const { key, credential } of lent) held.set(key, credential);
				return lent;
			},
			async fetch(name, signal) {
				const downloaded = await download(name, signal);
				const credential = downloaded && toCredential(lending, downloaded);
				if (credential) held.set(name, credential);
				else held.delete(name);
				return credential;
			},
		};
	}

	for (const lending of LENDINGS) {
		pi.registerProvider(lending.provider, { credentials: source(lending) });
	}
}
