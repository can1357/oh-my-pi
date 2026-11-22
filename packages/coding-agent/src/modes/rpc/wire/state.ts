/**
 * Wire definitions for session state snapshots and command results.
 *
 * Fields wrapped in `absentAs` were added after the first protocol release (or
 * are informational); decoders substitute the default when an older server
 * omits them.
 */
import { absentAs, doc, type WireDefs } from "./dsl";

const JSON_OBJECT = "Record<string, unknown>";

export const stateDefs = {
	QueueMode: "'all' | 'one-at-a-time'",
	InterruptMode: "'immediate' | 'wait'",
	StreamingBehavior: "'steer' | 'followUp'",
	QueuedMessageQueue: "'steering' | 'followUp'",
	CacheWarmingMode: "'off' | 'streaming' | 'idle'",
	MessageUpdates: doc(
		"'full' | 'delta'",
		"`set_event_filter` projection: `delta` replaces the accumulated snapshots with the block a start/end event touches.",
	),
	TodoStatus: "'pending' | 'in_progress' | 'completed' | 'abandoned'",
	GoalOp: "'get' | 'create' | 'resume' | 'pause' | 'drop'",
	GoalStatus: "'active' | 'paused' | 'budget-limited' | 'complete' | 'dropped'",
	SlashCommandSource: "'builtin' | 'skill' | 'extension' | 'custom' | 'mcp_prompt' | 'file'",
	SubagentSubscriptionLevel: doc(
		"'off' | 'progress' | 'events'",
		"Forwarded subagent frames: none, lifecycle and progress, or also raw session events.",
	),
	AgentSource: "'bundled' | 'user' | 'project'",
	SubagentStatus: "'pending' | 'running' | 'completed' | 'failed' | 'aborted'",

	TodoItem: {
		content: "string",
		status: "TodoStatus",
		"details?": "string",
		"notes?": "string[]",
	},
	TodoPhase: { name: "string", tasks: "TodoItem[]" },
	ContextUsage: { tokens: "number.integer", contextWindow: "number.integer", percent: "number" },
	QueuedMessagesState: doc(
		{
			steering: "string[]",
			followUp: "string[]",
			liveSteered: absentAs(
				doc(
					"number.integer",
					"Leading `steering` entries the agent already took (live steering inside the streaming response, or steering on its way into the next request); `remove_queued_message` cannot reach them.",
				),
				0,
			),
		},
		"Displayable queue-chip text for pending user-authored messages; accepted verbatim by `remove_queued_message`. Input the agent already took leads its list until the transcript records it.",
	),
	ToolDescriptor: { name: "string", description: "string", "parameters?": "unknown", "examples?": "unknown[]" },
	Goal: doc(
		{
			id: "string",
			objective: "string",
			status: "GoalStatus",
			"tokenBudget?": "number.integer",
			tokensUsed: "number.integer",
			timeUsedSeconds: "number",
			createdAt: "number.integer",
			updatedAt: "number.integer",
		},
		"A tracked goal: its objective, lifecycle status, and resource accounting.",
	),
	GoalModeState: doc(
		{ enabled: "boolean", mode: "'active' | 'exiting'", "reason?": "'completed'", goal: "Goal" },
		'Session goal mode; `mode` is `"exiting"` while a completed goal unwinds.',
	),
	GoalResult: doc(
		{ goal: "Goal | null", state: "GoalModeState | null" },
		"Outcome of every `goal` op; both fields are null when the session has no goal.",
	),
	LoopIterationsLimit: doc(
		{ kind: "'iterations'", initial: "number.integer", remaining: "number.integer" },
		"A loop bounded by a count of automatic iterations.",
	),
	LoopDurationLimit: doc(
		{ kind: "'duration'", durationMs: "number.integer", deadlineMs: "number.integer" },
		"A loop bounded by time; `deadlineMs` is epoch milliseconds.",
	),
	LoopLimit: doc(
		"LoopIterationsLimit | LoopDurationLimit",
		"A loop's budget, discriminated by `kind`: iterations left, or a deadline.",
	),
	LoopCondition: doc(
		{ command: "string", until: "boolean" },
		"`--while`/`--until` gate: `until` continues while the command fails, otherwise while it succeeds.",
	),
	LoopState: doc(
		{ state: "'waiting' | 'running' | 'paused'", "limit?": "LoopLimit", "condition?": "LoopCondition" },
		"Loop mode: `waiting` for its first prompt, `running` its prompt, or `paused` until the next host prompt.",
	),
	SlowModeScope: doc(
		"'session' | 'global'",
		"Where `/slow` lives: persisted config shared by every session, or this session's flex tier.",
	),
	UsageLimitLowPriority: doc(
		{
			stage: "'low_priority'",
			resetsAtSec: doc("number", "Epoch seconds when the limit that was hit resets."),
			"allowanceLeftPercent?": doc(
				"number.integer",
				"Percent of the low-priority allowance still available, when reported.",
			),
		},
		"Requests are served on the provider's low-priority (slow) lane.",
	),
	UsageLimitWrapUp: doc(
		{
			stage: "'wrap_up'",
			"resetsAtSec?": doc("number", "Epoch seconds when the limit that was hit resets, if reported."),
			extraUsage: doc("boolean", "Whether paid extra usage serves requests once the allowance is spent."),
		},
		"Requests run on a short wrap-up allowance past the limit.",
	),
	UsageLimitState: doc(
		"UsageLimitLowPriority | UsageLimitWrapUp",
		"Provider-neutral state of an account past its usage limit, discriminated by `stage`.",
	),
	AdvisorStatus: doc(
		"'running' | 'paused' | 'quota_exhausted' | 'error' | 'no_model'",
		"`paused`: turned off in the advisor roster (`enabled: false`). The process-wide `/pause` gate is not an advisor status.",
	),
	AdvisorModel: doc(
		{ provider: "string", id: "string" },
		"The model an advisor runs on, by provider and id only; transport fields such as headers are never sent.",
	),
	AdvisorInfo: doc(
		{
			name: "string",
			status: "AdvisorStatus",
			"model?": doc(
				"AdvisorModel",
				"The model that reviews the turns. Present exactly when a live runtime is attached, including while `status` is `error` or `quota_exhausted`, where the advisor cannot review; absent when no runtime is attached.",
			),
		},
		"One configured advisor: its name, runtime status, and resolved model.",
	),
	SessionState: {
		"model?": "ModelInfo",
		"thinkingLevel?": "ThinkingLevel",
		"configuredThinkingLevel?": doc(
			"ConfiguredThinkingLevel",
			"The user's thinking selector: `auto` while auto mode picks the effort, else `thinkingLevel`.",
		),
		"thinkingLevels?": doc(
			"ConfiguredThinkingLevel[]",
			"Selectors the active model accepts, as omp's thinking selector lists them: `off`, `auto`, then its efforts.",
		),
		isStreaming: absentAs("boolean", false),
		isCompacting: absentAs("boolean", false),
		steeringMode: absentAs("QueueMode", "one-at-a-time"),
		followUpMode: absentAs("QueueMode", "one-at-a-time"),
		interruptMode: absentAs("InterruptMode", "immediate"),
		"continueShortcuts?": doc(
			"string[]",
			"Texts that, submitted alone, are omp's continue shortcut: clients send `resume` instead of a prompt. Absent from hosts that predate it, where they are `.` and `c`.",
		),
		"sessionFile?": "string",
		sessionId: "string",
		"sessionName?": "string",
		autoCompactionEnabled: absentAs("boolean", false),
		fastModeEnabled: absentAs("boolean", false),
		fastModeActive: absentAs("boolean", false),
		planModeEnabled: absentAs(doc("boolean", "Plan mode is on; `/plan on` and `/plan off` switch it."), false),
		"fastModeSupported?": doc(
			"boolean",
			"Turning Fast on for the active model changes its requests, otherwise `set_fast_mode` refuses to enable it. An Anthropic-compatible host supports it when its resolved compat marks it first-party (`firstPartyProvider`); a model whose compat forces Fast (`fastMode`) sends it on every request, so it reports no support. Turning Fast off does not depend on it: `fastModeEnabled` can stay true on a model without support. Absent from hosts that predate it, where support is unknown.",
		),
		extendedContextEnabled: absentAs(doc("boolean", "Larger context windows are on (`/extended-context`)."), false),
		computerActive: absentAs(doc("boolean", "Computer use is loaded in this session (`/computer`)."), false),
		dictationAvailable: absentAs(
			doc(
				"boolean",
				"`dictation_start` can start: speech-to-text is on (`stt.enabled`) and, in offline mode, a `modelRoles.dictation` model matches the session provider.",
			),
			false,
		),
		slowModeSupported: absentAs(doc("boolean", "`/slow` applies to the active model."), false),
		slowModeEnabled: absentAs(
			doc("boolean", "`/slow` is on for the active model; always `false` when `slowModeSupported` is `false`."),
			false,
		),
		"slowModeScope?": doc("SlowModeScope", "Where the active model's `/slow` lives; absent when unsupported."),
		"usageLimit?": doc(
			"UsageLimitState",
			"Usage-limit stage of the active model's account; absent outside wrap-up and low priority.",
		),
		advisorEnabled: absentAs(
			doc("boolean", "The advisor setting is on for this session, even when no advisor model resolved."),
			false,
		),
		advisors: absentAs(
			doc(
				"AdvisorInfo[]",
				"Every configured advisor, including ones without a live runtime; empty while `advisorEnabled` is false.",
			),
			[],
		),
		tokensPerSecond: absentAs("number | null", null),
		messageCount: absentAs("number.integer", 0),
		queuedMessageCount: absentAs("number.integer", 0),
		hasPendingAsyncWork: absentAs(
			doc(
				"boolean",
				"Background jobs, their deliveries, child agents or queued peer messages can still wake the session.",
			),
			false,
		),
		isSettled: absentAs(
			doc("boolean", "Idle with nothing queued or pending; same predicate as `session_settled`."),
			false,
		),
		queuedMessages: absentAs("QueuedMessagesState", { steering: [], followUp: [], liveSteered: 0 }),
		todoPhases: absentAs("TodoPhase[]", []),
		systemPrompt: absentAs(doc("string[]", "System prompt sections, for session dumps."), []),
		dumpTools: absentAs("ToolDescriptor[]", []),
		"contextUsage?": "ContextUsage",
		goal: absentAs(doc("GoalModeState | null", "Current goal mode; null when the session has no goal."), null),
		loop: absentAs(doc("LoopState | null", "Loop mode; null when off. `/loop` switches it."), null),
		"sandbox?": doc(
			"SandboxSummary",
			"Sandbox status of the session's workspace; absent on servers without the sandbox commands.",
		),
	},

	PublishedShellJob: {
		id: "string",
		token: "number.integer",
		label: "string",
		"pid?": "number.integer",
		"deadlineAt?": "number",
		observeOnly: "boolean",
		streams: "boolean",
	},
	BashResult: {
		"backgroundJobs?": doc("PublishedShellJob[]", "Jobs the command left running, independent of its own exit code."),
		output: "string",
		"exitCode?": "number.integer",
		cancelled: "boolean",
		"timedOut?": "boolean",
		"outputIncomplete?": doc(
			"boolean",
			"The shell stopped delivering output before the command's output ended, so `output` lacks its tail; `exitCode` is still the command's own.",
		),
		truncated: "boolean",
		totalLines: "number.integer",
		totalBytes: "number.integer",
		outputLines: "number.integer",
		outputBytes: "number.integer",
		"artifactId?": "string",
		"artifactElidedBytes?": "number.integer",
		"elidedBytes?": doc(
			"number.integer",
			"Bytes dropped from the middle of `output`, which keeps the head and tail.",
		),
		"elidedLines?": doc("number.integer", "Lines dropped from the middle of `output`."),
		"columnDroppedBytes?": doc(
			"number.integer",
			"Bytes the per-line column cap cut from `output`, across all lines.",
		),
		"columnTruncatedLines?": doc(
			"number.integer",
			"Lines of `output` the per-line column cap cut; the artifact holds them whole.",
		),
		"columnTruncatedRange?": doc(
			"LineRange",
			"First and last lines the column cap cut, numbered as in the artifact; absent when the numbering cannot match it.",
		),
		"columnMax?": doc("number.integer", "The per-line column cap in UTF-8 bytes, set when it cut a line."),
		"artifactError?": JSON_OBJECT,
		"minimized?": JSON_OBJECT,
		"workingDir?": "string",
		"movedCwd?": doc(
			"boolean",
			"The command ended in another directory than it started in; the next command starts in its own cwd.",
		),
		"errexit?": doc("boolean", "The command ended with `set -e` on; the next command starts with it off."),
		"exited?": doc(
			"boolean",
			"The command ended through `exit` or `set -e`: the termination path, not a claim about what was left; a trailing `exit` sets it too.",
		),
		"images?": "ImageContent[]",
		"trace?": doc(
			JSON_OBJECT,
			"The embedded shell's final `ShellTrace` of the run; only when the caller asked for one.",
		),
		"fork?": doc(
			"ShellForkOutcome",
			"Set when the command overlapped another one on the session's persistent shell and ran in a fork of it.",
		),
		"sandbox?": doc("SandboxResultMeta", "Present when the command ran inside the OS sandbox."),
	},
	ShellForkOutcome: {
		carried: doc(
			"boolean",
			"What the command set carried back into the session's shell; `false`: it stayed in the fork.",
		),
		jobs: doc(
			"boolean",
			"It left background jobs running in the fork, where later commands' `jobs`, `wait` and `%N` miss them.",
		),
	},
	SandboxResultMeta: {
		backend: "string",
		mode: "SandboxMode",
		network: "SandboxNetworkMode",
		"blockedHosts?": doc(
			"string[]",
			"Hosts the egress proxy refused during this command, by time; refusals attributed to other commands are left out.",
		),
		"ownBlockedHosts?": doc(
			"string[]",
			"Hosts the egress proxy refused to this command's own requests (by its proxy credentials or its own proxy port), even when it succeeded.",
		),
		"denied?": doc("boolean", "The output looks like a filesystem denial by the sandbox."),
		"networkOff?": doc(
			"boolean",
			"The network is off (`deny`) and the output shows a failed name resolution or refused connection.",
		),
		"startFailed?": doc(
			"boolean",
			"Windows: a program could not start under the sandbox: exit code 0xC0000142 (STATUS_DLL_INIT_FAILED), or the MSYS/Cygwin runtime's own fatal error.",
		),
	},
	LineRange: { first: "number.integer", last: "number.integer" },
	FastModeResult: { enabled: "boolean", active: "boolean" },
	CompactionResult: {
		summary: "string",
		"shortSummary?": "string",
		firstKeptEntryId: "string",
		tokensBefore: "number.integer",
		"details?": "unknown",
		"preserveData?": JSON_OBJECT,
		"providerReplayThroughEntryId?": "string",
	},
	ModelPickerRole: doc(
		{
			role: "string",
			label: doc("string", "The role's display tag."),
			"auto?": doc("boolean", "Auto-selected: the role has no configured model."),
		},
		"A role a model holds, as picker rows chip it.",
	),
	ModelPickerRow: doc(
		{
			provider: "string",
			id: "string",
			name: "string",
			"role?": doc("string", "The quick role this row applies (`@` search); pass it to `set_model`."),
			"roles?": doc("ModelPickerRole[]", "Visible roles the model holds, built-in order first."),
			"thinking?": doc(
				"ConfiguredThinkingLevel[]",
				"Steps of the model's thinking slider, low to high: `auto`, `off`, then its efforts. Absent when it has no effort to pick.",
			),
			"thinkingLevel?": doc(
				"ConfiguredThinkingLevel",
				"Model rows: the session's level as this model would run it (the untouched slider). Quick-role rows: the role's explicit level, which `set_model` should carry.",
			),
			"overContext?": doc("boolean", "The session's context exceeds the model's window."),
			"current?": doc("boolean", "The session runs this row: its model, or under `@` its active quick role."),
		},
		"One row of omp's session model picker.",
	),
	ModelPickerResult: {
		rows: "ModelPickerRow[]",
		recent: doc(
			"number.integer",
			"Leading rows that are recently used or role-held (the picker's Recent block); 0 when there is no such split.",
		),
		total: doc("number.integer", "Matching rows before `limit`."),
	},
	ModelCycleResult: { model: "ModelInfo", "thinkingLevel?": "ThinkingLevel", isScoped: "boolean" },
	ThinkingLevelCycleResult: { level: "Effort" },
	CancellationResult: { cancelled: "boolean" },
	OpenSessionResult: doc(
		{ cancelled: "boolean", resumed: "boolean", sessionId: "string", "sessionFile?": "string" },
		"`open_session` outcome; `resumed` is false when a fresh session was started.",
	),
	RemoveQueuedMessageResult: {
		removed: "boolean",
		"images?": doc("ImageContent[]", "The removed message's images, so the client can restore them with its text."),
		"imagesDropped?": doc(
			"boolean",
			"Only ever `true`: the images exceeded the transport limit and were omitted; the removal still happened.",
		),
	},
	PromoteQueuedMessageResult: { promoted: "boolean" },
	RestoredQueuedMessage: doc(
		{ text: "string", "richText?": "unknown", "images?": "ImageContent[]", "audios?": "AudioContent[]" },
		"Queued user content withdrawn from the queue, as the editor would restore it.",
	),
	AbortAndRestoreQueueResult: doc(
		{
			steering: "RestoredQueuedMessage[]",
			followUp: "RestoredQueuedMessage[]",
			"imagesDropped?": doc(
				"boolean",
				"Only ever `true`: the full result exceeded the transport limit and every `images` was omitted.",
			),
			"truncated?": doc(
				"boolean",
				"Only ever `true`: even the text-only result exceeded the limit, so only an oldest-first prefix is listed.",
			),
		},
		"User-authored queued input withdrawn before the abort, oldest first.",
	),
	BranchMessage: { entryId: "string", text: "string" },
	BranchResult: { text: "string", cancelled: "boolean" },
	NavigateTreeResult: {
		cancelled: "boolean",
		"aborted?": doc("boolean", "Only ever `true`: `abort_branch_summary` stopped the summary; nothing moved."),
		"editorText?": doc(
			"string",
			"The target was a user message: its text, for the editor; the leaf moved to its parent.",
		),
	},
	TokenUsage: {
		input: "number.integer",
		output: "number.integer",
		reasoning: absentAs("number.integer", 0),
		cacheRead: "number.integer",
		cacheWrite: "number.integer",
		total: "number.integer",
	},
	SessionCredits: { cost: "number", committedCost: "number", acuCost: "number" },
	SessionAiu: {
		nano: doc("number", "Reported charge in nano-AIU (1e9 = 1 AI credit)."),
		unknownCalls: doc(
			"number.integer",
			"Calls whose billing frame never arrived; positive makes `nano` a lower bound.",
		),
	},
	SessionStats: {
		"sessionFile?": "string",
		sessionId: "string",
		userMessages: "number.integer",
		assistantMessages: "number.integer",
		toolCalls: "number.integer",
		toolResults: "number.integer",
		totalMessages: "number.integer",
		tokens: "TokenUsage",
		premiumRequests: "number",
		cost: "number",
		"credits?": "SessionCredits",
		"tokensMissingCalls?": doc(
			"number.integer",
			"Calls whose provider reported no token counts: `tokens` and `cost` undercount them.",
		),
		"aiu?": doc("SessionAiu", "Server-reported AI credits of the session and its subagent tree."),
		"routedModels?": "Record<string, number>",
		"editRejections?": doc("Record<string, number>", "Failed edits by the engine's `errorKind`."),
		"contextUsage?": "ContextUsage",
	},
	MessagesPage: {
		messages: "AgentMessage[]",
		totalMessages: "number.integer",
		"nextCursor?": doc("string", "Opaque cursor for the next page; absent on the last page."),
	},
	SlashCommandInput: { "hint?": "string" },
	SlashSubcommand: { name: "string", "description?": "string", "usage?": "string" },
	AvailableSlashCommand: {
		name: "string",
		"aliases?": "string[]",
		"description?": "string",
		"input?": "SlashCommandInput",
		"subcommands?": "SlashSubcommand[]",
		source: "SlashCommandSource",
	},
	SessionEntries: doc(
		{ entries: `${JSON_OBJECT}[]`, leafId: "string | null" },
		"OMP-native session entries in append order.",
	),
	SessionTree: doc({ tree: `${JSON_OBJECT}[]`, leafId: "string | null" }, "Raw session tree roots."),
	SubagentSnapshot: {
		id: "string",
		index: "number.integer",
		agent: "string",
		agentSource: "AgentSource",
		"description?": "string",
		status: "SubagentStatus",
		"task?": "string",
		"assignment?": "string",
		"sessionFile?": "string",
		lastUpdate: "number.integer",
		"progress?": doc(JSON_OBJECT, "Raw `AgentProgress` record."),
		"parentToolCallId?": "string",
	},
	SubagentMessages: doc(
		{
			sessionFile: "string",
			fromByte: "number.integer",
			nextByte: doc("number.integer", "Pass as the next `fromByte` to read incrementally."),
			reset: doc("boolean", "`fromByte` exceeded the file size and reading restarted at zero."),
			entries: `${JSON_OBJECT}[]`,
			messages: "AgentMessage[]",
		},
		"Incremental subagent transcript read.",
	),
	BtwStatus: doc(
		"'running' | 'complete' | 'cancelled' | 'error' | 'interrupted'",
		"Side-question turn lifecycle; `interrupted` marks a turn whose process died while it ran.",
	),
	BtwHistoryTurn: doc(
		{
			question: "string",
			"images?": doc("ImageContent[]", "Images attached to the question."),
			answer: "string",
			status: "BtwStatus",
			createdAt: "number.integer",
			updatedAt: "number.integer",
			"error?": "string",
		},
		"One question and its answer within a side-question topic.",
	),
	BtwHistoryRecord: doc(
		{
			question: "string",
			"images?": doc("ImageContent[]", "Images attached to the question."),
			answer: "string",
			status: "BtwStatus",
			createdAt: "number.integer",
			updatedAt: "number.integer",
			"error?": "string",
			id: "string",
			leafId: "string | null",
			"followUps?": "BtwHistoryTurn[]",
		},
		"A side-question topic: its first turn's fields plus follow-ups; the latest turn is the last follow-up, else the record.",
	),
	LoginProvider: { id: "string", name: "string", available: "boolean", authenticated: "boolean" },
	LogoutAccount: doc(
		{
			credentialId: "number.integer",
			provider: "string",
			label: "string",
			detail: "string",
			type: "'api_key' | 'oauth'",
			active: "boolean",
			"connection?": doc(
				"LogoutAccountConnection",
				"Present when signing out can also disconnect the account at the provider.",
			),
		},
		"A stored credential `logout` can remove; `active` marks credentials the session may be using.",
	),
	LogoutAccountConnection: {
		disconnectLabel: doc("string", "Label for the action that disconnects the account at the provider."),
		"manage?": doc("LogoutAccountLink", "Provider page where the connection can be managed."),
	},
	LogoutAccountLink: { label: "string", url: "string" },
	HandoffResult: { "savedPath?": "string" },
	PromptAck: doc(
		{ "agentInvoked?": "boolean" },
		"`agentInvoked: false` means the prompt completed locally and no `prompt_result` follows.",
	),

	SandboxSettingId: doc(
		"'enabled' | 'mode' | 'scope' | 'fallback' | 'readScope' | 'networkMode' | 'allowWrite' | 'allowRead' | 'denyRead' | 'allowedHosts'",
		"A `sandbox.*` setting the sandbox commands address.",
	),
	SandboxListId: doc("'allowWrite' | 'allowRead' | 'denyRead' | 'allowedHosts'", "A path or host list setting."),
	SandboxMode: "'workspace-write' | 'read-only'",
	SandboxScope: "'bash' | 'eval' | 'exec'",
	SandboxFallback: "'warn' | 'block'",
	SandboxReadScope: "'all' | 'workspace'",
	SandboxNetworkMode: "'allowlist' | 'deny' | 'allow'",
	SandboxListOp: "'add' | 'remove' | 'replace'",
	SandboxGrantScope: "'session' | 'always'",
	SandboxHostDecision: doc(
		"'once' | 'session' | 'always' | 'deny'",
		"Answer to a `sandbox_host_request`: allow this connection, allow the host for the session, add it to the global allowlist, or refuse.",
	),
	SandboxPathKind: "'write' | 'read'",
	SandboxAccessKind: doc(
		"'write' | 'read' | 'host' | 'exec'",
		"`exec`: an action omp performs on the host outside the sandbox; granted for the session only (`canAlways` is false).",
	),
	SandboxAccessDecision: doc(
		"'session' | 'always' | 'deny' | 'instruct'",
		"Answer to a `sandbox_access_request`: grant the target for the session, add it to the global list, refuse, or reply with `instructions` and grant nothing.",
	),
	SandboxStatusOff: { state: "'off'" },
	SandboxStatusActive: {
		state: "'active'",
		backend: "string",
		network: doc(
			"SandboxNetworkMode",
			"Network mode as enforced here (a mode this host cannot enforce runs as deny).",
		),
		warnings: "string[]",
	},
	SandboxStatusUnavailable: {
		state: "'unavailable'",
		reason: "string",
		fallback: doc("SandboxFallback", "`warn`: commands run unsandboxed; `block`: they fail."),
	},
	SandboxStatus: doc(
		"SandboxStatusOff | SandboxStatusActive | SandboxStatusUnavailable",
		"Runtime status of the sandbox, discriminated by `state`.",
	),
	SandboxSummary: doc(
		{ state: "'off' | 'active' | 'unavailable'", "backend?": doc("string", "Containment backend while active.") },
		"Sandbox status without the detail `get_sandbox` returns.",
	),
	SandboxSettingValues: doc(
		{
			enabled: "boolean",
			mode: "SandboxMode",
			scope: "SandboxScope[]",
			fallback: "SandboxFallback",
			readScope: "SandboxReadScope",
			networkMode: "SandboxNetworkMode",
			allowWrite: "string[]",
			allowRead: "string[]",
			denyRead: "string[]",
			allowedHosts: "string[]",
		},
		"Values an edit starts from: scalars as effective here, scope and lists from the operator layers (what a write replaces).",
	),
	SandboxLocked: doc(
		{
			"enabled?": "string",
			"mode?": "string",
			"scope?": "string",
			"fallback?": "string",
			"readScope?": "string",
			"networkMode?": "string",
			"allowWrite?": "string",
			"allowRead?": "string",
			"denyRead?": "string",
			"allowedHosts?": "string",
		},
		"Settings another layer decides, with the reason; writing one fails with `sandbox_locked`.",
	),
	SandboxNetworkUnavailable: doc(
		{ "allow?": "string", "allowlist?": "string" },
		"Network modes this host cannot enforce, with the reason (the missing packages); writing one with `set_sandbox_setting` fails with `sandbox_unsupported`. `deny` always works.",
	),
	SandboxListNotes: doc(
		{ "allowWrite?": "string", "allowRead?": "string", "denyRead?": "string", "allowedHosts?": "string" },
		"Per-list note when project config narrows the list in this workspace.",
	),
	SandboxIgnoredValue: doc(
		{ id: "string", reason: "string" },
		"A project-layer value dropped because it would loosen the sandbox.",
	),
	SandboxEffectivePolicy: doc(
		{ readwritePaths: "string[]", readonlyPaths: "string[]", deniedPaths: "string[]" },
		"Resolved filesystem policy for the workspace.",
	),
	SandboxSessionPaths: doc(
		{ write: "string[]", read: "string[]" },
		"Paths allowed for this session only: writable (and readable), and readable.",
	),
	SandboxCreatedPath: doc(
		{
			path: doc("string", "The path as omp watched it."),
			real: doc("string", "What it resolved to when the change was seen."),
			workspace: doc("string", "Workspace of the sandboxed command."),
			at: doc("number", "When omp saw the change (ms since the epoch)."),
			"gitDir?": doc(
				"string",
				"The repository (common dir) whose hooks path it is, when that lies outside the git dir.",
			),
			exists: doc("boolean", "Whether it exists now; only a path that no longer exists can be removed."),
		},
		"A protected path a sandboxed command created or replaced: kept protected and its project config skipped until trusted; host git is refused when it lies in a repository's git metadata.",
	),
	SandboxState: doc(
		{
			workspace: doc("string", "Directory the policy is resolved for (the session cwd)."),
			status: "SandboxStatus",
			settings: "SandboxSettingValues",
			locked: "SandboxLocked",
			networkUnavailable: "SandboxNetworkUnavailable",
			listNotes: "SandboxListNotes",
			ignored: "SandboxIgnoredValue[]",
			effective: "SandboxEffectivePolicy",
			blockedHosts: doc("string[]", "Hosts refused this session that are still not allowed, most recent first."),
			sessionHosts: doc("string[]", "Hosts allowed for this session only."),
			sessionPaths: doc("SandboxSessionPaths", "Paths allowed for this session only."),
			sessionExec: doc(
				"string[]",
				"Actions omp performs on the host outside the sandbox, granted for this session only.",
			),
			created: doc(
				"SandboxCreatedPath[]",
				"Protected paths a sandboxed command of this workspace created or replaced.",
			),
			hostPrompts: doc("boolean", "Unknown hosts raise `sandbox_host_request` frames (`set_sandbox_host_prompts`)."),
			accessPrompts: doc(
				"boolean",
				"The agent's access requests raise `sandbox_access_request` frames (`set_sandbox_access_prompts`).",
			),
		},
		"Sandbox state of the session's workspace; every sandbox mutation answers it and `sandbox_update` pushes it.",
	),
} satisfies WireDefs;
