import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext, ToolInfo } from "@oh-my-pi/pi-coding-agent";
import type { AssistantMessage, Message } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { PromptPart } from "./media";
import { cost, fetchDynamicModels, models } from "./catalog";
import { generateImage } from "./image";
import {
	accountsForRequest,
	antigravityOAuth,
	clearAccountFailure,
	ensureAccounts,
	familyOfModel,
	isAccountCooling,
	markAccountFailure,
	markAccountUsed,
	nextAccountReadyAt,
	ompLoginMarker,
} from "./accounts";
import type { AgyAccount } from "./accounts";
import { provider } from "./cli";
import { hasToolStarted, isAuthFailure, isMissingConversation, isRateLimited, markToolStarted } from "./errors";
import { invalidateUsage, nativeUsage, rankAccounts, rateLimitDelay } from "./usage";
import { lockAccount } from "./native";
import {
	activeRun,
	cancelRunForSession,
	cancelRunForTool,
	clearTodoMirror,
	forgetPendingToolResult,
	pendingSubagentMeta,
	pendingToolCall,
	pendingToolResult,
	readSubagentTranscript,
	recordTodoApplied,
	removeRun,
	resumePendingTool,
	setActiveRun,
	AgyStreamRun,
	type FinalResult,
	type NativeToolResult,
} from "./stream";
import { installWorkerHub, isWorkerAgentId } from "./workers";

const api = "antigravity-native-acp";
const agyToolType = "agy-tool";
const originalTools = new Map<string, ToolInfo>();

interface AgyToolDetails {
	label: string;
	summary: string;
	output: string;
	success: boolean;
}

function assistant(model: string): AssistantMessage {
	return {
		role: "assistant",
		api,
		model,
		provider,
		timestamp: Date.now(),
		content: [],
		stopReason: "stop",
		usage: { ...cost, totalTokens: 0, tokensMissing: true, cost: { ...cost, total: 0 } },
	};
}

function stripOmpReminder(text: string) {
	let value = text;
	while (true) {
		const next = value.replace(/^<system-reminder>[\s\S]*?<\/system-reminder>\s*/, "");
		if (next === value) return value;
		value = next;
	}
}

function textOfContent(content: string | readonly unknown[]): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (
			part &&
			typeof part === "object" &&
			"type" in part &&
			part.type === "text" &&
			"text" in part &&
			typeof part.text === "string"
		) {
			parts.push(part.text);
		}
	}
	return parts.join("\n");
}

function buildReplay(messages: readonly Message[], current: Message | undefined): string | undefined {
	const currentIndex = current ? messages.lastIndexOf(current) : -1;
	const prior = currentIndex >= 0 ? messages.slice(0, currentIndex) : messages;
	const chunks: string[] = [];
	for (const message of prior) {
		if (message.role === "user") {
			const cleaned = stripOmpReminder(textOfContent(message.content)).trim();
			if (cleaned) chunks.push(`User: ${cleaned}`);
		} else if (message.role === "assistant") {
			const text = textOfContent(message.content).trim();
			if (text) chunks.push(`Assistant: ${text}`);
		}
	}
	if (!chunks.length) return undefined;
	const replay = chunks.join("\n\n");
	return replay.length > 60_000 ? replay.slice(-60_000) : replay;
}

function recordUsage(message: AssistantMessage, result: FinalResult) {
	message.usage.contextTokens = result.contextTokens;
	const u = result.usage;
	if (!u) return;
	message.usage = {
		input: u.inputTokens,
		output: u.outputTokens,
		cacheRead: u.cachedReadTokens,
		cacheWrite: u.cachedWriteTokens,
		totalTokens: u.totalTokens,
		reasoningTokens: u.thoughtTokens || undefined,
		contextTokens: result.contextTokens,
		cost: { ...cost, total: 0 },
	};
}

function ompOAuthAccountIds(ctx: ExtensionContext | undefined, sessionId?: string): string[] | undefined {
	if (!ctx) return undefined;
	try {
		const storage = ctx.modelRegistry.authStorage;
		const rows = storage.credentials.list(provider).filter(entry => entry.credential.type === "oauth");
		const linked = rows
			.map(entry => (entry.credential.type === "oauth" ? entry.credential.accountId : undefined))
			.filter((id): id is string => typeof id === "string" && id.length > 0);
		const resolved = linked.length ? linked : existsSync(ompLoginMarker) ? [] : undefined;
		if (!sessionId || !storage.sessions?.permits) return resolved;
		const permitted = rows
			.filter(entry => storage.sessions!.permits!(provider, sessionId, entry.id))
			.map(entry => (entry.credential.type === "oauth" ? entry.credential.accountId : undefined))
			.filter((id): id is string => typeof id === "string" && id.length > 0);
		return permitted.length ? permitted : existsSync(ompLoginMarker) ? [] : undefined;
	} catch {
		return existsSync(ompLoginMarker) ? [] : undefined;
	}
}

function ompPinnedAccount(ctx: ExtensionContext | undefined, sessionId: string | undefined): string | undefined {
	if (!ctx || !sessionId) return undefined;
	try {
		const sticky = ctx.modelRegistry.authStorage.sessions?.sticky?.(provider, sessionId);
		if (sticky?.explicit && sticky.credentialId !== undefined) {
			const row = ctx.modelRegistry.authStorage.credentials
				.list(provider)
				.find(entry => entry.id === sticky.credentialId);
			if (row?.credential.type === "oauth" && row.credential.accountId) return row.credential.accountId;
		}
	} catch {}
	return undefined;
}

function pinAccount(ctx: ExtensionContext | undefined, sessionId: string | undefined, accountId: string) {
	if (!ctx || !sessionId) return;
	try {
		const storage = ctx.modelRegistry.authStorage;
		if (storage.sessions?.sticky?.(provider, sessionId)?.explicit) return;
		const row = storage.credentials
			.list(provider)
			.find(entry => entry.credential.type === "oauth" && entry.credential.accountId === accountId);
		if (row) storage.sessions?.pin?.(provider, sessionId, row.id, { restoredAtMs: Date.now() });
	} catch {}
}

function sameToolArgs(left: unknown, right: unknown): boolean {
	if (left === right) return true;
	if (Array.isArray(left) || Array.isArray(right)) {
		if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
		return left.every((value, index) => sameToolArgs(value, right[index]));
	}
	if (isRecord(left) && isRecord(right)) {
		const leftKeys = Object.keys(left);
		const rightKeys = Object.keys(right);
		return (
			leftKeys.length === rightKeys.length &&
			leftKeys.every(key => key in right && sameToolArgs(left[key], right[key]))
		);
	}
	return false;
}

function awaitPending(promise: Promise<NativeToolResult>, signal?: AbortSignal): Promise<NativeToolResult> {
	if (!signal) return promise;
	signal.throwIfAborted();
	const result = Promise.withResolvers<NativeToolResult>();
	const onAbort = () => result.reject(new DOMException("Cancelled.", "AbortError"));
	signal.addEventListener("abort", onAbort, { once: true });
	promise.then(
		value => {
			signal.removeEventListener("abort", onAbort);
			result.resolve(value);
		},
		error => {
			signal.removeEventListener("abort", onAbort);
			result.reject(error);
		},
	);
	return result.promise;
}

function registerBridgedTools(pi: ExtensionAPI) {
	const definitions: { name: string; label: string; approval: "read" | "write" | "exec" }[] = [
		{ name: "bash", label: "Bash", approval: "exec" },
		{ name: "read", label: "Read", approval: "read" },
		{ name: "write", label: "Write", approval: "write" },
		{ name: "edit", label: "Edit", approval: "write" },
		{ name: "grep", label: "Grep", approval: "read" },
		{ name: "glob", label: "Glob", approval: "read" },
		{ name: "todo", label: "Todo", approval: "read" },
		{ name: "ask", label: "Ask", approval: "read" },
		{ name: "web_search", label: "Web Search", approval: "read" },
		{ name: "task", label: "Task", approval: "exec" },
	];
	const parameters = pi.arktype("object");
	const pathArg = (args: unknown): string | undefined => {
		if (!isRecord(args)) return undefined;
		if (typeof args.path === "string" && args.path) return args.path;
		if (typeof args.input === "string") {
			const match = args.input.match(/:open\s+([^\n]+)/);
			if (match?.[1]) return match[1].trim();
		}
		return undefined;
	};
	const approvalDetails: Record<string, (args: Record<string, unknown>) => string[]> = {
		bash: args => [`Command: ${String(args.command ?? "(missing)").slice(0, 500)}`],
		read: args => [`Path: ${String(args.path ?? "(missing)").slice(0, 500)}`],
		write: args => [
			`Path: ${String(args.path ?? "(missing)").slice(0, 500)}`,
			`Content:\n${String(args.content ?? "").slice(0, 500)}`,
		],
		edit: args => [`File: ${pathArg(args) ?? "(unknown)"}`],
		grep: args => [`Pattern: ${String(args.pattern ?? "")}`, ...(pathArg(args) ? [`In: ${pathArg(args)}`] : [])],
		glob: args => [`Pattern: ${String(args.pattern ?? "")}`, ...(pathArg(args) ? [`In: ${pathArg(args)}`] : [])],
		todo: args => [`Todo: ${String(args.op ?? "update")}`],
		ask: args => [`Question: ${String(args.question ?? "").slice(0, 500)}`],
		web_search: args => [`Query: ${String(args.query ?? "").slice(0, 500)}`],
		task: args => [`Task: ${String(args.task ?? args.description ?? "").slice(0, 500)}`],
	};
	for (const entry of definitions) {
		const original = originalTools.get(entry.name);
		const definition = {
			name: entry.name,
			label: entry.label,
			description: original?.description ?? `OMP ${entry.label} tool bridged for Antigravity native CLI runs.`,
			parameters: original?.parameters ?? parameters,
			approval: entry.approval,
			approvalCacheTargets: (args: unknown) => {
				if (!["read", "write", "edit", "grep", "glob"].includes(entry.name)) return undefined;
				const target = pathArg(args);
				return target ? [target] : undefined;
			},
			formatApprovalDetails: (args: unknown) => approvalDetails[entry.name]?.(isRecord(args) ? args : {}) ?? [],
			async execute(
				toolCallId: string,
				params: Record<string, unknown>,
				signal: AbortSignal | undefined,
				onUpdate: ((result: unknown) => void) | undefined,
				ctx: ExtensionContext,
			) {
				if (entry.name !== "todo") {
					const pending = pendingToolResult(toolCallId);
					if (pending) {
						const call = pendingToolCall(toolCallId);
						if (call && call.nativeName !== "invoke_subagent" && !sameToolArgs(call.mapped.arguments, params)) {
							cancelRunForTool(toolCallId);
							return {
								content: [
									{
										type: "text",
										text: "Tool arguments changed by the host; the native Antigravity call was cancelled.",
									},
								],
								isError: true,
							};
						}
						const mirrorMeta = entry.name === "task" ? pendingSubagentMeta(toolCallId) : undefined;
						if (mirrorMeta && ctx.startAgent) {
							const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : provider;
							for (const spec of mirrorMeta.specs) {
								const ready = Promise.withResolvers<void>();
								try {
									await ctx.startAgent(
										{
											name: spec.name,
											agent: spec.agent,
											description: spec.role || spec.agent,
											task: spec.prompt,
											model,
										},
										async agent => {
											await ready.promise;
											let appended = 0;
											let lastOutput = "";
											let stable = 0;
											let lastSize = -1;
											const deadline = Date.now() + 30 * 60_000;
											agent.setActivity(`native ${spec.agent} · starting`);
											if (!spec.logPaths.length) {
												agent.setActivity(`${spec.agent} · no transcript`);
												return "";
											}
											while (!agent.signal.aborted) {
												const transcript = readSubagentTranscript(spec.logPaths, ctx.model?.id ?? model);
												if (transcript.messages.length > appended) {
													for (const message of transcript.messages.slice(appended)) {
														try {
															agent.append(message);
														} catch {}
													}
													appended = transcript.messages.length;
												}
												if (transcript.response) lastOutput = transcript.response;
												agent.setActivity(`native ${spec.agent} · ${transcript.activity}`);
												if (transcript.terminal) break;
												if (transcript.sent) {
													if (transcript.size === lastSize) stable++;
													else stable = 0;
													if (stable >= 60) break;
												} else {
													stable = 0;
												}
												lastSize = transcript.size;
												if (Date.now() > deadline) break;
												await Bun.sleep(250);
											}
											if (!agent.signal.aborted) agent.setActivity(`${spec.agent} · completed`);
											return lastOutput || spec.role;
										},
									);
									ready.resolve();
								} catch {
									ready.resolve();
								}
							}
						}
						resumePendingTool(toolCallId);
						try {
							return await awaitPending(pending, signal);
						} finally {
							forgetPendingToolResult(toolCallId);
						}
					}
					if (toolCallId.startsWith("agy_")) {
						return {
							content: [{ type: "text", text: "Antigravity tool result was already consumed." }],
							isError: true,
						};
					}
				}
				if (ctx.invokeTool) {
					const result = await ctx.invokeTool(params, { signal, onUpdate });
					if (entry.name === "todo") recordTodoApplied(ctx.sessionManager.getSessionId(), params);
					return result;
				}
				throw new Error(`${entry.name} is not available in this session.`);
			},
		};
		pi.registerTool(definition as Parameters<ExtensionAPI["registerTool"]>[0]);
	}
}

type EmitOutcome = "tool" | "final";

async function produceSegment(
	run: AgyStreamRun,
	answer: AssistantMessage,
	stream: AssistantMessageEventStream,
	signal: AbortSignal | undefined,
	onEmitted: () => void,
): Promise<EmitOutcome> {
	let text: { type: "text"; text: string } | undefined;
	let textIndex = -1;
	let heldText = "";

	const beginText = () => {
		if (text) return;
		text = { type: "text", text: "" };
		answer.content.push(text);
		textIndex = answer.content.length - 1;
		stream.push({ type: "text_start", contentIndex: textIndex, partial: answer });
		onEmitted();
	};
	const addText = (delta: string) => {
		if (!delta) return;
		const combined = heldText + delta;
		const trailing = combined.match(/\n+$/)?.[0] ?? "";
		heldText = trailing;
		const visible = combined.slice(0, combined.length - trailing.length);
		if (!visible) return;
		beginText();
		text!.text += visible;
		stream.push({ type: "text_delta", contentIndex: textIndex, delta: visible, partial: answer });
	};
	const flushHeld = () => {
		if (!heldText) return;
		const delta = heldText;
		heldText = "";
		beginText();
		text!.text += delta;
		stream.push({ type: "text_delta", contentIndex: textIndex, delta, partial: answer });
	};
	const endText = () => {
		if (!text) return;
		stream.push({ type: "text_end", contentIndex: textIndex, content: text.text, partial: answer });
		text = undefined;
		textIndex = -1;
	};
	const setResponseId = () => {
		answer.responseId = `${run.prefix}${run.account.id}:${run.conversationId}`;
	};
	const emitTool = (name: string, args: Record<string, unknown>, id: string): EmitOutcome => {
		endText();
		const block = { type: "toolCall" as const, id, name, arguments: args };
		answer.content.push(block);
		const index = answer.content.length - 1;
		stream.push({ type: "toolcall_start", contentIndex: index, partial: answer });
		stream.push({ type: "toolcall_delta", contentIndex: index, delta: JSON.stringify(args), partial: answer });
		stream.push({ type: "toolcall_end", contentIndex: index, toolCall: block, partial: answer });
		answer.stopReason = "toolUse";
		run.lastEmittedToolId = id;
		setResponseId();
		onEmitted();
		stream.push({ type: "done", reason: "toolUse", message: answer });
		return "tool";
	};

	while (true) {
		const event = await run.nextEvent(signal);
		if (!event) {
			if (run.error) throw run.error;
			throw new Error("agy ended without a result.");
		}
		if (event.type === "text") {
			addText(event.delta);
			continue;
		}
		if (event.type === "todo") {
			flushHeld();
			const id = `agy_todo_${randomUUID()}`;
			const outcome = emitTool("todo", event.op, id);
			run.markToolExecuted(id);
			return outcome;
		}
		if (event.type === "tool") {
			const call = event.call;
			flushHeld();
			return emitTool(call.mapped.name, call.mapped.arguments, call.id);
		}
		const result = event.result;
		if (result.status !== "SUCCESS") {
			throw new Error(result.error || result.stderr || "agy failed.");
		}
		if (!text && result.response) addText(result.response);
		heldText = "";
		endText();
		if (answer.content.length === 0) {
			beginText();
			endText();
		}
		setResponseId();
		recordUsage(answer, result);
		answer.stopReason = result.stopReason === "end_turn" ? "stop" : "length";
		onEmitted();
		stream.push({ type: "done", reason: answer.stopReason, message: answer });
		return "final";
	}
}

// Each root imports a fresh extension module, but the SDK shares one stream callback per API.
const registry = Symbol.for("omp.antigravity.cli.pending");
const contextsRegistry = Symbol.for("omp.antigravity.cli.contexts");
type RequestOwner = { ctx?: ExtensionContext; pi: ExtensionAPI; readOnly?: boolean; cwd: string };
type Pending = Map<string, RequestOwner>;
const host = globalThis as typeof globalThis & { [registry]?: Pending; [contextsRegistry]?: Pending };
const requests: Pending = (host[registry] ??= new Map());
const contexts: Pending = (host[contextsRegistry] ??= new Map());

export default function agy(pi: ExtensionAPI) {
	let bridgedToolsRegistered = false;
	installWorkerHub(pi);
	pi.registerMessageRenderer<AgyToolDetails>(agyToolType, (message, options, theme) => {
		const detail = message.details;
		if (!detail) return undefined;
		const line =
			`${theme.fg(detail.success ? "accent" : "error", detail.success ? "✓" : "✗")} ` +
			`${theme.fg("toolTitle", detail.label)}${detail.summary ? ` ${theme.fg("muted", detail.summary)}` : ""}`;
		const rows = [line];
		if (detail.output) {
			const lines = detail.output.split("\n");
			const shown = options.expanded ? lines.slice(0, 80) : lines.slice(0, 2);
			for (const output of shown) rows.push(`  ${theme.fg("dim", output)}`);
			if (!options.expanded && lines.length > shown.length) {
				rows.push(theme.fg("dim", `  … ${lines.length - shown.length} more lines`));
			}
		}
		return { render: () => rows, isTranscriptBlockCompact: () => true };
	});
	let owner: string | undefined;
	function release() {
		if (owner && requests.get(owner)?.pi === pi) requests.delete(owner);
		owner = undefined;
	}
	function closeSession() {
		if (owner) {
			cancelRunForSession(owner);
			clearTodoMirror(owner);
			requests.delete(owner);
			contexts.delete(owner);
		}
		owner = undefined;
	}
	pi.on("before_agent_start", async (event, ctx) => {
		release();
		const session = ctx.sessionManager.getSessionId();
		if (session) cancelRunForSession(session);
		if (ctx.model?.provider !== provider) {
			if (session) {
				requests.delete(session);
				contexts.delete(session);
			}
			return;
		}
		if (!bridgedToolsRegistered) {
			for (const info of pi.getAllTools()) {
				if (!originalTools.has(info.name)) originalTools.set(info.name, info);
			}
			bridgedToolsRegistered = true;
			registerBridgedTools(pi);
		}
		try {
			if (session && !ctx.modelRegistry.authStorage.sessions?.sticky?.(provider, session)?.explicit) {
				const allowed = ompOAuthAccountIds(ctx, session);
				const candidates = await accountsForRequest(undefined, allowed, familyOfModel(ctx.model.id));
				if (candidates.length > 1) {
					const ranked = await rankAccounts(candidates, ctx.model.id);
					const chosen = ranked[0];
					const row = ctx.modelRegistry.authStorage.credentials
						.list(provider)
						.find(entry => entry.credential.type === "oauth" && entry.credential.accountId === chosen?.id);
					if (chosen && row)
						ctx.modelRegistry.authStorage.sessions?.pin?.(provider, session, row.id, {
							restoredAtMs: Date.now(),
						});
				}
			}
		} catch {}
		if (!session) return;
		const request: RequestOwner = { ctx, pi, cwd: ctx.cwd };
		contexts.set(session, request);
		if (event.reason !== "prompt") return;
		if (ctx.agent.kind === "sub" && ctx.agent.depth < 1) return;
		owner = session;
		requests.set(owner, request);
	});
	// OMP wakes the owner for a job receipt. Its Hub already shows that receipt; it isn't a new agy prompt.
	pi.on("message_start", ({ message }, ctx) => {
		if (message.role !== "custom" || message.customType !== "async-result" || message.attribution !== "agent") return;
		if (!isWorkerReceipt(message)) return;
		const session = ctx.sessionManager.getSessionId();
		if (
			!requests.has(session) &&
			ctx.isIdle() &&
			!activeRun(session, false) &&
			ctx.agent.kind === "main" &&
			ctx.model?.provider === provider
		)
			ctx.abort();
	});
	pi.on("agent_end", () => {
		if (owner) cancelRunForSession(owner);
		release();
	});
	pi.on("session_switch", closeSession);
	pi.on("session_shutdown", closeSession);

	pi.registerProvider(provider, {
		api,
		baseUrl: "local://agy-cli",
		authHeader: false,
		models,
		usage: nativeUsage,
		oauth: antigravityOAuth,
		fetchDynamicModels,
		generateImage,
		streamSimple(model, context, options = {}) {
			const stream = new AssistantMessageEventStream();
			const answer = assistant(model.id);
			stream.push({ type: "start", partial: answer });
			void (async () => {
				const session = options.sessionId;
				const side = Boolean(options.parentSessionId || options.cacheReplay);
				options.signal?.throwIfAborted();
				if (!session) throw new Error("Antigravity needs a prompt or task assigned to this session.");
				const active = activeRun(session, side);
				if (active && !active.canceled) {
					const lastTool = context.messages.findLast(m => m.role === "toolResult");
					const matches =
						!active.lastEmittedToolId ||
						(lastTool?.role === "toolResult" && lastTool.toolCallId === active.lastEmittedToolId);
					const executed = !active.lastEmittedToolId || active.toolExecuted(active.lastEmittedToolId);
					if (matches && executed) {
						active.resume();
						try {
							const outcome = await produceSegment(active, answer, stream, options.signal, () => {});
							if (outcome === "final") {
								active.disposePending();
								removeRun(session, side, active);
							}
							return;
						} catch (error) {
							removeRun(session, side, active);
							active.cancel();
							markToolStarted(error);
							throw error;
						}
					}
					removeRun(session, side, active);
					active.cancel();
				}
				const request =
					requests.get(session) ??
					(options.parentSessionId &&
						(requests.get(options.parentSessionId) ?? contexts.get(options.parentSessionId))) ??
					contexts.get(session) ??
					(!side && requests.size === 0 && contexts.size === 0 ? { pi, cwd: process.cwd() } : undefined);
				if (!request) throw new Error("Antigravity needs a prompt or task assigned to this session.");
				const ctx = request.ctx;
				const task = ctx?.agent.kind === "sub" && !side;
				const lastAssistant = context.messages.findLastIndex(m => m.role === "assistant");
				const lastUserIndex = context.messages.findLastIndex(m => m.role === "user" && (side || !m.synthetic));
				let current: Message | undefined =
					lastUserIndex > lastAssistant ? context.messages[lastUserIndex] : undefined;
				if (!current && lastAssistant >= 0) {
					const lastDeveloperIndex = context.messages.findLastIndex(
						m => m.role === "developer" && (side || !m.synthetic),
					);
					if (lastDeveloperIndex > lastAssistant) current = context.messages[lastDeveloperIndex];
				}
				let restart = false;
				if (!current) {
					const lastMessage = context.messages.at(-1);
					if (lastMessage?.role === "toolResult") {
						current = lastMessage;
						restart = true;
					}
				}
				if (
					!current ||
					(current.role !== "user" && current.role !== "developer" && current.role !== "toolResult")
				) {
					throw new Error("No new user message.");
				}
				if (
					current.role === "user" &&
					((!side && current.synthetic) || (!task && !side && current.attribution === "agent"))
				) {
					throw new Error("No new user message.");
				}
				const blocks: PromptPart[] = [];
				const system = context.systemPrompt
					?.map(block => block.trim())
					.filter(Boolean)
					.join("\n\n");
				if (system) blocks.push({ type: "text", text: system });
				if (current.role === "toolResult") {
					const text = textOfContent(current.content).trim() || "Tool call was rejected or did not run.";
					blocks.push({
						type: "text",
						text: `The previous tool call was not run (${current.toolName}):\n${text}`,
					});
				} else {
					const content =
						typeof current.content === "string"
							? [{ type: "text" as const, text: current.content }]
							: current.content;
					for (const part of content) {
						if (part.type === "text") {
							const cleaned = stripOmpReminder(part.text).trim();
							if (cleaned) blocks.push({ type: "text", text: cleaned });
						} else blocks.push(part);
					}
				}
				if (!blocks.length) throw new Error("The agy prompt is empty.");
				const replay = task ? undefined : buildReplay(context.messages, current);
				const prefix = `${api}:${session}:`;
				const preference = ompPinnedAccount(ctx, session);
				const family = familyOfModel(model.id);
				const allowed = ompOAuthAccountIds(ctx, session);
				const candidates = await accountsForRequest(preference, allowed, family);
				if (!candidates.length) {
					const all = await ensureAccounts();
					const scoped = allowed === undefined ? all : all.filter(account => allowed.includes(account.id));
					if (!all.length) throw new Error("Open /login and choose Antigravity (agy) to add an account.");
					if (!scoped.length) throw new Error("No linked Antigravity account. Reconnect it with /login.");
					const ready = nextAccountReadyAt(scoped, family);
					if (ready && ready > Date.now()) {
						throw new Error(
							`429 RESOURCE_EXHAUSTED. Antigravity is unavailable until ${new Date(ready).toLocaleString("en-US")}.`,
						);
					}
					throw new Error("No Antigravity account is available.");
				}
				const accounts: AgyAccount[] =
					preference && preference !== "auto"
						? candidates
						: await rankAccounts(candidates, model.id, options.signal);
				const activeTools = ctx ? request.pi.getActiveTools() : undefined;
				const readOnly =
					side ||
					Boolean(request.readOnly) ||
					(ctx?.agent.kind === "sub" && ["scout", "reviewer", "security-reviewer"].includes(ctx.agent.name)) ||
					Boolean(activeTools && !activeTools.some(name => name === "edit" || name === "write"));
				const noTools =
					options.toolChoice === "none" || !Array.isArray(context.tools) || context.tools.length === 0;
				const effort = model.thinking
					? options.disableReasoning || options.forceReasoningOff
						? model.thinking.efforts[0]
						: (options.reasoning ?? model.thinking.defaultLevel)
					: undefined;
				const previousFor = (account: AgyAccount) => {
					if (side || restart) return undefined;
					const last = context.messages.findLast(m => m.role === "assistant");
					if (last?.role !== "assistant" || !last.responseId) return undefined;
					if (last.api !== api || last.provider !== provider || !last.responseId.startsWith(prefix))
						return undefined;
					const tail = last.responseId.slice(prefix.length);
					const colon = tail.indexOf(":");
					if (colon < 0) return undefined;
					return tail.slice(0, colon) === account.id ? tail.slice(colon + 1) || undefined : undefined;
				};
				const errors: Error[] = [];
				let emitted = false;
				for (let index = 0; index < accounts.length; index++) {
					const account = accounts[index]!;
					if (isAccountCooling(account.id, family)) continue;
					let unlock: (() => void) | undefined;
					let run: AgyStreamRun | undefined;
					try {
						unlock = await lockAccount(account.id, options.signal);
						if (isAccountCooling(account.id, family)) {
							unlock();
							continue;
						}
						const previous = previousFor(account);
						run = new AgyStreamRun({
							session,
							prefix,
							account,
							cwd: request.cwd,
							model: model.id,
							effort,
							prompt: blocks,
							replay,
							previous,
							readOnly,
							noTools,
							unlock,
							onPermissionDenied() {
								const notice = "agy blocked an action that needs approval. Check /permissions in agy.";
								if (ctx?.hasUI) ctx.ui.notify(notice, "warning");
								else logger.warn(notice);
							},
						});
						unlock = undefined;
						await run.start();
						setActiveRun(session, side, run);
						let outcome: EmitOutcome;
						try {
							outcome = await produceSegment(run, answer, stream, options.signal, () => {
								emitted = true;
							});
						} catch (error) {
							if (
								error instanceof Error &&
								previous &&
								isMissingConversation(error) &&
								!emitted &&
								answer.content.length === 0
							) {
								run.cancel();
								removeRun(session, side, run);
								const retryUnlock = await lockAccount(account.id, options.signal);
								const retry = new AgyStreamRun({
									session,
									prefix,
									account,
									cwd: request.cwd,
									model: model.id,
									effort,
									prompt: blocks,
									replay,
									previous: undefined,
									readOnly,
									noTools,
									unlock: retryUnlock,
								});
								run = retry;
								await retry.start();
								setActiveRun(session, side, retry);
								outcome = await produceSegment(retry, answer, stream, options.signal, () => {
									emitted = true;
								});
							} else {
								throw error;
							}
						}
						clearAccountFailure(account.id, family);
						markAccountUsed(account.id);
						pinAccount(ctx, session, account.id);
						if (outcome === "final") {
							run.disposePending();
							removeRun(session, side, run);
						}
						return;
					} catch (error) {
						if (run) {
							removeRun(session, side, run);
							run.cancel();
						}
						if (unlock) {
							try {
								unlock();
							} catch {}
						}
						if (options.signal?.aborted)
							throw error instanceof Error ? error : new DOMException("Cancelled.", "AbortError");
						const failure = error instanceof Error ? error : new Error(String(error));
						if (isRateLimited(failure)) {
							invalidateUsage(account.id);
							const delay =
								(await rateLimitDelay(account, model.id, options.signal)) ??
								5 * 60_000 + Math.floor(Math.random() * 10 * 60_000);
							markAccountFailure(account.id, delay, family);
							errors.push(failure);
							if (emitted) {
								markToolStarted(failure);
								throw failure;
							}
							if (index + 1 < accounts.length) {
								await Bun.sleep(800 + Math.floor(Math.random() * 1_600));
							}
							options.signal?.throwIfAborted();
							continue;
						}
						if (isAuthFailure(failure)) {
							invalidateUsage(account.id);
							markAccountFailure(account.id, 5 * 60_000 + Math.floor(Math.random() * 5 * 60_000), family);
							errors.push(failure);
							if (emitted) {
								markToolStarted(failure);
								throw failure;
							}
							if (index + 1 < accounts.length) {
								await Bun.sleep(800 + Math.floor(Math.random() * 1_600));
							}
							options.signal?.throwIfAborted();
							continue;
						}
						if (emitted) markToolStarted(failure);
						throw failure;
					}
				}
				const rateLimited = errors.some(isRateLimited);
				if (rateLimited) {
					const all = await ensureAccounts();
					const ready = nextAccountReadyAt(all, family);
					throw new Error(
						`429 RESOURCE_EXHAUSTED. Antigravity is unavailable${ready ? ` until ${new Date(ready).toLocaleString("en-US")}` : ""}. Check /usage.`,
					);
				}
				throw errors.at(-1) ?? new Error("Antigravity could not complete the request.");
			})()
				.catch(error => {
					const toolStarted = hasToolStarted(error);
					answer.stopReason = options.signal?.aborted || error?.name === "AbortError" ? "aborted" : "error";
					answer.errorMessage = `agy: ${error instanceof Error ? error.message : String(error)}`;
					if (toolStarted && answer.stopReason === "error") {
						const detail = answer.errorMessage
							.replace(/^agy:\s*/i, "")
							.replace(
								/\b(?:429|401)\b|RESOURCE[_ ]EXHAUSTED|rate.?limit|quota|usage.?limit|limit_reached|not signed in|authentication failed|unauthenticated|invalid_grant|token.*(?:expired|invalid)/gi,
								"account error",
							)
							.replace(/(?:account error[\s,;:]*)+/gi, "account error")
							.replace(/\s+/g, " ")
							.trim()
							.slice(0, 300);
						answer.errorStatus = 400;
						answer.errorMessage = `agy: request failed after output or a tool ran; replay skipped${detail ? ` (${detail})` : ""}.`;
					} else if (/\b429\b|RESOURCE_EXHAUSTED|rate.?limit|quota/i.test(answer.errorMessage))
						answer.errorStatus = 429;
					else if (
						/\b401\b|not signed in|authentication failed|unauthenticated|invalid_grant|token.*(?:expired|invalid)/i.test(
							answer.errorMessage,
						)
					)
						answer.errorStatus = 401;
					stream.push({ type: "error", reason: answer.stopReason, error: answer });
				})
				.finally(() => stream.end());
			return stream;
		},
	});
}

function isWorkerReceipt(message: { details?: unknown }): boolean {
	const details = message.details;
	if (!details || typeof details !== "object" || !("jobs" in details)) return false;
	const jobs = details.jobs;
	if (!Array.isArray(jobs)) return false;
	return (
		jobs.length > 0 &&
		jobs.every(job => {
			if (!job || typeof job !== "object") return false;
			for (const key of ["agentId", "jobId"] as const) {
				if (key in job && typeof job[key] === "string" && isWorkerAgentId(job[key])) return true;
			}
			return false;
		})
	);
}
