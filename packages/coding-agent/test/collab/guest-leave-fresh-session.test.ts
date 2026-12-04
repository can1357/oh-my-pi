/**
 * `/leave` after `/join` from a fresh session, whose file was never written: the guest goes back to a new local
 * session whose file name carries its own id, and never writes a session with another id under the planned name.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { CollabHost } from "@oh-my-pi/pi-coding-agent/collab/host";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { guestContext, hostContext, RELAY_URL } from "../helpers/tcodingagen21";
import { installInMemoryRelay, uninstallInMemoryRelay } from "./helpers/in-memory-relay";

let temp: TempDir | undefined;

afterEach(() => {
	uninstallInMemoryRelay();
	temp?.removeSync();
	temp = undefined;
});

describe("collab /leave", () => {
	it("returns a guest that joined from a fresh session to a new session named by its own id", async () => {
		temp = TempDir.createSync("@omp-collab-leave-fresh-");
		installInMemoryRelay();
		const local = SessionManager.create(temp.path(), path.join(temp.path(), "sessions"));
		const planned = local.getSessionFile()!;
		const freshId = local.getSessionId();
		const host = new CollabHost(hostContext());
		const guest = new CollabGuestLink(
			guestContext({
				sessionManager: local,
				session: {
					// The join moves the session onto the replica, as the app's switch does.
					switchSession: async (file: string) => {
						await local.setSessionFile(file);
						return true;
					},
					newSession: async () => {
						await local.newSession();
						return true;
					},
				},
				// The picker's resume of the local file comes down to this open of it.
				handleResumeSession: (file: string) => local.setSessionFile(file),
			}),
		);
		let error: unknown;
		try {
			await host.start(RELAY_URL);
			await guest.join(host.link);
			await guest.leave("test done");
		} catch (caught) {
			error = caught;
		} finally {
			await host.stop("test done");
		}
		const file = local.getSessionFile()!;
		expect({
			error: error instanceof Error ? `${error.name}: ${error.message}` : error,
			idChanged: local.getSessionId() !== freshId,
			nameCarriesId: path.basename(file).endsWith(`_${local.getSessionId()}.jsonl`),
			plannedWritten: await Bun.file(planned).exists(),
		}).toEqual({ error: undefined, idChanged: true, nameCarriesId: true, plannedWritten: false });
		await local.close();
	});
});
