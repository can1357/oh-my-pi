/**
 * Mutation class of a writable scheme; drives the plan-mode `write` gate.
 * - `workspace`: mutates user/external state; blocked in plan mode.
 * - `sandbox`: session scratch space (local://); allowed in plan mode.
 * - `coordination`: peer messaging (agent://); always allowed. `SchemeWritePolicy.cancels` grants the same per URL.
 */
export type SchemeWriteScope = "workspace" | "sandbox" | "coordination";
