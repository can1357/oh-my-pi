/**
 * AES-GCM text sealing over WebCrypto (browser-safe). Sealed layout: `[12B IV][ciphertext+tag]`.
 */
import { asStrictBytes } from "./bytes";

const IV_LENGTH = 12;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

/** Encrypts `text` under `key` with a fresh random IV; shared by the collab host and web client so both seal frames alike. */
export async function sealText(key: CryptoKey, text: string): Promise<Uint8Array> {
	const iv = new Uint8Array(IV_LENGTH);
	crypto.getRandomValues(iv);
	const plaintext = TEXT_ENCODER.encode(text);
	const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext));
	const out = new Uint8Array(IV_LENGTH + ciphertext.byteLength);
	out.set(iv, 0);
	out.set(ciphertext, IV_LENGTH);
	return out;
}

/** Inverse of {@link sealText}. Throws on auth failure or malformed input. */
export async function openText(key: CryptoKey, data: Uint8Array): Promise<string> {
	if (data.byteLength <= IV_LENGTH) {
		throw new Error("Sealed frame too short");
	}
	const iv = asStrictBytes(data.subarray(0, IV_LENGTH));
	const ciphertext = asStrictBytes(data.subarray(IV_LENGTH));
	const plaintext = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext));
	return TEXT_DECODER.decode(plaintext);
}
