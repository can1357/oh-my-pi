import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { prompt, stableStringifyJson, untilAborted } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import type {
	ExtensionContext,
	ExtensionFactory,
	FinalToolCallEvent,
	ToolApprovalRequestedEvent,
} from "../extensibility/extensions/types";
import { EXTENSION_HANDLER_TIMEOUT_MS } from "../extensibility/extensions/runner";
import refused from "../prompts/guard/refused.md" with { type: "text" };
import type { SessionEntry } from "../session/session-entries";
import {
	buildGuardInput,
	entriesSince,
	guardDelegation,
	hasMovedOn,
	isBookkeeping,
	readInSlices,
	standingEntries,
	type GuardContextSources,
	type GuardDelegation,
	type GuardInstructionFile,
} from "./context";
import { guardFailure, guardNote, guardRationale, runGuardReview, type GuardModel } from "./reviewer";
import { guardAction } from "./routing";
import { cfgGuardEnabled, GUARD_DENIAL_WINDOW, guardOperator } from "./settings";
import type { GuardJudgment } from "./types";

export interface GuardHost {
	settings: Settings;
	model: GuardModel;
	getTool(name: string): AgentTool | undefined;
	instructionFiles(): readonly GuardInstructionFile[];
	operatorInstructions(): string | undefined;
	redact(text: string): string;
	/** The live branch, oldest first. */
	entries(): readonly SessionEntry[];
	/** Whether this is still the session that had `id`, which a write conflict replaces. */
	continuesSession(id: string): boolean;
	delegation?: () => GuardDelegation | undefined;
}

type Call = ToolApprovalRequestedEvent | FinalToolCallEvent;

function callKey(event: Call): string {
	const input = event.type === "tool_call_final" && event.prelude ? event.input.parameters : event.input;
	// A digest, since the arguments can be a whole file.
	return new Bun.CryptoHasher("sha256")
		.update(stableStringifyJson([event.toolName, event.masked === true, input]))
		.digest("hex");
}

export function createGuardExtension(host: GuardHost) {
	const { settings, model } = host;
	const enabled = () => guardOperator.enabled.get(settings);
	const sources = (
		entries: readonly SessionEntry[],
		subagent: boolean,
		reviewerWindow?: number,
	): GuardContextSources => {
		return {
			entries,
			settings,
			subagent,
			writes: name => host.getTool(name)?.effect === "write",
			instructionFiles: host.instructionFiles(),
			operatorInstructions: subagent ? undefined : host.operatorInstructions(),
			delegation: host.delegation?.(),
			reviewerWindow,
			redact: host.redact,
		};
	};
	let last: SessionEntry | undefined;
	let length = 0;
	let standing = "";
	let inherited: GuardDelegation | undefined;
	const delegation = () => {
		if (!enabled()) return undefined;
		const entries = host.entries();
		const status = model.status();
		const now = sources(entries, false, status.kind === "ok" ? status.contextWindow : undefined);
		const stands = JSON.stringify([now.reviewerWindow, standingEntries(now)]);
		// The root's own work adds nothing a subagent inherits, however fast it goes on.
		const same =
			stands === standing &&
			entriesSince(last, length, entries)?.every(
				entry => isBookkeeping(entry) || (entry.type === "message" && entry.message.role !== "user"),
			);
		if (!inherited || !same) inherited = guardDelegation(now);
		last = entries.at(-1);
		length = entries.length;
		standing = stands;
		return inherited;
	};
	// Reload rebinds the factory while the session's settings and its override survive.
	let commandSession: string | undefined;
	let previousOverride: boolean | undefined;
	const extension: ExtensionFactory = api => {
		const pending = new Map<string, { key: string; cancel: AbortController; answered?: boolean }>();
		const approved = new Map<string, string>();
		const cache = new Map<string, { evidence: string; judgment: GuardJudgment }>();
		let epoch = "";
		let consecutive = 0;
		const recent: boolean[] = [];
		function resetLimits() {
			consecutive = 0;
			recent.length = 0;
		}
		function reset() {
			for (const request of pending.values()) request.cancel.abort();
			pending.clear();
			approved.clear();
			cache.clear();
			last = inherited = undefined;
			resetLimits();
		}
		async function decide(
			event: Call,
			ctx: ExtensionContext,
			signal?: AbortSignal,
		): Promise<GuardJudgment | undefined> {
			const action = guardAction(host.getTool(event.toolName), event, ctx.cwd, settings, host.instructionFiles());
			if (!action) return;
			const timeoutMs = guardOperator.timeoutMs.get(settings);
			const timeout = AbortSignal.timeout(timeoutMs);
			const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
			const session = ctx.sessionManager.getSessionId();
			const status = model.status();
			if (status.kind === "unavailable") return guardFailure({ kind: "no-model", reason: status.reason });
			const current = () => ({
				...sources(host.entries(), ctx.agent.kind === "sub", status.contextWindow),
				failed: event.failedBefore,
			});
			for (;;) {
				const before = current();
				const input = await readInSlices(buildGuardInput(before, action));
				signal?.throwIfAborted();
				if (input.epoch !== epoch) {
					epoch = input.epoch;
					cache.clear();
					resetLimits();
				}
				const previous = !action.masked ? cache.get(input.key) : undefined;
				const cached = previous?.evidence === input.evidence ? previous.judgment : undefined;
				if (cached?.outcome === "allow") {
					if (await hasMovedOn(input, before, current, event.toolCallId)) continue;
					return cached;
				}
				const count = recent.filter(Boolean).length;
				const streak = consecutive >= guardOperator.maxConsecutiveDenials.get(settings);
				if (streak || count >= guardOperator.maxRecentDenials.get(settings)) {
					const rationale = guardNote(
						streak
							? { kind: "limit-consecutive", count: consecutive }
							: { kind: "limit-recent", count, window: GUARD_DENIAL_WINDOW },
					);
					if (!ctx.hasUI || ctx.agent.kind === "sub") resetLimits();
					return { outcome: "ask", source: "breaker", rationale };
				}
				let judgment: GuardJudgment;
				try {
					judgment = cached ?? (await runGuardReview(model, input.context, deadline));
				} catch (error) {
					signal?.throwIfAborted();
					if (timeout.aborted) return guardFailure({ kind: "timeout", seconds: Math.round(timeoutMs / 1000) });
					return guardFailure({ kind: "model-error", reason: guardRationale(host.redact(String(error))) });
				}
				signal?.throwIfAborted();
				if (!host.continuesSession(session)) return guardFailure({ kind: "changed" });
				if (!cached) judgment = { ...judgment, rationale: guardRationale(host.redact(judgment.rationale)) };
				const movedOn = await hasMovedOn(input, before, current, event.toolCallId);
				signal?.throwIfAborted();
				if (movedOn) {
					if (judgment.outcome === "allow") continue;
				} else if (judgment.source === "model") {
					if (!cached) {
						recent.push(judgment.outcome === "deny");
						if (recent.length > GUARD_DENIAL_WINDOW) recent.shift();
						if (!action.masked) cache.set(input.key, { evidence: input.evidence, judgment });
						if (cache.size > GUARD_DENIAL_WINDOW) cache.delete(cache.keys().next().value!);
					}
					consecutive = judgment.outcome === "deny" ? consecutive + 1 : 0;
				}
				return judgment;
			}
		}

		let installed = false;
		function install() {
			if (installed) return;
			installed = true;
			api.on("tool_approval_requested", async (event, ctx) => {
				if (!enabled() || !("input" in event)) return;
				const request = { key: callKey(event), cancel: new AbortController(), answered: false };
				pending.set(event.approvalId, request);
				if (!event.answerable || event.source === "user" || event.source === "restriction" || event.safetyChecks)
					return;
				const signal = event.signal
					? AbortSignal.any([event.signal, request.cancel.signal])
					: request.cancel.signal;
				const answer = async () => {
					const judgment = await decide(event, ctx, signal);
					if (
						signal.aborted ||
						!judgment ||
						(judgment.outcome === "ask" && ctx.hasUI && ctx.agent.kind === "main")
					)
						return;
					request.answered = ctx.resolveToolApproval(
						event.approvalId,
						judgment.outcome === "allow" ? "once" : "deny",
						{ reason: judgment.rationale },
					);
				};
				// A slow review may still win after the host opens its ordinary dialog.
				const patience = AbortSignal.timeout(EXTENSION_HANDLER_TIMEOUT_MS * 0.9);
				try {
					await untilAborted(patience, answer);
				} catch (error) {
					if (!signal.aborted && !patience.aborted) throw error;
				}
			});
			api.on("tool_approval_resolved", event => {
				const request = pending.get(event.approvalId);
				if (!request) return;
				pending.delete(event.approvalId);
				request.cancel.abort();
				if (event.approved && (event.by === "local" || request.answered)) {
					approved.set(event.toolCallId, request.key);
					if (event.by === "local") resetLimits();
				}
			});
			api.on(
				"tool_call_final",
				async (event, ctx) => {
					if (!enabled()) return;
					const key = approved.get(event.toolCallId);
					if (key !== undefined) {
						approved.delete(event.toolCallId);
						if (key === callKey(event)) return;
					}
					const judgment = await decide(event, ctx, event.signal);
					if (!judgment || judgment.outcome === "allow") return;
					if (judgment.outcome === "ask" && ctx.hasUI && ctx.agent.kind === "main") {
						if (
							await ctx.ui.confirm(
								`Allow ${event.toolName}?`,
								`${judgment.rationale}\n${JSON.stringify(event.input)}`,
							)
						) {
							resetLimits();
							return;
						}
						return { block: true, reason: `Tool call denied by user: ${event.toolName}` };
					}
					return {
						block: true,
						reason: prompt
							.render(refused, {
								denied: judgment.outcome === "deny",
								timedOut: judgment.source === "timeout",
								tool: event.toolName,
								reason: judgment.rationale,
							})
							.trim(),
					};
				},
				{ timeoutMs: () => guardOperator.timeoutMs.get(settings) + 1_000 },
			);
		}
		function update(ctx: ExtensionContext) {
			if (enabled()) install();
			ctx.ui.setStatus("guard", enabled() ? "guard" : undefined);
		}
		if (enabled()) install();
		const unsubscribe = guardOperator.enabled.listen(settings, () => {
			reset();
			if (enabled()) install();
		});
		api.on("session_start", (_event, ctx) => {
			if (enabled()) update(ctx);
		});
		api.on("session_switch", (_event, ctx) => {
			reset();
			if (commandSession && !host.continuesSession(commandSession)) {
				if (previousOverride === undefined) cfgGuardEnabled.clearOverride(settings);
				else cfgGuardEnabled.override(settings, previousOverride);
				commandSession = undefined;
			}
			update(ctx);
		});
		api.on("session_shutdown", () => {
			reset();
			unsubscribe();
		});
		api.registerCommand("guard", {
			description: "Guard risky tool calls: /guard on|off|status",
			async handler(args, ctx) {
				const command = args.trim();
				if (command === "on" || command === "off") {
					if (!commandSession) {
						commandSession = ctx.sessionManager.getSessionId();
						previousOverride = cfgGuardEnabled.provenance(settings) === "runtime" ? enabled() : undefined;
					}
					cfgGuardEnabled.override(settings, command === "on");
					reset();
					update(ctx);
				} else if (command && command !== "status") {
					ctx.ui.notify("Usage: /guard on|off|status", "warning");
					return;
				}
				const status = model.status();
				ctx.ui.notify(
					`Guard ${enabled() ? "on" : "off"}. ${status.kind === "ok" ? status.model : status.reason}`,
					"info",
				);
			},
		});
	};
	return Object.assign(extension, { delegation });
}
