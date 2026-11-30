import { expect, test } from "bun:test";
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
	await using dir = await TempDir.create("@aws-registry-");
	const env = configEnv(dir);
	if (shared) await Bun.write(env.AWS_SHARED_CREDENTIALS_FILE, shared);
	if (config) await Bun.write(env.AWS_CONFIG_FILE, config);
	await checkMantle(expected, { ...env, AWS_PROFILE: profile });
});

test("loads an implicit default config profile only when AWS_SDK_LOAD_CONFIG is enabled", async () => {
	await using dir = await TempDir.create("@aws-registry-");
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
	await using dir = await TempDir.create("@aws-registry-");
	const env = { ...configEnv(dir), AWS_PROFILE: "default" };
	await Bun.write(env.AWS_CONFIG_FILE, `${role}credential_source = ${source}\n`);
	await checkMantle(false, env);
	if (ready) await checkMantle(true, { ...env, ...ready });
});

test("sees shared config edits on the next availability check", async () => {
	await using dir = await TempDir.create("@aws-registry-");
	const env = configEnv(dir);
	await Bun.write(env.AWS_CONFIG_FILE, region);
	await withEnv({ ...awsEnv, ...env, AWS_PROFILE: "default" }, async () => {
		expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
		await Bun.write(env.AWS_CONFIG_FILE, `${region}credential_process = /bin/true\n`);
		expect(getEnvApiKey("bedrock-mantle")).toBeDefined();
		await Bun.write(env.AWS_CONFIG_FILE, region);
		expect(getEnvApiKey("bedrock-mantle")).toBeUndefined();
	});
});

test("treats shared files under a regular-file ~/.aws as absent", async () => {
	await using dir = await TempDir.create("@aws-registry-");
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
