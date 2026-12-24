/**
 * A separate process using the real lease client on the writer path: the same `claimLease` call as
 * `FileSessionStorage.claimSession`, then an append through `openWriter`.
 *
 * argv: role profile sessionId sessionFile. Prints one JSON line per step.
 * `holder` claims, then reports whether it may still write once stdin closes.
 * `late` first claims and releases an unrelated session, so its bridge is connected and listening
 * before the claim under test, then claims `sessionId` and watches whether its own claim gets fenced.
 * The release matters: a warm-up claim refused later would fence the whole profile, which would hide
 * what happened to `sessionId`.
 * `quitter` holds an unrelated session, claims `sessionId` and releases it before the daemon answers,
 * then reports whether it may still write the unrelated one once stdin closes.
 */
import { claimLease, type LeaseHandle } from "../../src/session/lease-client";
import { FileSessionStorage } from "../../src/session/session-storage";

const [role, profile, id, file] = process.argv.slice(-4);
const WATCH_MS = 16_000;

function report(value: object): void {
	process.stdout.write(`${JSON.stringify(value)}\n`);
}

function claim(sessionId: string): LeaseHandle | null {
	return claimLease(profile, `session:${sessionId}`, { share: true, session: { id: sessionId, file } });
}

/** Why `lease` may no longer write, or null while it still may. */
function fenced(lease: LeaseHandle): string | null {
	try {
		lease.assertHeld();
		return null;
	} catch (error) {
		return String(error);
	}
}

/** Append one line the way a session writer does; why it was refused, or null once it was written. */
async function append(line: string): Promise<string | null> {
	try {
		const writer = new FileSessionStorage(profile).openWriter(file);
		try {
			writer.appendSync!(`${line}\n`);
			writer.flushSync!();
		} finally {
			await writer.close();
		}
		return null;
	} catch (error) {
		return String(error);
	}
}

if (role === "holder") {
	const lease = claim(id);
	report({ granted: lease !== null });
	for await (const _ of console) {
	}
	report({ fenced: lease && fenced(lease) });
	lease?.release();
} else if (role === "quitter") {
	const other = claim(Bun.randomUUIDv7())!;
	const lease = claim(id);
	report({ granted: lease !== null });
	lease?.release();
	for await (const _ of console) {
	}
	report({ fenced: fenced(other) });
	other.release();
} else {
	claim(Bun.randomUUIDv7())!.release();
	const started = performance.now();
	const lease = claim(id);
	report({ granted: lease !== null, claimMs: Math.round(performance.now() - started) });
	if (lease) {
		let refusal = fenced(lease);
		while (!refusal && performance.now() - started < WATCH_MS) {
			await Bun.sleep(100);
			refusal = fenced(lease);
		}
		report({ fenced: refusal, watchedMs: Math.round(performance.now() - started), write: await append("from-late") });
	}
	// Exit without releasing: the daemon frees the claims with the process.
	for await (const _ of console) {
	}
}
process.exit(0);
