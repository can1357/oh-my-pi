import type { AgentActivitySnapshot, CoordinationDetails, JobSnapshot } from "./wait";
import { type PersistedSnapshot } from "../../daemon/daemon-types";

/** What a running agent is waiting for and for how long, at read time. */
export type ProcRow<T> = T & { waiting?: string };

export interface ProcReadDetails {
	jobs?: ProcRow<JobSnapshot>[];
	agents?: ProcRow<AgentActivitySnapshot>[];
	daemons?: PersistedSnapshot[];
	job?: ProcRow<JobSnapshot>;
	daemon?: PersistedSnapshot;
	log?: string;
	terminalRows?: string[];
}

export type ProcWriteDetails =
	| CoordinationDetails
	| { action: "stop" | "stdin" | "mode"; daemon: PersistedSnapshot; input?: string; mode?: string };
