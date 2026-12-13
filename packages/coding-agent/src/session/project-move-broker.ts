import { errorMessage } from "@oh-my-pi/pi-utils";
import { CliUsageError } from "@oh-my-pi/pi-utils/cli";
import { probeDaemon } from "../daemon/client";
import type { DaemonClient } from "../daemon/protocol";
import {
	type ProjectPathMove,
	SESSION_LEASES_CAPABILITY,
	SESSION_LEASES_KIND,
	type SessionOwnerInfo,
} from "./move-control";

/** A move's profile fence and acknowledged runtime operations, on one dedicated daemon connection. */
export class ProjectMoveBroker {
	private constructor(
		private readonly client: DaemonClient,
		private readonly token: string,
		readonly owners: readonly SessionOwnerInfo[],
	) {}

	/** No compatible lease daemon means an uncoordinated move; a capable daemon's refusal is binding. */
	static async begin(profile: string): Promise<ProjectMoveBroker | undefined> {
		const client = await probeDaemon({ strict: true, capability: SESSION_LEASES_CAPABILITY });
		if (!client) return undefined;
		try {
			const { token, owners } = await client.call<{ token: string; owners: SessionOwnerInfo[] }>(
				SESSION_LEASES_KIND,
				"beginMove",
				{ profile },
			);
			return new ProjectMoveBroker(client, token, owners);
		} catch (error) {
			client.close();
			throw error;
		}
	}

	/** Reserve session ids and wait for every affected live writer to park and drain. */
	freeze(ids: readonly string[]): Promise<void> {
		return this.client.call(SESSION_LEASES_KIND, "freeze", { token: this.token, ids });
	}

	/** A disconnected coordinator is no longer proof that the original paths remain valid. */
	publishing(): Promise<void> {
		return this.client.call(SESSION_LEASES_KIND, "publishing", { token: this.token });
	}

	/** Wait for the writers to adopt their relocated cwd, journal and artifacts before thawing. */
	moved(paths: readonly ProjectPathMove[]): Promise<void> {
		return this.client.call(SESSION_LEASES_KIND, "moved", { token: this.token, paths });
	}

	/** Thaw only when the committed or rolled-back location is known; otherwise leave recovery to the broker. */
	async close({ thaw, movedTo, failure }: { thaw: boolean; movedTo?: string; failure?: unknown }): Promise<void> {
		try {
			if (thaw) await this.client.call(SESSION_LEASES_KIND, "endMove", { token: this.token });
		} catch (error) {
			const detail = `Thaw was not confirmed: ${errorMessage(error)}`;
			if (failure !== undefined) throw new AggregateError([failure, error], `${errorMessage(failure)}. ${detail}`);
			if (movedTo) throw new CliUsageError(`Moved to ${movedTo}. ${detail}. Do not repeat the move.`);
			throw error;
		} finally {
			this.client.close();
		}
	}
}
