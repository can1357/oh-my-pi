import { parseInternalUrl } from "../internal-urls/parse";
import type { InternalUrl } from "../internal-urls/types";

/** Check the SSH scheme prefix without parsing or validating the URL. */
export function isSshUrl(value: string): boolean {
	return /^ssh:\/\//i.test(value);
}

/** Decode the path without normalizing `..` or expanding anything except a literal `/~`. */
export function parseRemotePath(url: InternalUrl, defaultPath = ""): { homeRelative: boolean; decoded: string } {
	if (url.search) {
		throw new Error(
			`ssh:// does not support URL query strings; percent-encode a literal '?' as %3F in the path: ${url.href}`,
		);
	}
	if (url.hash) {
		throw new Error(
			`ssh:// does not support URL fragments; percent-encode a literal '#' as %23 in the path: ${url.href}`,
		);
	}
	const raw = (url.rawPathname ?? url.pathname) || defaultPath;
	const homeRelative = raw === "/~" || raw.startsWith("/~/");
	let decoded: string;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		throw new Error(`Invalid URL encoding in ssh:// path: ${url.href}`);
	}
	if (!decoded.startsWith("/")) {
		throw new Error(
			"ssh:// requires an absolute path, e.g. ssh://host/etc/hosts or ssh://host/ for the root directory",
		);
	}
	if (decoded.includes("\0")) throw new Error("ssh:// paths cannot contain a NUL byte");
	if (!homeRelative && raw.startsWith("/~") && !decoded.startsWith("/~/")) {
		throw new Error("ssh://: named-user /~user paths are unsupported; use /~/ for the connected account's HOME");
	}
	return { homeRelative, decoded };
}

/** Keep the authority as written and encode each path component independently. */
export function canonicalSshUrl(url: InternalUrl, absolute: string, homeRelative = false): string {
	const authority = /^ssh:\/\/([^/?#]*)/i.exec(url.rawHref ?? url.href)?.[1] ?? url.host;
	let path = absolute.split("/").map(encodeURIComponent).join("/");
	if (!homeRelative && path.startsWith("/~")) path = `/%7E${path.slice(2)}`;
	return `ssh://${authority}${path}`;
}

/** Normalize a directory URI without contacting the host, including on resume or removal. */
export function normalizeSshDirectory(value: string): string {
	const url = parseInternalUrl(value);
	if (!isSshUrl(value) || !url.hostname || !URL.canParse(value) || url.password) {
		throw new Error("Expected ssh://[user@]host[:port]/absolute/directory with SSH key or agent authentication");
	}
	const { homeRelative, decoded } = parseRemotePath(url, "/");
	return canonicalSshUrl(url, decoded.replace(/\/+$/, "") || "/", homeRelative);
}
