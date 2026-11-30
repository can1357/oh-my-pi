/**
 * Worker-side proxies of the main thread's memory objects. A subagent alias built on a
 * worker reads its parent through these, so retains, recalls, bank confirmations, the
 * recall pause, and Mnemopi writes land in main's live client, bank set, pause, and
 * SQLite banks.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { HindsightBankSet } from "../../hindsight/bank";
import type { HindsightClientApi } from "../../hindsight/client";
import type { RecallSkip, RecallWait, RecallWaitOutcome } from "../../hindsight/recall-wait";
import type { HindsightSessionStateApi } from "../../hindsight/state";
import type { MnemopiSessionStateApi } from "../../mnemopi/state";
import { type RemoteObject, RpcClosedError, RpcTimeoutError, remoteClass } from "../rpc";
import type {
	HindsightClientProtocol,
	HindsightSessionStateProtocol,
	MnemopiSessionStateProtocol,
} from "./memory-protocol";

/** Main's Hindsight client, as seen from a worker; every request runs on main. */
export class RemoteHindsightClient
	extends remoteClass<HindsightClientProtocol>()({
		retain: "call",
		retainBatch: "call",
		recall: "call",
		reflect: "call",
		createBank: "call",
		listMemories: "call",
		listDocuments: "call",
		getDocument: "call",
		updateDocument: "call",
		deleteDocument: "call",
		listMentalModels: "call",
		getMentalModel: "call",
		createMentalModel: "call",
		refreshMentalModel: "call",
		deleteMentalModel: "call",
		getMentalModelHistory: "call",
	})
	implements HindsightClientApi {}

/** Main's confirmed-bank set of one parent state; each operation runs synchronously on main's `Set`. */
export class RemoteHindsightBankSet
	extends remoteClass<HindsightSessionStateProtocol>()({ size: "get", has: "callSync", delete: "callSync" }, "banks.")
	implements HindsightBankSet
{
	readonly #remote: RemoteObject<HindsightSessionStateProtocol>;

	constructor(remote: RemoteObject<HindsightSessionStateProtocol>) {
		super(remote);
		this.#remote = remote;
	}

	add(bankId: string): this {
		this.#remote.callSync("banks.add", bankId);
		return this;
	}

	[Symbol.iterator](): Iterator<string> {
		return this.#remote.callSync("banks.list")[Symbol.iterator]();
	}
}

/**
 * Main's pause after a failed automatic recall of one parent state; each call runs
 * synchronously on main, on main's clock. When the link is closed or main does not reply
 * in time, `skip` reports no pause, so the recall runs, and the outcome may go unrecorded;
 * after a timeout, main may still run the queued `record` call and record it late. Each
 * logs one warning.
 */
export class RemoteRecallWait implements RecallWait {
	readonly #remote: RemoteObject<HindsightSessionStateProtocol>;

	constructor(remote: RemoteObject<HindsightSessionStateProtocol>) {
		this.#remote = remote;
	}

	skip(): RecallSkip | undefined {
		try {
			return this.#remote.callSync("recallWait.skip");
		} catch (error) {
			if (!(error instanceof RpcClosedError || error instanceof RpcTimeoutError)) throw error;
			logger.warn("Hindsight: recall pause not read from the main thread; the recall runs", {
				error: error.message,
			});
			return undefined;
		}
	}

	record(outcome: RecallWaitOutcome): number | undefined {
		try {
			return this.#remote.callSync("recallWait.record", outcome);
		} catch (error) {
			if (!(error instanceof RpcClosedError || error instanceof RpcTimeoutError)) throw error;
			logger.warn("Hindsight: recall outcome not recorded on the main thread", { error: error.message });
			return undefined;
		}
	}
}

/** A main-thread parent Hindsight state, as seen from a worker; fields read main's current values. */
export class RemoteHindsightSessionState
	extends remoteClass<HindsightSessionStateProtocol>()({
		client: "get",
		bankId: "get",
		retainTags: "get",
		recallTags: "get",
		recallTagsMatch: "get",
		config: "get",
		lastRecallSnippet: "get",
		mentalModelsSnippet: "get",
	})
	implements HindsightSessionStateApi
{
	readonly banksSet: RemoteHindsightBankSet;
	readonly recallWait: RemoteRecallWait;

	constructor(remote: RemoteObject<HindsightSessionStateProtocol>) {
		super(remote);
		this.banksSet = new RemoteHindsightBankSet(remote);
		this.recallWait = new RemoteRecallWait(remote);
	}
}

/** A main-thread parent Mnemopi state, as seen from a worker; every bank operation runs on main's banks. */
export class RemoteMnemopiSessionState
	extends remoteClass<MnemopiSessionStateProtocol>()({
		sessionId: "get",
		config: "get",
		hasRecalledForFirstTurn: "get",
		lastRecallSnippet: "get",
		aliasOf: "get",
		getScopedRetainTarget: "callSync",
		getScopedRecallTargets: "callSync",
		getGlobalRetainTarget: "callSync",
		getScopedMemory: "callSync",
		editScopedMemory: "callSync",
		collectScopedRecallResults: "call",
		recallResultsScoped: ["call", "collectScopedRecallResults"],
		formatScopedRecallContext: "callSync",
		rememberScoped: "callSync",
		getScopedStats: "callSync",
		consolidate: "call",
	})
	implements MnemopiSessionStateApi {}
