import { describe, expect, it } from "bun:test";
import {
	applyQueryConstraints,
	formatQuery,
	formatScraperQuery,
	GOOGLE_QUERY_SYNTAX,
	matchesQueryConstraints,
	matchesSite,
	parseDateValue,
	parseSearchQuery,
} from "@oh-my-pi/pi-coding-agent/web/search/query";
import type { SearchSource } from "@oh-my-pi/pi-coding-agent/web/search/types";

const termTexts = (query: string) => parseSearchQuery(query).terms.map(t => t.text);

describe("parseSearchQuery", () => {
	it.each<[string, string, Record<string, unknown>]>([
		[
			"leaves plain queries untouched",
			"rust async runtime comparison",
			{ text: "rust async runtime comparison", hasDirectives: false, hasConstraints: false },
		],
		[
			"parses site: aliases and exclusions with normalization",
			"kubernetes site:HTTPS://Docs.K8s.IO/ domain:cncf.io -site:*.reddit.com host:github.com/kubernetes",
			{
				sites: ["docs.k8s.io", "cncf.io", "github.com/kubernetes"],
				excludedSites: ["reddit.com"],
				text: "kubernetes",
				hasConstraints: true,
			},
		],
		[
			"adopts the next token when a directive value is space-separated",
			"site: arxiv.org transformer scaling",
			{ sites: ["arxiv.org"], text: "transformer scaling" },
		],
		[
			"does not adopt operators as space-separated values",
			"site: OR site:example.com",
			{ sites: ["example.com"], text: "" },
		],
		[
			"keeps prose as text when a space-separated site value is not a domain",
			"Agent host: tgrep keeps a 9 GB index per clone",
			{ sites: [], text: "Agent host: tgrep keeps a 9 GB index per clone", hasConstraints: false },
		],
		[
			"keeps prose as text when a dotted site value is not a hostname",
			'Remote host: unreachable. Check host: /etc/hosts.allow or host: "see foo.ts/bar for details"',
			{
				sites: [],
				text: 'Remote host: unreachable. Check host: /etc/hosts.allow or host: "see foo.ts/bar for details"',
				hasConstraints: false,
			},
		],
		[
			"parses inurl/intitle/intext variants including quoted values",
			'inurl:docs intitle:"getting started" -intitle:deprecated inbody:websocket handshake',
			{
				inUrl: ["docs"],
				inTitle: ["getting started"],
				excludedInTitle: ["deprecated"],
				inText: ["websocket"],
				text: "handshake",
			},
		],
		[
			"routes every following term for allintitle:",
			"allintitle: budget planning tips",
			{ inTitle: ["budget", "planning", "tips"], text: "" },
		],
		[
			"parses filetype/ext with normalization",
			"quarterly report filetype:PDF ext:.xlsx -filetype:doc",
			{ filetypes: ["pdf", "xlsx"], excludedFiletypes: ["doc"] },
		],
		[
			"parses date bounds",
			"llm evals after:2024 before:2025-06-15",
			{ after: "2024-01-01", before: "2025-06-15", text: "llm evals" },
		],
		["parses since: with slashes", "x since:2023/07/01", { after: "2023-07-01" }],
		["parses until: year-month", "x until:2024-02", { before: "2024-02-01" }],
		["parses US dates", "x after:6/15/2024", { after: "2024-06-15" }],
		["parses day-first dates", "x after:15/6/2024", { after: "2024-06-15" }],
		[
			"parses quoted phrases including smart quotes and negated phrases",
			'"exact phrase" \u201csmart quoted\u201d -"not this"',
			{
				terms: [
					{ text: "exact phrase", phrase: true },
					{ text: "smart quoted", phrase: true },
					{ text: "not this", phrase: true, negated: true },
				],
				text: '"exact phrase" "smart quoted" -"not this"',
			},
		],
		[
			"swallows OR between directives instead of grouping terms",
			"caching site:redis.io OR site:memcached.org",
			{ sites: ["redis.io", "memcached.org"], terms: [{ text: "caching" }] },
		],
		[
			"keeps wikipedia-style parens inside directive values",
			"site:en.wikipedia.org/wiki/Rust_(programming_language) borrow checker",
			{ sites: ["en.wikipedia.org/wiki/rust_(programming_language)"], text: "borrow checker" },
		],
		[
			"treats legacy +term as an exact phrase",
			"+immutable data",
			{ terms: [{ text: "immutable", phrase: true }, { text: "data" }] },
		],
		["parses lang: into a language code", "documentation lang:EN-us", { lang: "en-us", hasConstraints: false }],
	])("%s", (_name, query, expected) => {
		expect(parseSearchQuery(query)).toMatchObject(expected);
	});

	it("keeps unknown colon tokens and unparseable dates as plain terms", () => {
		expect(termTexts("error TS2345: https://example.com/a?b=c C:\\Users\\me")).toEqual([
			"error",
			"TS2345:",
			"https://example.com/a?b=c",
			"C:\\Users\\me",
		]);
		const q = parseSearchQuery("release before:soon");
		expect(q.before).toBeUndefined();
		expect(q.hasConstraints).toBe(false);
		expect(q.terms.map(t => t.text)).toEqual(["release", "before:soon"]);
		// A space-separated word that is not a date stays in the query instead of being dropped.
		const spaced = parseSearchQuery("Retry after: 5 seconds");
		expect(spaced.after).toBeUndefined();
		expect(spaced.terms.map(t => t.text)).toEqual(["Retry", "after:", "5", "seconds"]);
	});

	it("groups OR/pipe alternatives, treats AND as conjunction and NOT as negation", () => {
		const q = parseSearchQuery("(react OR vue OR svelte) AND hooks");
		const groups = q.terms.map(t => t.group);
		expect(q.terms.map(t => t.text)).toEqual(["react", "vue", "svelte", "hooks"]);
		expect(groups[0]).toBeDefined();
		expect(new Set(groups.slice(0, 3)).size).toBe(1);
		expect(groups[3]).toBeUndefined();
		expect(q.text).toBe("(react OR vue OR svelte) hooks");

		const piped = parseSearchQuery("deno | bun NOT node");
		expect(piped.terms[0].group).toBe(piped.terms[1].group);
		expect(piped.terms[2]).toMatchObject({ text: "node", negated: true });
	});
});

describe("parseDateValue", () => {
	it.each(["2024-13-01", "2024-00-10", "notadate", "24-01-01"])("rejects %s", value => {
		expect(parseDateValue(value)).toBeUndefined();
	});
});

describe("formatQuery", () => {
	it.each([
		[
			"re-emits full Google syntax",
			'release notes site:github.com -site:gist.github.com filetype:md after:2024-05-01 intitle:"v2"',
			GOOGLE_QUERY_SYNTAX,
			"release notes site:github.com -site:gist.github.com intitle:v2 filetype:md after:2024-05-01",
		],
		[
			"emits OR-grouped multi-site queries",
			"cve site:nvd.nist.gov site:mitre.org",
			GOOGLE_QUERY_SYNTAX,
			"cve (site:nvd.nist.gov OR site:mitre.org)",
		],
		[
			"produces plain keywords without engine syntax",
			'(react OR vue) "state management" -redux site:dev.to filetype:pdf',
			{},
			"react vue state management",
		],
		[
			"falls back to constraint values for directive-only queries",
			"site:kubernetes.io filetype:yaml",
			{},
			"kubernetes.io yaml",
		],
	])("%s", (_name, query, syntax, expected) => {
		expect(formatQuery(parseSearchQuery(query), syntax)).toBe(expected);
	});
});

describe("formatScraperQuery", () => {
	it.each([
		// Path-carrying site:/inurl: become plain terms; bare-domain site: stays.
		[
			"site:github.com/can1357/oh-my-pi inurl:releases site:github.com 17.1.1 release",
			"17.1.1 release github.com/can1357/oh-my-pi releases site:github.com",
		],
		["cve site:nvd.nist.gov/vuln site:mitre.org/cgi-bin", "cve nvd.nist.gov/vuln mitre.org/cgi-bin"],
		// Negated operators pass through.
		["foo -site:github.com/x -inurl:bar", "foo -site:github.com/x -inurl:bar"],
		// Directive-free queries stay byte-identical.
		["github.com/can1357/oh-my-pi 17.1.1 release", "github.com/can1357/oh-my-pi 17.1.1 release"],
	])("rewrites %s", (query, expected) => {
		expect(formatScraperQuery(query)).toBe(expected);
	});

	it("respects a narrower engine syntax while still demoting hostile operators", () => {
		expect(
			formatScraperQuery("a site:x.com site:y.com/z inurl:w", undefined, {
				phrases: true,
				negation: true,
				site: true,
			}),
		).toBe("a y.com/z w site:x.com");
	});
});

describe("site and constraint matching", () => {
	it.each([
		["https://docs.k8s.io/setup", "k8s.io", true],
		["https://k8s.io/", "k8s.io", true],
		["https://notk8s.io/", "k8s.io", false],
		["https://github.com/anthropics/sdk", "github.com/anthropics", true],
		["https://github.com/other/sdk", "github.com/anthropics", false],
		["not a url", "k8s.io", false],
	])("matchesSite(%s, %s) is %p", (url, site, expected) => {
		expect(matchesSite(url, site)).toBe(expected);
	});

	it("checks all constraint dimensions strictly", () => {
		const q = parseSearchQuery("site:kubernetes.io inurl:docs");
		expect(matchesQueryConstraints({ title: "t", url: "https://kubernetes.io/docs/setup" }, q)).toBe(true);
		expect(matchesQueryConstraints({ title: "t", url: "https://kubernetes.io/blog/x" }, q)).toBe(false);
	});
});

describe("applyQueryConstraints", () => {
	const PDF = "https://kubernetes.io/docs/setup/install.pdf";
	const BLOG = "https://blog.example.com/k8s";
	const REDDIT = "https://www.reddit.com/r/kubernetes/post";
	const K8S_BLOG = "https://kubernetes.io/blog/2024";
	const sources: SearchSource[] = [
		{ title: "K8s docs — Install", url: PDF },
		{ title: "Random blog", url: BLOG, publishedDate: "2023-01-15" },
		{ title: "Reddit thread", url: REDDIT },
		{ title: "K8s blog", url: K8S_BLOG, ageSeconds: 3600 },
	];

	it.each([
		["filters by included site", "install site:kubernetes.io", [PDF, K8S_BLOG], []],
		["enforces a scope directive even when it leaves nothing", "install site:nonexistent.example", [], []],
		["enforces a scope exclusion even when it leaves nothing", "k8s -inurl:/", [], []],
		[
			"relaxes a non-scope directive that eliminates every result",
			"install intitle:nonexistent",
			[PDF, BLOG, REDDIT, K8S_BLOG],
			["intitle:nonexistent"],
		],
		// site matches two sources, filetype:docx none of those → only filetype relaxed.
		[
			"relaxes dimensions independently",
			"install site:kubernetes.io filetype:docx",
			[PDF, K8S_BLOG],
			["filetype:docx"],
		],
		["applies exclusions and filetype filters", "k8s -site:reddit.com filetype:pdf", [PDF], []],
		// The 2023 post is provably too old; undated sources survive.
		[
			"filters by date bounds while letting undated sources pass",
			"k8s after:2024-01-01",
			[PDF, REDDIT, K8S_BLOG],
			[],
		],
	])("%s", (_name, query, urls, dropped) => {
		const result = applyQueryConstraints(sources, parseSearchQuery(query));
		expect({ urls: result.sources.map(s => s.url), dropped: result.dropped }).toEqual({ urls, dropped });
	});

	it("parses relative published dates and returns empty input untouched", () => {
		const relative: SearchSource[] = [
			{ title: "old", url: "https://a.example/1", publishedDate: "2 days ago" },
			{ title: "undated", url: "https://a.example/2" },
		];
		// "2 days ago" is provably after 2020 → violates before:2020.
		expect(applyQueryConstraints(relative, parseSearchQuery("news before:2020")).sources.map(s => s.url)).toEqual([
			"https://a.example/2",
		]);
		expect(applyQueryConstraints([], parseSearchQuery("x site:a.com"))).toEqual({ sources: [], dropped: [] });
	});
});
