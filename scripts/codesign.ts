#!/usr/bin/env bun
/**
 * Code signing with a key held in Google Cloud KMS: Authenticode signatures for Windows PE files (.exe, .dll,
 * .node, Tern's .com launcher, …) and detached CMS signatures for anything else (checksum manifests), without
 * Java or signtool. Files are hashed, the PKCS #7 SignedData assembled, timestamped (RFC 3161) and embedded in
 * the PE certificate table here; the key only signs the SHA-256 of each signature's signed attributes.
 *
 * Nothing is written until the result checks out: the certificate (valid now, for code signing), the key's signature
 * against it, the timestamp token's signature and chain to a root in Bun's store, and for PE files the
 * Authenticode digest of the image as written. Each output replaces its file atomically.
 *
 * Library:
 * ```ts
 * const signDigest = kmsDigestSigner(keyVersion, gcloudAccessToken);
 * const signer = new CodeSigner({ certificates: await readCertificates("chain.pem"), signDigest });
 * await signer.signFiles(["dist/app.exe"], { outputDir: "signed" });
 * await signer.signDetached(["SHA256SUMS.txt"]); // writes SHA256SUMS.txt.p7s
 * ```
 *
 * CLI, signing as Stencil Labs, Inc. (`STENCIL`: `codesign-chain.pem` beside this file and its KMS key). Under
 * GitHub Actions it asks Stencil's `codesign` service, which signs only when a maintainer GPG-signed the commit the
 * job runs at (the job needs that commit checked out and `permissions: id-token: write`); elsewhere it uses KMS as
 * gcloud's active account:
 * ```sh
 * bun scripts/codesign.ts sign [--program-name NAME] [--output-dir DIR] FILE...
 * bun scripts/codesign.ts sign-detached [--output-dir DIR] FILE...
 * ```
 */
import { createHash, randomBytes, verify, X509Certificate } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { rootCertificates } from "node:tls";
import { parseArgs } from "node:util";

/** SSL.com's public RFC 3161 timestamp authority. */
export const DEFAULT_TSA_URL = "http://ts.ssl.com";

/** Signs a SHA-256 digest with a private key: RSA PKCS #1 v1.5 or ECDSA. */
export type DigestSigner = (digest: Buffer) => Promise<Buffer>;

export interface CodeSignerOptions {
	/** DER certificates of the signing key, signer first, as every signature embeds them. */
	certificates: Buffer[];
	/** Signs with that key. */
	signDigest: DigestSigner;
	/** Defaults to `DEFAULT_TSA_URL`. */
	tsaUrl?: string;
}

export interface SignOptions {
	/** Writes the outputs here (created if missing) instead of beside the inputs. */
	outputDir?: string;
}

export interface AuthenticodeOptions extends SignOptions {
	/** Program name Windows shows in the signature details. */
	programName?: string;
}

/** An HTTP API (GitHub's OIDC token service, Google STS, IAM Credentials, `codesign`, Cloud KMS) answered HTTP `status`. */
export class ApiError extends Error {
	override name = "ApiError";
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

/** Signs files as the holder of a certificate. */
export class CodeSigner {
	readonly #certificate: X509Certificate;
	readonly #signer: Signer;
	readonly #signDigest: DigestSigner;

	/** @throws when the signing certificate is not valid now or not for code signing. */
	constructor({ certificates, signDigest, tsaUrl = DEFAULT_TSA_URL }: CodeSignerOptions) {
		if (!certificates.length) throw new Error("no signing certificate");
		this.#certificate = checkSigningCertificate(certificates[0]);
		this.#signer = { certificates, signAlgo: signatureAlgorithm(this.#certificate), tsaUrl };
		this.#signDigest = signDigest;
	}

	/**
	 * Authenticode-signs PE files, replacing any existing signature, and returns the written paths: the inputs
	 * themselves unless `outputDir` is set.
	 */
	signFiles(files: readonly string[], options: AuthenticodeOptions = {}): Promise<string[]> {
		return this.#sign(files, options, "", (file, bytes) =>
			prepareAuthenticode(new PeImage(file, bytes), options.programName),
		);
	}

	/**
	 * Signs arbitrary files, each as a detached, timestamped CMS SignedData (DER) written to `<file>.p7s`, and
	 * returns those paths. Verify with `openssl cms -verify -binary -inform DER -in FILE.p7s -content FILE -purpose any`.
	 */
	signDetached(files: readonly string[], options: SignOptions = {}): Promise<string[]> {
		return this.#sign(files, options, ".p7s", (_file, bytes) => prepareDetached(bytes));
	}

	/** The key's bare signature over SHA-256 of `message` (no CMS, no timestamp), checked against the certificate's key. */
	async signMessage(message: Buffer): Promise<Buffer> {
		const signature = await this.#signDigest(sha256(message));
		if (!verify("sha256", message, this.#certificate.publicKey, signature)) {
			throw new Error("the signature does not verify with the certificate's key");
		}
		return signature;
	}

	/** Signs every file's signed attributes, builds and checks every output in memory, then replaces each target atomically. */
	async #sign(
		files: readonly string[],
		{ outputDir }: SignOptions,
		suffix: string,
		prepare: (file: string, bytes: Buffer) => Pending,
	): Promise<string[]> {
		const inputs = await Promise.all(
			files.map(async file => {
				const [bytes, { mode }] = await Promise.all([fs.readFile(file), fs.stat(file)]);
				return { file, bytes, mode };
			}),
		);
		const outputs = await Promise.all(
			inputs.map(async ({ file, bytes }) => {
				const { signedAttributes, finish } = prepare(file, bytes);
				const signature = await this.#signDigest(sha256(signedAttributes));
				if (!verify("sha256", signedAttributes, this.#certificate.publicKey, signature)) {
					throw new Error(`the signature for ${file} does not verify with the certificate's key`);
				}
				return finish(signature, this.#signer);
			}),
		);

		if (outputDir) await fs.mkdir(outputDir, { recursive: true });
		return Promise.all(
			inputs.map(async ({ file, mode }, i) => {
				const target = `${outputDir ? path.join(outputDir, path.basename(file)) : file}${suffix}`;
				// Written beside and renamed over, so an interrupted run never leaves a torn file.
				const temp = `${target}.${process.pid}.tmp`;
				await fs.writeFile(temp, outputs[i], { mode });
				await fs.rename(temp, target);
				return target;
			}),
		);
	}
}

/**
 * Signs with the Cloud KMS key version `keyVersion` (`projects/…/cryptoKeyVersions/N`), as the account of
 * `accessToken`, which is requested once, at the first signature.
 */
export function kmsDigestSigner(keyVersion: string, accessToken: () => Promise<string>): DigestSigner {
	const url = `https://cloudkms.googleapis.com/v1/${keyVersion}:asymmetricSign`;
	let requested: Promise<string> | undefined;
	return async digest => {
		requested ??= accessToken();
		const token = await requested;
		const body = { digest: { sha256: digest.toString("base64") } };
		const reply = await retryTransient(() => request(url, { body, token }));
		return Buffer.from(need(reply, ["signature"], isString), "base64");
	};
}

/** Where a GitHub Actions job has digests signed, and the Google identity that may ask. */
export interface CodesignService {
	/** Origin of the `codesign` service, also the audience of both tokens it is sent. */
	url: string;
	/** `projects/N/locations/global/workloadIdentityPools/POOL/providers/ID`. */
	workloadIdentityProvider: string;
	/** Service account allowed to call the service. */
	serviceAccount: string;
}

/**
 * Signs through the `codesign` service for the running GitHub Actions job. The service holds the key and signs only
 * for a release workflow at a commit a maintainer GPG-signed, so it is sent the job's OIDC token and that commit.
 */
export function codesignDigestSigner(service: CodesignService): DigestSigner {
	let requested: Promise<{ token: string; run: { token: string; commit: string } }> | undefined;
	return async digest => {
		requested ??= (async () => {
			const [token, run, commit] = await Promise.all([
				serviceAccountIdToken(service),
				githubOidcToken(service.url),
				headCommitObject(),
			]);
			return { token, run: { token: run, commit: commit.toString("base64") } };
		})();
		const { token, run } = await requested;
		const body = { ...run, digest: digest.toString("base64") };
		const reply = await retryTransient(() => request(`${service.url}/sign`, { body, token }));
		return Buffer.from(need(reply, ["signature"], isString), "base64");
	};
}

/** The raw object of the commit this job runs at, its GPG signature included. */
async function headCommitObject(): Promise<Buffer> {
	const result = await Bun.$`git cat-file commit ${process.env.GITHUB_SHA ?? ""}`
		.cwd(import.meta.dir)
		.quiet()
		.nothrow();
	if (result.exitCode !== 0) throw new Error(`git cat-file commit failed: ${result.stderr.toString().trim()}`);
	return result.stdout;
}

/** DER certificates of a PEM file, in file order. @throws when it holds none. */
export async function readCertificates(file: string): Promise<Buffer[]> {
	const pem = await fs.readFile(file, "utf8");
	const blocks = pem.matchAll(/-----BEGIN CERTIFICATE-----([^-]+)-----END CERTIFICATE-----/g);
	const certificates = [...blocks].map(([, body]) => Buffer.from(body, "base64"));
	if (!certificates.length) throw new Error(`${file} holds no PEM certificate`);
	return certificates;
}

const CLOUD_PLATFORM = "https://www.googleapis.com/auth/cloud-platform";

/**
 * The running GitHub Actions job's OIDC token for `audience`.
 * @throws when the job lacks `permissions: id-token: write`.
 */
async function githubOidcToken(audience: string): Promise<string> {
	const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: requestToken } = process.env;
	if (!url || !requestToken) throw new Error("no GitHub OIDC token: the job needs `permissions: id-token: write`");
	const reply = await retryTransient(() =>
		request(`${url}&audience=${encodeURIComponent(audience)}`, { token: secret(requestToken) }),
	);
	return secret(need(reply, ["value"], isString));
}

/**
 * The Google ID token `service` admits: the job's OIDC token, exchanged at Google STS through the workload identity
 * provider, then for one of the service account.
 * @throws when Google refuses either exchange, as the provider does for any run outside its attribute condition.
 */
async function serviceAccountIdToken(service: CodesignService): Promise<string> {
	const audience = `//iam.googleapis.com/${service.workloadIdentityProvider}`;
	const subjectToken = await githubOidcToken(audience);
	const sts = await retryTransient(() =>
		request("https://sts.googleapis.com/v1/token", {
			body: {
				grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
				audience,
				scope: CLOUD_PLATFORM,
				requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
				subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
				subjectToken,
			},
		}),
	);
	const federated = secret(need(sts, ["access_token"], isString));
	const account = await retryTransient(() =>
		request(
			`https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${service.serviceAccount}:generateIdToken`,
			{ body: { audience: service.url, includeEmail: true }, token: federated },
		),
	);
	return secret(need(account, ["token"], isString));
}

/** Access token of gcloud's active account. @throws when gcloud is missing or needs `gcloud auth login`. */
export async function gcloudAccessToken(): Promise<string> {
	const result = await Bun.$`gcloud auth print-access-token`.quiet().nothrow();
	if (result.exitCode !== 0) {
		throw new Error(`gcloud auth print-access-token failed: ${result.stderr.toString().trim()}`);
	}
	return secret(result.stdout.toString().trim());
}

// ── HTTP ────────────────────────────────────────────────────────────────────────────────────────────────────

interface Reply {
	url: string;
	status: number;
	ok: boolean;
	text: string;
	/** Parsed body; `undefined` when it is not JSON (gateway errors, 204s). */
	json: unknown;
}

/** POSTs `body` as JSON, or GETs without one; `token` is sent as the bearer. */
async function request(url: string, { body, token }: { body?: object; token?: string }): Promise<Reply> {
	const response = await fetch(url, {
		method: body ? "POST" : "GET",
		headers: {
			...(body && { "content-type": "application/json" }),
			...(token && { authorization: `Bearer ${token}` }),
		},
		body: body && JSON.stringify(body),
		// Overrides BUN_CONFIG_VERBOSE_FETCH, whose curl mode would print the bearer token and the body.
		verbose: false,
	});
	const text = await response.text();
	return { url, status: response.status, ok: response.ok, text, json: parseJson(text) };
}

/**
 * Runs `attempt` up to four times (waiting 1 s, 3 s, 9 s) while it fails before any HTTP answer (reset, refused,
 * DNS, timeout) or answers 429 or 5xx; any other reply or error returns at once.
 */
async function retryTransient<T extends { status: number }>(attempt: () => Promise<T>): Promise<T> {
	for (let delay = 1_000; ; delay *= 3) {
		try {
			const reply = await attempt();
			if (delay > 9_000 || (reply.status !== 429 && reply.status < 500)) return reply;
		} catch (error) {
			if (delay > 9_000 || !(error instanceof TypeError || (error instanceof Error && "code" in error))) throw error;
		}
		await Bun.sleep(delay);
	}
}

function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** The reply's error message (OAuth `error_description`, Google `error.message`, GitHub `message`), else its start. */
function describe(reply: Reply): string {
	const message = [["error_description"], ["error", "message"], ["message"]]
		.map(keys => field(reply.json, keys))
		.find(isString);
	return redact(`${new URL(reply.url).host} answered HTTP ${reply.status}: ${message ?? excerpt(reply)}`);
}

/** The reply body, cut to an error message's length. */
function excerpt(reply: Reply): string {
	return reply.text ? reply.text.slice(0, 500) : "(empty body)";
}

/**
 * Credentials and tokens this process handled: error text from server replies is redacted against them, and
 * under GitHub Actions each is masked in the job log, since only the `secrets.*` inputs are masked by default.
 */
const SECRETS = new Set<string>();

/** Registers `value` as a secret and returns it. */
function secret(value: string): string {
	if (!value || SECRETS.has(value)) return value;
	SECRETS.add(value);
	if (process.env.GITHUB_ACTIONS === "true" && !/[\r\n]/.test(value)) process.stdout.write(`::add-mask::${value}\n`);
	return value;
}

/** `text` with every registered secret, raw or JSON-escaped (as a server would echo it), replaced by `***`. */
function redact(text: string): string {
	for (const value of SECRETS)
		text = text.replaceAll(value, "***").replaceAll(JSON.stringify(value).slice(1, -1), "***");
	return text;
}

function field(json: unknown, keys: readonly string[]): unknown {
	let value = json;
	for (const key of keys) value = typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
	return value;
}

/**
 * The value at `keys` of a successful reply, checked by `guard`.
 * @throws {ApiError} when the reply is an error or lacks the value.
 */
function need<T>(reply: Reply, keys: readonly string[], guard: (value: unknown) => value is T): T {
	if (!reply.ok) throw new ApiError(describe(reply), reply.status);
	const value = field(reply.json, keys);
	if (!guard(value)) {
		const host = new URL(reply.url).host;
		throw new ApiError(redact(`${host} reply lacks ${keys.join(".")}: ${excerpt(reply)}`), reply.status);
	}
	return value;
}

const isString = (value: unknown): value is string => typeof value === "string";

// ── DER ─────────────────────────────────────────────────────────────────────────────────────────────────────

function tlv(tag: number, ...content: Uint8Array[]): Buffer {
	const length = content.reduce((sum, part) => sum + part.length, 0);
	const header = [tag];
	if (length < 0x80) header.push(length);
	else {
		const octets: number[] = [];
		for (let rest = length; rest > 0; rest = Math.floor(rest / 256)) octets.unshift(rest & 0xff);
		header.push(0x80 | octets.length, ...octets);
	}
	return Buffer.concat([Uint8Array.from(header), ...content]);
}

/** DER constructors for the handful of types Authenticode and RFC 3161 need. */
const der = {
	seq: (...items: Uint8Array[]) => tlv(0x30, ...items),
	/** SET OF, members in DER order (X.690 §11.6). */
	set: (...items: Uint8Array[]) => tlv(0x31, ...items.toSorted(Buffer.compare)),
	/** `[n]` IMPLICIT SET OF, members in DER order. */
	implicitSet: (n: number, ...items: Uint8Array[]) => tlv(0xa0 | n, ...items.toSorted(Buffer.compare)),
	explicit: (n: number, ...items: Uint8Array[]) => tlv(0xa0 | n, ...items),
	octets: (bytes: Uint8Array) => tlv(0x04, bytes),
	null: tlv(0x05),
	/** Non-negative INTEGER. */
	int(value: bigint) {
		let hex = value.toString(16);
		if (hex.length % 2) hex = `0${hex}`;
		if (Number.parseInt(hex.slice(0, 2), 16) >= 0x80) hex = `00${hex}`;
		return tlv(0x02, Buffer.from(hex, "hex"));
	},
	oid(dotted: string) {
		const [first, second, ...rest] = dotted.split(".").map(Number);
		const octets: number[] = [];
		for (const arc of [first * 40 + second, ...rest]) {
			const septets = [arc & 0x7f];
			for (let high = arc >>> 7; high > 0; high >>>= 7) septets.unshift((high & 0x7f) | 0x80);
			octets.push(...septets);
		}
		return tlv(0x06, Uint8Array.from(octets));
	},
};

const sha256 = (data: Uint8Array) => createHash("sha256").update(data).digest();
const attribute = (type: string, ...values: Uint8Array[]) => der.seq(der.oid(type), der.set(...values));
const algorithm = (oid: string) => der.seq(der.oid(oid), der.null);

/** IssuerAndSerialNumber of a DER certificate (RFC 5652 §10.2.4). */
function issuerAndSerial(certificate: Buffer): Buffer {
	const tbs = Asn1.parse(certificate).children[0].children;
	const serial = tbs[0].tag === 0xa0 ? 1 : 0; // skip the explicit [0] version
	return der.seq(tbs[serial + 2].raw, tbs[serial].raw);
}

// ── Authenticode ────────────────────────────────────────────────────────────────────────────────────────────

const OID = {
	sha256: "2.16.840.1.101.3.4.2.1",
	signedData: "1.2.840.113549.1.7.2",
	contentType: "1.2.840.113549.1.9.3",
	messageDigest: "1.2.840.113549.1.9.4",
	data: "1.2.840.113549.1.7.1",
	signingTime: "1.2.840.113549.1.9.5",
	signatureTimeStampToken: "1.2.840.113549.1.9.16.2.14",
	spcIndirectData: "1.3.6.1.4.1.311.2.1.4",
	spcStatementType: "1.3.6.1.4.1.311.2.1.11",
	spcSpOpusInfo: "1.3.6.1.4.1.311.2.1.12",
	spcPeImageData: "1.3.6.1.4.1.311.2.1.15",
	individualCodeSigning: "1.3.6.1.4.1.311.2.1.21",
	codeSigning: "1.3.6.1.5.5.7.3.3",
	timeStamping: "1.3.6.1.5.5.7.3.8",
	spcRfc3161Timestamp: "1.3.6.1.4.1.311.3.3.1",
} as const;

/** SpcPeImageData as jsign writes it: no flags, file = SpcLink.file of an empty unicode SpcString. */
const SPC_PE_IMAGE_DATA = der.seq(tlv(0x03, Uint8Array.of(0)), der.explicit(0, der.explicit(2, tlv(0x80))));

/** What every signature embeds about its signer. */
interface Signer {
	/** DER certificates, signer first. */
	certificates: Buffer[];
	/** OID of the signature algorithm, e.g. `1.2.840.113549.1.1.11` (sha256WithRSAEncryption). */
	signAlgo: string;
	tsaUrl: string;
}

/** Node digest names of the hashes a timestamp authority may sign with, by DER OID encoding. */
const DIGEST_NAMES = new Map([
	[der.oid(OID.sha256).toString("hex"), "sha256"],
	[der.oid("2.16.840.1.101.3.4.2.2").toString("hex"), "sha384"],
	[der.oid("2.16.840.1.101.3.4.2.3").toString("hex"), "sha512"],
]);

/** One file awaiting its signature: the DER signed attributes to sign, then the output built from the signature. */
interface Pending {
	signedAttributes: Buffer;
	finish(signature: Buffer, signer: Signer): Promise<Buffer>;
}

function prepareAuthenticode(image: PeImage, programName: string | undefined): Pending {
	const digest = image.digest();
	// SpcIndirectDataContent members; Authenticode digests their encodings without the SEQUENCE header.
	const indirectData = [
		der.seq(der.oid(OID.spcPeImageData), SPC_PE_IMAGE_DATA),
		der.seq(algorithm(OID.sha256), der.octets(digest)),
	];
	// SpcSpOpusInfo.programName: [0] EXPLICIT SpcString, unicode = [0] IMPLICIT BMPString (UTF-16BE).
	const opusInfo =
		programName === undefined ? [] : [der.explicit(0, tlv(0x80, Buffer.from(programName, "utf16le").swap16()))];
	const attributes = [
		attribute(OID.contentType, der.oid(OID.spcIndirectData)),
		attribute(OID.spcStatementType, der.seq(der.oid(OID.individualCodeSigning))),
		attribute(OID.messageDigest, der.octets(sha256(Buffer.concat(indirectData)))),
		attribute(OID.spcSpOpusInfo, der.seq(...opusInfo)),
	];
	return {
		signedAttributes: der.set(...attributes),
		async finish(signature, signer) {
			const content = der.seq(der.oid(OID.spcIndirectData), der.explicit(0, der.seq(...indirectData)));
			const timestampType = OID.spcRfc3161Timestamp;
			const signed = image.withSignature(
				await signedData({ content, attributes, timestampType, signature, signer }),
			);
			if (!new PeImage(image.file, signed).digest().equals(digest)) {
				throw new Error(`${image.file}: the signed image no longer matches the digest that was signed`);
			}
			return signed;
		},
	};
}

/** Detached CMS signature over `content`: its digest rides in the signed attributes, the content does not. */
function prepareDetached(content: Buffer): Pending {
	const signingTime = `${new Date().toISOString().replace(/\D/g, "").slice(2, 14)}Z`; // UTCTime YYMMDDHHMMSSZ
	const attributes = [
		attribute(OID.contentType, der.oid(OID.data)),
		attribute(OID.signingTime, tlv(0x17, Buffer.from(signingTime))),
		attribute(OID.messageDigest, der.octets(sha256(content))),
	];
	return {
		signedAttributes: der.set(...attributes),
		finish: (signature, signer) =>
			signedData({
				content: der.seq(der.oid(OID.data)),
				attributes,
				timestampType: OID.signatureTimeStampToken,
				signature,
				signer,
			}),
	};
}

/**
 * DER ContentInfo(SignedData) with one signer (RFC 5652): `content` is the EncapsulatedContentInfo, the
 * RFC 3161 token over `signature` goes in the unsigned attribute `timestampType`.
 */
async function signedData(parts: {
	content: Buffer;
	attributes: Buffer[];
	timestampType: string;
	signature: Buffer;
	signer: Signer;
}): Promise<Buffer> {
	const { content, attributes, timestampType, signature, signer } = parts;
	const signerInfo = der.seq(
		der.int(1n),
		issuerAndSerial(signer.certificates[0]),
		algorithm(OID.sha256),
		der.implicitSet(0, ...attributes),
		// RSA AlgorithmIdentifiers carry NULL parameters (RFC 4055), ECDSA ones none (RFC 5758).
		signer.signAlgo.startsWith("1.2.840.113549.1.1.")
			? algorithm(signer.signAlgo)
			: der.seq(der.oid(signer.signAlgo)),
		der.octets(signature),
		der.implicitSet(1, attribute(timestampType, await timestamp(signer.tsaUrl, signature))),
	);
	const body = der.seq(
		der.int(1n),
		der.set(algorithm(OID.sha256)),
		content,
		der.implicitSet(0, ...signer.certificates),
		der.set(signerInfo),
	);
	return der.seq(der.oid(OID.signedData), der.explicit(0, body));
}

/** Authenticode view of a PE image, padded to 8 bytes as CodeSignTool does before hashing. */
class PeImage {
	readonly file: string;
	readonly #bytes: Buffer;
	/** Offset of OptionalHeader.CheckSum. */
	readonly #checksum: number;
	/** Offset of the certificate table's data directory entry. */
	readonly #directory: number;

	constructor(file: string, bytes: Buffer) {
		if (bytes.length < 0x40 || bytes.readUInt16LE(0) !== 0x5a4d) throw new Error(`${file}: not a PE image`);
		const header = bytes.readUInt32LE(0x3c);
		if (header + 26 > bytes.length || bytes.readUInt32LE(header) !== 0x4550) {
			throw new Error(`${file}: no PE signature at 0x${header.toString(16)}`);
		}
		const pe32 = bytes.readUInt16LE(header + 24) === 0x10b; // else PE32+
		if (bytes.readUInt32LE(header + (pe32 ? 116 : 132)) <= 4) {
			throw new Error(`${file}: the PE optional header has no certificate table directory`);
		}
		this.file = file;
		this.#checksum = header + 88;
		this.#directory = header + (pe32 ? 120 : 136) + 4 * 8;
		const padding = (8 - (bytes.length % 8)) % 8;
		this.#bytes = padding ? Buffer.concat([bytes, Buffer.alloc(padding)]) : bytes;
	}

	/** SHA-256 over the image minus CheckSum, the certificate table directory entry and the table itself. */
	digest(): Buffer {
		const bytes = this.#bytes;
		const hash = createHash("sha256")
			.update(bytes.subarray(0, this.#checksum))
			.update(bytes.subarray(this.#checksum + 4, this.#directory));
		const table = this.#table();
		if (!table) return hash.update(bytes.subarray(this.#directory + 8)).digest();
		if (table.offset + table.size > bytes.length)
			throw new Error("the PE certificate table runs past the end of the file");
		hash.update(bytes.subarray(this.#directory + 8, table.offset));
		return hash.update(bytes.subarray(table.offset + table.size)).digest();
	}

	/** The image with `pkcs7` as its only signature (WIN_CERTIFICATE rev 2.0, PKCS_SIGNED_DATA) and a fresh CheckSum. */
	withSignature(pkcs7: Buffer): Buffer {
		const bytes = this.#bytes;
		const entryLength = 8 + pkcs7.length + ((8 - (pkcs7.length % 8)) % 8);
		const table = this.#table();
		if (table && table.size !== entryLength && table.offset + table.size !== bytes.length) {
			throw new Error(
				"the existing certificate table is not at the end of the file; replacing it would corrupt the image",
			);
		}
		const offset = table?.offset ?? bytes.length;
		const out = Buffer.allocUnsafe(table?.size === entryLength ? bytes.length : offset + entryLength);
		bytes.copy(out, 0, 0, Math.min(bytes.length, out.length));
		out.writeUInt32LE(entryLength, offset);
		out.writeUInt16LE(0x0200, offset + 4);
		out.writeUInt16LE(0x0002, offset + 6);
		pkcs7.copy(out, offset + 8);
		out.fill(0, offset + 8 + pkcs7.length, offset + entryLength);
		out.writeUInt32LE(offset, this.#directory);
		out.writeUInt32LE(entryLength, this.#directory + 4);
		out.writeUInt32LE(peChecksum(out, this.#checksum), this.#checksum);
		return out;
	}

	#table(): { offset: number; size: number } | undefined {
		const offset = this.#bytes.readUInt32LE(this.#directory);
		const size = this.#bytes.readUInt32LE(this.#directory + 4);
		return offset && size ? { offset, size } : undefined;
	}
}

/** PE image checksum (ImageHlp CheckSumMappedFile): folded 16-bit word sum without CheckSum, plus the length. */
function peChecksum(image: Buffer, checksumOffset: number): number {
	let sum = 0;
	for (let i = 0; i < image.length; i += 2) {
		if (i === checksumOffset || i === checksumOffset + 2) continue;
		sum += image[i] | (image[i + 1] << 8);
		sum = (sum & 0xffff) + (sum >>> 16);
	}
	return sum + image.length;
}

/**
 * RFC 3161 timestamp token over `signature`, checked against the request's imprint and nonce.
 * @throws when the TSA is unreachable, refuses, or answers a different request.
 */
async function timestamp(tsaUrl: string, signature: Buffer): Promise<Buffer> {
	const imprint = sha256(signature);
	const nonce = der.int(BigInt(`0x${randomBytes(8).toString("hex")}`));
	const certReq = tlv(0x01, Uint8Array.of(0xff));
	const query = der.seq(der.int(1n), der.seq(algorithm(OID.sha256), der.octets(imprint)), nonce, certReq);
	const response = await retryTransient(() =>
		fetch(tsaUrl, {
			method: "POST",
			headers: { "content-type": "application/timestamp-query" },
			body: query,
			verbose: false,
		}),
	);
	if (!response.ok) throw new Error(`timestamp authority ${tsaUrl} answered HTTP ${response.status}`);
	// TimeStampResp { status PKIStatusInfo { PKIStatus, … }, timeStampToken ContentInfo }
	const [status, token] = Asn1.parse(Buffer.from(await response.arrayBuffer())).children;
	const pkiStatus = status.children[0].content; // 0 granted, 1 grantedWithMods
	if (!token || pkiStatus.length !== 1 || pkiStatus[0] > 1) {
		throw new Error(`timestamp authority ${tsaUrl} refused the request (PKIStatus ${pkiStatus.toString("hex")})`);
	}
	// ContentInfo { signedData, [0] SignedData { version, digestAlgorithms, { id-ct-TSTInfo, [0] OCTET STRING } } }
	const eContent = token.children[1].children[0].children[2].children[1].children[0];
	const encoded =
		eContent.tag === 0x24 ? Buffer.concat(eContent.children.map(part => part.content)) : eContent.content;
	// TSTInfo { version, policy, messageImprint, serialNumber, genTime, accuracy?, ordering?, nonce?, … }
	const info = Asn1.parse(encoded).children;
	if (!info[2].children[1].content.equals(imprint) || !info.slice(5).some(item => item.raw.equals(nonce))) {
		throw new Error(`timestamp authority ${tsaUrl} answered a different request`);
	}
	if (!isTrustedTimestamp(token, encoded)) {
		throw new Error(`timestamp authority ${tsaUrl} answered with a token no trusted timestamping certificate signed`);
	}
	return token.raw;
}

/**
 * Whether the token's SignedData is signed over `tstInfo` by a timestamping certificate that chains to a root
 * in Bun's store (RFC 3161 §2.4.2; RSA PKCS #1 v1.5 or ECDSA signers).
 */
function isTrustedTimestamp(token: Asn1, tstInfo: Buffer): boolean {
	// SignedData { version, digestAlgorithms, encapContentInfo, [0] certificates, [1] crls?, signerInfos }
	const signedData = token.children[1].children[0].children;
	const certificates = signedData.filter(item => item.tag === 0xa0).flatMap(item => item.children);
	// SignerInfo { version, sid, digestAlgorithm, [0] signedAttrs, signatureAlgorithm, signature, … }
	const [, sid, digestAlgorithm, signedAttrs, , signature] = signedData[signedData.length - 1].children[0].children;
	const digest = DIGEST_NAMES.get(digestAlgorithm.children[0].raw.toString("hex"));
	const signerCertificate = certificates.find(cert => issuerAndSerial(cert.raw).equals(sid.raw));
	const messageDigest = signedAttrs.children.find(item => item.children[0].raw.equals(der.oid(OID.messageDigest)));
	if (!digest || !signerCertificate || signedAttrs.tag !== 0xa0 || !messageDigest) return false;
	if (!messageDigest.children[1].children[0].content.equals(createHash(digest).update(tstInfo).digest())) return false;
	const tsa = new X509Certificate(signerCertificate.raw);
	// The signature covers the attributes' DER as a SET, not as the [0] they are stored under.
	const attributes = Buffer.concat([Uint8Array.of(0x31), signedAttrs.raw.subarray(1)]);
	return (
		tsa.keyUsage?.includes(OID.timeStamping) === true &&
		verify(digest, attributes, tsa.publicKey, signature.content) &&
		chainsToRoot(
			tsa,
			certificates.map(cert => new X509Certificate(cert.raw)),
		)
	);
}

/** Whether `certificate` chains through CA `intermediates` to a root in Bun's store, every link valid now. */
function chainsToRoot(certificate: X509Certificate, intermediates: readonly X509Certificate[]): boolean {
	const now = new Date();
	const valid = (cert: X509Certificate) => cert.validFromDate <= now && now <= cert.validToDate;
	const signedBy = (child: X509Certificate, parent: X509Certificate) =>
		valid(parent) && child.checkIssued(parent) && child.verify(parent.publicKey);
	const roots = rootCertificates.map(pem => new X509Certificate(pem));
	let current = certificate;
	for (let depth = 0; valid(current) && depth < 8; depth++) {
		if (roots.some(root => signedBy(current, root))) return true;
		const issuer = intermediates.find(cert => cert.ca && cert !== current && signedBy(current, cert));
		if (!issuer) return false;
		current = issuer;
	}
	return false;
}

/**
 * The signing certificate, checked before any signature is requested: valid now and for code signing.
 * @throws when either check fails.
 */
function checkSigningCertificate(certificate: Buffer): X509Certificate {
	const x509 = new X509Certificate(certificate);
	const now = new Date();
	if (now < x509.validFromDate || now > x509.validToDate) {
		throw new Error(`the signing certificate is valid only from ${x509.validFrom} to ${x509.validTo}`);
	}
	if (!x509.keyUsage?.includes(OID.codeSigning)) throw new Error("the signing certificate is not for code signing");
	return x509;
}

/** OID of the signature `certificate`'s key makes over SHA-256 as KMS signs: PKCS #1 v1.5 for RSA, else ECDSA. */
function signatureAlgorithm(certificate: X509Certificate): string {
	const type = certificate.publicKey.asymmetricKeyType;
	if (type === "rsa") return "1.2.840.113549.1.1.11";
	if (type === "ec") return "1.2.840.10045.4.3.2";
	throw new Error(`the signing certificate has a ${type} key; only RSA and EC keys are supported`);
}

/** Parsed BER element sharing its source buffer: enough of X.690 to read certificates and timestamp replies. */
class Asn1 {
	private constructor(
		readonly tag: number,
		/** The whole encoding, header included. */
		readonly raw: Buffer,
		readonly content: Buffer,
	) {}

	static parse(bytes: Buffer, start = 0): Asn1 {
		if (start + 2 > bytes.length || (bytes[start] & 0x1f) === 0x1f) throw new Error("malformed ASN.1");
		const tag = bytes[start];
		let length = bytes[start + 1];
		let offset = start + 2;
		if (length === 0x80) {
			// Indefinite length: the contents run to the end-of-contents octets.
			let end = offset;
			while (bytes[end] !== 0 || bytes[end + 1] !== 0) end += Asn1.parse(bytes, end).raw.length;
			return new Asn1(tag, bytes.subarray(start, end + 2), bytes.subarray(offset, end));
		}
		if (length > 0x80) {
			const count = length & 0x7f;
			length = bytes.readUIntBE(offset, count);
			offset += count;
		}
		if (offset + length > bytes.length) throw new Error("truncated ASN.1");
		return new Asn1(tag, bytes.subarray(start, offset + length), bytes.subarray(offset, offset + length));
	}

	get children(): Asn1[] {
		const children: Asn1[] = [];
		for (let at = 0; at < this.content.length;) {
			const child = Asn1.parse(this.content, at);
			children.push(child);
			at += child.raw.length;
		}
		return children;
	}
}

// ── CLI ─────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Stencil Labs, Inc.'s code signing certificate chain and its key (Cloud KMS, HSM, RSA 3072), plus the `codesign`
 * service GitHub Actions signs through (stencil-hq/platform, `apps/codesign`), which pins the maintainers' GPG keys.
 * The provider's attribute condition admits can1357/oh-my-pi's `ci.yml` on main or `v*` tags run by can1357 or H4vC,
 * and the release-tag workflows of stencil-hq/tern, abkit, and ovnfs run by can1357; any other run gets STS's
 * "rejected by the attribute condition", and a run at a commit no maintainer signed gets the service's HTTP 403.
 * Replace the chain at renewal; a new key also needs a new `keyVersion`, here and in the service.
 */
const STENCIL = {
	chain: path.join(import.meta.dir, "codesign-chain.pem"),
	keyVersion:
		"projects/stencil-base/locations/us/keyRings/codesign/cryptoKeys/stencil-labs-authenticode/cryptoKeyVersions/1",
	service: {
		url: "https://codesign-841329421224.us-central1.run.app",
		workloadIdentityProvider:
			"projects/841329421224/locations/global/workloadIdentityPools/github/providers/github-actions",
		serviceAccount: "codesign-ci@stencil-base.iam.gserviceaccount.com",
	},
};

const USAGE = `usage: codesign.ts sign [--program-name NAME] [--output-dir DIR] FILE...
       codesign.ts sign-detached [--output-dir DIR] FILE...
Signs as Stencil Labs, Inc.: under GitHub Actions through the codesign service, for commits a maintainer GPG-signed
(the job needs \`permissions: id-token: write\`), elsewhere with Cloud KMS as gcloud's active account.`;

/** A {@link CodeSigner} for Stencil Labs, Inc.: the `codesign` service under GitHub Actions, else gcloud's account. */
export async function stencilSigner(): Promise<CodeSigner> {
	return new CodeSigner({
		certificates: await readCertificates(STENCIL.chain),
		signDigest:
			process.env.GITHUB_ACTIONS === "true"
				? codesignDigestSigner(STENCIL.service)
				: kmsDigestSigner(STENCIL.keyVersion, gcloudAccessToken),
	});
}

async function main(argv: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			"program-name": { type: "string" },
			"output-dir": { type: "string" },
		},
	});
	const [command, ...files] = positionals;
	if (!((command === "sign" || command === "sign-detached") && files.length)) throw new Error(USAGE);
	const signer = await stencilSigner();
	const options = { outputDir: values["output-dir"], programName: values["program-name"] };
	const signed =
		command === "sign" ? await signer.signFiles(files, options) : await signer.signDetached(files, options);
	for (const file of signed) console.log(`signed ${file}`);
}

if (import.meta.main) {
	main(process.argv.slice(2)).catch((error: unknown) => {
		// Messages only: a printed error object would show its fields and cause chain unredacted.
		console.error(`codesign: ${redact(error instanceof Error ? error.message : String(error))}`);
		process.exit(1);
	});
}
