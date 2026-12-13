import { randomBytes } from "node:crypto";

export const SECRET_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Normalize a user-provided name into a canonical secret ID. */
export function normalizeSecretId(raw: string): string | undefined {
	const normalized = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9._-]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^[-._]+|[-._]+$/g, "");
	// A slice can expose punctuation at the right edge. Keep normalization
	// idempotent when callers normalize a label before saving or looking it up.
	const id = normalized.length <= 64 ? normalized : normalized.slice(0, 64).replace(/[-._]+$/, "");
	return SECRET_ID_RE.test(id) ? id : undefined;
}

/** Allocate an opaque ID so session-only values need not have user-visible names. */
export function generateEphemeralSecretId(existing?: ReadonlySet<string>): string {
	let id: string;
	do {
		const suffix = randomBytes(5).readUIntBE(0, 5).toString(36).slice(-6).padStart(6, "0");
		id = `e-${suffix}`;
	} while (existing?.has(id));
	return id;
}

/**
 * A session-only ID that neither the session (`active`, which then holds it too) nor the saved store uses,
 * for a detected secret the user left unnamed.
 */
export function allocateEphemeralSecretId(active: Set<string>, saved?: { has(id: string): boolean }): string {
	let id = generateEphemeralSecretId(active);
	while (saved?.has(id)) {
		active.add(id);
		id = generateEphemeralSecretId(active);
	}
	active.add(id);
	return id;
}
