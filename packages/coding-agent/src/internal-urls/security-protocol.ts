import * as path from "node:path";
import { type ShellFsDirEntry, ShellFsFileType } from "@oh-my-pi/pi-natives";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { isSettingsInitialized, settings } from "../config/settings";

import securityDoc from "../prompts/internal-urls/security.md" with { type: "text" };
import type { SecurityFinding } from "../security/contracts";
import { createPublicSecurityScan, redactPrivateSecurityMetadata } from "../security/provenance";
import { createSecurityResource } from "../security/resource-output";
import type { SecurityScanSummary } from "../security/store";
import { SecurityStore } from "../security/store";
import type {
	InternalResource,
	InternalUrl,
	ProtocolHandler,
	ResolveContext,
	SchemeHost,
	SchemeSpec,
	UrlCompletion,
} from "./types";
import { cfgSecurityEnabled } from "../tools/settings";

export type SecurityStoreResolver = (cwd: string, signal?: AbortSignal) => Promise<SecurityStore>;

export function isSecurityEnabled(): boolean {
	if (!isSettingsInitialized()) return cfgSecurityEnabled.default;
	try {
		return cfgSecurityEnabled.get(settings);
	} catch {
		return cfgSecurityEnabled.default;
	}
}

const SECURITY_DISABLED_MESSAGE =
	"security:// is disabled. Enable it by setting `security.enabled = true` (Settings → Tools → Security).";

const SCAN_RESOURCES = ["manifest", "findings", "coverage", "report", "sarif", "provenance"] as const;

export class SecurityDisabledError extends Error {
	constructor() {
		super(SECURITY_DISABLED_MESSAGE);
		this.name = "SecurityDisabledError";
	}
}

function splitSecurityPath(url: InternalUrl): string[] {
	const host = url.rawHost || url.hostname;
	const pathname = (url.rawPathname ?? url.pathname).replace(/^\/+/, "");
	return [host, ...pathname.split("/")].filter(Boolean).map(segment => decodeURIComponent(segment));
}

function directoryResource(url: string, content = ""): InternalResource {
	return createSecurityResource({ url, content, contentType: "text/markdown", isDirectory: true });
}

async function scanBundle(store: SecurityStore, scanId: string) {
	const bundle = await store.getBundle(scanId);
	if (!bundle) throw new Error(`Unknown security scan: ${scanId}`);
	return bundle;
}

function formatScans(scans: SecurityScanSummary[]): string {
	if (scans.length === 0) return "# Security scans\n\nNo scans are stored for this project.\n";
	const rows = scans.map(
		scan =>
			`- \`${scan.id}\` — ${scan.status}; ${scan.findingCount} finding(s); ${scan.producer.name}; ${scan.createdAt}`,
	);
	return `# Security scans\n\n${rows.join("\n")}\n`;
}

function formatFinding(finding: SecurityFinding): string {
	const locations = finding.occurrences.flatMap(occurrence => occurrence.locations);
	const locationLines = locations.map(location => {
		const end = location.endLine && location.endLine !== location.startLine ? `-${location.endLine}` : "";
		return [
			`- \`${sanitizeText(location.path)}:${location.startLine}${end}\``,
			location.role ? ` (${sanitizeText(location.role)})` : "",
		].join("");
	});
	const evidence = finding.evidence.map(
		item => `- **${sanitizeText(item.label)}** — ${sanitizeText(item.explanation)}`,
	);
	return [
		`# ${sanitizeText(finding.title)}`,
		"",
		`- ID: \`${finding.id}\``,
		`- Rule: \`${sanitizeText(finding.ruleId)}\``,
		`- Severity: **${finding.severity.level}**`,
		`- Confidence: **${finding.confidence.level}**`,
		`- Disposition: **${finding.disposition.status}**`,
		`- Validation: **${finding.validation.status}**${finding.validation.validatedAt ? ` (${sanitizeText(finding.validation.validatedAt)})` : ""}`,
		`- Fingerprint: \`${finding.fingerprint}\``,
		"",
		"## Summary",
		"",
		sanitizeText(finding.summary),
		...(finding.validation.summary
			? ["", "## Validation summary", "", sanitizeText(finding.validation.summary)]
			: []),
		"",
		"## Locations",
		"",
		...(locationLines.length > 0 ? locationLines : ["No source locations recorded."]),
		"",
		"## Evidence",
		"",
		...(evidence.length > 0 ? evidence : ["No expanded evidence recorded."]),
		"",
		"## Remediation",
		"",
		sanitizeText(finding.remediation ?? "No remediation guidance recorded."),
		"",
	].join("\n");
}

export class SecurityProtocolHandler implements ProtocolHandler {
	readonly scheme = "security";
	readonly spec: SchemeSpec = { backing: "virtual", selectors: "lines", immutable: true };
	readonly #resolveStore: SecurityStoreResolver;
	readonly #enabled: () => boolean;

	constructor(
		resolveStore: SecurityStoreResolver = (cwd, signal) => SecurityStore.openForCwd(cwd, { signal }),
		enabled: () => boolean = isSecurityEnabled,
	) {
		this.#resolveStore = resolveStore;
		this.#enabled = enabled;
	}

	/** Advertised only when `security.enabled` is on for the session. */
	promptDoc(host: SchemeHost): string | undefined {
		return host.securityEnabled ? securityDoc.trim() : undefined;
	}

	async #store(context?: ResolveContext): Promise<SecurityStore> {
		return this.#resolveStore(path.resolve(context?.cwd ?? process.cwd()), context?.signal);
	}

	#isEnabled(context?: ResolveContext): boolean {
		return context?.settings ? cfgSecurityEnabled.get(context.settings) : this.#enabled();
	}

	async readDirectory(url: InternalUrl, context?: ResolveContext): Promise<ShellFsDirEntry[]> {
		if (!this.#isEnabled(context)) throw new SecurityDisabledError();
		const parts = splitSecurityPath(url);
		if (parts.length === 0) return [{ name: "scans", fileType: ShellFsFileType.Dir }];
		if (parts[0] !== "scans" || parts.length > 3 || (parts.length === 3 && parts[2] !== "findings"))
			throw new Error(`Not a directory: ${url.rawHref ?? url.href}`);
		const store = await this.#store(context);
		if (parts.length === 1) {
			return (await store.listScans()).map(scan => ({ name: scan.id, fileType: ShellFsFileType.Dir }));
		}
		const bundle = await scanBundle(store, parts[1]);
		if (parts.length === 3) {
			return bundle.findings.map(finding => ({ name: finding.id, fileType: ShellFsFileType.File }));
		}
		const entries: ShellFsDirEntry[] = [];
		for (const name of SCAN_RESOURCES) {
			if ((name === "report" && bundle.report === undefined) || (name === "sarif" && bundle.sarif === undefined))
				continue;
			entries.push({ name, fileType: name === "findings" ? ShellFsFileType.Dir : ShellFsFileType.File });
		}
		return entries;
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		if (!this.#isEnabled(context)) throw new SecurityDisabledError();
		const parts = splitSecurityPath(url);
		if (parts.length === 0) {
			if (context?.skipDirectoryListing) return directoryResource("security://");
			return directoryResource(
				"security://",
				[
					"# Security",
					"",
					"OMP-owned software-security analysis resources. The namespace is read-only; use explicit security commands or tools for mutations.",
					"",
					"- `security://scans` — list scans",
					"",
				].join("\n"),
			);
		}
		if (parts[0] !== "scans") throw new Error(`Unknown security resource: security://${parts.join("/")}`);
		if (parts.length === 1 && context?.skipDirectoryListing) return directoryResource("security://scans");
		const store = await this.#store(context);
		if (parts.length === 1) {
			return directoryResource("security://scans", formatScans(await store.listScans()));
		}
		const scanId = parts[1];
		if (context?.skipDirectoryListing && (parts.length === 2 || (parts.length === 3 && parts[2] === "findings"))) {
			if (!(await store.getScan(scanId))) throw new Error(`Unknown security scan: ${scanId}`);
			return directoryResource(`security://${parts.join("/")}`);
		}
		const bundle = await scanBundle(store, scanId);
		if (parts.length === 2) {
			return directoryResource(
				`security://scans/${scanId}`,
				[
					`# Security scan ${scanId}`,
					"",
					`- Status: **${bundle.scan.status}**`,
					`- Producer: **${sanitizeText(bundle.scan.producer.name)}**`,
					`- Findings: **${bundle.findings.length}**`,
					`- Coverage: **${bundle.scan.coverage.completeness}**`,
					`- Target: \`${sanitizeText(bundle.scan.target.displayName)}\``,
					"",
					"Resources: `manifest`, `findings`, `coverage`, `report`, `sarif`, `provenance`.",
					"",
				].join("\n"),
			);
		}
		switch (parts[2]) {
			case "manifest":
				if (parts.length !== 3) throw new Error(`Unknown security resource: security://${parts.join("/")}`);
				return createSecurityResource({
					url: `security://scans/${scanId}/manifest`,
					content: `${JSON.stringify(createPublicSecurityScan(bundle.scan, { includePlan: true }), null, 2)}\n`,
					contentType: "application/json",
				});
			case "findings": {
				if (parts.length === 3) {
					const listing = bundle.findings.map(finding =>
						[
							`- \`${finding.id}\` **${finding.severity.level}** — ${sanitizeText(finding.title)}`,
							` (\`${sanitizeText(finding.ruleId)}\`) — **${finding.validation.status}**`,
						].join(""),
					);
					return directoryResource(
						`security://scans/${scanId}/findings`,
						`# Findings for ${scanId}\n\n${listing.length > 0 ? listing.join("\n") : "No findings."}\n`,
					);
				}
				if (parts.length !== 4) throw new Error(`Unknown security resource: security://${parts.join("/")}`);
				const findingId = parts[3];
				const finding = await store.getFinding(scanId, findingId);
				if (!finding) throw new Error(`Unknown security finding: ${findingId}`);
				return createSecurityResource({
					url: `security://scans/${scanId}/findings/${findingId}`,
					content: formatFinding(finding),
					contentType: "text/markdown",
				});
			}
			case "coverage":
				if (parts.length !== 3) throw new Error(`Unknown security resource: security://${parts.join("/")}`);
				return createSecurityResource({
					url: `security://scans/${scanId}/coverage`,
					content: `${JSON.stringify(bundle.scan.coverage, null, 2)}\n`,
					contentType: "application/json",
				});
			case "report":
				if (parts.length !== 3) throw new Error(`Unknown security resource: security://${parts.join("/")}`);
				if (bundle.report === undefined) throw new Error(`Security scan ${scanId} has no report`);
				return createSecurityResource({
					url: `security://scans/${scanId}/report`,
					content: bundle.report,
					contentType: "text/markdown",
				});
			case "sarif":
				if (parts.length !== 3) throw new Error(`Unknown security resource: security://${parts.join("/")}`);
				if (bundle.sarif === undefined) throw new Error(`Security scan ${scanId} has no SARIF export`);
				return createSecurityResource({
					url: `security://scans/${scanId}/sarif`,
					content: `${JSON.stringify(bundle.sarif, null, 2)}\n`,
					contentType: "application/json",
				});
			case "provenance":
				if (parts.length !== 3) throw new Error(`Unknown security resource: security://${parts.join("/")}`);
				return createSecurityResource({
					url: `security://scans/${scanId}/provenance`,
					content: `${JSON.stringify(redactPrivateSecurityMetadata(bundle.scan.provenance), null, 2)}\n`,
					contentType: "application/json",
				});
			default:
				throw new Error(`Unknown security resource: security://${parts.join("/")}`);
		}
	}

	async complete(query = "", context?: ResolveContext): Promise<UrlCompletion[]> {
		if (!this.#isEnabled(context)) return [];
		const store = await this.#store(context);
		const scans = await store.listScans();
		const candidates: UrlCompletion[] = [{ value: "scans", label: "Scans", description: "Stored security scans" }];
		for (const scan of scans.slice(0, 50)) {
			const prefix = `scans/${scan.id}`;
			candidates.push({
				value: prefix,
				label: scan.id,
				description: `${scan.status}; ${scan.findingCount} findings`,
			});
			for (const child of SCAN_RESOURCES) {
				candidates.push({ value: `${prefix}/${child}`, label: `${scan.id}/${child}` });
			}
		}
		const normalizedQuery = query.trim().toLowerCase();
		if (!normalizedQuery) return candidates;
		return candidates.filter(candidate =>
			[candidate.value, candidate.label ?? "", candidate.description ?? ""].some(value =>
				value.toLowerCase().includes(normalizedQuery),
			),
		);
	}
}
