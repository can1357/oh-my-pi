import { isRecord } from "@oh-my-pi/pi-utils";
import {
	type CloudBrowserProvider,
	type CloudSessionRequest,
	cloudRequest,
	liveStoredId,
	optionalString,
	profileKey,
	releaseOnFailure,
	requireString,
} from "./common";

const PAGE_SIZE = 100;

/**
 * The id of the profile named exactly `profile`, searching every page of the list: its `query` also matches user ids
 * and other names containing it.
 */
async function findProfile(request: CloudSessionRequest, profile: string, headers: Record<string, string>) {
	let seen = 0;
	for (let page = 1; ; page++) {
		const listed = await cloudRequest(
			request,
			"Browser Use",
			"GET",
			`/profiles?query=${encodeURIComponent(profile)}&pageSize=${PAGE_SIZE}&pageNumber=${page}`,
			{ headers },
		);
		const items = isRecord(listed) && Array.isArray(listed.items) ? listed.items : [];
		const id = optionalString(
			items.find(item => isRecord(item) && item.name === profile),
			"id",
		);
		if (id) return id;
		seen += items.length;
		const total = isRecord(listed) && typeof listed.totalItems === "number" ? listed.totalItems : seen;
		if (!items.length || seen >= total) return undefined;
	}
}

/**
 * The profile for `browser.cloud.profile`: the id omp recorded while it still exists, else the profile of that exact
 * name, else a new profile with that name. Lookup, create and record run under the profile store's lock, so two
 * processes opening a new profile at once make one.
 */
async function profileId(request: CloudSessionRequest, profile: string, headers: Record<string, string>) {
	const key = profileKey("browser-use", profile);
	return await request.profiles.exclusive(async () => {
		const known = await liveStoredId(request, "Browser Use", key, id => `/profiles/${id}`, headers);
		if (known) return known;
		const id =
			(await findProfile(request, profile, headers)) ??
			requireString(
				await cloudRequest(request, "Browser Use", "POST", "/profiles", { headers, body: { name: profile } }),
				"id",
				"Browser Use",
				"profile",
			);
		await request.profiles.add(key, id);
		return id;
	});
}

/**
 * Browser Use cloud browsers (https://docs.browser-use.com/cloud/browser/playwright-puppeteer-selenium): API v4
 * `POST /browsers` returns `cdpUrl` and `liveUrl`; closing CDP does not stop the browser, `PATCH /browsers/{id}` with
 * `action: "stop"` does. `cdpUrl` is an `https://` URL that also takes a websocket under `wss://`. A `profileId` loads
 * and keeps the profile's cookies and storage.
 */
export const browserUseProvider: CloudBrowserProvider = {
	id: "browser-use",
	label: "Browser Use",
	apiKeyEnv: "BROWSER_USE_API_KEY",
	baseUrlEnv: "BROWSER_USE_BASE_URL",
	defaultBaseUrl: "https://api.browser-use.com/api/v4",
	async create(request) {
		const headers = { "X-Browser-Use-API-Key": request.apiKey };
		const body = request.profile ? { profileId: await profileId(request, request.profile, headers) } : {};
		request.beginCreate();
		const browser = await cloudRequest(request, "Browser Use", "POST", "/browsers", { headers, body });
		const id = requireString(browser, "id", "Browser Use", "browser");
		const release = request.track(id, async () => {
			await cloudRequest(request, "Browser Use", "PATCH", `/browsers/${encodeURIComponent(id)}`, {
				headers,
				body: { action: "stop" },
				timeoutMs: 10_000,
				session: id,
			});
		});
		return await releaseOnFailure(release, async () => {
			// omp's HTTP discovery speaks plain HTTP to local browsers only, so connect to the websocket directly.
			const cdpUrl = requireString(browser, "cdpUrl", "Browser Use", "browser").replace(/^https:/i, "wss:");
			const liveViewUrl = optionalString(browser, "liveUrl");
			return { id, cdpUrl, liveView: async () => liveViewUrl, release };
		});
	},
};
