/**
 * Fullscreen transcript navigation helpers: opening clicked links/local paths
 * and extracting logical block content for block-level [Copy] and [View].
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as url from "node:url";
import { untrack } from "@oh-my-pi/pi-tui";
import type { TerminalId } from "@oh-my-pi/pi-tui/driver/caps/identity";
import { terminalIdentity } from "@oh-my-pi/pi-tui/driver/session";
import type { TranscriptLinkHit } from "@oh-my-pi/pi-tui/term/transcript-links";
import { plainText } from "@oh-my-pi/pi-tui/term/painters/picker";
import type { TranscriptBlockActionTarget } from "@oh-my-pi/pi-tui/term/transcript-pointer";
import { singleLine, stripControl } from "@oh-my-pi/pi-tui/text/sanitize";
import { isRecord } from "@oh-my-pi/pi-utils";
import { flattenRichText } from "@oh-my-pi/pi-wire";
import { richTextToPlainCopy } from "../../atoms";
import { textContent } from "../../session/transcript/transcript-entry";
import { expandPath } from "../../tools/path-utils";
import { providerDisplayText } from "../../ui/transcript/provider-text";
import type { ToolCall } from "../../ui/transcript/tool-block";
import { fileUriForTerminal, tryFileUri } from "../../utils/file-links";
import { openPath } from "../../utils/open";
import { redactUrlForLog } from "../../utils/redact-url";
import { shortenPath, TRUNCATE_LENGTHS } from "../../utils/render-utils";
import { truncateToWidth } from "../../utils/text-width";
import type { AssistantView, TranscriptEntry } from "../types";

export interface ParsedPathLocation {
	readonly rawPath: string;
	readonly line?: number;
	readonly col?: number;
}

/** Split an optional `:line`, `:line:col`, or `#L123` suffix off a local path candidate. */
export function parsePathLocation(candidate: string): ParsedPathLocation {
	const hash = /^(.+)#L(\d+)(?:-L?\d+)?$/i.exec(candidate);
	if (hash) {
		const line = parsePositiveInt(hash[2]);
		return { rawPath: hash[1]!, ...(line !== undefined ? { line } : {}) };
	}
	const lineCol = /^(.+):(\d+):(\d+)$/.exec(candidate);
	if (lineCol) {
		const line = parsePositiveInt(lineCol[2]);
		const col = parsePositiveInt(lineCol[3]);
		return {
			rawPath: lineCol[1]!,
			...(line !== undefined ? { line } : {}),
			...(col !== undefined ? { col } : {}),
		};
	}
	const lineOnly = /^(.+):(\d+)$/.exec(candidate);
	if (lineOnly) {
		const line = parsePositiveInt(lineOnly[2]);
		return { rawPath: lineOnly[1]!, ...(line !== undefined ? { line } : {}) };
	}
	return { rawPath: candidate };
}

export interface OpenTranscriptLinkOptions {
	readonly cwd: string;
	readonly extensionSchemes?: readonly string[];
	readonly onExtensionLink?: (href: string) => void;
	readonly open?: (target: string) => void;
	readonly terminalId?: TerminalId;
}

export interface OpenTranscriptLinkResult {
	readonly opened: boolean;
	readonly target?: string;
	readonly label?: string;
	/** True when the link was handled by a registered extension link scheme. */
	readonly extension?: boolean;
}

const ALLOWED_EXTERNAL_SCHEMES = new Set(["http", "https", "mailto", "vscode"]);
/** At least two characters so Windows drive prefixes (`C:\…`) are never mistaken for URI schemes. */
const URI_SCHEME = /^([a-z][a-z0-9+.-]+):/i;
/** Rejects UNC (`\\host\share`, `//host/share`, mixed slashes), Win32 device/extended prefixes (`\\?\`, `\\.\`), and NT `\??\`. */
const UNC_OR_WINDOWS_DEVICE_PATH = /^(?:[\\/]{2}|\\\?\?[\\/])/;
const HAS_NON_WHITESPACE = /\S/;

function isUncOrDevicePath(candidate: string): boolean {
	return UNC_OR_WINDOWS_DEVICE_PATH.test(candidate);
}

function schemeOf(uri: string): string | undefined {
	const match = URI_SCHEME.exec(uri);
	return match?.[1]?.toLowerCase();
}

function parsePositiveInt(raw: string | null | undefined): number | undefined {
	if (!raw || !/^\d+$/.test(raw)) return undefined;
	const value = Number(raw);
	return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Active custom file-link scheme configured via `applyFileLinkSetting` or `PI_LINK_SCHEME`, if any. */
function configuredFileLinkScheme(): string | undefined {
	const probe = tryFileUri(path.resolve("/"));
	if (!probe) return undefined;
	const scheme = schemeOf(probe);
	return scheme && scheme !== "file" ? scheme : undefined;
}

function isValidExternalUri(target: string, scheme: string): boolean {
	try {
		const parsed = new URL(target);
		if (parsed.protocol.slice(0, -1).toLowerCase() !== scheme) return false;
		if (scheme === "http" || scheme === "https") return parsed.hostname.length > 0;
		if (scheme === "mailto") return parsed.pathname.trim().length > 0;
		if (scheme === "vscode") {
			if (
				parsed.hostname.toLowerCase() !== "file" ||
				parsed.port !== "" ||
				parsed.username !== "" ||
				parsed.password !== ""
			) {
				return false;
			}
			if (!parsed.pathname.startsWith("/") || /^\/[\\/]/.test(parsed.pathname)) return false;
			const decodedPath = decodeURIComponent(parsed.pathname);
			if (/^\/[\\/]/.test(decodedPath)) return false;
			return decodedPath.replaceAll("/", "").length > 0;
		}
		return parsed.host.length > 0 || parsed.pathname.replaceAll("/", "").length > 0;
	} catch {
		return false;
	}
}

function formatDisplayLabel(raw: string, redactAsUrl: boolean): string {
	const base = redactAsUrl ? redactUrlForLog(raw) : raw;
	return truncateToWidth(singleLine(stripControl(base)), TRUNCATE_LENGTHS.LONG);
}

function existingPath(candidate: string): boolean {
	try {
		const stat = fs.statSync(candidate);
		return stat.isFile() || stat.isDirectory();
	} catch {
		return false;
	}
}

function openLocalFile(
	resolvedPath: string,
	location: { readonly line?: number; readonly col?: number },
	open: (target: string) => void,
	terminalId: TerminalId,
): OpenTranscriptLinkResult {
	const uri = fileUriForTerminal(resolvedPath, location, terminalId);
	const target = uri && !uri.toLowerCase().startsWith("file://") ? uri : resolvedPath;
	open(target);
	const suffix =
		location.line === undefined
			? ""
			: location.col === undefined
				? `:${location.line}`
				: `:${location.line}:${location.col}`;
	return {
		opened: true,
		target,
		label: formatDisplayLabel(`${shortenPath(resolvedPath)}${suffix}`, false),
	};
}

/**
 * Resolve and open a link clicked in the fullscreen transcript.
 *
 * Registered extension schemes dispatch to `onExtensionLink`; allowlisted external URI
 * schemes (`http`, `https`, `mailto`, `vscode://file`, or an active configured file-link scheme)
 * open directly after structure validation; local `file://` URIs (empty or `localhost`
 * host only) and plain local paths (excluding UNC and Windows device namespace paths)
 * are resolved against `cwd` and verified to exist on disk before invoking the opener.
 */
export function resolveAndOpenTranscriptLink(
	link: Pick<TranscriptLinkHit, "target" | "kind">,
	options: OpenTranscriptLinkOptions,
): OpenTranscriptLinkResult {
	const target = link.target.trim();
	if (!target) return { opened: false };
	const open = options.open ?? openPath;
	const terminalId = options.terminalId ?? terminalIdentity().id;
	const scheme = schemeOf(target);

	if (scheme && options.extensionSchemes?.some(item => item.toLowerCase() === scheme)) {
		options.onExtensionLink?.(target);
		return { opened: true, target, label: formatDisplayLabel(target, true), extension: true };
	}

	if (scheme === "file") {
		try {
			const parsed = new URL(target);
			const host = parsed.hostname.toLowerCase();
			if (host !== "" && host !== "localhost") return { opened: false };
			const localPath = url.fileURLToPath(parsed);
			if (isUncOrDevicePath(localPath) || !existingPath(localPath)) return { opened: false };
			const line = parsePositiveInt(parsed.searchParams.get("line"));
			const col = parsePositiveInt(parsed.searchParams.get("col"));
			return openLocalFile(
				localPath,
				{
					...(line !== undefined ? { line } : {}),
					...(col !== undefined ? { col } : {}),
				},
				open,
				terminalId,
			);
		} catch {
			return { opened: false };
		}
	}

	if (scheme) {
		if (link.kind !== "osc8" && link.kind !== "url") return { opened: false };
		const configuredScheme = configuredFileLinkScheme();
		const allowed =
			ALLOWED_EXTERNAL_SCHEMES.has(scheme) || (configuredScheme !== undefined && scheme === configuredScheme);
		if (!allowed || !isValidExternalUri(target, scheme)) return { opened: false };
		open(target);
		return { opened: true, target, label: formatDisplayLabel(target, true) };
	}

	if (isUncOrDevicePath(target)) return { opened: false };
	const parsed = parsePathLocation(target);
	if (isUncOrDevicePath(parsed.rawPath)) return { opened: false };
	const expanded = expandPath(parsed.rawPath);
	if (isUncOrDevicePath(expanded)) return { opened: false };
	const resolved = path.resolve(options.cwd, expanded);
	if (isUncOrDevicePath(resolved) || !existingPath(resolved)) return { opened: false };
	return openLocalFile(resolved, { line: parsed.line, col: parsed.col }, open, terminalId);
}

export interface TranscriptBlockContent {
	readonly title: string;
	readonly copyLabel: string;
	readonly content: string;
	readonly format: "markdown" | "code";
	readonly language?: string;
}

function extractAssistantView(view: AssistantView): TranscriptBlockContent | undefined {
	const message = untrack(() => view.message());
	if (!message) return undefined;
	const obfuscator = view.model.obfuscator?.();
	const wireRefs = view.model.wireRefs?.();
	const streaming = untrack(() => view.transient());
	const texts: string[] = [];
	const thinking: string[] = [];
	for (const part of message.content) {
		if (part.type === "text" && part.text.trim()) {
			texts.push(providerDisplayText(part.text.trim(), obfuscator, streaming, wireRefs));
		} else if (part.type === "thinking" && part.thinking.trim()) {
			thinking.push(providerDisplayText(part.thinking.trim(), obfuscator, streaming, wireRefs));
		}
	}
	if (texts.length > 0) {
		return {
			title: "Assistant Reply",
			copyLabel: "assistant message",
			content: texts.join("\n\n"),
			format: "markdown",
		};
	}
	if (thinking.length > 0) {
		return {
			title: "Assistant Thinking",
			copyLabel: "thinking block",
			content: thinking.join("\n\n"),
			format: "markdown",
		};
	}
	if (message.errorMessage?.trim()) {
		return {
			title: "Assistant Error",
			copyLabel: "error message",
			content: providerDisplayText(message.errorMessage.trim(), obfuscator),
			format: "code",
		};
	}
	return undefined;
}

function isTextPart(part: unknown): part is { readonly type: "text"; readonly text: string } {
	return isRecord(part) && part.type === "text" && typeof part.text === "string";
}

function toolResultBody(result: { readonly content: readonly unknown[] }): string {
	return result.content
		.flatMap(part => (isTextPart(part) ? [part.text] : []))
		.join("\n")
		.trimEnd();
}

function toolViewInfo(call: ToolCall): { readonly headline?: string; readonly language?: string } {
	const view = untrack(() => call.view());
	const command = view?.head?.command?.trim();
	if (command) {
		return { headline: `$ ${command}`, language: view?.head?.lang || "bash" };
	}
	const target = plainText(view?.head?.target).trim();
	if (target) {
		return { headline: target, ...(view?.head?.lang ? { language: view.head.lang } : {}) };
	}
	const activity = untrack(() => call.facts.activity());
	const detail = activity.detail?.trim();
	if (detail && detail !== "running") {
		return { headline: detail, ...(view?.head?.lang ? { language: view.head.lang } : {}) };
	}
	return view?.head?.lang ? { language: view.head.lang } : {};
}

function hasAssistantViewContent(view: AssistantView): boolean {
	const message = untrack(() => view.message());
	if (!message) return false;
	for (const part of message.content) {
		if (part.type === "text" && HAS_NON_WHITESPACE.test(part.text)) return true;
		if (part.type === "thinking" && HAS_NON_WHITESPACE.test(part.thinking)) return true;
	}
	return Boolean(message.errorMessage && HAS_NON_WHITESPACE.test(message.errorMessage));
}

function hasTextParts(content: unknown): boolean {
	if (typeof content === "string") return HAS_NON_WHITESPACE.test(content);
	if (!Array.isArray(content)) return false;
	return content.some(part => isTextPart(part) && HAS_NON_WHITESPACE.test(part.text));
}

/**
 * Lightweight check for whether `entry` (or a fenced code block inside it) offers non-empty content for `[Copy]`/`[View]`.
 * Runs on hover and frame paints without concatenating large outputs or obfuscating prose.
 */
export function hasTranscriptBlockContent(
	entry: TranscriptEntry | undefined,
	target?: TranscriptBlockActionTarget,
): boolean {
	if (!entry) return false;
	if (target?.kind === "code") {
		if (!hasTranscriptBlockContent(entry)) return false;
		return typeof target.code === "string" && HAS_NON_WHITESPACE.test(target.code);
	}
	switch (entry.kind) {
		case "assistant":
			return hasAssistantViewContent(entry.view);
		case "message": {
			const message = entry.message;
			switch (message.role) {
				case "user": {
					if (message.richText) {
						for (const part of flattenRichText(message.richText)) {
							if (typeof part === "string") {
								if (HAS_NON_WHITESPACE.test(part)) return true;
							} else if (part.type === "md") {
								if (HAS_NON_WHITESPACE.test(part.data)) return true;
							} else if (HAS_NON_WHITESPACE.test(richTextToPlainCopy([part]))) {
								return true;
							}
						}
						return false;
					}
					return hasTextParts(message.content);
				}
				case "compactionSummary":
				case "branchSummary":
					return HAS_NON_WHITESPACE.test(message.summary);
				case "custom":
				case "hookMessage":
					return hasTextParts(message.content);
				default:
					return false;
			}
		}
		case "tool": {
			if (entry.tool.reply) return hasAssistantViewContent(entry.tool.reply);
			if (entry.tool.call) {
				const call = entry.tool.call;
				if (toolViewInfo(call).headline) return true;
				const result = untrack(() => call.facts.result());
				return Boolean(result && hasTextParts(result.content));
			}
			if (entry.tool.group) {
				return untrack(() => entry.tool.group!.entries()).length > 0;
			}
			return false;
		}
		case "exec": {
			const run = entry.run;
			if (HAS_NON_WHITESPACE.test(run.source)) return true;
			const completion = untrack(() => run.completion());
			if (completion?.output !== undefined) return HAS_NON_WHITESPACE.test(completion.output);
			for (const line of untrack(() => run.lines())) {
				if (HAS_NON_WHITESPACE.test(line)) return true;
			}
			return false;
		}
	}
}

/** Extract clean, border-free logical content from a live transcript entry (or fenced code block inside it) for [Copy] and [View]. */
export function extractTranscriptBlockContent(
	entry: TranscriptEntry | undefined,
	target?: TranscriptBlockActionTarget,
): TranscriptBlockContent | undefined {
	if (!entry) return undefined;
	if (target?.kind === "code") {
		const code = target.code;
		if (typeof code !== "string" || !HAS_NON_WHITESPACE.test(code)) return undefined;
		const language = target.language?.trim() || undefined;
		const safeLang = language ? singleLine(stripControl(language)) : undefined;
		return {
			title: safeLang ? `${safeLang} Code` : "Code Block",
			copyLabel: safeLang ? `${safeLang} code block` : "code block",
			content: code,
			format: "code",
			...(language ? { language } : {}),
		};
	}
	switch (entry.kind) {
		case "assistant":
			return extractAssistantView(entry.view);
		case "message": {
			const message = entry.message;
			switch (message.role) {
				case "user": {
					const text = message.richText
						? richTextToPlainCopy(message.richText)
						: textContent(message.content, "\n");
					if (!text.trim()) return undefined;
					return { title: "User Prompt", copyLabel: "user message", content: text, format: "markdown" };
				}
				case "compactionSummary":
				case "branchSummary":
					return message.summary.trim()
						? { title: "Summary", copyLabel: "summary", content: message.summary, format: "markdown" }
						: undefined;
				case "custom":
				case "hookMessage": {
					const text = textContent(message.content, "\n").trim();
					if (!text) return undefined;
					return {
						title: message.customType || "Message",
						copyLabel: "message",
						content: text,
						format: "markdown",
					};
				}
				default:
					return undefined;
			}
		}
		case "tool": {
			if (entry.tool.reply) return extractAssistantView(entry.tool.reply);
			if (entry.tool.call) {
				const call = entry.tool.call;
				const result = untrack(() => call.facts.result());
				const { headline, language } = toolViewInfo(call);
				const parts: string[] = [];
				if (headline) parts.push(headline);
				const output = result ? toolResultBody(result) : "";
				if (output) parts.push(output);
				const content = parts.join("\n\n").trim();
				if (!content) return undefined;
				return {
					title: `${call.label} Output`,
					copyLabel: `${call.name} output`,
					content,
					format: "code",
					...(language ? { language } : {}),
				};
			}
			if (entry.tool.group) {
				const entries = untrack(() => entry.tool.group!.entries());
				const sections: string[] = [];
				for (const item of entries) {
					const header = `// ${item.path}`;
					const body = item.contentText?.trimEnd() || (item.result ? toolResultBody(item.result) : "");
					sections.push(body ? `${header}\n${body}` : header);
				}
				const content = sections.join("\n\n").trim();
				if (!content) return undefined;
				return { title: "Read Output", copyLabel: "read output", content, format: "code" };
			}
			return undefined;
		}
		case "exec": {
			const run = entry.run;
			const completion = untrack(() => run.completion());
			const rawOutput = completion?.output ?? untrack(() => run.lines()).join("\n");
			const output = stripControl(rawOutput).trimEnd();
			const content = [run.source.trim(), output].filter(Boolean).join("\n\n");
			if (!content) return undefined;
			const language = run.kind === "bash" ? "bash" : run.language === "js" ? "javascript" : "python";
			return {
				title: run.kind === "bash" ? "Bash Run" : "Eval Run",
				copyLabel: `${run.kind} output`,
				content,
				format: "code",
				language,
			};
		}
	}
}
