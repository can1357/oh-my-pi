import { isRecord } from "@oh-my-pi/pi-utils";
import {
	type CloudBrowserProvider,
	cloudRequest,
	liveStoredId,
	optionalString,
	profileKey,
	releaseOnFailure,
	requireString,
	type StoredProfileState,
} from "./common";

/**
 * A Steel profile loads only once `READY`: the first session's save returns its id while the upload still runs
 * (`UPLOADING`), and an upload can end `FAILED`.
 */
function profileState(body: unknown): StoredProfileState {
	const status = isRecord(body) ? body.status : undefined;
	if (status === undefined || status === "READY") return "ready";
	return status === "FAILED" ? "unusable" : "pending";
}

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
		const key = request.profile ? profileKey("steel", request.profile) : undefined;
		const profileId = key
			? await liveStoredId(request, "Steel", key, id => `/v1/profiles/${id}`, headers, profileState)
			: undefined;
		const body: Record<string, unknown> = {};
		if (key) {
			body.persistProfile = true;
			if (profileId) body.profileId = profileId;
		}
		request.beginCreate();
		const session = await cloudRequest(request, "Steel", "POST", "/v1/sessions", { headers, body });
		const id = requireString(session, "id", "Steel");
		const release = request.track(id, async () => {
			await cloudRequest(request, "Steel", "POST", `/v1/sessions/${encodeURIComponent(id)}/release`, {
				headers,
				timeoutMs: 10_000,
			});
		});
		return await releaseOnFailure(release, async () => {
			const cdpUrl = requireString(session, "websocketUrl", "Steel");
			const createdProfile = optionalString(session, "profileId");
			if (key && !profileId && createdProfile) await request.profiles.add(key, createdProfile);
			const liveViewUrl = optionalString(session, "debugUrl");
			return { id, cdpUrl, liveView: async () => liveViewUrl, release };
		});
	},
};
