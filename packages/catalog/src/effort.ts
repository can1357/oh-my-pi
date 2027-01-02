/** User-facing reasoning depths and the opt-in long-running mode. */
export const enum Effort {
	Minimal = "minimal",
	Low = "low",
	Medium = "medium",
	High = "high",
	XHigh = "xhigh",
	Max = "max",
	Persistent = "persistent",
}

/** Numeric budgets and automatic effort selection apply only to reasoning depths. */
export type StandardEffort = Exclude<Effort, Effort.Persistent>;

/** Reasoning depths, least to most intensive, for ordinary models and probes. */
export const STANDARD_EFFORTS: readonly StandardEffort[] = [
	Effort.Minimal,
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
	Effort.Max,
];

/** All explicit selectors in display order. Persistent is never an inferred depth. */
export const THINKING_EFFORTS: readonly Effort[] = [...STANDARD_EFFORTS, Effort.Persistent];
