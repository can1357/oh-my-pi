/**
 * Minimal OCI distribution client: reads one image's config (environment,
 * working directory) for a platform without pulling layers. Vibemon templates
 * built `fromImage` keep the filesystem but not `WorkingDir`, and runtime
 * commands do not inherit the image `Env`, so the runner re-applies both.
 */
import type { GuestArch } from "./types";

/** Runtime defaults of one image for one platform. */
export interface ImageConfig {
	/** Digest of the platform's config blob; changes whenever the image does. */
	digest: string;
	/** `Env` entries, later duplicates winning. */
	env: Record<string, string>;
	/** `WorkingDir`, or `/` when unset. */
	workdir: string;
}

const MANIFEST_ACCEPT = [
	"application/vnd.oci.image.index.v1+json",
	"application/vnd.docker.distribution.manifest.list.v2+json",
	"application/vnd.oci.image.manifest.v1+json",
	"application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const REQUEST_TIMEOUT_MS = 60_000;

interface ImageReference {
	registry: string;
	repository: string;
	reference: string;
}

function parseReference(image: string): ImageReference {
	let rest = image;
	let registry = "registry-1.docker.io";
	const slash = rest.indexOf("/");
	const first = slash === -1 ? "" : rest.slice(0, slash);
	if (first.includes(".") || first.includes(":") || first === "localhost") {
		registry = first === "docker.io" || first === "index.docker.io" ? "registry-1.docker.io" : first;
		rest = rest.slice(slash + 1);
	}
	let reference = "latest";
	const at = rest.indexOf("@");
	if (at !== -1) {
		reference = rest.slice(at + 1);
		rest = rest.slice(0, at);
	} else {
		const colon = rest.lastIndexOf(":");
		if (colon > rest.lastIndexOf("/")) {
			reference = rest.slice(colon + 1);
			rest = rest.slice(0, colon);
		}
	}
	if (registry === "registry-1.docker.io" && !rest.includes("/")) rest = `library/${rest}`;
	return { registry, repository: rest, reference };
}

function field(value: unknown, key: string): unknown {
	return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

/** Parses `Bearer realm="…",service="…",scope="…"` into its parameters. */
function bearerChallenge(header: string | null): Record<string, string> | null {
	if (!header?.toLowerCase().startsWith("bearer ")) return null;
	const params: Record<string, string> = {};
	for (const match of header.slice(7).matchAll(/(\w+)="([^"]*)"/g)) params[match[1]] = match[2];
	return params.realm ? params : null;
}

class RegistryClient {
	readonly #ref: ImageReference;
	#authorization: string | null = null;

	constructor(ref: ImageReference) {
		this.#ref = ref;
	}

	async json(kind: "manifests" | "blobs", reference: string): Promise<unknown> {
		const url = `https://${this.#ref.registry}/v2/${this.#ref.repository}/${kind}/${reference}`;
		let response = await this.#get(url);
		if (response.status === 401 && this.#authorization === null) {
			const challenge = bearerChallenge(response.headers.get("www-authenticate"));
			if (!challenge) throw new Error(`${url}: HTTP 401 without a bearer challenge`);
			const tokenUrl = new URL(challenge.realm);
			if (challenge.service) tokenUrl.searchParams.set("service", challenge.service);
			tokenUrl.searchParams.set("scope", challenge.scope ?? `repository:${this.#ref.repository}:pull`);
			const tokenResponse = await fetch(tokenUrl, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
			if (!tokenResponse.ok)
				throw new Error(`${tokenUrl.origin}: token request failed with HTTP ${tokenResponse.status}`);
			const body: unknown = await tokenResponse.json();
			const token = field(body, "token") ?? field(body, "access_token");
			if (typeof token !== "string") throw new Error(`${tokenUrl.origin}: token response has no token`);
			this.#authorization = `Bearer ${token}`;
			response = await this.#get(url);
		}
		if (!response.ok) throw new Error(`${url}: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
		return response.json();
	}

	#get(url: string): Promise<Response> {
		const headers: Record<string, string> = { accept: MANIFEST_ACCEPT };
		if (this.#authorization) headers.authorization = this.#authorization;
		return fetch(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
	}
}

/** Read the config of `image` for `arch` from its registry (anonymous pull). */
export async function fetchImageConfig(image: string, arch: GuestArch): Promise<ImageConfig> {
	const ref = parseReference(image);
	const registry = new RegistryClient(ref);
	const platform = arch === "x64" ? "amd64" : "arm64";
	let manifest = await registry.json("manifests", ref.reference);
	const entries = field(manifest, "manifests");
	if (Array.isArray(entries)) {
		const match = entries.find(entry => {
			const p = field(entry, "platform");
			return field(p, "os") === "linux" && field(p, "architecture") === platform;
		});
		const digest = field(match, "digest");
		if (typeof digest !== "string") throw new Error(`${image} has no linux/${platform} manifest`);
		manifest = await registry.json("manifests", digest);
	}
	const digest = field(field(manifest, "config"), "digest");
	if (typeof digest !== "string") throw new Error(`${image}: manifest has no config digest`);
	const blob = await registry.json("blobs", digest);
	const architecture = field(blob, "architecture");
	if (typeof architecture === "string" && architecture !== platform) {
		throw new Error(`${image} is ${architecture}, but guests are ${platform}`);
	}
	const config = field(blob, "config");
	const env: Record<string, string> = {};
	const rawEnv = field(config, "Env");
	for (const entry of Array.isArray(rawEnv) ? rawEnv : []) {
		if (typeof entry !== "string") continue;
		const eq = entry.indexOf("=");
		if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
	}
	const workdir = field(config, "WorkingDir");
	return { digest, env, workdir: typeof workdir === "string" && workdir.length > 0 ? workdir : "/" };
}
