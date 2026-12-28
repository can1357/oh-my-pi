/**
 * Lifetime of a saved-reset consent prompt. The same expiring reset is offered
 * by every omp process on the agent database, so a prompt ends when its reset
 * expires, when another process spends a reset on the account (the marker
 * `reset-fence.ts` leaves), or when another process's user declines it (a record
 * kept beside that marker).
 */
import type { ResetCreditTarget } from "@oh-my-pi/pi-ai";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import { ATTEMPT_COOLDOWN_MS, type CodexAutoRedeemCoordinator, resetAccountLockKey } from "./codex-auto-reset";
import { readResetMarker, resetLockPath } from "./reset-fence";

/** How often an open prompt looks for another process's answer. */
const PROMPT_POLL_MS = 1_000;
/** How long a decline keeps other processes from asking: one usage-refresh cycle, so each one's next sweep sees it. */
const DECLINE_SHARED_MS = 5 * 60_000;

/** Suffix of an account's decline record, `<episode hash>:<epoch ms>:<coordinator id>`, beside its lock file. */
const DECLINE_SUFFIX = ".declined";

/** One planned spend a prompt asks about. */
export interface ResetOffer {
	reason: "blocked-account" | "expiring-credit";
	target: ResetCreditTarget;
	attemptKey: string;
	/** When the offered reset expires, if the listing says. */
	expiresAtMs?: number;
}

function offerLockPath(offer: ResetOffer, coordinator: CodexAutoRedeemCoordinator): string | undefined {
	const lockKey = resetAccountLockKey(offer.target);
	return lockKey && resetLockPath(lockKey, coordinator.resetLockPath);
}

/** Another process's recent decline of the same expiring reset. */
async function declinedElsewhere(
	offer: ResetOffer,
	lockPath: string,
	coordinator: CodexAutoRedeemCoordinator,
	openedAtMs: number,
): Promise<boolean> {
	// A blocked prompt holds this session's turn, so only this session's user can turn it down.
	if (offer.reason !== "expiring-credit") return false;
	let text: string;
	try {
		text = await Bun.file(lockPath + DECLINE_SUFFIX).text();
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
	const [episode, timestamp, processId] = text.split(":");
	return (
		episode === Bun.hash(offer.attemptKey).toString(16) &&
		processId !== coordinator.id &&
		Number(timestamp) > openedAtMs - DECLINE_SHARED_MS
	);
}

/** Whether asking about `offer` is pointless for a prompt opened at `openedAtMs`. */
async function offerEnded(
	offer: ResetOffer,
	coordinator: CodexAutoRedeemCoordinator,
	openedAtMs: number,
): Promise<boolean> {
	if (offer.expiresAtMs !== undefined && offer.expiresAtMs <= Date.now()) return true;
	const lockPath = offerLockPath(offer, coordinator);
	if (!lockPath) return false;
	try {
		const marker = await readResetMarker(lockPath);
		// Within the cooldown before the prompt, the fence would refuse the spend anyway.
		if (marker.state === "reset" && marker.atMs > openedAtMs - ATTEMPT_COOLDOWN_MS) return true;
		return await declinedElsewhere(offer, lockPath, coordinator, openedAtMs);
	} catch (error) {
		logger.debug("saved-reset prompt state unreadable", { lockPath, error: String(error) });
		return false;
	}
}

/** The offers still worth asking about. */
export async function openResetOffers<T extends ResetOffer>(
	offers: readonly T[],
	coordinator: CodexAutoRedeemCoordinator,
): Promise<T[]> {
	const now = Date.now();
	const ended = await Promise.all(offers.map(offer => offerEnded(offer, coordinator, now)));
	return offers.filter((_, index) => !ended[index]);
}

/**
 * Watch the offers of an open prompt: `signal` aborts once none is left to
 * answer. Call `stop` when the prompt settles.
 */
export function watchResetOffers(
	offers: readonly ResetOffer[],
	coordinator: CodexAutoRedeemCoordinator,
): { signal: AbortSignal; stop: () => void } {
	const controller = new AbortController();
	const openedAtMs = Date.now();
	let stopped = false;
	let timer: NodeJS.Timeout | undefined;
	const schedule = (): void => {
		const now = Date.now();
		// Polling the wall clock also closes prompts whose reset expired while the machine slept.
		let delay = PROMPT_POLL_MS;
		for (const { expiresAtMs } of offers) {
			if (expiresAtMs !== undefined && expiresAtMs > now) delay = Math.min(delay, expiresAtMs - now);
		}
		timer = setTimeout(() => void check(), delay);
		timer.unref();
	};
	const check = async (): Promise<void> => {
		const ended = await Promise.all(offers.map(offer => offerEnded(offer, coordinator, openedAtMs)));
		if (stopped) return;
		if (ended.every(Boolean)) controller.abort();
		else schedule();
	};
	schedule();
	return {
		signal: controller.signal,
		stop: () => {
			stopped = true;
			clearTimeout(timer);
		},
	};
}

/** Tell other processes that this one's user declined the expiring resets among `offers`. */
export async function shareResetDecline(
	offers: readonly ResetOffer[],
	coordinator: CodexAutoRedeemCoordinator,
): Promise<void> {
	await Promise.all(
		offers.map(async offer => {
			const lockPath = offer.reason === "expiring-credit" ? offerLockPath(offer, coordinator) : undefined;
			if (!lockPath) return;
			const episode = Bun.hash(offer.attemptKey).toString(16);
			await Bun.write(lockPath + DECLINE_SUFFIX, `${episode}:${Date.now()}:${coordinator.id}`);
		}),
	);
}
