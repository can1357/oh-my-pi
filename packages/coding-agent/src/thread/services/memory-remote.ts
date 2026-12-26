/**
 * Worker-side proxies of the main thread's memory objects. A subagent alias built on a
 * worker reads its parent through these, so retains, recalls, bank confirmations,
 * Mnemopi writes, and Supermemory tool calls land in main's live client, bank set,
 * SQLite banks, and Supermemory outbox.
 */
import type { HindsightBankSet } from "../../hindsight/bank";
import type { HindsightClientApi } from "../../hindsight/client";
import type { HindsightSessionStateApi } from "../../hindsight/state";
import type { MnemopiSessionStateApi } from "../../mnemopi/state";
import type { SupermemorySessionStateApi } from "../../supermemory/state";
import { type RemoteObject, remoteClass } from "../rpc";
import type {
	HindsightClientProtocol,
	HindsightSessionStateProtocol,
	MnemopiSessionStateProtocol,
	SupermemorySessionStateProtocol,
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
		getOperation: "call",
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

	constructor(remote: RemoteObject<HindsightSessionStateProtocol>) {
		super(remote);
		this.banksSet = new RemoteHindsightBankSet(remote);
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
		getScopedMemory: "call",
		editScopedMemory: "call",
		collectScopedRecallResults: "call",
		recallResultsScoped: ["call", "collectScopedRecallResults"],
		formatScopedRecallContext: "call",
		rememberScoped: "call",
		getScopedStats: "call",
		consolidate: "call",
	})
	implements MnemopiSessionStateApi {}

/** A main-thread parent Supermemory state, as seen from a worker; every tool call runs on main's state. */
export class RemoteSupermemorySessionState
	extends remoteClass<SupermemorySessionStateProtocol>()({
		namespace: "get",
		aliasOf: "get",
		search: "call",
		enqueueRetain: "call",
		save: "call",
		forgetMemory: "call",
		previewForget: "call",
		getMemory: "call",
	})
	implements SupermemorySessionStateApi {}
