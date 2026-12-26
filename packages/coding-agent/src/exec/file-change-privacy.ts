import * as os from "node:os";
import * as path from "node:path";
import type { FileChangePrivacy } from "@oh-my-pi/pi-natives";
import {
	getAuthBrokerSnapshotCachePath,
	getBlobsDir,
	getCommitCacheDbPath,
	getDaemonDir,
	getGithubCacheDbPath,
	getJudgmentCacheDbPath,
	getLogsDir,
	getManagedFileChangeRoots,
	getNativesDir,
	getSessionsDir,
} from "@oh-my-pi/pi-utils/dirs";
import { resolveClaudePaths } from "../config/claude-paths";
import { daemonDir } from "../daemon/paths";
import type { ResolveContext } from "../internal-urls/types";

/** Locations, not filename rules: native collectors also check resolved paths and built-in credential names. */
export function getFileChangePrivacy({
	session,
	localProtocolOptions,
	sessionFile,
}: Pick<ResolveContext, "session" | "localProtocolOptions" | "sessionFile"> = {}): FileChangePrivacy {
	const env = process.env;
	const privatePaths = new Set<string>();
	function add(value: string | null | undefined): void {
		if (value) privatePaths.add(path.isAbsolute(value) ? value : path.resolve(value));
	}

	add(getSessionsDir());
	add(getBlobsDir());
	add(getLogsDir());
	add(getDaemonDir());
	add(daemonDir());
	add(getNativesDir());
	add(getAuthBrokerSnapshotCachePath());
	function addDatabase(file: string): void {
		for (const suffix of ["", "-wal", "-shm", "-journal"]) add(file + suffix);
	}
	if (env.OMP_GITHUB_CACHE_DB) addDatabase(getGithubCacheDbPath());
	if (env.OMP_COMMIT_CACHE_DB) addDatabase(getCommitCacheDbPath());
	if (env.OMP_JUDGMENT_CACHE_DB) addDatabase(getJudgmentCacheDbPath());

	add(env.PI_CODING_AGENT_SESSION_DIR);
	const storageDirs = session?.sessionManager?.getSessionStorageDirs?.();
	if (storageDirs) for (const dir of storageDirs) add(dir);
	add(env.PI_SESSION_FILE);
	add(env.PI_ARTIFACTS_DIR);
	add(sessionFile ?? session?.getSessionFile?.());
	add(session?.getArtifactsDir?.());
	// Subagents may pin local:// to their parent's artifacts while writing a different transcript.
	const pinnedLocal = localProtocolOptions ?? session?.localProtocolOptions;
	if (pinnedLocal) {
		try {
			add(pinnedLocal.getArtifactsDir?.());
		} catch {}
		try {
			add(pinnedLocal.getLocalRoot?.());
		} catch {}
	}
	// Temp roots are always excluded, even when a worktree lives inside one.
	// The native policy checks both their logical and physical spellings.
	add(os.tmpdir());

	// Exact files for mixed-purpose locations (e.g. CARGO_HOME); never hide a
	// credential file's parent or treat an arbitrary GIT_CONFIG_GLOBAL as a secret.
	const home = os.homedir();
	for (const file of [
		env.AWS_CONFIG_FILE,
		env.AWS_SHARED_CREDENTIALS_FILE,
		env.AWS_WEB_IDENTITY_TOKEN_FILE,
		env.GOOGLE_APPLICATION_CREDENTIALS,
		env.CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE,
		env.CLOUDSDK_AUTH_ACCESS_TOKEN_FILE,
		env.NETRC,
		env.NPM_CONFIG_USERCONFIG,
		env.npm_config_userconfig,
		env.REGISTRY_AUTH_FILE,
	])
		add(file);
	for (const file of env.KUBECONFIG?.split(path.delimiter) ?? []) add(file);
	for (const name of [".ssh", ".aws", ".gnupg", ".azure", ".kube", ".netrc", "_netrc", ".git-credentials", ".npmrc"]) {
		add(path.join(home, name));
	}
	add(env.GNUPGHOME);
	add(env.AZURE_CONFIG_DIR);
	add(env.CLOUDSDK_CONFIG);
	add(env.PASSWORD_STORE_DIR || path.join(home, ".password-store"));
	const data = env.XDG_DATA_HOME || path.join(home, ".local", "share");
	add(path.join(data, "keyrings"));
	add(path.join(data, "opencode", "auth.json"));
	const docker = env.DOCKER_CONFIG || path.join(home, ".docker");
	add(path.join(docker, "config.json"));
	add(path.join(docker, "contexts", "tls"));
	const cargo = env.CARGO_HOME || path.join(home, ".cargo");
	add(path.join(cargo, "credentials"));
	add(path.join(cargo, "credentials.toml"));
	add(path.join(cargo, "registry"));
	add(path.join(cargo, "git", "db"));
	const npmCache = env.npm_config_cache || env.NPM_CONFIG_CACHE || path.join(home, ".npm");
	add(path.join(npmCache, "_cacache"));
	add(path.join(npmCache, "_logs"));
	add(path.join(env.CODEX_HOME || path.join(home, ".codex"), "auth.json"));
	const claude = resolveClaudePaths(home, env);
	add(path.join(claude.configDir, ".credentials.json"));
	add(claude.configFile);

	const config = path.join(home, ".config");
	for (const dir of new Set([config, env.XDG_CONFIG_HOME || config])) {
		add(path.join(dir, "git", "credentials"));
		add(path.join(dir, "gh", "hosts.yml"));
		add(path.join(dir, "glab-cli", "config.yml"));
		add(path.join(dir, "gcloud"));
		add(path.join(dir, "containers", "auth.json"));
	}
	if (env.GH_CONFIG_DIR) add(path.join(env.GH_CONFIG_DIR, "hosts.yml"));
	if (env.GLAB_CONFIG_DIR) add(path.join(env.GLAB_CONFIG_DIR, "config.yml"));
	if (env.XDG_RUNTIME_DIR) add(path.join(env.XDG_RUNTIME_DIR, "containers", "auth.json"));
	const { stateRoots, workRoots } = getManagedFileChangeRoots();
	if (process.platform === "win32") {
		const roaming = env.APPDATA || path.join(home, "AppData", "Roaming");
		const localApp = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
		add(path.join(localApp, "Temp"));
		if (env.SystemRoot) add(path.join(env.SystemRoot, "Temp"));
		add(path.join(roaming, "gcloud"));
		add(path.join(roaming, "gnupg"));
		for (const dir of [roaming, localApp]) {
			add(path.join(dir, "Microsoft", "Credentials"));
			add(path.join(dir, "Microsoft", "Vault"));
			add(path.join(dir, "GitHub CLI", "hosts.yml"));
			add(path.join(dir, "glab-cli", "config.yml"));
		}
	} else {
		add("/tmp");
		add("/var/tmp");
		for (const file of ["/etc/shadow", "/etc/shadow-", "/etc/gshadow", "/etc/gshadow-", "/etc/master.passwd"])
			add(file);
		if (process.platform === "darwin") {
			add(path.join(home, "Library", "Keychains"));
			add(path.join(home, "Library", "Application Support", "glab-cli", "config.yml"));
			// Cache noise, not a credential store: an explicitly managed checkout here stays eligible.
			stateRoots.push(path.join(home, "Library", "Caches"));
		}
	}
	return { stateRoots, workRoots, privatePaths: [...privatePaths] };
}
