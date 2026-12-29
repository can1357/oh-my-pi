/**
 * Which kinds of media model Stencil Cloud offers. `generate_media` names only these, so they are
 * remembered across sessions: a session starts with the shape the last one ended with, and the model's
 * tool prefix changes only when the roster really did.
 */
import { stencilCloudOrigin } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { logger } from "@oh-my-pi/pi-utils";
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

interface Roster {
	kinds: readonly MediaKind[];
	/** When Cloud last answered; 0 for kinds read from the cache. */
	checkedAt: number;
}

const rosters = new Map<string, Roster>();
const pending = new Map<string, Promise<void>>();

function cacheKey(origin: string): string {
	return `stencil-media-kinds:${origin}`;
}

/** The kinds last seen on the current deployment; `undefined` when nothing is known yet. */
export function knownMediaKinds(cache?: KindCache | null): readonly MediaKind[] | undefined {
	const origin = stencilCloudOrigin();
	const known = rosters.get(origin);
	if (known) return known.kinds;
	const stored = cache?.getCache(cacheKey(origin));
	if (stored == null) return undefined;
	const names = stored.split(",");
	const kinds = MEDIA_KINDS.filter(kind => names.includes(kind));
	rosters.set(origin, { kinds, checkedAt: 0 });
	return kinds;
}

/**
 * Ask Cloud for its kinds unless it answered recently (`force` asks anyway). Never rejects: when Cloud
 * cannot be reached the known kinds stand; a refusal, such as media being switched off, means none.
 */
export function refreshMediaKinds(options: MediaClientOptions, cache?: KindCache | null, force = false): Promise<void> {
	const origin = stencilCloudOrigin();
	const running = pending.get(origin);
	if (running) return running;
	const known = rosters.get(origin);
	if (!force && known && Date.now() - known.checkedAt < REFRESH_AFTER_MS) return Promise.resolve();
	const refresh = readKinds(new MediaClient(options))
		.then(kinds => {
			rosters.set(origin, { kinds, checkedAt: Date.now() });
			cache?.setCache(cacheKey(origin), kinds.join(","), Math.floor(Date.now() / 1000) + CACHE_TTL_SEC);
		})
		.catch(error => logger.debug("media model kinds unavailable", { origin, error: String(error) }))
		.finally(() => pending.delete(origin));
	pending.set(origin, refresh);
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
