/**
 * Local HTML that names no encoding reads as UTF-8 in a Chromium tab.
 *
 * A `file:` page carries no Content-Type charset, so Chromium decodes one without a BOM or `<meta charset>` in the
 * legacy default (windows-1252) unless its encoding detector spots UTF-8 in the first bytes it sees: a preview page an
 * agent wrote, whose first `·` comes after those, shows `Â·`. A tab pauses each `file:` document after its response
 * (CDP `Fetch`, on a session of its own) and serves one that is valid UTF-8 and names no charset as
 * `text/html; charset=utf-8`, the same URL and bytes. A page in another encoding, or one that names its own, loads
 * untouched.
 */
import type { Protocol } from "devtools-protocol";
import type { CDPSession, Page } from "puppeteer-core";

/** `file:` documents, paused once their response is in. */
const FILE_DOCUMENTS: Protocol.Fetch.RequestPattern[] = [
	{ urlPattern: "file://*", resourceType: "Document", requestStage: "Response" },
];
const UTF8 = new TextDecoder("utf-8", { fatal: true });
/** A `<meta charset>`, or an `http-equiv` Content-Type naming a charset. */
const META_CHARSET = /<meta\b[^>]*\bcharset\s*=/i;
const HTML_TYPE = /^\s*text\/html\s*(?:;|$)/i;
const CHARSET_PARAM = /;\s*charset\s*=/i;

/** A tab's pause of its `file:` documents, kept by its `BrowserNetworkManager`; see the module comment. */
export class LocalHtmlCharset {
	readonly #page: Page;
	#session: CDPSession | undefined;

	constructor(page: Page) {
		this.#page = page;
	}

	/**
	 * Pause the tab's `file:` documents, and pause them again after Puppeteer turned its request interception off. On
	 * the relay every session of a tab shares one debugger attachment, and Puppeteer's `Fetch.disable` ended this
	 * pausing too. A target refusing another session leaves pages as Chromium reads them.
	 */
	async start(): Promise<void> {
		if (!this.#session) {
			let session: CDPSession;
			try {
				session = await this.#page.createCDPSession();
			} catch {
				return;
			}
			this.#session = session;
			session.on("Fetch.requestPaused", event => void this.#serve(session, event));
		}
		await this.#session.send("Fetch.enable", { patterns: FILE_DOCUMENTS }).catch(() => undefined);
	}

	/** Close the session, which ends its pausing but not Puppeteer's interception on the relay's shared attachment. */
	async detach(): Promise<void> {
		const session = this.#session;
		this.#session = undefined;
		await session?.detach().catch(() => undefined);
	}

	/** Stop pausing and close the session. */
	async stop(): Promise<void> {
		await this.#session?.send("Fetch.disable").catch(() => undefined);
		await this.detach();
	}

	async #serve(session: CDPSession, event: Protocol.Fetch.RequestPausedEvent): Promise<void> {
		// A request-stage pause is Puppeteer's: on the relay this session hears its request interception too.
		if (event.responseStatusCode === undefined && event.responseErrorReason === undefined) return;
		const { requestId, responseStatusCode, responseHeaders } = event;
		try {
			if (responseStatusCode !== undefined && responseHeaders && namesNoCharset(responseHeaders)) {
				const response = await session.send("Fetch.getResponseBody", { requestId });
				const body = response.base64Encoded ? response.body : Buffer.from(response.body).toString("base64");
				if (readsAsUtf8(Buffer.from(body, "base64"))) {
					await session.send("Fetch.fulfillRequest", {
						requestId,
						responseCode: responseStatusCode,
						responseHeaders: responseHeaders.map(header =>
							header.name.toLowerCase() === "content-type"
								? { name: header.name, value: "text/html; charset=utf-8" }
								: header,
						),
						body,
					});
					return;
				}
			}
		} catch {
			// The page navigated on or closed while paused: the load goes on as it was.
		}
		await session.send("Fetch.continueRequest", { requestId }).catch(() => undefined);
	}
}

/** Whether the response is HTML whose Content-Type names no charset. */
function namesNoCharset(headers: Protocol.Fetch.HeaderEntry[]): boolean {
	const type = headers.find(header => header.name.toLowerCase() === "content-type")?.value;
	return type !== undefined && HTML_TYPE.test(type) && !CHARSET_PARAM.test(type);
}

/** Whether an HTML body is valid UTF-8 and names no charset of its own. */
function readsAsUtf8(body: Uint8Array): boolean {
	try {
		return !META_CHARSET.test(UTF8.decode(body));
	} catch {
		return false;
	}
}
