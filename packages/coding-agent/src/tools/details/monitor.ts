/** Blocking wait until a background job's output matches a regex. */
export interface MonitorDetails {
	op: "monitor";
	job: string;
	pattern: string;
	reason?: string;
	/** A line matched the pattern before timeout or job end. */
	matched: boolean;
	timedOut: boolean;
	interrupted?: boolean;
	jobStatus: "running" | "completed" | "failed" | "cancelled";
	lines: string[];
	omitted?: number;
}