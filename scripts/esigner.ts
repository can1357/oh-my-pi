#!/usr/bin/env bun
/**
 * SSL.com eSigner SDK: Authenticode-signs Windows PE files (.exe, .dll, .node, Tern's .com launcher, …)
 * and writes detached CMS signatures for anything else (checksum manifests), through eSigner's CSC API
 * without Java. Ports the PE path of CodeSignTool 1.3.3's `sign` command: OAuth login, credential lookup,
 * malware scan, TOTP authorization, remote hash signing, RFC 3161 timestamping and embedding the signature
 * in the PE certificate table.
 *
 * Only digests leave the machine: files are hashed here, eSigner signs the SHA-256 of the CMS signed
 * attributes, and the PKCS #7 SignedData is assembled locally. Nothing is written until the result checks
 * out: eSigner's certificate (pinned by `certificateSha256`, valid now, for code signing), its signature
 * against that certificate, the timestamp token's signature and chain to a root in Bun's store, and for
 * PE files the Authenticode digest of the image as written. Each output replaces its file atomically.
 *
 * Library:
 * ```ts
 * const signer = new ESigner({ username, password, totpSecret, credentialId });
 * await signer.signFiles(["dist/app.exe"], { outputDir: "signed", malwareBlock: true });
 * await signer.signDetached(["SHA256SUMS.txt"]); // writes SHA256SUMS.txt.p7s
 * ```
 *
 * CLI, credentials from `ES_USERNAME`, `ES_PASSWORD`, `ES_TOTP_SECRET` (else prompts for the OTP), the
 * optional `ES_CREDENTIAL_ID`, and the optional certificate pin `ES_CERTIFICATE_SHA256`:
 * ```sh
 * bun scripts/esigner.ts sign [--sandbox] [--malware-block] [--program-name NAME] [--output-dir DIR] FILE...
 * bun scripts/esigner.ts sign-detached [--sandbox] [--malware-block] [--output-dir DIR] FILE...
 * bun scripts/esigner.ts certs [--sandbox]   # PEM chain of the credential, signer first
 * ```
 */
import { createHash, createHmac, randomBytes, verify, X509Certificate } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { rootCertificates } from "node:tls";
import { parseArgs } from "node:util";

/** OAuth client, endpoints and timestamp authority of one eSigner deployment. */
export interface Environment {
	clientId: string;
	oauth2Endpoint: string;
	cscApiEndpoint: string;
	tsaUrl: string;
}

/** eSigner deployments, as configured in CodeSignTool's `conf/code_sign_tool.properties`. */
export const ENVIRONMENTS = {
	production: {
		clientId: "kaXTRACNijSWsFdRKg_KAfD3fqrBlzMbWs6TwWHwAn8",
		oauth2Endpoint: "https://login.ssl.com/oauth2/token",
		cscApiEndpoint: "https://cs.ssl.com",
		tsaUrl: "http://ts.ssl.com",
	},
	/** Public demo account `esigner_demo`; signs with SSL.com's untrusted test CA. */
	sandbox: {
		clientId: "qOUeZCCzSqgA93acB3LYq6lBNjgZdiOxQc-KayC3UMw",
		oauth2Endpoint: "https://oauth-sandbox.ssl.com/oauth2/token",
		cscApiEndpoint: "https://cs-try.ssl.com",
		tsaUrl: "http://ts.ssl.com",
	},
} as const satisfies Record<string, Environment>;

export interface ESignerOptions {
	username: string;
	password: string;
	/** Base64 TOTP secret of the signing credential, as shown by eSigner; else `otp` supplies codes. */
	totpSecret?: string;
	/** Supplies a one-time password; called after eSigner texts one for SMS-based credentials. */
	otp?: () => string | Promise<string>;
	/** Signing credential; discovered when the account has exactly one. */
	credentialId?: string;
	/** Hex SHA-256 of the DER certificate eSigner must sign with; a different one stops before any signature. */
	certificateSha256?: string;
	/** Defaults to `ENVIRONMENTS.production`. */
	environment?: Environment;
}

export interface SignOptions {
	/** Writes the outputs here (created if missing) instead of beside the inputs. */
	outputDir?: string;
	/** Malware-scans every input before signing even when the account's scan setting is off. */
	malwareBlock?: boolean;
}

export interface AuthenticodeOptions extends SignOptions {
	/** Program name Windows shows in the signature details. */
	programName?: string;
}

export interface CredentialInfo {
	/** DER certificates, signer first. */
	certificates: Buffer[];
	/** OID of the signature eSigner produces, e.g. `1.2.840.113549.1.1.11` (sha256WithRSAEncryption). */
	signAlgo: string;
}

/** eSigner refused the login; the message is its `error_description`. */
export class AccessTokenError extends Error {
	override name = "AccessTokenError";
}

/** A CSC API call failed with HTTP `status`. */
export class CscApiError extends Error {
	override name = "CscApiError";
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

/** eSigner's malware scan flagged `file`; nothing was signed. */
export class MalwareDetectedError extends Error {
	override name = "MalwareDetectedError";
	constructor(readonly file: string) {
		super(`eSigner flagged ${file} as malware; it cannot be signed`);
	}
}

/** eSigner account client; one OAuth token per instance. */
export class ESigner {
	readonly #options: ESignerOptions;
	readonly #env: Environment;
	#token?: Promise<string>;

	constructor(options: ESignerOptions) {
		this.#options = options;
		secret(options.password);
		if (options.totpSecret) secret(options.totpSecret);
		this.#env = options.environment ?? ENVIRONMENTS.production;
	}

	/** EVCS then OVCS credential IDs of the account. */
	async credentialIds(): Promise<string[]> {
		const [ev, ov] = await Promise.all([this.#credentialIds("EVCS"), this.#credentialIds("OVCS")]);
		return [...ev, ...ov];
	}

	/** Certificate chain and signature algorithm of `credentialId`, by default the configured or sole credential. */
	async credentialInfo(credentialId?: string): Promise<CredentialInfo> {
		const reply = await this.#csc("/csc/v0/credentials/info", {
			credentialID: credentialId ?? (await this.#credentialId()),
			certificates: "chain",
		});
		return {
			certificates: need(reply, ["cert", "certificates"], isStrings).map(cert => Buffer.from(cert, "base64")),
			signAlgo: need(reply, ["key", "algo", "0"], isString),
		};
	}

	/**
	 * Authenticode-signs PE files under one eSigner authorization, replacing any existing signature, and returns
	 * the written paths: the inputs themselves unless `outputDir` is set.
	 * @throws {MalwareDetectedError} when eSigner's scan flags an input; nothing is signed then.
	 */
	signFiles(files: readonly string[], options: AuthenticodeOptions = {}): Promise<string[]> {
		return this.#sign(files, options, "", (file, bytes) =>
			prepareAuthenticode(new PeImage(file, bytes), options.programName),
		);
	}

	/**
	 * Signs arbitrary files under one eSigner authorization, each as a detached, timestamped CMS SignedData
	 * (DER) written to `<file>.p7s`, and returns those paths. Verify with
	 * `openssl cms -verify -binary -inform DER -in FILE.p7s -content FILE -purpose any`.
	 * @throws {MalwareDetectedError} when eSigner's scan flags an input; nothing is signed then.
	 */
	signDetached(files: readonly string[], options: SignOptions = {}): Promise<string[]> {
		return this.#sign(files, options, ".p7s", (_file, bytes) => prepareDetached(bytes));
	}

	/**
	 * Scans, authorizes and signs every file's signed attributes at once, builds and checks every output in
	 * memory, then replaces each target atomically.
	 */
	async #sign(
		files: readonly string[],
		{ outputDir, malwareBlock }: SignOptions,
		suffix: string,
		prepare: (file: string, bytes: Buffer) => Pending,
	): Promise<string[]> {
		const inputs = await Promise.all(
			files.map(async file => {
				const [bytes, { mode }] = await Promise.all([fs.readFile(file), fs.stat(file)]);
				return { file, bytes, mode };
			}),
		);
		const pending = inputs.map(({ file, bytes }) => prepare(file, bytes));
		const credentialId = await this.#credentialId();
		const signer = { ...(await this.credentialInfo(credentialId)), tsaUrl: this.#env.tsaUrl };
		const certificate = checkSigningCertificate(signer.certificates[0], this.#options.certificateSha256);
		const hashes = pending.map(({ signedAttributes }) => sha256(signedAttributes).toString("base64"));

		if (malwareBlock || (await this.#malwareScanEnabled(credentialId))) {
			for (const [i, { file, bytes }] of inputs.entries()) {
				const scan = await this.#csc("/scan/hash", {
					credential_id: credentialId,
					hash_to_scan: sha256(bytes).toString("base64"),
					hash_to_sign: hashes[i],
				});
				if (need(scan, ["malware_detected"], isBoolean)) throw new MalwareDetectedError(file);
			}
		}
		const authorization = await this.#csc("/csc/v0/credentials/authorize", {
			credentialID: credentialId,
			numSignatures: hashes.length,
			hash: hashes,
			OTP: await this.#oneTimePassword(credentialId),
		});
		// eSigner bills each signature, and a dropped connection may still have signed, so signHash is never
		// resent. An unbilled, retried call right before it absorbs a stale pooled connection (the usual
		// ECONNRESET after the scans' idle time), so signHash goes out on one that just answered.
		await this.#csc("/csc/v0/credentials/info", { credentialID: credentialId });
		const signatures = need(
			await this.#csc("/csc/v0/signatures/signHash", {
				credentialID: credentialId,
				SAD: secret(need(authorization, ["SAD"], isString)),
				hash: hashes,
				signAlgo: signer.signAlgo,
				...(malwareBlock && { clientData: "MALWARE_SCAN" }),
			}),
			["signatures"],
			isStrings,
		);

		const outputs = await Promise.all(
			pending.map(({ signedAttributes, finish }, i) => {
				const signature = Buffer.from(signatures[i], "base64");
				if (!verify("sha256", signedAttributes, certificate.publicKey, signature)) {
					throw new Error(`eSigner's signature for ${inputs[i].file} does not verify with its certificate`);
				}
				return finish(signature, signer);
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

	async #credentialId(): Promise<string> {
		if (this.#options.credentialId) return this.#options.credentialId;
		const ids = await this.credentialIds();
		if (ids.length === 1) return ids[0];
		throw new Error(
			ids.length
				? `the account has several signing credentials (${ids.join(", ")}); pass credentialId`
				: "the account has no signing credential",
		);
	}

	async #credentialIds(type: "EVCS" | "OVCS"): Promise<string[]> {
		const url = `${this.#env.cscApiEndpoint}/csc/v0/credentials/list`;
		const reply = await retryTransient(() => request(url, { clientData: type }, this.#accessToken()));
		// eSigner answers an account without credentials of this type with an error.
		if (!reply.ok && describe(reply).includes("Signing credentials not configured")) return [];
		if (!reply.ok) throw new CscApiError(describe(reply), reply.status);
		return need(reply, ["credentialIDs"], isStrings);
	}

	async #malwareScanEnabled(credentialId: string): Promise<boolean> {
		const reply = await this.#csc("/scan/settings", { credential_id: credentialId });
		return need(reply, ["malware_scan_enabled"], isBoolean);
	}

	async #oneTimePassword(credentialId: string): Promise<string> {
		const { otp, totpSecret } = this.#options;
		const auth = await this.#csc("/csc/v0/credentials/info", { credentialID: credentialId, authInfo: true });
		if (field(auth.json, ["authMode"]) === "explicit" && field(auth.json, ["OTP", "type"]) === "online") {
			// SMS credential: eSigner texts the code and only the caller can relay it.
			await this.#csc("/csc/v0/credentials/sendOTP", { credentialID: credentialId }, { once: true });
			if (!otp) throw new Error(`credential ${credentialId} uses SMS one-time passwords; pass an otp callback`);
			return secret(await otp());
		}
		if (totpSecret) return secret(totp(totpSecret));
		if (otp) return secret(await otp());
		throw new Error("pass totpSecret or an otp callback to authorize signing");
	}

	#accessToken(): Promise<string> {
		this.#token ??= retryTransient(() =>
			request(this.#env.oauth2Endpoint, {
				client_id: this.#env.clientId,
				grant_type: "password",
				username: this.#options.username,
				password: this.#options.password,
			}),
		).then(reply => {
			if (!reply.ok) throw new AccessTokenError(describe(reply));
			return secret(need(reply, ["access_token"], isString));
		});
		return this.#token;
	}

	/** POSTs a CSC call; `once` for calls with side effects (billing, SMS) that must not be resent. */
	async #csc(route: string, body: object, { once = route === "/csc/v0/signatures/signHash" } = {}): Promise<Reply> {
		const send = () => request(`${this.#env.cscApiEndpoint}${route}`, body, this.#accessToken());
		const reply = await (once ? send() : retryTransient(send));
		if (!reply.ok) throw new CscApiError(describe(reply), reply.status);
		return reply;
	}
}

// ── HTTP ────────────────────────────────────────────────────────────────────────────────────────────────────

interface Reply {
	status: number;
	ok: boolean;
	text: string;
	/** Parsed body; `undefined` when it is not JSON (gateway errors, 204s). */
	json: unknown;
}

async function request(url: string, body: object, token?: Promise<string>): Promise<Reply> {
	const bearer = token && (await token);
	const response = await fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json", ...(bearer && { authorization: `Bearer ${bearer}` }) },
		body: JSON.stringify(body),
		// Overrides BUN_CONFIG_VERBOSE_FETCH, whose curl mode would print the bearer token and the body.
		verbose: false,
	});
	const text = await response.text();
	return { status: response.status, ok: response.ok, text, json: parseJson(text) };
}

/**
 * Runs `attempt` up to four times (waiting 1 s, 3 s, 9 s) while it fails before any HTTP answer (reset, refused,
 * DNS, timeout) or answers 502–504; any other reply or error returns at once.
 */
async function retryTransient<T extends { status: number }>(attempt: () => Promise<T>): Promise<T> {
	for (let delay = 1_000; ; delay *= 3) {
		try {
			const reply = await attempt();
			if (delay > 9_000 || reply.status < 502 || reply.status > 504) return reply;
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

/** eSigner's `error_description`, else the start of the raw reply; secrets redacted either way. */
function describe(reply: Reply): string {
	const description = field(reply.json, ["error_description"]);
	return redact(isString(description) ? description : `HTTP ${reply.status}: ${excerpt(reply)}`);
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

/** The value at `keys` of a successful reply, checked by `guard`. */
function need<T>(reply: Reply, keys: readonly string[], guard: (value: unknown) => value is T): T {
	const value = field(reply.json, keys);
	if (!guard(value)) {
		throw new CscApiError(redact(`eSigner reply lacks ${keys.join(".")}: ${excerpt(reply)}`), reply.status);
	}
	return value;
}

const isString = (value: unknown): value is string => typeof value === "string";
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

/** RFC 6238 code (HMAC-SHA1, 30 s steps, 6 digits) for eSigner's base64 TOTP secret. */
function totp(secret: string, now = Date.now()): string {
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
	const mac = createHmac("sha1", Buffer.from(secret, "base64")).update(counter).digest();
	const code = (mac.readUInt32BE(mac[19] & 0xf) & 0x7fffffff) % 1_000_000;
	return String(code).padStart(6, "0");
}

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

type Signer = CredentialInfo & { tsaUrl: string };

/** Node digest names of the hashes a timestamp authority may sign with, by DER OID encoding. */
const DIGEST_NAMES = new Map([
	[der.oid(OID.sha256).toString("hex"), "sha256"],
	[der.oid("2.16.840.1.101.3.4.2.2").toString("hex"), "sha384"],
	[der.oid("2.16.840.1.101.3.4.2.3").toString("hex"), "sha512"],
]);

/** One file awaiting eSigner: the DER signed attributes it signs, then the output built from that signature. */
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
				throw new Error(`${image.file}: the signed image no longer matches the digest eSigner signed`);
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
 * The certificate eSigner signs with, checked before any signature is requested: pinned when
 * `expectedSha256` is set, valid now, and for code signing.
 * @throws when any check fails.
 */
function checkSigningCertificate(certificate: Buffer, expectedSha256: string | undefined): X509Certificate {
	const actual = sha256(certificate).toString("hex");
	if (expectedSha256 && actual !== expectedSha256.toLowerCase()) {
		throw new Error(`eSigner's signing certificate has SHA-256 ${actual}, not the expected ${expectedSha256}`);
	}
	const x509 = new X509Certificate(certificate);
	const now = new Date();
	if (now < x509.validFromDate || now > x509.validToDate) {
		throw new Error(`the signing certificate is valid only from ${x509.validFrom} to ${x509.validTo}`);
	}
	if (!x509.keyUsage?.includes(OID.codeSigning)) throw new Error("the signing certificate is not for code signing");
	return x509;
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

const USAGE = `usage: esigner.ts sign [--sandbox] [--malware-block] [--program-name NAME] [--output-dir DIR] FILE...
       esigner.ts sign-detached [--sandbox] [--malware-block] [--output-dir DIR] FILE...
       esigner.ts certs [--sandbox]
credentials: ES_USERNAME, ES_PASSWORD, ES_TOTP_SECRET (else prompts for the OTP), ES_CREDENTIAL_ID (optional)
certificate pin: ES_CERTIFICATE_SHA256 (optional hex SHA-256 of the DER signing certificate)`;

async function main(argv: string[]): Promise<void> {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			sandbox: { type: "boolean", default: false },
			"malware-block": { type: "boolean", default: false },
			"program-name": { type: "string" },
			"output-dir": { type: "string" },
		},
	});
	const [command, ...files] = positionals;
	const signs = command === "sign" || command === "sign-detached";
	if (!((signs && files.length) || (command === "certs" && !files.length))) throw new Error(USAGE);
	const {
		ES_USERNAME: username,
		ES_PASSWORD: password,
		ES_TOTP_SECRET,
		ES_CREDENTIAL_ID,
		ES_CERTIFICATE_SHA256,
	} = process.env;
	if (!username || !password) throw new Error(`missing ES_USERNAME or ES_PASSWORD\n${USAGE}`);
	const signer = new ESigner({
		username,
		password,
		totpSecret: ES_TOTP_SECRET || undefined,
		otp: () => prompt("eSigner one-time password:") ?? "",
		credentialId: ES_CREDENTIAL_ID || undefined,
		certificateSha256: ES_CERTIFICATE_SHA256 || undefined,
		environment: values.sandbox ? ENVIRONMENTS.sandbox : ENVIRONMENTS.production,
	});
	if (command === "certs") {
		for (const cert of (await signer.credentialInfo()).certificates) {
			const body = cert.toString("base64").replace(/.{64}/g, "$&\n");
			console.log(`-----BEGIN CERTIFICATE-----\n${body.trimEnd()}\n-----END CERTIFICATE-----`);
		}
		return;
	}
	const options = {
		outputDir: values["output-dir"],
		programName: values["program-name"],
		malwareBlock: values["malware-block"],
	};
	const signed =
		command === "sign" ? await signer.signFiles(files, options) : await signer.signDetached(files, options);
	for (const file of signed) console.log(`signed ${file}`);
}

if (import.meta.main) {
	main(process.argv.slice(2)).catch((error: unknown) => {
		// Messages only: a printed error object would show its fields and cause chain unredacted.
		console.error(`esigner: ${redact(error instanceof Error ? error.message : String(error))}`);
		process.exit(1);
	});
}
