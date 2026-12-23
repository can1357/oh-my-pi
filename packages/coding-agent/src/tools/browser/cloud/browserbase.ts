import { isRecord } from "@oh-my-pi/pi-utils";
import { ToolError } from "../../tool-errors";
import {
	CloudApiError,
	type CloudBrowserProvider,
	type CloudSessionRequest,
	cloudRequest,
	liveStoredId,
	optionalString,
	profileKey,
	releaseOnFailure,
	requireString,
} from "./common";

/**
 * The context for `browser.cloud.profile`: the one omp created for it before while it still exists (and, with
 * `BROWSERBASE_PROJECT_ID` set, belongs to that project), else a new context named after it. Browserbase can create a
 * context by name but not look one up by name, so omp keeps the id. Lookup, create and record run under the profile
 * store's lock: two processes opening a new profile at once would otherwise both create it, and the loser would fail
 * on the taken name.
 */
async function contextId(
	request: CloudSessionRequest,
	profile: string,
	headers: Record<string, string>,
	projectId: string | undefined,
): Promise<string> {
	// Browserbase compares context names without regard to case: every spelling names the one context.
	const key = profileKey("browserbase", profile.toLowerCase());
	return await request.profiles.exclusive(async () => {
		const known = await liveStoredId(
			request,
			"Browserbase",
			key,
			id => `/v1/contexts/${id}`,
			headers,
			// A key that reaches several projects reads their contexts too; another project's is not this one's.
			body => (!projectId || optionalString(body, "projectId") === projectId ? "ready" : "unusable"),
		);
		if (known) return known;
		let created: unknown;
		try {
			created = await cloudRequest(request, "Browserbase", "POST", "/v1/contexts", {
				headers,
				body: projectId ? { name: profile, projectId } : { name: profile },
			});
		} catch (err) {
			if (err instanceof CloudApiError && err.status === 409) {
				throw new ToolError(
					`Browserbase already has a context named ${JSON.stringify(profile)} (in any letter case), but omp has no usable record of its id, and Browserbase cannot look a context up by name: set browser.cloud.profile to another name. Deleting that context would free the name, but also remove any logins saved in it.`,
				);
			}
			throw err;
		}
		const id = requireString(created, "id", "Browserbase", "context");
		await request.profiles.add(key, id);
		return id;
	});
}

/**
 * How long a session may run, in seconds. A keep alive session outlives omp's connections, so this is what ends one omp
 * could not release (killed, host lost, create answer lost); without it the project's own default applies.
 */
const SESSION_TIMEOUT_SEC = 3600;

/**
 * Browserbase (https://docs.browserbase.com/reference/api/create-a-session): `POST /v1/sessions` returns `connectUrl`,
 * `GET /v1/sessions/{id}/debug` the live view of each open page (`pages[].debuggerFullscreenUrl`, by CDP target id),
 * and `POST /v1/sessions/{id}` with `status: "REQUEST_RELEASE"` ends the session. Without `keepAlive` a session also
 * ends when a connection to it closes, and omp opens one for itself and one per tab. A context with `persist: true`
 * saves cookies and storage when the session ends. Sessions are neither recorded nor logged: Browserbase defaults both
 * on, and its live view is where a person types a sign-in or 2FA code. `BROWSERBASE_PROJECT_ID` is optional:
 * Browserbase infers the project from the API key.
 */
export const browserbaseProvider: CloudBrowserProvider = {
	id: "browserbase",
	label: "Browserbase",
	apiKeyEnv: "BROWSERBASE_API_KEY",
	baseUrlEnv: "BROWSERBASE_BASE_URL",
	defaultBaseUrl: "https://api.browserbase.com",
	async create(request) {
		const headers = { "X-BB-API-Key": request.apiKey };
		const projectId = request.env.BROWSERBASE_PROJECT_ID?.trim() || undefined;
		const context = request.profile ? await contextId(request, request.profile, headers, projectId) : undefined;
		const browserSettings: Record<string, unknown> = { recordSession: false, logSession: false };
		if (context) browserSettings.context = { id: context, persist: true };
		const body: Record<string, unknown> = { browserSettings, keepAlive: true, timeout: SESSION_TIMEOUT_SEC };
		if (projectId) body.projectId = projectId;
		request.beginCreate();
		let session: unknown;
		try {
			session = await cloudRequest(request, "Browserbase", "POST", "/v1/sessions", { headers, body });
		} catch (err) {
			// Browserbase documents no error code for a plan without keep alive; its message names the feature.
			if (
				err instanceof CloudApiError &&
				(err.status === 402 || err.status === 403) &&
				/keep[\s_-]?alive/i.test(err.message)
			) {
				throw new ToolError(
					`omp needs a Browserbase plan with keep alive sessions (a paid plan): without keep alive, closing one tab ends the session under every other tab. Upgrade the plan, or set browser.provider to another vendor. ${err.message}`,
				);
			}
			throw err;
		}
		const id = requireString(session, "id", "Browserbase");
		const route = `/v1/sessions/${encodeURIComponent(id)}`;
		const release = request.track(id, async () => {
			await cloudRequest(request, "Browserbase", "POST", route, {
				headers,
				body: projectId ? { status: "REQUEST_RELEASE", projectId } : { status: "REQUEST_RELEASE" },
				timeoutMs: 10_000,
				session: id,
			});
		});
		return await releaseOnFailure(release, async () => ({
			id,
			cdpUrl: requireString(session, "connectUrl", "Browserbase"),
			// One link per page, listed once the page exists: the session-wide link shows whichever page is in front.
			async liveView(targetId) {
				if (!targetId) return undefined;
				const debug = await cloudRequest(request, "Browserbase", "GET", `${route}/debug`, {
					headers,
					session: id,
				});
				const pages = isRecord(debug) && Array.isArray(debug.pages) ? debug.pages : [];
				return optionalString(
					pages.find(page => isRecord(page) && page.id === targetId),
					"debuggerFullscreenUrl",
				);
			},
			release,
		}));
	},
};
