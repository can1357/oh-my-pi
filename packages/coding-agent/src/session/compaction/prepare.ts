import {
	type CompactionSettings,
	isTurnStartEntry,
	prepareCompaction as prepareCoreCompaction,
	type SessionEntry,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { Model } from "@oh-my-pi/pi-ai";
import { ASYNC_RESULT_MESSAGE_TYPE } from "../async-job-delivery";

export function isCompactionTurnStart(entry: SessionEntry): boolean {
	if (
		entry.type === "custom_message" &&
		entry.customType === ASYNC_RESULT_MESSAGE_TYPE &&
		entry.attribution === "agent"
	) {
		return false;
	}
	return isTurnStartEntry(entry);
}

export function prepareCompaction(
	entries: SessionEntry[],
	settings: CompactionSettings,
	model?: Model,
	tokenizer?: Tokenizer,
) {
	return prepareCoreCompaction(entries, settings, model, tokenizer, isCompactionTurnStart);
}
