import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	__resetInstallIdCacheForTests,
	getAgentDir,
	getConfigRootDir,
	getInstallId,
	getSavedInstallId,
	setAgentDir,
	setProfile,
} from "@oh-my-pi/pi-utils/dirs";
import { Snowflake } from "@oh-my-pi/pi-utils/snowflake";
import { saveEnv } from "./helpers/Uutils2";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

describe("getInstallId", () => {
	let tempRoot = "";
	let originalAgentDir = "";
	let restoreEnv: () => void;

	beforeEach(async () => {
		originalAgentDir = getAgentDir();
		restoreEnv = saveEnv("PI_CONFIG_DIR");
		const slug = `omp-install-id-${Snowflake.next()}`;
		tempRoot = path.join(os.tmpdir(), slug);
		await fs.mkdir(tempRoot, { recursive: true });
		// Point the resolver's config root at the temp dir. Using PI_CONFIG_DIR
		// keeps the parent equal to os.homedir() but flips the basename, so the
		// install-id file lands inside our temp tree.
		process.env.PI_CONFIG_DIR = path.relative(os.homedir(), tempRoot);
		setAgentDir(path.join(tempRoot, "agent"));
		__resetInstallIdCacheForTests();
	});

	afterEach(async () => {
		__resetInstallIdCacheForTests();
		restoreEnv();
		setAgentDir(originalAgentDir);
		await fs.rm(tempRoot, { recursive: true, force: true });
	});

	it.each([undefined, "not-a-uuid\n"])("persists a generated UUID if the existing value is %j", async prior => {
		const file = path.join(getConfigRootDir(), "install-id");
		if (prior !== undefined) await Bun.write(file, prior);
		const id = getInstallId();
		expect(id).toMatch(UUID_RE);
		expect((await Bun.file(file).text()).trim()).toBe(id);
	});

	it("loads a persisted UUID and keeps it cached across disk changes", async () => {
		const file = path.join(getConfigRootDir(), "install-id");
		const existing = "11111111-2222-3333-4444-555555555555";
		await Bun.write(file, `${existing}\n`);
		expect(getInstallId()).toBe(existing);
		await Bun.write(file, "deadbeef-0000-0000-0000-000000000000\n");
		expect(getInstallId()).toBe(existing);
	});

	it("anchors the install id to the base config root regardless of active profile", async () => {
		const baseId = getInstallId();
		const baseFile = path.join(getConfigRootDir(), "install-id");
		__resetInstallIdCacheForTests();
		setProfile("work");
		try {
			const profileRoot = getConfigRootDir();
			expect(profileRoot).not.toBe(path.dirname(baseFile));
			expect(getInstallId()).toBe(baseId);
			expect(await Bun.file(path.join(profileRoot, "install-id")).exists()).toBe(false);
		} finally {
			setProfile(undefined);
		}
	});
	it("reports the id as saved only when later processes can read it", async () => {
		expect(getSavedInstallId()).toBe(getInstallId());
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"keeps an unsaved id to this process and reports it as not saved",
		async () => {
			const root = getConfigRootDir();
			await fs.chmod(root, 0o500);
			try {
				expect(getInstallId()).toMatch(UUID_RE);
				expect(getSavedInstallId()).toBeUndefined();
			} finally {
				await fs.chmod(root, 0o700);
			}
		},
	);
});
