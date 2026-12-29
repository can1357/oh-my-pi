import { type } from "@oh-my-pi/omptype";
import type { AgentToolResult, SandboxSubject } from "@oh-my-pi/pi-agent-core";
import { isRecord, logger, untilAborted } from "@oh-my-pi/pi-utils";
import type { EvalPreludeCallInfo, EvalPreludeContext } from "../../eval/preludes";
import { sandboxEnabled } from "../../sandbox/policy";
import type { SandboxNetworkMode } from "../../sandbox/types";
import type { ToolSession } from "../../sdk";
import { AgentRegistry } from "../../registry/agent-registry";
import { sessionFileBelongsToRoot } from "../../registry/persisted-agents";
import { enforceInlineByteCap, saveOutputArtifact } from "../streaming-output";
import { CmuxUnavailableError } from "./cmux/rpc";
import { answerChromeDialog, listChromeDialogs } from "./chrome-dialogs";
import {
	type CdpTarget,
	dedupeRelayTargets,
	describeCdpTargets,
	findRelayForTarget,
	listCdpTargetEntries,
	listCdpTargets,
} from "./attach";
import {
	acquireBrowser,
	browserKey,
	type BrowserKind,
	type BrowserKindTag,
	holdBrowser,
	normalizeConnectedCdpUrl,
	releaseBrowser,
} from "./registry";
import { browserConnection, chromiumAvailability, ensureChromiumExecutable } from "./launch";
import { type EmulationViewport, viewportSchema } from "./viewport";
import { sameAddress } from "./navigation";
import { resolveInitScriptSources } from "./open-options";
import { relayEndpointsToSearch } from "./relay/discovery";
import { isRelayOnly, type RelayKind } from "./relay/kind";
import {
	browserCallSubjects,
	browserExecTarget,
	chromiumSandbox,
	HOST_DIALOGS_TARGET,
	isHeadedChromium,
	RELAY_TARGET,
	sandboxNetworkMode,
	tabExecTarget,
} from "./sandbox";
import { relayExtensionNotice, resolveWslRelay } from "./relay/probe";
import { getWslNetworkingMode } from "./relay/wsl-networking";
import { describeTernTargets, listTernBlocks, type TernTarget, ternTargets } from "./tern/blocks";
import { isTernUnavailable } from "./tern/wire";
import { WebKitUnavailableError } from "./webkit/host";
import { installWebKitEngine, webKitEngineToInstall } from "./webkit/install";
import { VIEWER_PLATFORMS } from "./webkit/kind";
import type { ScreenshotResult } from "./tab-protocol";
import type { OutputMeta } from "../output-meta-format";
import type { Viewport } from "puppeteer-core";
import {
	type AcquireTabResult,
	acquireTab,
	cancelIdleCloseForOwner,
	claimTabName,
	getTab,
	listTabs,
	releaseAllTabs,
	releaseTabsForOwner,
	releaseIdleTabsForOwner,
	releaseTab,
	runInTab,
	sameAllowedDomains,
	type TabOpener,
	type TabSession,
	type TernTabSession,
	ternBlocksTaken,
} from "./tab-supervisor";
import { assertActEnabled, describeActDecision, describeExpectVerdict } from "../act/decide";
import { actInTab, expectInTab, type TabActOptions } from "./act";
import { parseTabCall, tabCallBudgetSeconds } from "./tab-call";
import { redactUrlForLog } from "../../utils/redact-url";
import { resolveToCwd } from "../path-utils";
import { renderFunctionRun, renderStatusCallChain } from "../run-code";
import { ToolAbortError, throwIfAborted } from "../tool-errors";
import { ToolError } from "../tool-errors";
import { toolResult } from "../tool-result";
import { clampTimeout } from "../tool-timeouts";

import { cfgBrowserHeadless, cfgBrowserIdleCloseSec, cfgBrowserWebKit, cfgBrowserWebKitPath } from "./settings";
import { cfgToolsMaxTimeout } from "../settings";

import {
	chromiumKind,
	configuredRelayUrl,
	ownBrowserKind,
	resolveBrowserKind,
	selectBrowserKind,
	URL_SCHEME,
} from "./select-kind";

const DEFAULT_TAB_NAME = "main";
const BROWSER_RUN_SCOPE: readonly string[] = ["tab", "page", "browser", "wait", "assert"];

const tabCallStepSchema = type({
	method: "string",
	args: "unknown[]",
});

const browserSchema = type({
	action: type(
		"'open' | 'close' | 'run' | 'call' | 'act' | 'expect' | 'tabs' | 'targets' | 'chromeDialogs' | 'answerChromeDialog' | 'allowDownloads'",
	).describe("operation"),
	"name?": type("string").describe("tab id (default 'main')"),
	"url?": type("string").describe("url to open"),
	"app?": type("string").describe(
		"browser to drive: 'relay' (the user's Chrome), 'tern' (Tern picture-in-picture), 'webkit', 'chromium' (managed), 'own' (omp's own browser: WebKit if installed, else Chromium), 'auto' (default choice without the relay), a CDP endpoint URL to attach to, or an executable path to spawn",
	),
	"argv?": type("string[]").describe("extra cli args when app is an executable path"),
	"target?": type("string").describe(
		"URL/title substring picking the page to drive; inside Tern, adopts the user's browser block (or its id)",
	),
	"viewport?": viewportSchema,
	"wait_until?": type("'load' | 'domcontentloaded' | 'networkidle' | 'networkidle0' | 'networkidle2'").describe(
		"navigation wait condition",
	),
	"dialogs?": type("'accept' | 'dismiss'").describe("auto-handle dialogs"),
	"allowed_domains?": type("string[]").describe("allowed request hostnames"),
	"init_scripts?": type("string[]").describe("document-start JavaScript sources or cwd-relative file paths"),
	"downloads?": type("string").describe("cwd-relative download directory"),
	"user_agent?": type("string").describe("tab user agent override"),
	"insecure?": type("boolean").describe("ignore invalid HTTPS certificates"),
	"headed?": type("boolean").describe("override the configured display mode: a window for the tab (true) or none"),
	"code?": type("string").describe("js body to run in tab"),
	"fn?": type("string").describe("serialized JavaScript function to run in tab"),
	"args?": type("unknown[]").describe("arguments passed to a serialized function"),
	"chain?": tabCallStepSchema.array(),
	"intent?": type("string > 0").describe("act: the element to act on, in words"),
	"condition?": type("string > 0").describe("expect: what the page should show, in words"),
	"fill?": type("string").describe("act: fill the element with this text instead of clicking it"),
	"select?": type("string").describe("act: choose this option of the element instead of clicking it"),
	"threshold?": type("0 < number <= 1").describe("act/expect: confidence needed"),
	"dry_run?": type("boolean").describe("act: pick without acting"),
	"timeout?": type("number").describe("timeout in seconds"),
	"all?": type("boolean").describe("release every managed tab this agent opened"),
	"kill?": type("boolean").describe("also kill spawned-app browsers"),
	"persist?": type("boolean").describe(
		"keep tab live across turn settle and idle close; on a relay tab omp opened, keep it open after the session ends",
	),
	"dialog?": type("string").describe("answerChromeDialog: the popup id browser.chromeDialogs() listed"),
	"button?": type("string").describe("answerChromeDialog: the button to press, or 'Escape'"),
	"origin?": type("string").describe("allowDownloads: the site (origin or URL) that may download several files"),
});

export type BrowserParams = typeof browserSchema.infer;

interface BrowserPreludeDetails {
	meta?: OutputMeta;
	action: BrowserParams["action"];
	name: string;
	url?: string;
	browser?: BrowserKindTag;
	viewport?: { width: number; height: number; deviceScaleFactor?: number };
	screenshots?: ScreenshotResult[];
	value?: unknown;
}

/**
 * What a browser call does on the host, for the sandbox gate: the exec target of a browser omp cannot contain that
 * an open, `targets` or tab call drives; the user's Chrome that `allowDownloads` acts through (`browser:relay`, for
 * whatever `app` names); the host desktop popups that `chromeDialogs` and `answerChromeDialog` read and press
 * (`browser:dialogs`); and the files and host code the call names ({@link browserCallSubjects}). Unparseable
 * parameters name nothing: the call fails validation.
 */
export function browserSandboxSubjects(session: ToolSession, parameters: unknown): SandboxSubject[] {
	const parsed = browserSchema(withStringApp(parameters));
	if (parsed instanceof type.errors) return [];
	const tab = getTab(parsed.name ?? DEFAULT_TAB_NAME);
	const network = sandboxNetworkMode(session.settings);
	const execTargets = new Set<string | undefined>();
	switch (parsed.action) {
		case "open":
			// An open may keep the browser of the tab it reopens.
			if (tab) execTargets.add(browserExecTarget(tab.browser.kind));
			execTargets.add(selectedExecTarget(parsed, session, network));
			break;
		case "targets":
			execTargets.add(selectedExecTarget({ ...parsed, target: parsed.target ?? "" }, session));
			break;
		case "allowDownloads":
			execTargets.add(RELAY_TARGET);
			break;
		case "chromeDialogs":
		case "answerChromeDialog":
			execTargets.add(HOST_DIALOGS_TARGET);
			break;
		case "call":
		case "run":
		case "act":
		case "expect":
			if (tab) execTargets.add(tabExecTarget(tab.browser, network, session.cwd));
			break;
	}
	const subjects: SandboxSubject[] = [];
	for (const target of execTargets) if (target) subjects.push({ kind: "exec", target });
	return [
		...subjects,
		...browserCallSubjects(parsed, session.cwd, tab !== undefined && isHeadedChromium(tab.browser)),
	];
}

/**
 * The exec target of the browser `params` select ({@link browserExecTarget}). `app: "webkit"`
 * names its backend, which omp cannot contain, even when it does not resolve: the call installs the
 * engine it lacks and then opens it. Nothing for any other call that fails to resolve.
 */
function selectedExecTarget(
	params: BrowserParams,
	session: ToolSession,
	network?: SandboxNetworkMode,
): string | undefined {
	try {
		return browserExecTarget(selectBrowserKind(params, session), network);
	} catch {
		return params.app === "webkit" ? "browser:webkit" : undefined;
	}
}

/** Status-tree line for a completed browser call: `open main https://…`, `main.id(5).click()`, `close all`. */
export function describeBrowserCall(parameters: unknown, result: AgentToolResult<unknown>): string | undefined {
	const parsed = browserSchema(withStringApp(parameters));
	if (parsed instanceof type.errors) return undefined;
	const name = parsed.name ?? DEFAULT_TAB_NAME;
	switch (parsed.action) {
		case "open": {
			const url = isRecord(result.details) ? result.details.url : undefined;
			return typeof url === "string" && url.length > 0 ? `open ${name} ${url}` : `open ${name}`;
		}
		case "close":
			return parsed.all ? "close all" : `close ${name}`;
		case "run":
			return `${name}.run(${parsed.fn !== undefined ? "fn" : (parsed.code?.trim().split("\n", 1)[0] ?? "")})`;
		case "call": {
			const chain = parsed.chain ?? [];
			return `${name}.${renderStatusCallChain(chain, (step, index) => browserTextStart(step.method, chain[index - 1]?.method))}`;
		}
		case "act": {
			const value = isRecord(result.details) ? result.details.value : undefined;
			const ref = isRecord(value) && typeof value.ref === "string" ? ` → ${value.ref}` : "";
			return `${name}.act(${JSON.stringify(parsed.intent ?? "")})${ref}`;
		}
		case "expect":
			return `${name}.expect(${JSON.stringify(parsed.condition ?? "")})`;
		case "tabs":
			return "tabs";
		case "targets":
			return "targets";
		case "chromeDialogs":
			return "chromeDialogs";
		case "answerChromeDialog":
			return `answerChromeDialog(${JSON.stringify(parsed.dialog ?? "")}, ${JSON.stringify(parsed.button ?? "")})`;
		case "allowDownloads":
			return `allowDownloads(${JSON.stringify(parsed.origin ?? "")})`;
	}
}

/**
 * How long a `run` or `call` may take past its budget: the supervisor's grace for the run to stop, then recycling
 * or tearing down a timed-out tab, each bounded by its own few-second deadline.
 */
const BROWSER_CALL_CLEANUP_MS = 15_000;

/** Budget in ms of browser call `params`: its own `timeout`, else for a `run` or `call` the cell's, else the tool default. */
function browserCallTimeoutMs(
	session: ToolSession,
	params: Pick<BrowserParams, "action" | "timeout" | "chain">,
	cellTimeoutMs: number | undefined,
): number {
	const requested =
		params.timeout ??
		(params.action === "call" || params.action === "run"
			? tabCallBudgetSeconds(params.chain, cellTimeoutMs)
			: undefined);
	return clampTimeout("browser", requested, cfgToolsMaxTimeout.get(session.settings)) * 1000;
}

/**
 * Browser call `parameters` as the cell wrote it, with the budget the eval bridge holds it to. Only a `run` or `call`
 * is bounded there: an `open` may install a browser first, and `act`/`expect` consult a model.
 */
export function describeBrowserCallBudget(
	session: ToolSession,
	parameters: unknown,
	cellTimeoutMs: number | undefined,
): EvalPreludeCallInfo {
	const parsed = browserSchema(withStringApp(parameters));
	if (parsed instanceof type.errors) return { call: "browser call" };
	const tab = `tab ${JSON.stringify(parsed.name ?? DEFAULT_TAB_NAME)}`;
	switch (parsed.action) {
		case "run":
		case "call": {
			const method =
				parsed.action === "run" ? "run()" : (parsed.chain ?? []).map(step => `${step.method}()`).join(".");
			return {
				call: `tab.${method} on ${tab}`,
				budgetMs: browserCallTimeoutMs(session, parsed, cellTimeoutMs),
				cleanupMs: BROWSER_CALL_CLEANUP_MS,
			};
		}
		case "act":
		case "expect":
			return { call: `tab.${parsed.action}() on ${tab}` };
		default:
			return { call: `browser.${parsed.action}()` };
	}
}

/**
 * Where the text a browser helper enters starts in its arguments: after the selector of a tab or
 * frame `fill`/`type`, first on an element handle and for clipboard and dialog text.
 */
function browserTextStart(method: string, previous: string | undefined): number | undefined {
	switch (method) {
		case "fill":
		case "type":
			return previous === undefined || previous === "frame" ? 1 : 0;
		case "clipboardWrite":
		case "handleDialog":
			return 0;
		default:
			return undefined;
	}
}

/**
 * Owner key for tabs this session opens: the agent's stable kernel owner id,
 * which survives `/new`, `/resume`, fork, and branch (unlike the conversation
 * session id) and is shared with its advisors, like eval kernels and computer
 * sessions. Subagents get their own.
 */
function tabOwnerId(session: ToolSession): string | undefined {
	return session.getEvalKernelOwnerId?.() ?? undefined;
}

/**
 * Best-effort idle-close sweep for the calling session's owned headless
 * tabs. Never throws — callers detach it (`void`) so a slow reap cannot
 * delay the open it follows.
 */
function sweepIdleOwnedTabs(session: ToolSession): Promise<number> {
	const ownerId = tabOwnerId(session);
	if (!ownerId) return Promise.resolve(0);
	const idleSec = cfgBrowserIdleCloseSec.get(session.settings);
	if (!(idleSec > 0)) {
		cancelIdleCloseForOwner(ownerId);
		return Promise.resolve(0);
	}
	return releaseIdleTabsForOwner(ownerId, { idleMs: idleSec * 1000 }).catch((error: unknown) => {
		logger.debug("Browser idle-close sweep failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return 0;
	});
}

export async function invokeBrowser(
	session: ToolSession,
	parameters: unknown,
	context: EvalPreludeContext,
): Promise<AgentToolResult<unknown>> {
	const parsed = browserSchema(withStringApp(parameters));
	if (parsed instanceof type.errors) {
		throw new ToolError(`browser received invalid arguments: ${parsed.summary}`);
	}

	try {
		throwIfAborted(context.signal);
		const timeoutMs = browserCallTimeoutMs(session, parsed, context.cellTimeoutMs);
		const name = parsed.name ?? DEFAULT_TAB_NAME;
		const details: BrowserPreludeDetails = { action: parsed.action, name };

		switch (parsed.action) {
			case "open":
				return await openBrowser(session, name, parsed, details, timeoutMs, context.signal);
			case "close":
				return await closeBrowser(session, name, parsed, details, timeoutMs, context.signal);
			case "tabs":
				details.value = listTabs();
				return toolResult(details).done();
			case "targets":
				return await listTargets(session, parsed, details, timeoutMs, context.signal);
			case "chromeDialogs":
				details.value = await listChromeDialogs();
				return toolResult(details).done();
			case "answerChromeDialog":
				if (parsed.dialog === undefined || parsed.button === undefined) {
					throw new ToolError("browser.answerChromeDialog() needs a popup id and a button name");
				}
				details.value = await answerChromeDialog(parsed.dialog, parsed.button);
				return toolResult(details).done();
			case "allowDownloads":
				return await allowDownloads(session, parsed, details, timeoutMs, context.signal);
			case "run":
			case "call":
				return await runBrowser(session, name, parsed, details, timeoutMs, context);
			case "act": {
				if (parsed.intent === undefined) throw new ToolError("tab.act() needs an intent");
				assertActEnabled(session, "tab.act");
				const options: TabActOptions = { dryRun: parsed.dry_run === true };
				if (parsed.fill !== undefined) options.fill = parsed.fill;
				if (parsed.select !== undefined) options.select = parsed.select;
				if (parsed.threshold !== undefined) options.threshold = parsed.threshold;
				const decision = await actInTab(session, name, parsed.intent, options, timeoutMs, context.signal);
				details.value = decision;
				return toolResult(details).text(describeActDecision(parsed.intent, decision)).done();
			}
			case "expect": {
				if (parsed.condition === undefined) throw new ToolError("tab.expect() needs a condition");
				assertActEnabled(session, "tab.expect");
				const verdict = await expectInTab(
					session,
					name,
					parsed.condition,
					parsed.threshold === undefined ? {} : { threshold: parsed.threshold },
					timeoutMs,
					context.signal,
					context.print && (text => context.print?.(`${text}\n`)),
				);
				details.value = verdict.pass;
				return toolResult(details).text(describeExpectVerdict(parsed.condition, verdict)).done();
			}
		}
	} catch (error) {
		if (error instanceof ToolAbortError) throw error;
		if (error instanceof Error && error.name === "AbortError") {
			throw new ToolAbortError();
		}
		throw error;
	}
}

/**
 * `parameters` with an object `app` (`{tern: false}`, `{relay: true, target}`, `{cdp_url}`, `{path, args}`), the
 * shape `app` had before it became one string, read as the string call that means the same: its `target` and
 * `args` go top-level unless given there too.
 */
function withStringApp(parameters: unknown): unknown {
	if (!isRecord(parameters) || !isRecord(parameters.app)) return parameters;
	const legacy = parameters.app;
	const { app: _, ...rest } = parameters;
	const cdpUrl = legacy.cdp_url ?? legacy.cdpUrl;
	let app: string | undefined;
	if (typeof cdpUrl === "string") app = cdpUrl;
	else if (typeof legacy.path === "string") app = legacy.path;
	else if (legacy.relay === true) app = "relay";
	else if (legacy.tern === true) app = "tern";
	else if (legacy.tern === false) app = "own";
	else if (legacy.relay === false) app = "auto";
	const normalized: Record<string, unknown> = { ...rest };
	if (app !== undefined) normalized.app = app;
	const argv = legacy.args ?? legacy.argv;
	if (normalized.argv === undefined && Array.isArray(argv)) normalized.argv = argv;
	if (normalized.target === undefined && typeof legacy.target === "string") normalized.target = legacy.target;
	return normalized;
}

/** An open's `viewport` as Puppeteer sizes a page. */
function puppeteerViewport(viewport: EmulationViewport): Viewport {
	return {
		width: viewport.width,
		height: viewport.height,
		deviceScaleFactor: viewport.scale,
		isMobile: viewport.isMobile,
		hasTouch: viewport.hasTouch,
	};
}

/**
 * Open (or reuse) a tab, falling back when the browser chosen automatically
 * cannot host it, and saying so in the result:
 * - A Tern PiP (not forced with `app: "tern"`) that Tern cannot show — no
 *   window, an unsupported platform, a refused or failed connection — goes to
 *   omp's own browser, as an open outside Tern would. Adopting a Tern block
 *   (`target`) never falls back: no other browser has that page.
 * - omp's WebKit host (not forced with `app: "webkit"`) that cannot start,
 *   cannot open its first tab, or could not be downloaded
 *   ({@link installWebKitForOpen}) goes to managed Chromium.
 * - A cmux surface (always an automatic choice) that fails to open goes to
 *   omp's own browser.
 *
 * A tab that already fell back keeps its browser.
 */
async function openBrowser(
	session: ToolSession,
	name: string,
	params: BrowserParams,
	details: BrowserPreludeDetails,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<AgentToolResult<unknown>> {
	const opener = tabOpener(session);
	const held = getTab(name);
	// Another agent's tab under the name is refused before an engine is installed or a browser discovered, and so is an
	// ancestor's that the open would close to reopen.
	if (held) claimTabName(held, opener, replacesTab(held, params) ? "replace" : "reuse");
	const webkitDownloadFailure = await installWebKitForOpen(session, params, signal);
	const resolved = await resolveBrowserKind(params, session);
	const autoTern = resolved.kind === "tern" && params.app !== "tern" && params.target === undefined;
	const autoWebKit = params.app !== "webkit";
	const existing = getTab(name);
	// cmux is only ever chosen automatically; a live cmux tab under the name stays there.
	const autoCmux = resolved.kind === "cmux" && existing?.kindTag !== "cmux";
	const existingKind = existing?.browser.kind;
	let kind = resolved;
	if (autoTern && existing && existing.kindTag !== "tern") {
		kind = existing.browser.kind;
	} else if (
		existingKind?.kind === "headless" &&
		params.headed === undefined &&
		(!params.insecure || existingKind.insecure) &&
		(resolved.kind === "headless" || (resolved.kind === "webkit" && autoWebKit))
	) {
		// Reopening a managed Chromium tab without `headed` keeps the window mode it opened in.
		kind = existingKind;
	} else if (resolved.kind === "webkit" && autoWebKit && existing) {
		// A tab that fell back to Chromium keeps it, as does one opened while the WebKit host was not installed.
		const chromium = chromiumKind(params, session);
		if (browserKey(existing.browser.kind) === browserKey(chromium)) kind = chromium;
	}
	// The relays this open may use, discovered once: one per Chrome profile running the omp extension.
	const relays =
		resolved.kind === "relay" &&
		((existingKind?.kind === "relay" && existingKind.cdpUrl !== resolved.cdpUrl) || params.target)
			? await relayEndpointsToSearch(resolved.cdpUrl, boundRelayUrl(params, session, resolved))
			: [];
	if (
		kind === resolved &&
		existingKind?.kind === "relay" &&
		resolved.kind === "relay" &&
		existingKind.cdpUrl !== resolved.cdpUrl &&
		!existingKind.windowsInstance &&
		!appNamesUrl(params) &&
		relays.includes(existingKind.cdpUrl)
	) {
		// Reopening by name keeps the live local relay (another Chrome profile's) the tab was adopted from: the open
		// would otherwise resolve the newest relay and refuse the name as bound to another browser. A relay that is
		// gone, a Windows relay seen from WSL, or an app naming a relay URL still resolves as before.
		kind = existingKind;
	}
	if (kind.kind === "relay" && params.target) {
		// With a relay per Chrome profile, the page `target` names may be open in another profile than the one a
		// new tab goes to: adopt it from the relay that lists it.
		if (relays.length > 1) {
			// The relay the tab would open in is searched first.
			const opensIn = kind.cdpUrl;
			const ordered = [opensIn, ...relays.filter(relay => relay !== opensIn)];
			const listing = await findRelayForTarget(ordered, params.target, signal);
			if (listing && listing !== opensIn) kind = { kind: "relay", cdpUrl: listing };
		}
	}
	const startedAt = performance.now();
	/** Why each browser tried before `kind` could not take the open. */
	const failures: Array<{ backend: "tern" | "webkit" | "cmux"; reason: string }> =
		webkitDownloadFailure === undefined ? [] : [{ backend: "webkit", reason: webkitDownloadFailure }];
	// The WebKit engine always checks HTTPS certificates and has no mobile or touch emulation: such an open needs Chromium.
	const chromiumOnly = params.insecure
		? "it cannot ignore invalid HTTPS certificates (insecure)"
		: params.viewport?.isMobile || params.viewport?.hasTouch
			? "it cannot emulate a mobile or touch viewport"
			: undefined;
	if (kind.kind === "webkit" && chromiumOnly && !autoWebKit) {
		throw new ToolError(`app: "webkit" cannot take this open: ${chromiumOnly}. Pass app: "chromium", or omit app.`);
	}
	for (;;) {
		if (kind.kind === "webkit" && chromiumOnly) {
			failures.push({ backend: "webkit", reason: chromiumOnly });
			kind = chromiumKind(params, session);
		}
		const opened = kind.kind === "webkit" ? "omp's WebKit browser" : "Chromium";
		const notes = failures.map(failure =>
			failure.backend === "tern"
				? `Tern cannot show a browser here (${failure.reason}); opened ${opened} instead. Pass app: "own" to skip Tern, or app: "tern" to require it.`
				: failure.backend === "cmux"
					? `cmux could not open a browser surface here (${failure.reason}); opened ${opened} instead. Pass app: "own" to skip cmux.`
					: `omp's WebKit browser could not take this open (${failure.reason}); opened Chromium instead. Pass app: "chromium" to skip it, or app: "webkit" to require it.`,
		);
		const remainingMs = Math.max(1, timeoutMs - (performance.now() - startedAt));
		try {
			return await openOnKind(session, opener, name, params, details, kind, remainingMs, notes, signal);
		} catch (error) {
			if (signal?.aborted) throw error;
			let next: BrowserKind;
			if (kind.kind === "tern" && autoTern && isTernUnavailable(error)) {
				failures.push({ backend: "tern", reason: error.message });
				next = ownBrowserKind(params, session);
			} else if (kind.kind === "webkit" && autoWebKit && error instanceof WebKitUnavailableError) {
				failures.push({ backend: "webkit", reason: error.message });
				next = chromiumKind(params, session);
			} else if (kind.kind === "cmux" && autoCmux && error instanceof CmuxUnavailableError) {
				failures.push({ backend: "cmux", reason: error.message });
				next = ownBrowserKind(params, session);
			} else {
				throw error;
			}
			// A Tern, WebKit or cmux tab under this name whose window or host went away still holds the
			// name: release that one (and only that one) so the next browser's tab can take it. Another
			// agent may have opened it meanwhile: that tab is not this open's to release.
			const stale = getTab(name);
			if (stale?.kindTag === kind.kind) {
				claimTabName(stale, opener, "replace");
				await releaseTab(name, { kill: false, timeoutMs }).catch(() => false);
			}
			logger.debug("Browser backend unavailable; falling back", {
				backend: kind.kind,
				next: next.kind,
				error: error.message,
			});
			kind = next;
		}
	}
}

/** Engine directories whose update failed in this process: their installed engine runs without another attempt. */
const failedWebKitUpdates = new Set<string>();

/**
 * Download omp's WebKit engine into its default location
 * ({@link webKitEngineToInstall}) before an open that needs it. A missing
 * engine is downloaded for an open with `app: "webkit"`, or one that otherwise
 * ends at managed Chromium (headless, or visible where released engines ship a
 * viewer) while Chromium itself would first be downloaded: with no browser
 * installed, omp's own engine comes before Chrome for Testing. An installed
 * engine is updated to ABKit's newest build before an open that would run it,
 * checked once per process. Like Chrome's download, it runs before the open's
 * deadline starts.
 *
 * Returns why an automatic download failed, for the open to go on to Chromium
 * saying so; for `app: "webkit"` a failed download throws. A failed update is
 * logged, and the open runs the engine already installed.
 */
async function installWebKitForOpen(
	session: ToolSession,
	params: BrowserParams,
	signal?: AbortSignal,
): Promise<string | undefined> {
	// The relay is the only browser: nothing omp runs itself needs installing (an explicit app throws at resolve).
	if (isRelayOnly()) return undefined;
	const explicit = params.app === "webkit";
	const pending = await webKitEngineToInstall({
		settingEnabled: explicit || cfgBrowserWebKit.get(session.settings),
		settingPath: cfgBrowserWebKitPath.get(session.settings),
	});
	if (pending === null) return undefined;
	const { engineDir } = pending;
	if (pending.installed) {
		if (failedWebKitUpdates.has(engineDir)) return undefined;
		if (!explicit && selectBrowserKind(params, session).kind !== "webkit") return undefined;
		try {
			await untilAborted(signal, () => installWebKitEngine(engineDir));
		} catch (error) {
			if (signal?.aborted) throw error;
			failedWebKitUpdates.add(engineDir);
			logger.warn("Could not update omp's WebKit engine; running the installed one", {
				engineDir,
				error: error instanceof Error ? error.message : String(error),
			});
		}
		return undefined;
	}
	if (!explicit) {
		const kind = selectBrowserKind(params, session);
		// Under the OS sandbox an automatic open never takes the WebKit engine ({@link ownBrowserKind}).
		if (kind.kind !== "headless" || params.app === "chromium" || sandboxEnabled(session.settings)) return undefined;
		if (!kind.headless && !VIEWER_PLATFORMS.includes(process.platform)) return undefined;
		if ((await chromiumAvailability()) === "installed") return undefined;
	}
	try {
		await untilAborted(signal, () => installWebKitEngine(engineDir));
		return undefined;
	} catch (error) {
		if (signal?.aborted) throw error;
		const cause = error instanceof Error ? error.message : String(error);
		if (explicit)
			throw new ToolError(`app: "webkit" requires omp's WebKit engine, which could not be downloaded: ${cause}`);
		return `its engine could not be downloaded: ${cause}`;
	}
}

function automaticWslRelay(kind: BrowserKind, session: ToolSession): RelayKind | undefined {
	if (kind.kind !== "relay" || configuredRelayUrl(session, process.env)?.trim()) return;
	return getWslNetworkingMode() === "mirrored" ? kind : undefined;
}

/**
 * The tab an open of `name` on `kind` reuses. Another agent's tab is refused (`claimTabName`), and so is a tab on
 * another browser, which the caller is told to close only when it is its own.
 */
function matchingTab(name: string, kind: BrowserKind, opener: TabOpener): TabSession | undefined {
	const existing = getTab(name);
	if (!existing) return undefined;
	if (browserKey(existing.browser.kind) === browserKey(kind)) {
		claimTabName(existing, opener, "reuse");
		return existing;
	}
	claimTabName(existing, opener, "replace");
	// No open gets back the containment of a tab from another sandbox state.
	const contained = [existing.browser.kind, kind].some(k => k.kind === "headless" && k.sandbox);
	throw new ToolError(
		`Tab ${JSON.stringify(name)} is bound to a different browser (${describeKind(existing.browser.kind)}, not ${describeKind(kind)}). Close it first${contained ? "" : ", or reopen it with the app and headed it was opened with"}.`,
	);
}

/**
 * Whether an open with `params` closes `tab` to reopen it, as far as the parameters alone tell: another browser for
 * an explicit `app: "webkit"`, worker-init options, or another dialog policy or domain list.
 */
function replacesTab(tab: TabSession, params: BrowserParams): boolean {
	return (
		(params.app === "webkit" && tab.kindTag !== "webkit") ||
		(params.init_scripts?.length ?? 0) > 0 ||
		params.downloads !== undefined ||
		params.user_agent !== undefined ||
		params.insecure === true ||
		(params.dialogs !== undefined && params.dialogs !== tab.dialogPolicy) ||
		(params.allowed_domains !== undefined && !sameAllowedDomains(params.allowed_domains, tab.allowedDomains))
	);
}

/**
 * The calling agent as `acquireTab` records and checks it: its owner ids and the live agents it descends from, by
 * their session keys. Those are the live agents whose current transcript tree holds the caller's, at any depth and
 * whatever happened to the agents between them (parked, revived, restored, or the ancestor resuming another
 * conversation), and, for agents without transcripts, the chain of live spawners (`parentSessionKey`). A registry id
 * alone proves nothing: ids are reused after an agent ends, and separate registries each hold a `Main`.
 */
function tabOpener(session: ToolSession): TabOpener {
	const ownerAgentId = session.getAgentId?.() ?? undefined;
	const ownerAgentKey = session.getAgentSession?.()?.instanceKey;
	const registry = session.agentRegistry ?? AgentRegistry.global();
	const ancestorAgentKeys: string[] = [];
	let ref = ownerAgentId === undefined ? undefined : registry.get(ownerAgentId);
	if (ref?.session?.instanceKey !== ownerAgentKey) ref = undefined;
	while (ref?.parentId !== undefined && ref.parentSessionKey !== undefined) {
		const key = ref.parentSessionKey;
		const parent = registry.get(ref.parentId);
		if (parent?.session?.instanceKey !== key || ancestorAgentKeys.includes(key)) break;
		ancestorAgentKeys.push(key);
		ref = parent;
	}
	const sessionFile = session.getSessionFile();
	if (sessionFile) {
		for (const agent of registry.list()) {
			const key = agent.session?.instanceKey;
			const file = agent.session?.sessionFile;
			if (!key || !file || file === sessionFile || key === ownerAgentKey || ancestorAgentKeys.includes(key))
				continue;
			if (sessionFileBelongsToRoot(sessionFile, file)) ancestorAgentKeys.push(key);
		}
	}
	return { ownerSessionId: tabOwnerId(session), ownerAgentId, ownerAgentKey, ancestorAgentKeys };
}

async function openOnKind(
	session: ToolSession,
	opener: TabOpener,
	name: string,
	params: BrowserParams,
	details: BrowserPreludeDetails,
	requested: BrowserKind,
	timeoutMs: number,
	notes: readonly string[],
	signal?: AbortSignal,
): Promise<AgentToolResult<unknown>> {
	// omp's Chromium launches contained by the OS sandbox while it is active, and is keyed by that containment.
	let kind = requested;
	if (requested.kind === "headless") {
		const { sandbox: _stale, ...chromium } = requested;
		const sandbox = await chromiumSandbox(session);
		kind = sandbox ? { ...chromium, sandbox } : chromium;
	}
	const downloadsPath = params.downloads === undefined ? undefined : resolveToCwd(params.downloads, session.cwd);
	details.browser = kind.kind;

	const wslRelay = automaticWslRelay(kind, session);
	const bound = getTab(name);
	// Another agent's tab is refused here, with the name read: a WSL relay probe below would otherwise advise closing it.
	if (bound) claimTabName(bound, opener, "reuse");
	// A name bound to a non-relay browser cannot match whatever discovery finds: fail before discovering.
	const boundKind = bound?.browser.kind;
	if (!wslRelay || (boundKind !== undefined && boundKind.kind !== "relay")) matchingTab(name, kind, opener);
	// Chrome's extension debugger API exposes no Security domain, so the relay cannot honor the override.
	if (params.insecure && kind.kind === "relay") {
		throw new ToolError(
			'insecure is not supported through the Chrome relay: the extension debugger API does not expose the CDP Security domain. Pass app: "chromium" to use omp\'s Chromium instead.',
		);
	}
	// Chrome never lets an extension choose where downloads go. Refused here, before an existing tab is closed to reopen.
	if (params.downloads !== undefined && kind.kind === "relay") {
		throw new ToolError(
			"The omp browser relay cannot point a tab's downloads at a folder: open the tab without `downloads`, and pass `{ dir, filename }` to tab.waitForDownload() to have each file named and moved; tab.downloads() reports where each file is.",
		);
	}

	// First browser use may have to download Chrome for Testing (~180 MB).
	// That is a one-time install, not part of the open, so it runs before the
	// deadline below starts: charged against the 30s default it timed out on
	// connections where installation alone exceeds that budget.
	// The download promise is module-cached, so a caller abort here leaves it
	// finishing in the background and the next open picks up the result.
	if (kind.kind === "headless") await untilAborted(signal, () => ensureChromiumExecutable());

	// The requested timeout must cover the *entire* open — browser
	// acquisition (CDP discovery/connect), queued tab acquisition, worker
	// creation, and navigation — not only `acquireTab`. Compose one deadline
	// from the caller signal and `params.timeout` and thread it through both
	// stages so a stalled acquisition rejects at the requested boundary.
	// Capture the deadline start as well: `acquireTab` counts its
	// worker-init time against this same budget via `deadlineStartMs`
	// instead of restarting the clock after acquisition.
	const deadlineStart = performance.now();
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const openSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	// The step in flight when the deadline fires; a timeout names it.
	let stage = wslRelay
		? "discovering the relay from WSL"
		: `launching or connecting to the browser (${describeKind(kind)})`;
	try {
		if (wslRelay) {
			kind = await resolveWslRelay(wslRelay, openSignal, boundKind?.kind === "relay" ? boundKind : undefined);
			matchingTab(name, kind, opener);
			stage = `launching or connecting to the browser (${describeKind(kind)})`;
		}
		const browser = await untilAborted(openSignal, () =>
			acquireBrowser(kind, {
				cwd: session.cwd,
				viewport: params.viewport ? puppeteerViewport(params.viewport) : undefined,
				signal: openSignal,
				settings: session.settings,
			}),
		);

		// Hold one open-acquisition lease across the whole tab acquisition.
		// A freshly-created browser sits in the registry at refCount 0 until a
		// tab takes a hold; without this lease an abort/timeout mid-acquisition
		// (or a sibling open of a different tab name on the same browser that
		// fails) could dispose it out from under this operation. The lease is
		// released exactly once — the success and failure paths are mutually
		// exclusive — transferring ownership to the published tab on success or
		// rolling the fresh browser back on failure.
		holdBrowser(browser);
		let result: AcquireTabResult;
		let relayNotice: string | null = null;
		try {
			// Read before the tab is acquired, so a cancel or the deadline landing during the read leaves no tab to close.
			if (kind.kind === "relay" && kind.windowsInstance === undefined) {
				stage = "reading the relay extension version";
				relayNotice = await relayExtensionNotice(normalizeConnectedCdpUrl(kind.cdpUrl), openSignal);
				throwIfAborted(openSignal);
			}
			stage = `opening tab ${JSON.stringify(name)}`;
			const initScripts = await untilAborted(openSignal, () =>
				resolveInitScriptSources(params.init_scripts, session.cwd),
			);
			// Worker-init options cannot be applied to a live tab: recycle it so the
			// reopened tab starts with them. The tab is read again here: the one checked
			// above may have closed since and another agent's taken the name.
			const recycled =
				initScripts.length > 0 ||
				params.downloads !== undefined ||
				params.user_agent !== undefined ||
				params.insecure === true
					? matchingTab(name, kind, opener)
					: undefined;
			if (recycled) {
				claimTabName(recycled, opener, "replace");
				stage = `closing tab ${JSON.stringify(name)} to reopen it`;
				await untilAborted(openSignal, () => releaseTab(name, { kill: false, timeoutMs }));
				stage = `opening tab ${JSON.stringify(name)}`;
			}
			result = await untilAborted(openSignal, () =>
				acquireTab(name, browser, {
					url: params.url,
					// Playwright's `networkidle` (no connections for 500 ms) is Puppeteer's `networkidle0`.
					waitUntil: params.wait_until === "networkidle" ? "networkidle0" : params.wait_until,
					viewport: params.viewport ? puppeteerViewport(params.viewport) : undefined,
					target: params.target,
					timeoutMs,
					deadlineStartMs: deadlineStart,
					dialogs: params.dialogs,
					allowedDomains: params.allowed_domains,
					initScripts,
					downloadsPath,
					userAgent: params.user_agent,
					insecure: params.insecure,
					visible: params.headed ?? !cfgBrowserHeadless.get(session.settings),
					signal: openSignal,
					...opener,
					// Omitted stays undefined: creation defaults it to false
					// while reuse by the owner leaves a set value alone.
					persist: params.persist,
				}),
			);
		} catch (error) {
			await releaseBrowser(browser, {
				kill: "subprocess" in browser && browser.subprocess !== undefined,
			});
			throw error;
		}
		await releaseBrowser(browser, { kill: false });
		// Opportunistic idle-close sweep for long turns that rarely settle:
		// close owned tabs idle past the timeout. Detached by design (same
		// as the orphan-target sweep on attach) — failures only log. Freeze
		// is deliberately NOT done here: freezing a sibling with an
		// in-flight run would stall it mid-execution, while turn_end is
		// race-free by construction (all tool results are paired).
		void sweepIdleOwnedTabs(session);

		const tab = result.tab;
		const url = tab.info.url;
		const title = tab.info.title ?? "";
		// Both the open line and the persisted Eval status use this display URL, which an Eval cell prints even when
		// it never shows the tab: query, fragment and userinfo are dropped, as redirects and signed links carry
		// tokens there. The full address stays readable through `tab.url()`.
		details.url = redactUrlForLog(url, "omit");
		details.viewport = tab.info.viewport;
		const verb = result.created ? "Opened" : "Reused";
		// One line: the tab and its browser, where it landed unless that is the URL the call asked for, and its title.
		let opened = `${verb} tab ${JSON.stringify(name)} on ${describeBrowser(tab)}`;
		if (!params.url || !sameAddress(params.url, url)) opened += `, at ${details.url}`;
		if (title) opened += `, titled ${JSON.stringify(title)}`;
		const lines = [
			opened,
			...(tab.backend === "tern" ? ternNotes(tab, params.viewport) : []),
			...notes,
			result.note,
			relayNotice,
		].filter((line): line is string => typeof line === "string");
		return toolResult(details).text(lines.join("\n")).done();
	} catch (error) {
		// Caller cancellation stays a ToolAbortError; the requested timeout
		// becomes a timeout ToolError naming the stalled step; anything else
		// passes through unchanged.
		if (signal?.aborted) throw error instanceof ToolAbortError ? error : new ToolAbortError();
		if (timeoutSignal.aborted) throw new ToolError(`Browser open timed out after ${timeoutMs}ms while ${stage}`);
		throw error;
	}
}

/**
 * The pages `target` can adopt, from the browser an open with `target` would drive: a Tern window's browser
 * blocks, the relay's Chrome pages, or the pages of an attached CDP endpoint. The relay and Tern are acquired as
 * an open does (the loopback relay starts on demand) and released again; a CDP endpoint answers its `/json` list.
 */
async function listTargets(
	session: ToolSession,
	params: BrowserParams,
	details: BrowserPreludeDetails,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<AgentToolResult<unknown>> {
	// Resolve as an open naming a target: inside Tern that selects Tern even when the `browser.tern` setting is off.
	const resolved = await resolveBrowserKind({ ...params, target: params.target ?? "" }, session);
	if (resolved.kind !== "tern" && resolved.kind !== "relay" && resolved.kind !== "connected") {
		throw new ToolError(
			`No pages to adopt here (the browser would be ${describeKind(resolved)}): targets exist only inside a Tern pane (its browser blocks), with the omp relay (app: "relay" or the browser.relay setting), or at a CDP endpoint (app: "http://127.0.0.1:9222" or the browser.cdpUrl setting).`,
		);
	}
	details.browser = resolved.kind;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const listSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	try {
		const wslRelay = automaticWslRelay(resolved, session);
		const kind = wslRelay ? await resolveWslRelay(wslRelay, listSignal) : resolved;
		if (kind.kind === "connected") {
			const cdpUrl = normalizeConnectedCdpUrl(kind.cdpUrl);
			const targets = await untilAborted(listSignal, () => listCdpTargets(cdpUrl, listSignal));
			details.value = targets;
			return toolResult(details)
				.text(describeCdpTargets(targets, `Pages at ${cdpUrl}`))
				.done();
		}
		const browser = await untilAborted(listSignal, () =>
			acquireBrowser(kind, { cwd: session.cwd, signal: listSignal }),
		);
		holdBrowser(browser);
		try {
			let targets: TernTarget[] | CdpTarget[];
			let text: string;
			if (kind.kind === "relay") {
				({ targets, text } = await untilAborted(listSignal, () =>
					listRelayPages(kind.cdpUrl, boundRelayUrl(params, session, kind), listSignal),
				));
			} else if ("tern" in browser) {
				const blocks = await listTernBlocks(browser.tern, { timeoutMs, signal: listSignal });
				const taken = ternBlocksTaken();
				targets = ternTargets(blocks, taken);
				text = describeTernTargets(blocks, taken);
			} else {
				throw new ToolError(`${describeKind(kind)} has no pages to adopt.`);
			}
			details.value = targets;
			return toolResult(details).text(text).done();
		} finally {
			await releaseBrowser(browser, { kill: false });
		}
	} catch (error) {
		if (signal?.aborted) throw error instanceof ToolAbortError ? error : new ToolAbortError();
		if (timeoutSignal.aborted) throw new ToolError(`Listing browser targets timed out after ${timeoutMs}ms`);
		throw error;
	}
}

/**
 * Let `params.origin` start several downloads in the user's Chrome without its "download multiple files" prompt:
 * the relay sets Chrome's automatic-downloads setting for the site. Only the relay reaches Chrome's settings.
 */
async function allowDownloads(
	session: ToolSession,
	params: BrowserParams,
	details: BrowserPreludeDetails,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<AgentToolResult<unknown>> {
	let origin = "null";
	try {
		origin = new URL(params.origin ?? "").origin;
	} catch {}
	if (origin === "null") {
		throw new ToolError(
			`browser.allowDownloads() expects a site, such as "https://bank.example", got ${JSON.stringify(params.origin ?? "")}`,
		);
	}
	const resolved = await resolveBrowserKind(params, session);
	if (resolved.kind !== "relay") {
		throw new ToolError(
			`browser.allowDownloads() sets the user's Chrome's automatic-downloads setting through the omp relay (app: "relay"); ${describeKind(resolved)} asks nobody before a download, so it has no such setting.`,
		);
	}
	details.browser = resolved.kind;
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const callSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	try {
		const wslRelay = automaticWslRelay(resolved, session);
		const kind = wslRelay ? await resolveWslRelay(wslRelay, callSignal) : resolved;
		const handle = await untilAborted(callSignal, () =>
			acquireBrowser(kind, { cwd: session.cwd, signal: callSignal }),
		);
		holdBrowser(handle);
		try {
			if (!("browser" in handle)) throw new ToolError(`${describeKind(kind)} has no download settings.`);
			const connection = browserConnection(handle.browser);
			// Puppeteer's protocol map cannot express the relay-private method; the send signature is otherwise the same.
			const send = connection.send as unknown as (
				this: typeof connection,
				method: string,
				params: Record<string, unknown>,
			) => Promise<unknown>;
			const reply = await untilAborted(callSignal, () => send.call(connection, "OMP.allowDownloads", { origin }));
			const settings = isRecord(reply) && Array.isArray(reply.settings) ? reply.settings : [];
			details.value = settings;
			const unknown = settings.some(setting => isRecord(setting) && setting.setting === null);
			const blocked = settings.some(setting => isRecord(setting) && setting.setting === "block");
			const text = blocked
				? `Chrome still blocks ${origin} from starting several downloads: a policy holds the setting.`
				: unknown
					? `Chrome exposes no content settings to the omp extension in this browser, so omp could not change the setting for ${origin}; run \`omp browser-relay install\` and reload the extension in chrome://extensions.`
					: `${origin} may now download several files without Chrome's "download multiple files" prompt.`;
			return toolResult(details).text(text).done();
		} finally {
			await releaseBrowser(handle, { kill: false });
		}
	} catch (error) {
		if (signal?.aborted) throw error instanceof ToolAbortError ? error : new ToolAbortError();
		if (timeoutSignal.aborted) throw new ToolError(`browser.allowDownloads() timed out after ${timeoutMs}ms`);
		throw error;
	}
}

/** Whether `app` names a browser by URL (a CDP endpoint, or a relay's URL). */
function appNamesUrl(params: BrowserParams): boolean {
	return params.app !== undefined && URL_SCHEME.test(params.app);
}

/**
 * The one relay an open or a listing is bound to: the configured relay URL (or a side panel's), else the relay
 * `app` names by URL. Undefined looks in every running relay.
 */
function boundRelayUrl(params: BrowserParams, session: ToolSession, relay: RelayKind): string | undefined {
	const configured = configuredRelayUrl(session, process.env)?.trim();
	if (configured) return configured;
	return appNamesUrl(params) ? relay.cdpUrl : undefined;
}

/**
 * The pages `target` can adopt from the relays an open looks in. One relay lists its Chrome pages as before; with
 * several (one per Chrome profile running the omp extension) each is listed under its URL and every page carries
 * its `relay`, since the default relay alone hides the other profiles' pages.
 */
async function listRelayPages(
	preferred: string,
	configuredUrl: string | undefined,
	signal: AbortSignal,
): Promise<{ targets: CdpTarget[]; text: string }> {
	const relays = await relayEndpointsToSearch(preferred, configuredUrl);
	if (relays.length <= 1) {
		const targets = await listCdpTargets(preferred, signal);
		return { targets, text: describeCdpTargets(targets, "Chrome pages via the relay") };
	}
	const listings = await Promise.all(
		relays.map(async relay => {
			try {
				return { relay, targets: await listCdpTargetEntries(relay, signal), answering: true };
			} catch (error) {
				throwIfAborted(signal);
				if (relay === preferred) throw error;
				return { relay, targets: [], answering: false };
			}
		}),
	);
	const targets: CdpTarget[] = [];
	const lines = [
		`Chrome pages via the relay. ${relays.length} relays are running, one per Chrome profile with the omp extension: target adopts a page from any of them, and a new tab opens in the first unless app is another relay's URL.`,
	];
	for (const { relay, pages: listed, answering } of dedupeRelayTargets(listings)) {
		for (const page of listed) targets.push({ ...page, relay });
		const source = `relay ${relay}${relay === preferred ? " (new tabs open here)" : ""}`;
		lines.push(
			`- ${answering ? describeCdpTargets(listed, source).replace(/\n/g, "\n  ") : `${source}: not answering.`}`,
		);
	}
	return { targets, text: lines.join("\n") };
}

async function closeBrowser(
	session: ToolSession,
	name: string,
	params: BrowserParams,
	details: BrowserPreludeDetails,
	timeoutMs: number,
	signal?: AbortSignal,
): Promise<AgentToolResult<unknown>> {
	const kill = !!params.kill;
	if (params.all) {
		// Only the caller's own tabs: another agent's tabs (a parent's, a sibling's)
		// are reaped when that agent disposes. No owner (SDK callers) keeps the
		// process-wide release.
		const ownerId = tabOwnerId(session);
		const count = await untilAborted(signal, () =>
			ownerId ? releaseTabsForOwner(ownerId, { kill, timeoutMs }) : releaseAllTabs({ kill, timeoutMs }),
		);
		const text = `Released ${count} managed tab${count === 1 ? "" : "s"}`;
		return toolResult(details).text(text).done();
	}
	const closed = await untilAborted(signal, () => releaseTab(name, { kill, timeoutMs }));
	const text = closed ? `Released managed tab ${JSON.stringify(name)}` : `No tab named ${JSON.stringify(name)}`;
	return toolResult(details).text(text).done();
}

function resolveBrowserRunCode(params: BrowserParams): string {
	const code = params.code?.trim();
	const fn = params.fn?.trim();
	if ((code === undefined || code.length === 0) === (fn === undefined || fn.length === 0)) {
		throw new ToolError("Action 'run' requires exactly one of 'code' or 'fn'.");
	}
	if (fn !== undefined && fn.length > 0) {
		return renderFunctionRun(fn, BROWSER_RUN_SCOPE, params.args ?? []);
	}
	return code ?? "";
}

async function runBrowser(
	session: ToolSession,
	name: string,
	params: BrowserParams,
	details: BrowserPreludeDetails,
	timeoutMs: number,
	context: EvalPreludeContext,
): Promise<AgentToolResult<unknown>> {
	const { signal, print } = context;
	const callChain = params.action === "call" ? (params.chain ?? []) : undefined;
	let code: string | undefined;
	if (callChain !== undefined) {
		parseTabCall(callChain);
	} else {
		code = resolveBrowserRunCode(params);
	}
	const tab = getTab(name);
	if (tab) {
		details.browser = tab.browser.kind.kind;
		details.url = tab.info.url;
	}

	const onNotice = print && ((text: string) => print(`${text}\n`));
	const { displays, returnValue, screenshots } = await runInTab(
		name,
		callChain !== undefined
			? {
					callChain,
					timeoutMs,
					signal,
					session,
					waitsForDownload: callChain[0]?.method === "waitForDownload",
					onNotice,
				}
			: {
					code: code!,
					timeoutMs,
					signal,
					session,
					onNotice,
				},
	);

	if (screenshots.length) details.screenshots = screenshots;

	if (returnValue !== undefined) details.value = returnValue;
	const content = [...displays];
	const textOnly = content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map(part => part.text)
		.join("\n");
	// Final defense at the host-result boundary: a single run can display
	// tens of KB (large JSON returns, dumped observations). Cap the combined
	// text inline; the full text stays recoverable via the artifact footer
	// when allocation succeeds.
	const cappedText = await enforceInlineByteCap(textOnly, {
		saveArtifact: full => saveOutputArtifact(session, full),
	});
	const nonText = content.filter(part => part.type !== "text");
	if (cappedText.length === 0) return toolResult(details).content(nonText).done();
	return toolResult(details)
		.content([...nonText, { type: "text", text: cappedText }])
		.done();
}

function describeBrowser(tab: TabSession): string {
	if (tab.backend === "tern") {
		const adopted = tab.ternTab.adopted;
		if (!adopted) return `Tern browser picture-in-picture (pane ${tab.browser.kind.pane})`;
		return `the user's Tern browser block ${adopted.block} (${adopted.owner === null ? "docked" : "picture-in-picture"})`;
	}
	if (tab.backend === "webkit") {
		return tab.browser.webkit.isShown(tab.ternTab.block)
			? "omp's WebKit browser (in a window)"
			: "omp's headless WebKit browser";
	}
	const handle = tab.browser;
	if (!("browser" in handle)) {
		return `cmux browser (${handle.kind.surface ?? "split"})`;
	}
	switch (handle.kind.kind) {
		case "headless":
			return handle.kind.headless
				? `omp's headless Chromium${handle.sharedDaemon ? " (shared)" : ""}`
				: `omp's Chromium (in a window${handle.sharedDaemon ? ", shared" : ""})`;
		case "spawned":
			return `spawned ${handle.kind.path} (pid ${handle.pid ?? "?"})`;
		case "connected":
			return `connected ${handle.cdpUrl ?? handle.kind.cdpUrl}`;
		case "relay":
			return `relay ${handle.cdpUrl ?? handle.kind.cdpUrl}`;
	}
}

/** Where a Tern tab's page is for the user: whose block it is, whether it is on screen, and whether it got the size asked for. */
function ternNotes(tab: TernTabSession, requested: { width: number; height: number } | undefined): string[] {
	const notes: string[] = [];
	const adopted = tab.ternTab.adopted;
	// Tern sizes a PiP to fit its pane: the page may get less room than the open asked for.
	const actual = tab.info.viewport;
	if (
		!adopted &&
		requested &&
		actual &&
		(Math.abs(actual.width - requested.width) > 1 || Math.abs(actual.height - requested.height) > 1)
	) {
		notes.push(
			`Tern sized the picture-in-picture ${Math.round(actual.width)}x${Math.round(actual.height)}, not the requested ${requested.width}x${requested.height}; pass app: "own" for a page at exactly that size.`,
		);
	}
	if (adopted) {
		notes.push(
			`This is the user's own Tern browser block ${adopted.block} (${JSON.stringify(tab.info.title ?? "")} at ${tab.info.url}); closing the tab releases it to the user without closing it.`,
		);
	}
	if (tab.ternTab.shown === false) {
		notes.push(
			adopted
				? `Not on screen: the user is viewing another Tern tab or session. Block ${adopted.block} shows once they switch to the tab holding it; tell them where it is.`
				: `Not on screen: the user hid pictures in picture (⌃⌥⌘P), or this Tern shows them only in the tab holding this omp pane (block ${tab.browser.kind.pane}); tell them where it is.`,
		);
	}
	return notes;
}

function describeKind(kind: BrowserKind): string {
	switch (kind.kind) {
		case "headless":
			return `managed Chromium (${kind.headless ? "headless" : "in a window"}${kind.sandbox ? `, sandboxed for ${kind.sandbox.workspace} with network ${kind.sandbox.network}` : ""})`;
		case "spawned":
			return `spawned:${kind.path}`;
		case "connected":
			return `connected:${kind.cdpUrl}`;
		case "relay":
			return browserKey(kind);
		case "cmux":
			return `cmux:${kind.surface ?? "split"}`;
		case "tern":
			return `tern:pane ${kind.pane}`;
		case "webkit":
			return "omp's headless WebKit";
	}
}
