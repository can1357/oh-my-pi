import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult, ToolTier } from "@oh-my-pi/pi-agent-core";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import securityScanDescription from "../prompts/tools/security-scan.md" with { type: "text" };
import { selectSecurityOAuthAccount } from "../security/auth";
import {
	CodexSecurityCloudClient,
	type CodexSecurityCloudConfiguration,
	type CodexSecurityCloudStats,
	pullCodexSecurityCloudResults,
} from "../security/cloud";
import { createSecurityEvidenceId, type SecurityEvidence, type SecurityValidationStatus } from "../security/contracts";
import type { SecurityOperationSnapshot } from "../security/coordinator";
import type { SecurityTargetRequest } from "../security/preflight";
import { SecurityStore } from "../security/store";
import { spawnRootSessionId } from "../task/root-session";
import type { ToolSession } from "./index";
import { openedPaths } from "./opened-paths";
import { resolveToCwd } from "./path-utils";
import { cfgSecurityEnabled } from "./settings";
import { ToolError } from "./tool-errors";

const securityScanSchema = type({
	action:
		"'preflight' | 'start' | 'status' | 'cancel' | 'validate' | 'cloud_scans' | 'cloud_start' | 'cloud_status' | 'cloud_pull'",
	"plan_id?": "string",
	"operation_id?": "string",
	"target_kind?": "'repository' | 'scoped_path' | 'ref_diff' | 'working_tree'",
	"include_paths?": "string[]",
	"exclude_paths?": "string[]",
	"base_revision?": "string",
	"head_revision?": "string",
	"knowledge_base_paths?": "string[]",
	"output_root?": "string",
	"archive_existing?": "boolean",
	"credential_id?": "number.integer >= 1",
	"scan_id?": "string",
	"finding_id?": "string",
	"validation_status?": "'unvalidated' | 'validated' | 'rejected' | 'partial' | 'error'",
	"validation_summary?": "string",
	"validation_evidence?": type({ label: "string > 0", explanation: "string" }).array(),
	"cloud_configuration_id?": "string",
	"repository_id?": "string",
	"repository_url?": "string",
	"environment_id?": "string",
	"lookback_days?": "number.integer >= 1 | 'all'",
});

type SecurityScanParams = typeof securityScanSchema.infer;

export interface SecurityScanToolDetails {
	action: SecurityScanParams["action"];
	plan?: { id: string; fingerprint: string };
	operation?: SecurityOperationSnapshot;
	cancelled?: boolean;
	finding?: { id: string; validationStatus: SecurityValidationStatus };
	cloudConfigurations?: CodexSecurityCloudConfiguration[];
	cloudStats?: CodexSecurityCloudStats;
	cloudScan?: { id: string; repositoryUrl: string };
	importedScan?: { id: string; findingCount: number };
}

function targetFromParams(params: SecurityScanParams): SecurityTargetRequest {
	const { include_paths: includePaths, exclude_paths: excludePaths } = params;
	switch (params.target_kind) {
		case "scoped_path":
			if (!includePaths?.some(value => value.trim().length > 0)) {
				throw new ToolError("scoped_path security scans require at least one include path");
			}
			return { kind: "scoped_path", includePaths, excludePaths };
		case "ref_diff": {
			const { base_revision: baseRevision, head_revision: headRevision } = params;
			if (!baseRevision || !headRevision) {
				throw new ToolError("ref_diff preflight requires base_revision and head_revision");
			}
			return { kind: "ref_diff", baseRevision, headRevision, includePaths, excludePaths };
		}
		default:
			return { kind: params.target_kind ?? "repository", includePaths, excludePaths };
	}
}

function requireValue(value: string | undefined, label: string): string {
	if (!value?.trim()) throw new ToolError(`${label} is required for this action`);
	return value.trim();
}

type ScanOutcome = [text: string, details: Omit<SecurityScanToolDetails, "action">];

export class SecurityScanTool implements AgentTool<typeof securityScanSchema, SecurityScanToolDetails> {
	readonly name = "security_scan";
	readonly approval: ToolTier = "exec";
	readonly label = "Security Scan";
	readonly loadMode = "discoverable";
	readonly summary = "Run OMP-native scans and explicit Codex Security cloud operations";
	readonly description = securityScanDescription.trim();
	readonly parameters = securityScanSchema;
	readonly strict = true;

	constructor(readonly session: ToolSession) {}

	/**
	 * The files a scan reads, which it looks up in the repository root, and the directory it writes; not the ones it
	 * leaves out.
	 */
	openedPaths(args: unknown): readonly string[] | undefined {
		const { include_paths = [], knowledge_base_paths = [], output_root } = args as Partial<SecurityScanParams>;
		const names = include_paths.map(name => name.replaceAll("\\", "/")).concat(knowledge_base_paths);
		const { cwd } = this.session;
		const root = names.length > 0 ? (vcs.git(cwd)?.info().repoRoot ?? cwd) : cwd;
		// The scan opens these as they are; only `output_root` is expanded.
		const resolved = names.map(name => path.resolve(root, name));
		return openedPaths(output_root ? [output_root] : [], this.session, { resolved });
	}

	/** The scan starts without waiting. */
	readonly waitsFor = () => undefined;

	async execute(
		_toolCallId: string,
		params: SecurityScanParams,
		signal?: AbortSignal,
	): Promise<AgentToolResult<SecurityScanToolDetails>> {
		if (!cfgSecurityEnabled.get(this.session.settings)) {
			throw new ToolError("Security is disabled. Enable security.enabled before using security_scan.");
		}
		const [text, details] = await this.#run(params, signal);
		return { content: [{ type: "text", text }], details: { action: params.action, ...details } };
	}

	async #coordinator() {
		const { modelRegistry, authStorage } = this.session;
		if (!modelRegistry || !authStorage) {
			throw new ToolError("Security scan requires the session model and authentication registries");
		}
		// Only local operation actions need the coordinator and its scan runtime.
		const { getSecurityCoordinator } = await import("../security/coordinator");
		return getSecurityCoordinator({
			cwd: this.session.cwd,
			settings: this.session.settings,
			authStorage,
			modelRegistry,
			activeModel: this.session.getActiveModel?.(),
			sessionId: this.session.getSessionId?.() ?? undefined,
			rootSessionId: spawnRootSessionId(this.session),
			agentId: this.session.getAgentId?.() ?? undefined,
			sessionKey: this.session.getAgentSession?.()?.instanceKey,
			asyncJobManager: this.session.asyncJobManager,
		});
	}

	#cloudClient(credentialId?: number): CodexSecurityCloudClient {
		const { authStorage } = this.session;
		if (!authStorage) throw new ToolError("Codex Security cloud requires the authentication registry");
		const sessionId = this.session.getSessionId?.() ?? undefined;
		const account = selectSecurityOAuthAccount(authStorage, "openai-codex", credentialId, sessionId);
		return new CodexSecurityCloudClient({ authStorage, account });
	}

	async #run(params: SecurityScanParams, signal?: AbortSignal): Promise<ScanOutcome> {
		switch (params.action) {
			case "preflight": {
				const model = this.session.getActiveModel?.();
				const coordinator = await this.#coordinator();
				const plan = await coordinator.preflight({
					target: targetFromParams(params),
					knowledgeBasePaths: params.knowledge_base_paths,
					outputRoot: params.output_root && resolveToCwd(params.output_root, this.session.cwd),
					archiveExisting: params.archive_existing,
					credentialId: params.credential_id,
					model,
					signal,
				});
				return [
					`Security plan ${plan.id} is ready. Fingerprint: ${plan.fingerprint}. Start it with action=start and plan_id=${plan.id}.`,
					{ plan: { id: plan.id, fingerprint: plan.fingerprint } },
				];
			}
			case "start": {
				const coordinator = await this.#coordinator();
				const operation = await coordinator.start({ planId: requireValue(params.plan_id, "plan_id") });
				return [`Security scan ${operation.scanId} started as ${operation.operationId}.`, { operation }];
			}
			case "status": {
				const operationId = requireValue(params.operation_id, "operation_id");
				const operation = await (await this.#coordinator()).status(operationId);
				if (!operation) throw new ToolError(`Unknown security operation: ${operationId}`);
				return [
					`Security scan ${operation.scanId}: ${operation.phase}; ${operation.findingCount} finding(s).`,
					{ operation },
				];
			}
			case "cancel": {
				const operationId = requireValue(params.operation_id, "operation_id");
				const coordinator = await this.#coordinator();
				const cancelled = await coordinator.cancel(operationId);
				return [
					cancelled ? `Cancellation requested for ${operationId}.` : `No running operation ${operationId}.`,
					{ cancelled, operation: (await coordinator.status(operationId)) ?? undefined },
				];
			}
			case "cloud_scans": {
				const configurations = await this.#cloudClient(params.credential_id).listAllConfigurations(signal);
				const lines = configurations.map(
					item =>
						`${item.id} ${item.currentStep ?? "unknown"} repo=${item.repositoryId} environment=${item.environmentId} ${item.repositoryUrl}`,
				);
				return [
					lines.length === 0 ? "No Codex Security cloud scan configurations are available." : lines.join("\n"),
					{ cloudConfigurations: configurations },
				];
			}
			case "cloud_start": {
				const { id, repositoryUrl } = await this.#cloudClient(params.credential_id).startScan({
					repositoryId: requireValue(params.repository_id, "repository_id"),
					repositoryUrl: requireValue(params.repository_url, "repository_url"),
					environmentId: requireValue(params.environment_id, "environment_id"),
					lookbackDays: params.lookback_days,
					signal,
				});
				return [
					`Codex Security cloud scan ${id} started for ${repositoryUrl}. This consumes cloud scan allowance.`,
					{ cloudScan: { id, repositoryUrl } },
				];
			}
			case "cloud_status": {
				const stats = await this.#cloudClient(params.credential_id).getStats(
					requireValue(params.cloud_configuration_id, "cloud_configuration_id"),
					signal,
				);
				return [
					`Codex Security cloud scan ${stats.configurationId}: ${stats.currentStep ?? "unknown"}; ${stats.finishedCommits} finished commit(s), ${stats.pendingCommits} pending.`,
					{ cloudStats: stats },
				];
			}
			case "cloud_pull": {
				const store = await SecurityStore.openForCwd(this.session.cwd, { signal });
				const { scan, findings } = await pullCodexSecurityCloudResults({
					client: this.#cloudClient(params.credential_id),
					configurationId: requireValue(params.cloud_configuration_id, "cloud_configuration_id"),
					store,
					signal,
				});
				return [
					`Imported ${findings.length} Codex Security cloud finding(s) as security scan ${scan.id}.`,
					{ importedScan: { id: scan.id, findingCount: findings.length } },
				];
			}
			case "validate": {
				const scanId = requireValue(params.scan_id, "scan_id");
				const findingId = requireValue(params.finding_id, "finding_id");
				const status = params.validation_status;
				if (!status) throw new ToolError("validation_status is required for this action");
				const summary = requireValue(params.validation_summary, "validation_summary");
				const store = await SecurityStore.openForCwd(this.session.cwd, { signal });
				const finding = await store.getFinding(scanId, findingId);
				if (!finding) throw new ToolError(`Unknown security finding: ${findingId}`);
				const evidenceBase = finding.evidence.length;
				const evidence = (params.validation_evidence ?? []).map(({ label, explanation }, i): SecurityEvidence => ({
					id: createSecurityEvidenceId(finding.fingerprint, `validation:${label}`, evidenceBase + i),
					kind: "validation",
					label,
					explanation,
				}));
				const evidenceIds = evidence.map(item => item.id);
				const validation = { status, summary, evidenceIds, validatedAt: new Date().toISOString() };
				const updated = await store.updateValidation(scanId, findingId, validation, evidence);
				return [
					`Finding ${updated.id} validation is now ${updated.validation.status}.`,
					{ finding: { id: updated.id, validationStatus: updated.validation.status } },
				];
			}
		}
	}
}
