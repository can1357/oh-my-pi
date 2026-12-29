import * as fs from "node:fs";
import * as path from "node:path";
import { $env, $flag } from "@oh-my-pi/pi-utils";
import { awsSharedFilePaths, hasConfiguredAwsProfile } from "../utils/aws-profile";
import { AUTHENTICATED_SENTINEL } from "./types";

export interface AwsBedrockProviderOptions extends Readonly<Record<string, unknown>> {
	/** AWS region used in the service endpoint and SigV4 credential scope. */
	region?: string;
	/** Named AWS shared-credentials/config profile. */
	profile?: string;
	/** Amazon Bedrock API key sent as a bearer token, ahead of SigV4 credential resolution. */
	bearerToken?: string;
}

/** DMI/hypervisor identity cannot change while the process runs. */
let cachedEc2Host: boolean | undefined;

function isEc2Host(): boolean {
	if (cachedEc2Host !== undefined) return cachedEc2Host;
	// Xen instances tag DMI/hypervisor UUIDs with an `ec2` prefix. Nitro instances
	// (EKS, modern EC2) expose the instance id in board_asset_tag (`i-...`) and
	// "Amazon EC2" in the DMI vendor fields; cover both so Nitro/EKS hosts aren't
	// misread as non-EC2 (product_uuid is often mode 0400 and unreadable there).
	const checks: Array<[path: string, matches: (value: string) => boolean]> = [
		["/sys/hypervisor/uuid", v => v.startsWith("ec2")],
		["/sys/devices/virtual/dmi/id/product_uuid", v => v.startsWith("ec2")],
		["/sys/devices/virtual/dmi/id/board_asset_tag", v => v.startsWith("ec2") || v.startsWith("i-")],
		["/sys/devices/virtual/dmi/id/sys_vendor", v => v.includes("amazon ec2")],
		["/sys/devices/virtual/dmi/id/bios_vendor", v => v.includes("amazon ec2")],
	];
	cachedEc2Host = false;
	for (const [candidate, matches] of checks) {
		try {
			const value = fs.readFileSync(candidate, "utf8").trim().toLowerCase();
			if (matches(value)) {
				cachedEc2Host = true;
				break;
			}
		} catch {
			// Missing/unreadable DMI metadata means this probe is inconclusive.
		}
	}
	return cachedEc2Host;
}

/**
 * How long one stat of the shared AWS files stays current. Every model
 * availability pass asks both Bedrock providers several times (each session
 * start and each model request runs several passes), and on a slow filesystem
 * a stat of a missing file blocks the event loop for milliseconds. So while
 * the paths stay the same, the files are stat-ed again once this much time has
 * passed since the last stat began, or before an environment change makes the
 * profile be read again: a profile that `aws configure` or `aws sso login`
 * writes is seen by checks made this long or longer after the write.
 */
const AWS_SHARED_FILE_CHECK_INTERVAL_MS = 2_000;

/** Change stamps of both shared files, and when they were taken (`performance.now`, a monotonic clock). */
let awsFileStamps: { paths: string; checkedAt: number; stamps: string } | undefined;
let awsProfileProbe: { key: string; value: boolean } | undefined;

/**
 * Change stamp of one shared INI file. A file that cannot be stat'ed (absent,
 * `~/.aws` is a regular file, unsearchable parent) shares one stamp:
 * `readAwsIniSync` reads every such file as absent too.
 */
function awsFileStamp(filePath: string): string {
	try {
		const stat = fs.statSync(filePath, { throwIfNoEntry: false });
		return stat ? `${stat.mtimeMs}:${stat.size}` : "-";
	} catch {
		// `throwIfNoEntry` covers ENOENT only; ENOTDIR, EACCES and ELOOP still throw.
		return "-";
	}
}

/**
 * The current directory, or undefined once it is removed: `process.cwd()`
 * throws then, while a relative path such as `../credentials` can still name a
 * file.
 */
function currentDirectory(): string | undefined {
	try {
		return process.cwd();
	} catch {
		return undefined;
	}
}

function statAwsSharedFiles(paths: string, credentialsPath: string, configPath: string): string {
	// Taken before the stats, so a slow stat does not move the next one later.
	const checkedAt = performance.now();
	const stamps = `${awsFileStamp(credentialsPath)}\u0000${awsFileStamp(configPath)}`;
	awsFileStamps = { paths, checkedAt, stamps };
	return stamps;
}

/**
 * `hasConfiguredAwsProfile` re-reads and re-parses both shared INI files, and
 * availability checks run several times per request. The result is reused
 * while every environment input and both files' stamps are unchanged: an
 * environment change is seen on the next call, a file edit from
 * `aws configure` / `aws sso login` by checks made
 * {@link AWS_SHARED_FILE_CHECK_INTERVAL_MS} or more after it.
 */
function hasCachedAwsProfile(): boolean {
	const { credentialsPath, configPath } = awsSharedFilePaths();
	// The paths stay as given, as the profile reader opens them: the filesystem
	// resolves a `..` after a symlink. A relative path names a file under the
	// current directory, which can change, so the directory is part of the key;
	// with no directory to name, the stamps are never reused.
	const relative = !path.isAbsolute(credentialsPath) || !path.isAbsolute(configPath);
	const directory = relative ? currentDirectory() : "";
	const paths = [credentialsPath, configPath, directory ?? ""].join("\u0000");
	const inputs = [
		$env.AWS_PROFILE,
		$env.AWS_SDK_LOAD_CONFIG,
		// `credential_source` profiles resolve against these.
		!!($env.AWS_ACCESS_KEY_ID && $env.AWS_SECRET_ACCESS_KEY),
		!!($env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || $env.AWS_CONTAINER_CREDENTIALS_FULL_URI),
		$env.AWS_EC2_METADATA_DISABLED?.toLowerCase() === "true",
		paths,
	].join("\u0000");
	const cached = awsFileStamps;
	const reuse =
		directory !== undefined &&
		cached !== undefined &&
		cached.paths === paths &&
		performance.now() - cached.checkedAt < AWS_SHARED_FILE_CHECK_INTERVAL_MS;
	let key = `${inputs}\u0000${reuse ? cached.stamps : statAwsSharedFiles(paths, credentialsPath, configPath)}`;
	if (awsProfileProbe?.key === key) return awsProfileProbe.value;
	if (reuse) {
		// The files are read below. Reused stamps can predate an edit; stored with an
		// answer read after it, they would match again once the edit is undone (same
		// mtime and size) and keep that answer. So the read is keyed by fresh stamps.
		key = `${inputs}\u0000${statAwsSharedFiles(paths, credentialsPath, configPath)}`;
		if (awsProfileProbe?.key === key) return awsProfileProbe.value;
	}
	const value = hasConfiguredAwsProfile();
	awsProfileProbe = { key, value };
	return value;
}

export function hasAwsCredentialSource(): boolean {
	// Cheapest sources first: env checks, then the cached file probes.
	if ($env.AWS_ACCESS_KEY_ID && $env.AWS_SECRET_ACCESS_KEY) return true;
	if ($env.AWS_BEARER_TOKEN_BEDROCK) return true;
	if ($env.AWS_WEB_IDENTITY_TOKEN_FILE && $env.AWS_ROLE_ARN) return true;
	if ($env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || $env.AWS_CONTAINER_CREDENTIALS_FULL_URI) return true;
	const hasInstanceRole =
		$env.AWS_EC2_METADATA_DISABLED?.toLowerCase() !== "true" &&
		(!!$env.AWS_EC2_METADATA_SERVICE_ENDPOINT || isEc2Host());
	return hasInstanceRole || hasCachedAwsProfile();
}

/** Registry key marker for AWS transports that resolve their own bearer/IAM credentials. */
export function resolveAwsRegistryApiKey(options?: { allowSkipAuth?: boolean }): string | undefined {
	if (options?.allowSkipAuth && $flag("AWS_BEDROCK_SKIP_AUTH")) return AUTHENTICATED_SENTINEL;
	return hasAwsCredentialSource() ? AUTHENTICATED_SENTINEL : undefined;
}

/** Resolve a real AWS bearer token while filtering the registry's auth marker. */
export function resolveAwsBearerToken(apiKey?: string, bearerToken?: string): string | undefined {
	const resolvedApiKey = apiKey === AUTHENTICATED_SENTINEL ? undefined : apiKey;
	return bearerToken || resolvedApiKey || $env.AWS_BEARER_TOKEN_BEDROCK;
}
