import type { TranscriptFileIdentity } from "@oh-my-pi/pi-wire";

/** Result of one host-backed transcript read for the Agent Hub viewer. */
export interface AgentHubRemoteTranscript {
	text: string;
	newSize: number;
	/** Terminal read failure reported by the host; guests should surface it instead of retrying hot. */
	error?: string;
	/** The host file read; a caller sends it back with each read that continues from this one. */
	file?: TranscriptFileIdentity;
}

/** Guest-side proxy for hub actions executed on the collab host. */
export interface AgentHubRemote {
	chat(id: string, text: string): void;
	kill(id: string): void;
	revive(id: string): void;
	/**
	 * Mirrors readFileIncremental: text from fromByte (complete JSONL lines), newSize = next fromByte base; null = temporarily unavailable.
	 * `file`: from the reply this read continues; the host answers newSize 0 when it no longer names the transcript.
	 * `atRecordStart`: a whole record the caller read ends at fromByte; the host answers newSize 0 when none ends there now.
	 */
	readTranscript(
		id: string,
		fromByte: number,
		options?: { atRecordStart?: boolean; file?: TranscriptFileIdentity },
	): Promise<AgentHubRemoteTranscript | null>;
}
