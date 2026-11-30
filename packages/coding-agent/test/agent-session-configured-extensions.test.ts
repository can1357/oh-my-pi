/**
 * Regression (#9769 review): a session's extension roots must survive post-startup
 * discovery through the real `AgentSession.refreshSkills` path: explicit
 * `additionalExtensionPaths` skills still resolve after a reload, and an
 * `explicit-only` session drops the ambient `extensions:` configured lane.
 */
import { afterEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import "@oh-my-pi/pi-coding-agent/discovery";
import { cfgExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/settings";
import { setActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { discoverAgents } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { type SessionOptions, useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();
afterEach(() => setActiveSkills([]));

/** Write an extension package under the temp dir exposing one skill or one task agent. */
function extPackage(name: string, kind: "skill" | "agent"): string {
	const dir = h.dir.join(name);
	const file =
		kind === "skill"
			? path.join(dir, "skills", `${name}-skill`, "SKILL.md")
			: path.join(dir, "agents", `${name}-agent.md`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `---\nname: ${name}-${kind}\ndescription: fixture\n---\nbody\n`);
	return dir;
}

function makeSession(extensions: string[], options: SessionOptions = {}) {
	return h.create({ settings: { extensions }, skillsReloadable: true, ...options }).session;
}

const skillNames = (session: AgentSession) => session.skills.map(skill => skill.name);

it("surfaces explicit roots and drops the configured lane for an explicit-only session on refresh", async () => {
	const explicit = extPackage("explicit", "skill");
	const configured = extPackage("configured", "skill");
	const plain = makeSession([], { additionalExtensionPaths: [explicit] });
	const explicitOnly = makeSession([configured], {
		additionalExtensionPaths: [explicit],
		disableExtensionDiscovery: true,
	});

	await plain.refreshSkills();
	await explicitOnly.refreshSkills();

	expect(skillNames(plain)).toContain("explicit-skill");
	expect(skillNames(explicitOnly)).toContain("explicit-skill");
	expect(skillNames(explicitOnly)).not.toContain("configured-skill");
});

it("discovers sibling task agents from an inherited explicit-only root policy", async () => {
	const explicit = extPackage("explicit", "agent");
	const configured = extPackage("configured", "agent");
	const session = makeSession([configured], {
		extensionRoots: () => ({
			explicit: [explicit],
			mode: "explicit-only",
			configured: [configured],
			configuredLevel: "project",
		}),
	});

	const { agents } = await discoverAgents(h.dir.path(), h.dir.path(), session.effectiveExtensionRoots);

	expect(agents.map(agent => agent.name)).toContain("explicit-agent");
	expect(agents.map(agent => agent.name)).not.toContain("configured-agent");
});

it("reflects a runtime extensions override on the next refresh", async () => {
	const configured = extPackage("configured", "skill");
	const session = makeSession([]);
	await session.refreshSkills();
	expect(skillNames(session)).not.toContain("configured-skill");

	cfgExtensions.override(session.settings, [configured]);
	await session.refreshSkills();
	expect(skillNames(session)).toContain("configured-skill");
});
