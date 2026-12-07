import {
	type CloudBrowserProvider,
	cloudRequest,
	liveStoredId,
	optionalString,
	profileKey,
	releaseOnFailure,
	requireString,
} from "./common";

/**
 * Steel (https://steel.dev/docs/sessions): `POST /v1/sessions` returns the session's `websocketUrl` (it carries a
 * token for that session alone) and `debugUrl` (the live view); `POST /v1/sessions/{id}/release` ends it. A profile
 * is created by the first session with `persistProfile` and saved when that session is released; later sessions load
 * it by `profileId` and, with `persistProfile` again, save their changes back. Steel profiles have no names, so omp
 * keeps the id it got for each `browser.cloud.profile`.
 */
export const steelProvider: CloudBrowserProvider = {
	id: "steel",
	label: "Steel",
	apiKeyEnv: "STEEL_API_KEY",
	baseUrlEnv: "STEEL_BASE_URL",
	defaultBaseUrl: "https://api.steel.dev",
	async create(request) {
		const headers = { "steel-api-key": request.apiKey };
		const key = request.profile ? profileKey("steel", request, request.profile) : undefined;
		const profileId = key
			? await liveStoredId(request, "Steel", key, id => `/v1/profiles/${id}`, headers)
			: undefined;
		const body: Record<string, unknown> = {};
		if (key) {
			body.persistProfile = true;
			if (profileId) body.profileId = profileId;
		}
		const session = await cloudRequest(request, "Steel", "POST", "/v1/sessions", { headers, body });
		const id = requireString(session, "id", "Steel");
		const release = async () => {
			await cloudRequest(request, "Steel", "POST", `/v1/sessions/${encodeURIComponent(id)}/release`, {
				headers,
				timeoutMs: 10_000,
			});
		};
		return await releaseOnFailure("Steel", release, async () => {
			const cdpUrl = requireString(session, "websocketUrl", "Steel");
			const createdProfile = optionalString(session, "profileId");
			if (key && !profileId && createdProfile) await request.profiles.set(key, createdProfile);
			return { id, cdpUrl, liveViewUrl: optionalString(session, "debugUrl"), release };
		});
	},
};
