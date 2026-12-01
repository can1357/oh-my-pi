import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SkillshareClient } from "@oh-my-pi/pi-coding-agent/skillshare/client";
import {
	computeIntegrity,
	installSkillPackages,
	resolveSkillVersion,
	type SkillInstallHooks,
	uninstallSkillPackages,
	updateSkillPackages,
} from "@oh-my-pi/pi-coding-agent/skillshare/installer";
import {
	getSkillStorePath,
	getSkillshareStoreDir,
	getProjectSkillsInstallPaths,
	readSkillsLock,
	readSkillsManifest,
	type SkillsLock,
	writeSkillsLock,
	writeSkillsManifest,
} from "@oh-my-pi/pi-coding-agent/skillshare/manifest";
import { writeTar } from "@oh-my-pi/pi-coding-agent/skillshare/tar";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import type { SkillPackument, SkillVersionManifest, SkillVersionSummary } from "@oh-my-pi/pi-wire/skillshare";
import { restoreEnvValue } from "../helpers/settings-test-state";

const SCOPE = "alice";
const NAME = "pdf-tools";
const ID = `@${SCOPE}/${NAME}`;

function packTgz(files: Record<string, string>, executable: string[] = []): Uint8Array {
	const encoder = new TextEncoder();
	const entries = Object.keys(files)
		.sort()
		.map(file => ({ path: file, content: encoder.encode(files[file]), executable: executable.includes(file) }));
	return Bun.gzipSync(new Uint8Array(writeTar(entries)));
}

function skillTgz(version: string, extra: Record<string, string> = {}, executable: string[] = []): Uint8Array {
	return packTgz(
		{ "SKILL.md": `---\nname: ${NAME}\ndescription: PDF helpers ${version}\n---\n# PDF ${version}\n`, ...extra },
		executable,
	);
}

function summary(version: string, tgz: Uint8Array, extra: Partial<SkillVersionSummary> = {}): SkillVersionSummary {
	return {
		version,
		publishedAt: 0,
		publisher: { username: SCOPE, avatar: "00" },
		integrity: computeIntegrity(tgz),
		size: tgz.length,
		unpackedSize: 0,
		fileCount: 1,
		hasScripts: false,
		yanked: false,
		...extra,
	};
}

function packument(versions: SkillVersionSummary[], distTags: Record<string, string>): SkillPackument {
	const byVersion: Record<string, SkillVersionSummary> = {};
	for (const version of versions) byVersion[version.version] = version;
	return {
		scope: SCOPE,
		name: NAME,
		description: "PDF helpers",
		keywords: [],
		owners: [{ username: SCOPE, avatar: "00" }],
		distTags,
		versions: byVersion,
		createdAt: 0,
		updatedAt: 0,
		downloads: { weekly: 0, total: 0, daily: [] },
		canManage: false,
	};
}

describe("resolveSkillVersion", () => {
	const tgz = skillTgz("x");
	const pk = packument(
		[
			summary("1.0.0", tgz),
			summary("1.1.0", tgz, { deprecated: "use 2.x" }),
			summary("1.2.0", tgz, { yanked: true }),
			summary("2.0.0-beta.1", tgz),
		],
		{ latest: "1.1.0", next: "2.0.0-beta.1" },
	);

	it.each([
		["next", "2.0.0-beta.1", []],
		["latest", "1.1.0", [`${ID}@1.1.0 is deprecated: use 2.x`]],
		["1.2.0", "1.2.0", [`${ID}@1.2.0 is yanked`]],
		["^1.0.0", "1.1.0", [`${ID}@1.1.0 is deprecated: use 2.x`]],
	] as const)("resolves %s with the correct warnings", (spec, version, warnings) => {
		expect(resolveSkillVersion(pk, spec)).toMatchObject({ version, warnings });
	});

	it.each([
		[">=1.2.0 <2.0.0-0", /No non-yanked version/],
		["3.0.0", /does not exist/],
	] as const)("rejects %s", (spec, error) => {
		expect(() => resolveSkillVersion(pk, spec)).toThrow(error);
	});
});

describe("skills manifest and lock", () => {
	let dir: string;
	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-skillshare-manifest-"));
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await removeWithRetries(dir);
	});

	it("rejects a temporary ceiling as a project root without identifying it as home", async () => {
		vi.spyOn(os, "tmpdir").mockReturnValue(dir);
		vi.spyOn(os, "homedir").mockReturnValue(path.join(dir, "home"));

		await expect(getProjectSkillsInstallPaths(dir)).rejects.toThrow(
			"This directory is not a project root; pass --global to install for your user.",
		);
	});

	it("round-trips entries with sorted keys", async () => {
		const manifestPath = path.join(dir, "skills.json");
		const lockPath = path.join(dir, "skills.lock.json");
		const lock: SkillsLock = {
			version: 1,
			skills: {
				"@zed/zz": { version: "1.0.0", integrity: "sha512-b", resolved: "/b" },
				"@abc/aa": { version: "2.0.0", integrity: "sha512-a", resolved: "/a" },
			},
		};
		await writeSkillsManifest(manifestPath, { skills: { "@zed/zz": "^1.0.0", "@abc/aa": "next" } });
		await writeSkillsLock(lockPath, lock);

		expect(await readSkillsManifest(manifestPath)).toEqual({ skills: { "@abc/aa": "next", "@zed/zz": "^1.0.0" } });
		expect(await readSkillsLock(lockPath)).toEqual(lock);
		expect(Object.keys(JSON.parse(await Bun.file(lockPath).text()).skills)).toEqual(["@abc/aa", "@zed/zz"]);
	});

	it("rejects unscoped ids and unknown lockfile versions", async () => {
		const manifestPath = path.join(dir, "skills.json");
		const lockPath = path.join(dir, "skills.lock.json");
		await Bun.write(manifestPath, JSON.stringify({ skills: { "pdf-tools": "^1.0.0" } }));
		await Bun.write(lockPath, JSON.stringify({ version: 2, skills: {} }));
		await expect(readSkillsManifest(manifestPath)).rejects.toThrow(/invalid skill id "pdf-tools"/);
		await expect(readSkillsLock(lockPath)).rejects.toThrow(lockPath);
	});
});

describe("installer", () => {
	let tempHome: string;
	let project: string;
	let originalAgentDir: string;
	let originalConfigDir: string | undefined;
	let client: SkillshareClient;
	let confirmations: string[];
	let approve: boolean;
	let hooks: SkillInstallHooks;
	/** What the spied client serves; tests swap it to publish new versions. */
	let registry: {
		pk: SkillPackument;
		tarballs: Record<string, Uint8Array>;
		files: SkillVersionManifest["files"];
	};

	beforeEach(async () => {
		originalAgentDir = getAgentDir();
		originalConfigDir = process.env.PI_CONFIG_DIR;
		tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "omp-skillshare-install-"));
		project = path.join(tempHome, "work", "proj");
		await fs.mkdir(path.join(project, ".git"), { recursive: true });
		vi.spyOn(os, "homedir").mockReturnValue(tempHome);
		setAgentDir(path.join(tempHome, ".omp", "agent"));
		client = await SkillshareClient.create({ registryUrl: "https://skills.test" });
		registry = { pk: packument([], {}), tarballs: {}, files: [] };
		vi.spyOn(client, "packument").mockImplementation(async () => registry.pk);
		vi.spyOn(client, "version").mockImplementation(
			async (_scope, _name, version) =>
				({
					...registry.pk.versions[version]!,
					scope: SCOPE,
					name: NAME,
					files: registry.files,
				}) as SkillVersionManifest,
		);
		vi.spyOn(client, "tarball").mockImplementation(async (_scope, _name, version) => registry.tarballs[version]!);
		confirmations = [];
		approve = true;
		hooks = {
			warn: () => {},
			confirmScripts: async request => {
				confirmations.push(`${request.id}@${request.version}:${request.files.map(f => f.path).join(",")}`);
				return approve;
			},
		};
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		restoreEnvValue("PI_CONFIG_DIR", originalConfigDir);
		setAgentDir(originalAgentDir);
		await removeWithRetries(tempHome);
	});

	const script = "scripts/run.sh";
	function publish(version: string, scriptText?: string): Uint8Array {
		const tgz = scriptText ? skillTgz(version, { [script]: scriptText }, [script]) : skillTgz(version);
		registry = {
			pk: packument([summary(version, tgz, { hasScripts: Boolean(scriptText) })], { latest: version }),
			tarballs: { [version]: tgz },
			files: scriptText ? [{ path: script, size: scriptText.length, sha256: "00", executable: true }] : [],
		};
		return tgz;
	}

	function install({ global = false, yes = false, spec = ID } = {}) {
		return installSkillPackages(client, { specs: [spec], global, yes, cwd: project }, hooks);
	}

	function installedFile(version: string) {
		return Bun.file(path.join(getSkillStorePath(SCOPE, NAME, version), "SKILL.md"));
	}

	it("installs latest into the project with a caret range, lock, and exec bits when the user root is relocated", async () => {
		restoreEnvValue("PI_CONFIG_DIR", path.join("..", "user-config"));
		const tgz = publish("1.1.0", "#!/bin/sh\necho hi\n");
		const changes = await install();

		expect(changes).toEqual([{ id: ID, from: undefined, to: "1.1.0", range: "^1.1.0", restored: false }]);
		expect(confirmations).toEqual([`${ID}@1.1.0:scripts/run.sh`]);
		expect(await Bun.file(path.join(project, "..", "user-config", "skills.json")).exists()).toBe(false);
		expect(await Bun.file(path.join(project, "..", "user-config", "skills.lock.json")).exists()).toBe(false);
		expect(await readSkillsManifest(path.join(project, ".omp", "skills.json"))).toEqual({
			skills: { [ID]: "^1.1.0" },
		});
		const lock = await readSkillsLock(path.join(project, ".omp", "skills.lock.json"));
		expect(lock.skills[ID]).toEqual({
			version: "1.1.0",
			integrity: computeIntegrity(tgz),
			resolved: `/api/v1/skills/${ID}/versions/1.1.0/tarball`,
		});
		const store = getSkillStorePath(SCOPE, NAME, "1.1.0");
		expect(await Bun.file(path.join(store, "SKILL.md")).text()).toContain("# PDF 1.1.0");
		// Windows file modes carry no execute bits.
		if (process.platform !== "win32") {
			expect((await fs.stat(path.join(store, "scripts", "run.sh"))).mode & 0o111).not.toBe(0);
		}
	});

	it("aborts on an integrity mismatch before writing anything", async () => {
		publish("1.0.0");
		registry.tarballs["1.0.0"] = skillTgz("1.0.0", { "extra.md": "surprise" });
		await expect(install({ yes: true })).rejects.toThrow(/integrity mismatch/);

		await expect(fs.stat(getSkillshareStoreDir())).rejects.toThrow();
		expect(await Bun.file(path.join(project, ".omp", "skills.json")).exists()).toBe(false);
		expect(await Bun.file(path.join(project, ".omp", "skills.lock.json")).exists()).toBe(false);
	});

	it("declining the scripts prompt downloads nothing", async () => {
		publish("1.0.0", "echo");
		approve = false;
		await expect(install({ global: true })).rejects.toThrow(/declined/);
		expect(confirmations).toEqual([`${ID}@1.0.0:scripts/run.sh`]);
		expect(client.tarball).not.toHaveBeenCalled();
		expect(await Bun.file(path.join(getAgentDir(), "skills.lock.json")).exists()).toBe(false);
	});

	it("update moves to the newest in-range version, prunes the old one, and restores a missing store dir", async () => {
		const v1 = publish("1.0.0");
		const v11 = skillTgz("1.1.0");
		const v2 = skillTgz("2.0.0");
		await install({ spec: `${ID}@^1.0.0` });

		registry = {
			pk: packument([summary("1.0.0", v1), summary("1.1.0", v11), summary("2.0.0", v2)], { latest: "2.0.0" }),
			tarballs: { "1.1.0": v11, "2.0.0": v2 },
			files: [],
		};
		const changes = await updateSkillPackages(client, { names: [], global: false, cwd: project }, hooks);

		expect(changes).toEqual([{ id: ID, from: "1.0.0", to: "1.1.0", range: "^1.0.0", restored: false }]);
		expect(await installedFile("1.0.0").exists()).toBe(false);
		expect(await installedFile("1.1.0").exists()).toBe(true);

		await removeWithRetries(getSkillStorePath(SCOPE, NAME, "1.1.0"));
		const restored = await updateSkillPackages(client, { names: [ID], global: false, cwd: project }, hooks);
		expect(restored).toEqual([{ id: ID, from: "1.1.0", to: "1.1.0", range: "^1.0.0", restored: true }]);
		expect(await installedFile("1.1.0").exists()).toBe(true);
	});

	it("uninstall drops manifest and lock entries and prunes the store", async () => {
		publish("1.0.0");
		await install({ global: true });

		expect(await uninstallSkillPackages({ names: [ID], global: true, cwd: project })).toEqual([ID]);
		expect((await readSkillsManifest(path.join(getAgentDir(), "skills.json"))).skills).toEqual({});
		expect((await readSkillsLock(path.join(getAgentDir(), "skills.lock.json"))).skills).toEqual({});
		expect(await installedFile("1.0.0").exists()).toBe(false);
		await expect(uninstallSkillPackages({ names: [ID], global: true, cwd: project })).rejects.toThrow(
			/not installed/,
		);
	});
});
