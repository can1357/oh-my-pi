import { errorMessage, logger } from "@oh-my-pi/pi-utils";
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
 * The context for `browser.cloud.profile`: the one omp created for it before while it still exists, else a new
 * context named after it. Browserbase can create a context by name but not look one up by name, so omp keeps the id.
 */
async function contextId(
	request: CloudSessionRequest,
	profile: string,
	headers: Record<string, string>,
	projectId: string | undefined,
): Promise<string> {
	const key = profileKey("browserbase", request, profile, projectId);
	const known = await liveStoredId(request, "Browserbase", key, id => `/v1/contexts/${id}`, headers);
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
				`Browserbase already has a context named ${JSON.stringify(profile)} that omp did not create, and Browserbase cannot look a context up by name: set browser.cloud.profile to another name, or delete that context.`,
			);
		}
		throw err;
	}
	const id = requireString(created, "id", "Browserbase", "context");
	await request.profiles.set(key, id);
	return id;
}

/**
 * Browserbase (https://docs.browserbase.com/reference/api/create-a-session): `POST /v1/sessions` returns `connectUrl`,
 * `GET /v1/sessions/{id}/debug` the live view (`debuggerFullscreenUrl`), and `POST /v1/sessions/{id}` with
 * `status: "REQUEST_RELEASE"` ends the session. A context with `persist: true` saves cookies and storage when the
 * session ends. `BROWSERBASE_PROJECT_ID` is optional: Browserbase infers the project from the API key.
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
		const body: Record<string, unknown> = {};
		if (projectId) body.projectId = projectId;
		if (context) body.browserSettings = { context: { id: context, persist: true } };
		const session = await cloudRequest(request, "Browserbase", "POST", "/v1/sessions", { headers, body });
		const id = requireString(session, "id", "Browserbase");
		const route = `/v1/sessions/${encodeURIComponent(id)}`;
		const release = async () => {
			await cloudRequest(request, "Browserbase", "POST", route, {
				headers,
				body: projectId ? { status: "REQUEST_RELEASE", projectId } : { status: "REQUEST_RELEASE" },
				timeoutMs: 10_000,
			});
		};
		return await releaseOnFailure("Browserbase", release, async () => {
			const cdpUrl = requireString(session, "connectUrl", "Browserbase");
			let liveViewUrl: string | undefined;
			try {
				const debug = await cloudRequest(request, "Browserbase", "GET", `${route}/debug`, { headers });
				liveViewUrl = optionalString(debug, "debuggerFullscreenUrl");
			} catch (err) {
				// The session works without its live view; the open just shows no link.
				logger.debug("Browserbase live view lookup failed", { error: errorMessage(err) });
			}
			return { id, cdpUrl, liveViewUrl, release };
		});
	},
};
