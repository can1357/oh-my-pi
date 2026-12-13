import * as crypto from "node:crypto";
import {
	type BuildManifest,
	buildManifestFileNames,
	buildManifestMessage,
	encodeBuildManifest,
} from "@oh-my-pi/pi-coding-agent/cli/build-manifest";

const releaseKey = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });

/** SPKI PEM of the key {@link signedManifestRoutes} signs with by default. */
export const TEST_RELEASE_KEY = releaseKey.publicKey.export({ type: "spki", format: "pem" }).toString();

/** The trusted test key's signature over manifest `bytes`. */
export function signManifestBytes(bytes: Uint8Array): Buffer {
	return crypto.sign("sha256", buildManifestMessage(bytes), releaseKey.privateKey);
}

/** A key no client trusts. */
export const UNTRUSTED_KEY = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;

export interface SignedManifestOptions {
	/** Signs with this key instead of the trusted test key. */
	key?: crypto.KeyObject;
	/** Rewrites the manifest bytes after signing. */
	tamper?: (bytes: Buffer) => Buffer;
	/** Serves the manifest where this product's or version's would be (a replay). */
	servedAs?: { product?: string; version?: string };
}

/**
 * The two build service URLs of `manifest`'s signed manifest under `origin`,
 * mapped to their response bodies.
 */
export function signedManifestRoutes(
	origin: string,
	manifest: BuildManifest,
	options: SignedManifestOptions = {},
): Map<string, Buffer> {
	const bytes = encodeBuildManifest(manifest);
	const signature = crypto.sign("sha256", buildManifestMessage(bytes), options.key ?? releaseKey.privateKey);
	const product = options.servedAs?.product ?? manifest.product;
	const names = buildManifestFileNames(product);
	const base = `${origin}/web/${product}/${options.servedAs?.version ?? manifest.version}/`;
	return new Map([
		[base + names.manifest, options.tamper ? options.tamper(bytes) : bytes],
		[base + names.signature, signature],
	]);
}
