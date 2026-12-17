/**
 * Signed build manifests: the release CI's statement of what a build is, which
 * the updater trusts instead of the build service's own answer.
 *
 * Every published build carries two files on the build service, served at
 * `{origin}/web/{product}/{version}/{product}-build-manifest.txt` and `….sig`:
 *
 * - the manifest, ASCII lines (every one LF-terminated, single spaces), written once by CI:
 *   ```
 *   product omp
 *   version 19.4.11
 *   channel stable
 *   source can1357/oh-my-pi@<40 hex commit>
 *   file <sha256> <size> <target> <name>
 *   ```
 *   with one `file` line per file of the build. Readers ignore lines whose key they do
 *   not know (forward-compatible additions) and reject duplicate or missing singletons;
 *   the shell and PowerShell installers parse it with nothing but `read` and `-split`;
 * - its signature: RSA PKCS #1 v1.5 over SHA-256 of {@link BUILD_MANIFEST_CONTEXT}
 *   followed by the manifest bytes, made with Stencil Labs' Cloud KMS signing key.
 *   A key rotation would publish a second signature (`….sig.k2`) during the overlap.
 *
 * Clients pin the public keys ({@link STENCIL_RELEASE_KEYS}) and accept a manifest
 * only when its signature verifies under one of them, so a compromised build
 * service cannot announce, patch, or serve a build CI did not sign. The format is
 * shared with every product the build service publishes; keep it dependency-free
 * so the release scripts can import it.
 */
import * as crypto from "node:crypto";

/** Prefix of every signed message, so a manifest signature can never stand for another kind of signature. */
export const BUILD_MANIFEST_CONTEXT = "stencil.build-manifest.v1\n";

/** Largest manifest accepted: a build lists a handful of files. */
export const MAX_BUILD_MANIFEST_BYTES = 64 * 1024;

/** Largest signature accepted (RSA 4096 is 512 bytes). */
export const MAX_BUILD_MANIFEST_SIGNATURE_BYTES = 1024;

/**
 * Public keys (SPKI PEM) of Stencil Labs, Inc.'s Cloud KMS signing key
 * (`stencil-labs-authenticode`, RSA 3072), which also signs the Windows binaries and
 * `SHA256SUMS.txt`. A key rotation adds the new key here, and in `scripts/install.sh` and
 * `scripts/install.ps1`, a release before CI signs with it. CI signs through the key's
 * certificate (`scripts/codesign-chain.pem`, valid to 2027-12-03): renewing it must keep this
 * key or rotate it as above, else releases cannot be signed.
 */
export const STENCIL_RELEASE_KEYS: readonly string[] = [
	`-----BEGIN PUBLIC KEY-----
MIIBojANBgkqhkiG9w0BAQEFAAOCAY8AMIIBigKCAYEA2TicY6aI2WCeyXRkWzQi
GpiMU4R7kFR0bF2oj1zlZaG8zlftHHxmlAuJix+AUsalrkBKrJhmsjI3nr1c9aWb
vVhDJsiSh7z9u3BEoiGjgqFOp9XwkcCjKeG8MkkoMlWXLEsAk0XqeI3U+7j1CU+0
nKabtTHUM1yF/gh2MAOW1p/4Gi1JH+GaB+RR6u0WfxRDxvdNNlgeZ6GW/xGDn/9N
eEzFcf6ZH40E4NYrlxDsQrxJvX3Q6pwA47MH1k0cbzOMWp5JK/UC6wDDPtZoCgkS
KM3+qMdfOJS5J0CoALTRm4caW5iecqPB/CA+aTY+MM9iRGvcWbWndcUZnMr9Ux+1
K94E5/tVkTnCsPUwaYHEpB2tsXjfqLldV4XTeEzI1RXt0xf7cgdmDOyvze49ub6Q
DpC9u9oPwOa+sAeydeYpBuFPC9PL53xMtmrsfYCTo0OgJJaDdNxM1tLPf4BPxGoQ
c6riTAkyoC9llu8ohDNiAp5oZsvM+cAk/3QK/ZsLUD97AgMBAAE=
-----END PUBLIC KEY-----
`,
];

/** One file of a signed build. */
export interface BuildManifestFile {
	name: string;
	/** Build service target, e.g. `linux-x86_64`, or `web-wasm32` for web assets. */
	target: string;
	size: number;
	/** Lowercase hex SHA-256. */
	sha256: string;
}

/** A verified build manifest. */
export interface BuildManifest {
	product: string;
	version: string;
	channel: "stable" | "canary";
	/** `<owner>/<repo>@<commit>` the release was built from. */
	source: string;
	files: BuildManifestFile[];
}

/** The build service file names of `product`'s manifest and its signature. */
export function buildManifestFileNames(product: string): { manifest: string; signature: string } {
	const manifest = `${product}-build-manifest.txt`;
	return { manifest, signature: `${manifest}.sig` };
}

/** The message a manifest signature covers. */
export function buildManifestMessage(manifest: Uint8Array): Buffer {
	return Buffer.concat([Buffer.from(BUILD_MANIFEST_CONTEXT, "utf-8"), manifest]);
}

/** The manifest bytes CI signs; throws unless they parse back to exactly `manifest`. */
export function encodeBuildManifest(manifest: BuildManifest): Buffer {
	const lines = [
		`product ${manifest.product}`,
		`version ${manifest.version}`,
		`channel ${manifest.channel}`,
		`source ${manifest.source}`,
		...manifest.files.map(file => `file ${file.sha256} ${file.size} ${file.target} ${file.name}`),
	];
	const bytes = Buffer.from(`${lines.join("\n")}\n`, "ascii");
	const expected: BuildManifest = {
		product: manifest.product,
		version: manifest.version,
		channel: manifest.channel,
		source: manifest.source,
		files: manifest.files.map(file => ({
			name: file.name,
			target: file.target,
			size: file.size,
			sha256: file.sha256,
		})),
	};
	if (!Bun.deepEquals(parseManifest(bytes), expected, true)) throw new Error("manifest values do not round-trip");
	return bytes;
}

function isText(value: unknown, pattern: RegExp): value is string {
	return typeof value === "string" && pattern.test(value);
}

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PRODUCT_ID = /^[a-z][a-z0-9-]*$/;
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TARGET = /^[a-z0-9]+(?:-[a-z0-9_]+)+$/;
const SOURCE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SIZE = /^[1-9][0-9]{0,15}$/;
const SINGLETONS = ["product", "version", "channel", "source"] as const;

function parseManifest(bytes: Uint8Array): BuildManifest {
	if (bytes.some(byte => byte > 0x7e || (byte < 0x20 && byte !== 0x0a))) {
		throw new Error("manifest is not printable ASCII");
	}
	const text = Buffer.from(bytes).toString("ascii");
	if (!text.endsWith("\n")) throw new Error("manifest does not end with a newline");
	const singletons = new Map<string, string>();
	const files: BuildManifestFile[] = [];
	const names = new Set<string>();
	for (const line of text.slice(0, -1).split("\n")) {
		const fields = line.split(" ");
		if (fields.some(field => field === "")) throw new Error("manifest has an empty field or line");
		const [key, ...values] = fields;
		if ((SINGLETONS as readonly string[]).includes(key!)) {
			if (values.length !== 1) throw new Error(`manifest has a malformed ${key} line`);
			if (singletons.has(key!)) throw new Error(`manifest has ${key} twice`);
			singletons.set(key!, values[0]!);
		} else if (key === "file") {
			const [sha256, size, target, name] = values;
			if (
				values.length !== 4 ||
				!isText(sha256, SHA256) ||
				!isText(size, SIZE) ||
				!Number.isSafeInteger(Number(size)) ||
				!isText(target, TARGET) ||
				!isText(name, FILE_NAME)
			) {
				throw new Error("manifest lists an invalid file");
			}
			if (names.has(name)) throw new Error("manifest lists a file twice");
			names.add(name);
			files.push({ name, target, size: Number(size), sha256 });
		}
		// Any other key is a later addition this reader does not need.
	}
	const product = singletons.get("product");
	const version = singletons.get("version");
	const channel = singletons.get("channel");
	const source = singletons.get("source");
	if (!isText(product, PRODUCT_ID)) throw new Error("manifest has no valid product");
	if (!isText(version, SEMVER)) throw new Error("manifest has no valid version");
	if (channel !== "stable" && channel !== "canary") throw new Error("manifest has no valid channel");
	if (!isText(source, SOURCE)) throw new Error("manifest has no valid source");
	if (files.length === 0) throw new Error("manifest lists no files");
	return { product, version, channel, source, files };
}

/**
 * Check `signature` over `manifest` against `trustedKeys`, then parse the manifest.
 * Throws when the sizes are out of bounds, no trusted key verifies the signature,
 * or the signed bytes are not a well-formed manifest. Says nothing yet about which
 * product, version, or file the caller asked for.
 */
export function verifyBuildManifest(
	manifest: Uint8Array,
	signature: Uint8Array,
	trustedKeys: readonly string[],
): BuildManifest {
	if (manifest.byteLength === 0 || manifest.byteLength > MAX_BUILD_MANIFEST_BYTES) {
		throw new Error(`manifest size ${manifest.byteLength} is out of bounds`);
	}
	if (signature.byteLength === 0 || signature.byteLength > MAX_BUILD_MANIFEST_SIGNATURE_BYTES) {
		throw new Error(`signature size ${signature.byteLength} is out of bounds`);
	}
	const message = buildManifestMessage(manifest);
	const trusted = trustedKeys.some(key => crypto.verify("sha256", message, key, signature));
	if (!trusted) throw new Error("manifest signature does not verify with a trusted release key");
	return parseManifest(manifest);
}
