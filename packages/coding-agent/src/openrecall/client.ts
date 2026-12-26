/**
 * OpenRecall HTTP client with client-side AES-256-GCM encryption.
 *
 * Wire format mirrors Twigpine/openrecall:
 * - GET    /api/memory/:ns             -> { content: { entries: { key: b64ct } } }
 * - PUT    /api/memory/:ns             -> { entries: { key: b64ct } }
 * - DELETE /api/memory/:ns?key=KEY
 * - GET    /health
 *
 * Decrypts both blob layouts found in the shared Hermes/omp store:
 * - canonical OpenRecall TS: [0x01][12-byte nonce][16-byte tag][ciphertext]
 * - Python Hermes provider:  [0x01][12-byte nonce][ciphertext][16-byte tag]
 * and both salt prefixes (`openrecall:` current, `memlawb:` legacy). Writes use
 * the canonical current-salt layout.
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, scryptSync } from "node:crypto";

const VERSION = 0x01;
const NONCE_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;
const SALT_PREFIX = "openrecall:";
const LEGACY_SALT_PREFIX = "memlawb:";
const SCRYPT_PARAMS = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export interface OpenRecallClientOptions {
	url: string;
	namespace: string;
	passphrase: string;
	apiKey?: string;
	timeoutMs?: number;
}

export interface OpenRecallRecallHit {
	key: string;
	content: string;
	score: number;
}

interface OpenRecallRequestOptions {
	signal?: AbortSignal;
	query?: Record<string, string>;
}

function deriveKey(passphrase: string, namespace: string, prefix: string): Buffer {
	const salt = createHash("sha256").update(`${prefix}${namespace}`).digest();
	return scryptSync(passphrase, salt, KEY_LEN, SCRYPT_PARAMS);
}

function deterministicNonce(key: Buffer, entryKey: string, plaintext: Buffer): Buffer {
	return createHmac("sha256", key)
		.update(entryKey)
		.update(Buffer.from([0]))
		.update(plaintext)
		.digest()
		.subarray(0, NONCE_LEN);
}

function checkBlob(blob: Buffer): void {
	if (blob.length < 1 + NONCE_LEN + TAG_LEN) throw new Error("ciphertext too short");
	if (blob[0] !== VERSION) throw new Error(`unsupported ciphertext version ${blob[0]}`);
}

function decryptCanonical(key: Buffer, entryKey: string, blob: Buffer): string {
	checkBlob(blob);
	const nonce = blob.subarray(1, 1 + NONCE_LEN);
	const tag = blob.subarray(1 + NONCE_LEN, 1 + NONCE_LEN + TAG_LEN);
	const ct = blob.subarray(1 + NONCE_LEN + TAG_LEN);
	const decipher = createDecipheriv("aes-256-gcm", key, nonce);
	decipher.setAAD(Buffer.from(entryKey, "utf8"));
	decipher.setAuthTag(tag);
	return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

function decryptTagLast(key: Buffer, entryKey: string, blob: Buffer): string {
	checkBlob(blob);
	const nonce = blob.subarray(1, 1 + NONCE_LEN);
	const ct = blob.subarray(1 + NONCE_LEN, blob.length - TAG_LEN);
	const tag = blob.subarray(blob.length - TAG_LEN);
	const decipher = createDecipheriv("aes-256-gcm", key, nonce);
	decipher.setAAD(Buffer.from(entryKey, "utf8"));
	decipher.setAuthTag(tag);
	return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

function encryptCanonical(key: Buffer, entryKey: string, plaintext: string): string {
	const pt = Buffer.from(plaintext, "utf8");
	const nonce = deterministicNonce(key, entryKey, pt);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	cipher.setAAD(Buffer.from(entryKey, "utf8"));
	const ct = Buffer.concat([cipher.update(pt), cipher.final()]);
	const tag = cipher.getAuthTag();
	return Buffer.concat([Buffer.from([VERSION]), nonce, tag, ct]).toString("base64");
}

function slugify(text: string): string {
	const slug = text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 48);
	return slug || "memory";
}

export function makeEntryKey(content: string, now = Date.now()): string {
	const firstLine = content.split(/\r?\n/, 1)[0]?.trim() ?? "";
	const hash = createHash("sha256").update(`${now}:${content}`).digest("hex").slice(0, 8);
	const date = new Date(now).toISOString().slice(0, 10);
	return `omp-memory/${date}/${slugify(firstLine)}-${hash}.md`;
}

function extractEntries(payload: unknown): Record<string, string> {
	if (!payload || typeof payload !== "object") return {};
	const record = payload as Record<string, unknown>;
	const content =
		record.content && typeof record.content === "object" ? (record.content as Record<string, unknown>) : undefined;
	const raw = (content?.entries ?? record.entries) as unknown;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const entries: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw)) if (typeof value === "string") entries[key] = value;
	return entries;
}

function queryTerms(query: string): string[] {
	const terms = query
		.toLowerCase()
		.split(/[^a-z0-9_./:-]+/)
		.filter(term => term.length > 0);
	return [...new Set(terms)];
}

export class OpenRecallClient {
	readonly #url: string;
	readonly #namespace: string;
	readonly #passphrase: string;
	readonly #apiKey: string | undefined;
	readonly #timeoutMs: number;
	readonly #keys = new Map<string, Buffer>();

	constructor(options: OpenRecallClientOptions) {
		this.#url = options.url.replace(/\/+$/, "");
		this.#namespace = options.namespace;
		this.#passphrase = options.passphrase;
		this.#apiKey = options.apiKey;
		this.#timeoutMs = options.timeoutMs ?? 15_000;
	}

	get url(): string {
		return this.#url;
	}

	get namespace(): string {
		return this.#namespace;
	}

	#key(prefix: string): Buffer {
		let key = this.#keys.get(prefix);
		if (!key) {
			key = deriveKey(this.#passphrase, this.#namespace, prefix);
			this.#keys.set(prefix, key);
		}
		return key;
	}

	#decrypt(entryKey: string, b64: string): string {
		const blob = Buffer.from(b64, "base64");
		const candidates: Array<[(prefix: string) => Buffer, (key: Buffer, entryKey: string, blob: Buffer) => string]> = [
			[prefix => this.#key(prefix), decryptCanonical],
			[prefix => this.#key(prefix), decryptTagLast],
			[() => this.#key(LEGACY_SALT_PREFIX), decryptCanonical],
			[() => this.#key(LEGACY_SALT_PREFIX), decryptTagLast],
		];
		let canonicalError: unknown;
		for (let i = 0; i < candidates.length; i++) {
			const [getKey, decrypt] = candidates[i]!;
			try {
				return decrypt(getKey(SALT_PREFIX), entryKey, blob);
			} catch (error) {
				if (i === 0) canonicalError = error;
			}
		}
		throw canonicalError instanceof Error ? canonicalError : new Error("could not decrypt entry");
	}

	async #request(
		method: string,
		path: string,
		body: unknown | undefined,
		options: OpenRecallRequestOptions = {},
	): Promise<{ status: number; payload: unknown }> {
		const url = new URL(`${this.#url}${path}`);
		for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);
		const timeout = AbortSignal.timeout(this.#timeoutMs);
		const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
		const headers: Record<string, string> = { Accept: "application/json" };
		if (body !== undefined) headers["Content-Type"] = "application/json";
		if (this.#apiKey) headers.Authorization = `Bearer ${this.#apiKey}`;
		const response = await fetch(url, {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
			signal,
		});
		const text = await response.text();
		let payload: unknown;
		if (text.trim()) {
			try {
				payload = JSON.parse(text);
			} catch {
				payload = text;
			}
		}
		if (!response.ok && response.status !== 404) {
			const detail = typeof payload === "string" ? payload : JSON.stringify(payload);
			throw new Error(
				`OpenRecall ${method} ${path} failed: HTTP ${response.status}${detail ? ` ${detail.slice(0, 300)}` : ""}`,
			);
		}
		return { status: response.status, payload };
	}

	async health(signal?: AbortSignal): Promise<unknown> {
		const { payload } = await this.#request("GET", "/health", undefined, { signal });
		return payload;
	}

	async listKeys(signal?: AbortSignal): Promise<string[]> {
		return Object.keys(await this.getEntriesRaw(signal));
	}

	async getEntriesRaw(signal?: AbortSignal): Promise<Record<string, string>> {
		const { status, payload } = await this.#request(
			"GET",
			`/api/memory/${encodeURIComponent(this.#namespace)}`,
			undefined,
			{
				signal,
			},
		);
		if (status === 404) return {};
		return extractEntries(payload);
	}

	async putEntries(entries: Record<string, string>, signal?: AbortSignal): Promise<void> {
		await this.#request("PUT", `/api/memory/${encodeURIComponent(this.#namespace)}`, { entries }, { signal });
	}

	async deleteEntry(entryKey: string, signal?: AbortSignal): Promise<void> {
		const { status } = await this.#request(
			"DELETE",
			`/api/memory/${encodeURIComponent(this.#namespace)}`,
			undefined,
			{ signal, query: { key: entryKey } },
		);
		if (status !== 404 && status >= 400) throw new Error(`OpenRecall DELETE failed: HTTP ${status}`);
	}

	async save(
		input: { content: string; context?: string; source?: string; key?: string },
		signal?: AbortSignal,
	): Promise<string> {
		const content = input.content.trim();
		if (!content) throw new Error("Cannot store empty memory content.");
		const entryKey = input.key ?? makeEntryKey(content);
		const plaintext = input.context?.trim() ? `${content}\n\n## Context\n${input.context.trim()}` : content;
		const blob = encryptCanonical(this.#key(SALT_PREFIX), entryKey, plaintext);
		await this.putEntries({ [entryKey]: blob }, signal);
		return entryKey;
	}

	async recall(query = "", limit = 10, signal?: AbortSignal): Promise<OpenRecallRecallHit[]> {
		const entries = await this.getEntriesRaw(signal);
		const terms = queryTerms(query);
		const hits: OpenRecallRecallHit[] = [];
		for (const [key, b64] of Object.entries(entries)) {
			let content: string;
			try {
				content = this.#decrypt(key, b64);
			} catch {
				continue;
			}
			let score = 0;
			if (terms.length > 0) {
				const haystack = content.toLowerCase();
				const keyLower = key.toLowerCase();
				let matched = 0;
				for (const term of terms) {
					if (keyLower.includes(term)) {
						score += 4;
						matched++;
					} else if (haystack.includes(term)) {
						score += 2;
						matched++;
					}
				}
				if (matched === 0) continue;
				score += matched * 10;
			}
			hits.push({ key, content, score });
		}
		hits.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
		return hits.slice(0, Math.max(1, limit));
	}

	async clear(signal?: AbortSignal): Promise<number> {
		const keys = await this.listKeys(signal);
		for (const key of keys) await this.deleteEntry(key, signal);
		return keys.length;
	}
}

export function formatOpenRecallHits(hits: readonly OpenRecallRecallHit[]): string {
	return hits
		.map(hit => {
			const excerpt = hit.content.length > 1200 ? `${hit.content.slice(0, 1200)}…` : hit.content;
			return `### ${hit.key}\n${excerpt}`;
		})
		.join("\n\n");
}
