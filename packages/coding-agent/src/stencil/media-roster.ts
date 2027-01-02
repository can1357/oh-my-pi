/**
 * Which kinds of media model Stencil Cloud offers. The `media` guide names only these. They are remembered
 * across sessions, so a session knows them before its own refresh lands. Cloud answers per account, so every
 * roster belongs to the login that was asked: one account's answer never stands in for another's.
 */
import { stencilCloudOrigin } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { logger } from "@oh-my-pi/pi-utils";
import { STREAM_AUTH_PROVIDER } from "@oh-my-pi/pi-wire";
import type { AuthStorage } from "../session/auth-storage";
import { peekStencilAuth } from "./credential";
import { MediaClient, type MediaClientOptions, MediaRefusal } from "./media-client";

/** Every kind a media model can have, in the order they are always listed. */
export const MEDIA_KINDS = ["image", "video", "audio", "tts", "3d", "stt"] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

/** The settings store's key-value cache, where the last known kinds outlive the process. */
interface KindCache {
	getCache(key: string): string | null;
	setCache(key: string, value: string, expiresAtSec: number): void;
}

/** How long known kinds are trusted before a session asks again. */
const REFRESH_AFTER_MS = 10 * 60_000;
const CACHE_TTL_SEC = 30 * 24 * 60 * 60;

/** The auth context a roster belongs to: the store and session whose Stencil credential Cloud answers for. */
export type MediaRosterScope = Pick<MediaClientOptions, "authStorage" | "sessionId">;

interface Roster {
	kinds: readonly MediaKind[];
	/** When Cloud last answered; 0 for kinds read from the cache. */
	checkedAt: number;
}

/** One auth context's roster, and the lookup that may be replacing it. */
interface ScopeState {
	roster: Roster | undefined;
	pending: Promise<void> | undefined;
	/** Bumped per lookup, so an answer a newer lookup has superseded never replaces the roster. */
	sequence: number;
}

/** Every auth context's roster, dropped with the store it belongs to. */
const scopes = new WeakMap<AuthStorage, Map<string, ScopeState>>();

function cacheKey(origin: string, login: string): string {
	return `stencil-media-kinds:${origin}:${login}`;
}

/**
 * Which login a roster belongs to: the credential in use plus every saved Stencil login, since `/login`
 * can change which one is sent. Digested, so no login material reaches a cache key; a status other than
 * `present` is its own key, so signing in or out is a change too.
 */
export function mediaLoginKey(authStorage: AuthStorage): string {
	const auth = peekStencilAuth(authStorage);
	if (auth.status !== "present") return auth.status;
	const logins = authStorage.credentials
		.list(STREAM_AUTH_PROVIDER)
		.map(({ id, credential }) => [
			id,
			credential.type,
			credential.type === "oauth" ? credential.access : credential.key,
		]);
	return new Bun.CryptoHasher("sha256")
		.update(JSON.stringify([auth.token ?? "", logins]))
		.digest("hex")
		.slice(0, 32);
}

function scopeState(scope: MediaRosterScope, login: string): ScopeState {
	let bySession = scopes.get(scope.authStorage);
	if (!bySession) scopes.set(scope.authStorage, (bySession = new Map()));
	const key = `${scope.sessionId ?? ""}\u0000${login}`;
	let state = bySession.get(key);
	if (!state) bySession.set(key, (state = { roster: undefined, pending: undefined, sequence: 0 }));
	return state;
}

/** The kinds last seen for `scope`'s login; `undefined` when nothing is known yet. */
export function knownMediaKinds(scope: MediaRosterScope, cache?: KindCache | null): readonly MediaKind[] | undefined {
	const login = mediaLoginKey(scope.authStorage);
	const state = scopeState(scope, login);
	const known = state.roster;
	if (known) return known.kinds;
	const stored = cache?.getCache(cacheKey(stencilCloudOrigin(), login));
	if (stored == null) return undefined;
	const names = stored.split(",");
	const kinds = MEDIA_KINDS.filter(kind => names.includes(kind));
	state.roster = { kinds, checkedAt: 0 };
	return kinds;
}

/**
 * Ask Cloud for its kinds unless it answered recently (`force` asks anyway: a new login never waits for a
 * lookup another credential started, and a superseded answer never replaces the roster it lost to). Never
 * rejects: when Cloud cannot be reached the known kinds stand; a refusal, such as media being switched off,
 * means none.
 */
export function refreshMediaKinds(options: MediaClientOptions, cache?: KindCache | null, force = false): Promise<void> {
	const origin = stencilCloudOrigin();
	const login = mediaLoginKey(options.authStorage);
	const state = scopeState(options, login);
	if (!force) {
		if (state.pending) return state.pending;
		const known = state.roster;
		if (known && Date.now() - known.checkedAt < REFRESH_AFTER_MS) return Promise.resolve();
	}
	const started = ++state.sequence;
	const refresh: Promise<void> = readKinds(new MediaClient(options))
		.then(kinds => {
			if (state.sequence !== started) return;
			state.roster = { kinds, checkedAt: Date.now() };
			cache?.setCache(cacheKey(origin, login), kinds.join(","), Math.floor(Date.now() / 1000) + CACHE_TTL_SEC);
		})
		.catch(error => logger.debug("media model kinds unavailable", { origin, error: String(error) }))
		.finally(() => {
			if (state.pending === refresh) state.pending = undefined;
		});
	state.pending = refresh;
	return refresh;
}

async function readKinds(client: MediaClient): Promise<MediaKind[]> {
	try {
		const listed = await Promise.all(
			MEDIA_KINDS.map(async kind => (await client.listModels({ kind, limit: 1 })).models.length > 0),
		);
		return MEDIA_KINDS.filter((_kind, index) => listed[index]);
	} catch (error) {
		const refused =
			error instanceof MediaRefusal &&
			(error.code === "product_unavailable" || (error.status < 500 && error.status !== 429));
		if (refused) return [];
		throw error;
	}
}
