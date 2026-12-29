import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { TempDir } from "../../utils/src/temp";
import { withEnv } from "./helpers";

const awsEnv = {
	AWS_ACCESS_KEY_ID: undefined,
	AWS_SECRET_ACCESS_KEY: undefined,
	AWS_BEARER_TOKEN_BEDROCK: undefined,
	AWS_BEDROCK_SKIP_AUTH: undefined,
	AWS_PROFILE: undefined,
	AWS_SDK_LOAD_CONFIG: undefined,
	AWS_WEB_IDENTITY_TOKEN_FILE: undefined,
	AWS_ROLE_ARN: undefined,
	AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined,
	AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined,
	AWS_EXECUTION_ENV: undefined,
	AWS_EC2_METADATA_SERVICE_ENDPOINT: undefined,
	AWS_EC2_METADATA_DISABLED: "true",
	AWS_SHARED_CREDENTIALS_FILE: "/missing/aws-credentials",
	AWS_CONFIG_FILE: "/missing/aws-config",
};

type Env = Record<string, string | undefined>;
const credentials = "[default]\naws_access_key_id = test\naws_secret_access_key = test-secret\n";
const region = "[default]\nregion = us-east-1\n";
const role = "[default]\nrole_arn = arn:aws:iam::111122223333:role/user\n";
const configEnv = (dir: TempDir) => ({
	AWS_SHARED_CREDENTIALS_FILE: dir.join("credentials"),
	AWS_CONFIG_FILE: dir.join("config"),
});

function checkMantle(expected: boolean, env: Env) {
	return withEnv({ ...awsEnv, ...env }, async () => {
		expect(getEnvApiKey("bedrock-mantle") !== undefined).toBe(expected);
	});
}

/** Runs `run` with `performance.now` (the shared-file check interval's clock) under its control. */
async function withClock(run: (advance: (ms: number) => void) => Promise<void>): Promise<void> {
	// Whole milliseconds: with a fractional start, start + 2000 - start can land just below 2000.
	let now = Math.ceil(performance.now());
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	try {
		await run(ms => {
			now += ms;
		});
	} finally {
		clock.mockRestore();
	}
}

/** Runs `run` under a controlled clock, then returns to the current directory. */
async function keepingCwd(run: (advance: (ms: number) => void) => Promise<void>): Promise<void> {
	const cwd = process.cwd();
	try {
		await withClock(run);
	} finally {
		process.chdir(cwd);
	}
}

/**
 * Enters `work`, which holds `link`, a symlink to `elsewhere/target`. For the filesystem,
 * `link/../credentials` is then `elsewhere/credentials`, not a file in `work`. Returns that path.
 */
async function enterSymlinkedWorkDir(dir: TempDir): Promise<string> {
	await fs.promises.mkdir(dir.join("work"));
	await fs.promises.mkdir(dir.join("elsewhere", "target"), { recursive: true });
	await fs.promises.symlink(dir.join("elsewhere", "target"), dir.join("work", "link"));
	process.chdir(dir.join("work"));
	return dir.join("elsewhere", "credentials");
}

test("recognizes the auth bypass for Bedrock Converse only", async () => {
	await withEnv({ ...awsEnv, AWS_BEDROCK_SKIP_AUTH: "1" }, async () => {
		expect(getEnvApiKey("amazon-bedrock")).toBeDefined();
		expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
	});
});

test.each([
	["shared credentials", credentials, "", undefined, true],
	[
		"incomplete credentials and a region-only config",
		"[default]\naws_access_key_id = incomplete\n",
		region,
		undefined,
		false,
	],
	["an orphaned role", "", role, "default", false],
	[
		"a source_profile role chain",
		"",
		`[profile irsa]\nrole_arn = arn:aws:iam::111122223333:role/workspace\nweb_identity_token_file = /var/run/secrets/token\n\n${role}source_profile = irsa\n`,
		"default",
		true,
	],
] as const)("checks credential availability with %s", async (_name, shared, config, profile, expected) => {
	await using dir = await TempDir.create("aws-registry-");
	const env = configEnv(dir);
	if (shared) await Bun.write(env.AWS_SHARED_CREDENTIALS_FILE, shared);
	if (config) await Bun.write(env.AWS_CONFIG_FILE, config);
	await checkMantle(expected, { ...env, AWS_PROFILE: profile });
});

test("loads an implicit default config profile only when AWS_SDK_LOAD_CONFIG is enabled", async () => {
	await using dir = await TempDir.create("aws-registry-");
	const env = configEnv(dir);
	await Bun.write(env.AWS_CONFIG_FILE, "[default]\ncredential_process = /bin/credential-helper\n");
	await checkMantle(false, env);
	await checkMantle(true, { ...env, AWS_SDK_LOAD_CONFIG: "1" });
});

test.each<[string, Env | undefined]>([
	["Environment", { AWS_ACCESS_KEY_ID: "AKIAREADY", AWS_SECRET_ACCESS_KEY: "ready-secret" }],
	["EcsContainer", { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/test" }],
	["Ec2InstanceMetadata", { AWS_EC2_METADATA_DISABLED: "false" }],
	["Unknown", undefined],
])("gates the %s role credential source by readiness", async (source, ready) => {
	await using dir = await TempDir.create("aws-registry-");
	const env = { ...configEnv(dir), AWS_PROFILE: "default" };
	await Bun.write(env.AWS_CONFIG_FILE, `${role}credential_source = ${source}\n`);
	await checkMantle(false, env);
	if (ready) await checkMantle(true, { ...env, ...ready });
});

test("sees shared config edits on checks two seconds after them", async () => {
	await using dir = await TempDir.create("aws-registry-");
	const env = configEnv(dir);
	await Bun.write(env.AWS_CONFIG_FILE, region);
	await withClock(advance =>
		withEnv({ ...awsEnv, ...env, AWS_PROFILE: "default" }, async () => {
			expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
			// What `aws configure` / `aws sso login` in another terminal does.
			await Bun.write(env.AWS_CONFIG_FILE, `${region}credential_process = /bin/true\n`);
			advance(2_000);
			expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
			await Bun.write(env.AWS_CONFIG_FILE, region);
			advance(2_000);
			expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
		}),
	);
});

test("stats each shared file once per two seconds, not on every availability check", async () => {
	// Each model availability pass checks both Bedrock providers several times; on a slow
	// filesystem every stat of a missing file blocked the event loop for milliseconds.
	await using dir = await TempDir.create("aws-registry-");
	const env = configEnv(dir);
	const statSync = spyOn(fs, "statSync");
	const sharedFileStats = () =>
		statSync.mock.calls.filter(([file]) => file === env.AWS_SHARED_CREDENTIALS_FILE || file === env.AWS_CONFIG_FILE)
			.length;
	const checkMantleTimes = (times: number) => {
		for (let i = 0; i < times; i++) expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
	};
	try {
		await withClock(advance =>
			withEnv({ ...awsEnv, ...env }, async () => {
				for (let i = 0; i < 50; i++) {
					expect(getEnvApiKey("amazon-bedrock")).toBeUndefined();
					expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
				}
				expect(sharedFileStats()).toBe(2);
				advance(1_999);
				checkMantleTimes(50);
				expect(sharedFileStats()).toBe(2);
				advance(1);
				checkMantleTimes(50);
				expect(sharedFileStats()).toBe(4);
			}),
		);
	} finally {
		statSync.mockRestore();
	}
});

test("recognizes a shared credentials file created after the first check", async () => {
	await using dir = await TempDir.create("aws-registry-");
	const env = configEnv(dir);
	await withClock(advance =>
		withEnv({ ...awsEnv, ...env }, async () => {
			expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
			await Bun.write(env.AWS_SHARED_CREDENTIALS_FILE, credentials);
			advance(2_000);
			expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
			expect(getEnvApiKey("amazon-bedrock")).toBeDefined();
		}),
	);
});

test("follows the shared files after a profile switch even when a file edit is undone", async () => {
	// A switch rereads the files; an answer stored under stamps from before an edit would match
	// again once the edit is undone (same mtime and size) and outlive every later stat.
	await using dir = await TempDir.create("aws-registry-");
	const env = configEnv(dir);
	const aside = dir.join("credentials.aside");
	await Bun.write(env.AWS_SHARED_CREDENTIALS_FILE, credentials.replace("[default]", "[work]"));
	await withClock(async advance => {
		await checkMantle(false, { ...env, AWS_PROFILE: "default" });
		await fs.promises.rename(env.AWS_SHARED_CREDENTIALS_FILE, aside);
		await withEnv({ ...awsEnv, ...env, AWS_PROFILE: "work" }, async () => {
			expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
			// The same file comes back: a rename keeps its mtime and size.
			await fs.promises.rename(aside, env.AWS_SHARED_CREDENTIALS_FILE);
			advance(2_000);
			expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
		});
	});
});

test("resolves relative shared-file overrides against the current directory", async () => {
	await using dir = await TempDir.create("aws-registry-");
	await fs.promises.mkdir(dir.join("without-profile"));
	await Bun.write(dir.join("with-profile", "credentials"), credentials);
	await keepingCwd(() =>
		withEnv({ ...awsEnv, AWS_SHARED_CREDENTIALS_FILE: "credentials", AWS_CONFIG_FILE: "config" }, async () => {
			process.chdir(dir.join("without-profile"));
			expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
			process.chdir(dir.join("with-profile"));
			expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
		}),
	);
});

test.skipIf(process.platform === "win32")(
	"keeps checking relative shared-file overrides after the current directory is removed",
	async () => {
		// `process.cwd()` throws then, and `../credentials` still names the removed directory's parent.
		await using dir = await TempDir.create("aws-registry-");
		const withoutProfile = dir.join("without-profile", "removed");
		const withProfile = dir.join("with-profile", "removed");
		await fs.promises.mkdir(withoutProfile, { recursive: true });
		await fs.promises.mkdir(withProfile, { recursive: true });
		await Bun.write(dir.join("with-profile", "credentials"), credentials);
		await keepingCwd(() =>
			withEnv(
				{ ...awsEnv, AWS_SHARED_CREDENTIALS_FILE: "../credentials", AWS_CONFIG_FILE: "../config" },
				async () => {
					process.chdir(withoutProfile);
					await fs.promises.rmdir(withoutProfile);
					expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
					process.chdir(withProfile);
					await fs.promises.rmdir(withProfile);
					expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
				},
			),
		);
	},
);

test("follows a relative override through a symlink as the file reader does", async () => {
	await using dir = await TempDir.create("aws-registry-");
	await keepingCwd(async () => {
		await Bun.write(await enterSymlinkedWorkDir(dir), credentials);
		await checkMantle(false, { AWS_SHARED_CREDENTIALS_FILE: "credentials", AWS_CONFIG_FILE: "config" });
		await checkMantle(true, { AWS_SHARED_CREDENTIALS_FILE: "link/../credentials", AWS_CONFIG_FILE: "config" });
	});
});

test("recognizes a file behind a symlinked relative override created after the first check", async () => {
	await using dir = await TempDir.create("aws-registry-");
	await keepingCwd(async advance => {
		const target = await enterSymlinkedWorkDir(dir);
		await withEnv(
			{ ...awsEnv, AWS_SHARED_CREDENTIALS_FILE: "link/../credentials", AWS_CONFIG_FILE: "config" },
			async () => {
				expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
				await Bun.write(target, credentials);
				advance(2_000);
				expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
			},
		);
	});
});

test("sees a file written during a slow stat on checks two seconds after the write", async () => {
	await using dir = await TempDir.create("aws-registry-");
	const env = configEnv(dir);
	const realStatSync = fs.statSync;
	let afterStat: ((file: unknown) => void) | undefined;
	const statSync = spyOn(fs, "statSync").mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
		const result = realStatSync(...args);
		afterStat?.(args[0]);
		return result;
	}) as typeof fs.statSync);
	try {
		await withClock(advance =>
			withEnv({ ...awsEnv, ...env }, async () => {
				expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
				advance(2_000);
				// This check stats both files again and keeps its stored answer. The credentials file
				// is written 1 ms after its stat found none, while the config stat blocks for 25 ms.
				afterStat = file => {
					if (file === env.AWS_SHARED_CREDENTIALS_FILE) {
						advance(1);
						fs.writeFileSync(env.AWS_SHARED_CREDENTIALS_FILE, credentials);
					} else if (file === env.AWS_CONFIG_FILE) {
						advance(25);
					}
				};
				expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
				afterStat = undefined;
				// Now two seconds after the write.
				advance(2_000 - 25);
				expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
			}),
		);
	} finally {
		statSync.mockRestore();
	}
});

test("treats shared files under a regular-file ~/.aws as absent", async () => {
	await using dir = await TempDir.create("aws-registry-");
	const awsFile = dir.join(".aws");
	const localCredentials = dir.join("credentials");
	await Promise.all([Bun.write(awsFile, "not a directory\n"), Bun.write(localCredentials, credentials)]);
	const env = { AWS_SHARED_CREDENTIALS_FILE: `${awsFile}/credentials`, AWS_CONFIG_FILE: `${awsFile}/config` };
	await checkMantle(false, env);
	await checkMantle(true, { ...env, AWS_SHARED_CREDENTIALS_FILE: localCredentials });
});

test("recognizes an explicitly configured EC2 metadata endpoint", async () => {
	await checkMantle(true, {
		AWS_EC2_METADATA_DISABLED: undefined,
		AWS_EC2_METADATA_SERVICE_ENDPOINT: "http://169.254.169.254",
	});
});
