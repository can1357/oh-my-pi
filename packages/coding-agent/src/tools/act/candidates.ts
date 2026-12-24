/**
 * The elements an intent can name, read from an accessibility tree: a tab's ARIA snapshot or a window's AX tree.
 *
 * {@link actCandidates} lists every actionable element with the text that tells it apart from look-alikes (the
 * card around it, its container, the heading above it), so three "Order again" buttons read as three order cards.
 * {@link shortlistCandidates} keeps the ones an intent's words point at, for one judge question, and
 * {@link unresolvedLookAlikes} finds the elements a pick cannot be told apart from. Pure: the judge and the
 * surfaces that read the trees live in `./decide`, `../browser/act` and `../computer/act`.
 */

/** One node of an accessibility tree rendered as indented `- role "name" [ref=eN]` lines. */
export interface ActNode {
	/** Lowercased role (`button`, `textfield`), or a `/`-prefixed property (`/url`, `/placeholder`). */
	role: string;
	/** The quoted accessible name; `""` when the line has none. */
	name: string;
	/** `eN` from `[ref=eN]`: the id the surface acts on. */
	ref?: string;
	/** States and attributes as written: `disabled`, `level=2`, `cursor=pointer`, `actions=open`. */
	attributes: string[];
	/** The line's value: a text node's content, a property's value, a field's text. */
	text: string;
	children: ActNode[];
}

/** Indentation width of a tree line: spaces count one, tabs two. */
export function lineIndent(line: string): number {
	let width = 0;
	for (const char of line) {
		if (char === " ") width++;
		else if (char === "\t") width += 2;
		else break;
	}
	return width;
}

/** Nest indented tree lines; lines `parse` rejects are skipped, and their children join the line above. */
export function nestIndentedLines<T extends { children: T[] }>(
	text: string,
	parse: (line: string) => T | undefined,
): T[] {
	const roots: T[] = [];
	const stack: { indent: number; node: T }[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		const node = parse(line);
		if (!node) continue;
		const indent = lineIndent(line);
		while (stack.length > 0 && stack[stack.length - 1]!.indent >= indent) stack.pop();
		const parent = stack[stack.length - 1]?.node;
		if (parent) parent.children.push(node);
		else roots.push(node);
		stack.push({ indent, node });
	}
	return roots;
}

/** Which nodes of a surface's tree take an action. */
export interface ActRoles {
	/** A control an intent names: a button, link, field, … */
	control(node: ActNode): boolean;
	/** A node that is no control but takes clicks (a pointer-cursor card); it counts outside controls and holding none. */
	clickable?(node: ActNode): boolean;
	/** A control that, unnamed and holding another control, only wraps it (an AX `cell` around its `button`). */
	wrapper?(node: ActNode): boolean;
}

/** Longest `near` text. */
const NEAR_MAX = 120;
/** Levels `near` climbs from an element looking for text around it. */
const NEAR_DEPTH = 6;
/**
 * Longest label, as its start and end: a link wrapping a whole card is named by all of the card's text, which
 * leads with the title and ends with the call to action ("See Tickets").
 */
const LABEL_HEAD = 150;
const LABEL_TAIL = 80;
/** Text read for a label; past it, the label's end is not the element's end. */
const LABEL_READ = 2000;
/** Longest heading, container name, URL or placeholder. */
const FIELD_MAX = 80;

/** Containers whose name tells which part of the page or window an element is in. */
const SCOPE_ROLES: Readonly<Record<string, true>> = {
	dialog: true,
	alertdialog: true,
	region: true,
	form: true,
	navigation: true,
	menu: true,
	menubar: true,
	listbox: true,
	tablist: true,
	tabpanel: true,
	tabgroup: true,
	group: true,
	radiogroup: true,
	list: true,
	table: true,
	row: true,
	article: true,
	complementary: true,
	banner: true,
	search: true,
	toolbar: true,
	tree: true,
	grid: true,
	outline: true,
	sheet: true,
	popover: true,
	webarea: true,
	figure: true,
};

/** Containers a submenu hangs in, beside the item that opens it: `listitem: - link "Kart" - list: …`. */
const MENU_HOLDERS: Readonly<Record<string, true>> = {
	listitem: true,
	menuitem: true,
	menu: true,
	menubar: true,
	treeitem: true,
	tree: true,
	group: true,
};

/** Containers that are a submenu when a menu item precedes them in a {@link MENU_HOLDERS} node. */
const SUBMENU_ROLES: Readonly<Record<string, true>> = {
	list: true,
	menu: true,
	group: true,
	generic: true,
	tree: true,
};

/** Controls that hold their own submenu: AX `menubaritem "File"` around `menu` → `menuitem "Save"`. */
const MENU_ITEM_ROLES: Readonly<Record<string, true>> = {
	menuitem: true,
	menubaritem: true,
	menubutton: true,
	popupbutton: true,
	treeitem: true,
};

/** Separator of menu levels in a candidate's `menu` and in an observed element's `path`. */
export const MENU_SEPARATOR = " › ";

/** Roles of pictures: ARIA `img`, AX `image`. */
const IMAGE_ROLES: Readonly<Record<string, true>> = { img: true, image: true };

/** Intent words that name a picture, which a candidate showing one answers to whatever its text. */
const IMAGE_WORDS: Readonly<Record<string, true>> = {
	image: true,
	images: true,
	photo: true,
	photos: true,
	picture: true,
	pictures: true,
	thumbnail: true,
	icon: true,
};

/** Roles whose value is a position, not text a page or window shows: never read as an element's surroundings. */
const POSITION_ROLES: Readonly<Record<string, true>> = {
	scrollbar: true,
	valueindicator: true,
	separator: true,
	splitter: true,
};

/** Attributes that only decorate a tree, never tell elements apart for a judge. */
const DECORATION = /^(?:cursor=|active$|level=|box=|app=)/;

/** An actionable element of an accessibility tree, with the text that tells it apart from look-alikes. */
export interface ActCandidate {
	/** `eN` ref the surface acts on. */
	ref: string;
	role: string;
	/** The element's accessible name, else its own text. */
	label: string;
	/** The closest text around the element, other elements excluded: a card's title, a field's label. */
	near?: string;
	/** Nearest named container: `dialog "Your orders"`. */
	in?: string;
	/** Last heading before the element in document order. */
	under?: string;
	/**
	 * The menu items (and named menus) the element sits under, outermost first, joined by ` › `: `Kart › Kartlarım`
	 * for a submenu link. A hidden item of a closed menu is revealed by hovering them.
	 */
	menu?: string;
	/** An item of a closed menu: no ref reaches it until its menu opens, so only an intent naming it does. */
	hidden?: true;
	/** A link's destination. */
	url?: string;
	/** A field's placeholder. */
	placeholder?: string;
	/** The element's own value, when it differs from its label: a field's text, a popup's choice. */
	value?: string;
	/** Element states: `disabled`, `checked`, `expanded`, … */
	states?: string[];
	/** The element shows a picture: an image link, an icon button. */
	image?: true;
	/**
	 * Where the element is on screen, in the tree's own units, when the tree says (`[box=x,y,w,h]` in a tab's
	 * viewport CSS pixels). Checks a screenshot's answer; never shown to the judge.
	 */
	box?: { x: number; y: number; width: number; height: number };
}

/** Text a node shows, in document order, skipping `skip` subtrees and properties; stops past `budget` characters. */
function collectText(
	node: ActNode,
	into: string[],
	skip: ReadonlySet<ActNode> | undefined,
	budget: { left: number },
): void {
	if (budget.left <= 0 || skip?.has(node) || node.role.startsWith("/") || POSITION_ROLES[node.role]) return;
	for (const value of [node.name, node.text]) {
		const text = value.replace(/\s+/g, " ").trim();
		if (!text || into.at(-1) === text) continue;
		into.push(text);
		budget.left -= text.length;
	}
	for (const child of node.children) collectText(child, into, skip, budget);
}

/**
 * Whether `intent` asks for a picture ("the photo of …") and `candidate` shows one. Look-alike pictures differ by
 * what they show, which only a screenshot sees: a pick the second look confirms settles them.
 */
export function picturedBy(candidate: ActCandidate, intent: string): boolean {
	return candidate.image === true && words(intent).some(word => IMAGE_WORDS[word] === true);
}

/**
 * Whether `node` shows a picture and no text beside it: an image link, an icon button. A text link with a
 * decorative arrow in it shows its text.
 */
function showsImage(node: ActNode): boolean {
	if (node.text.trim()) return false;
	let image = false;
	const holdsText = (child: ActNode): boolean => {
		if (IMAGE_ROLES[child.role]) {
			image = true;
			return false;
		}
		if (child.role.startsWith("/")) return false;
		return child.name.trim() !== "" || child.text.trim() !== "" || child.children.some(holdsText);
	};
	return !node.children.some(holdsText) && image;
}

/**
 * `node`'s name without the names of pictures in it, when the name is its content: a link showing "Creators" and
 * an arrow image named "navArrow" reads "Creators navArrow", and is the page's "Creators" link like any other. A name
 * set apart from the content (`aria-label`) stays whole, and so does one that is all picture.
 */
function shownName(node: ActNode): string {
	const all: string[] = [];
	const shown: string[] = [];
	const decorativeContext = { decorative: true };
	const plainContext = {};
	const visit = (child: ActNode, context: { decorative?: boolean }): void => {
		if (child.role.startsWith("/") || POSITION_ROLES[child.role]) return;
		const decorative =
			IMAGE_ROLES[child.role] === true &&
			/^nav(?:igation)?[\s_-]*(?:arrow|chevron)(?:[\s_-]*(?:left|right|up|down))?$/i.test(child.name.trim());
		const inPicture = context.decorative || decorative;
		for (const value of [child.name, child.text]) {
			const text = value.replace(/\s+/g, " ").trim();
			if (!text || all.at(-1) === text) continue;
			all.push(text);
			if (!inPicture) shown.push(text);
		}
		for (const grandchild of child.children) visit(grandchild, inPicture ? decorativeContext : plainContext);
	};
	for (const child of node.children) visit(child, plainContext);
	const squashed = (text: string) => text.replace(/\s+/g, "");
	const fromContent = squashed(all.join("")) === squashed(node.name);
	return fromContent && shown.length > 0 && shown.length < all.length ? shown.join(" ") : node.name;
}

function clip(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Every actionable element of `roots`, in document order: the controls `roles` names, and clickable nodes outside
 * any control that hold none, each with the text that tells it apart. A {@link ActRoles.wrapper} that is unnamed
 * and holds a control is left out: the control inside stands for it.
 */
export function actCandidates(roots: readonly ActNode[], roles: ActRoles): ActCandidate[] {
	const holdsControl = new Set<ActNode>();
	const markControls = (node: ActNode): boolean => {
		let found = false;
		for (const child of node.children) found = markControls(child) || found;
		if (found) holdsControl.add(node);
		return found || roles.control(node);
	};
	for (const root of roots) markControls(root);

	const picked = new Set<ActNode>();
	const pick = (node: ActNode, inside: boolean): void => {
		const wrapper = !node.name && roles.wrapper?.(node) === true && holdsControl.has(node);
		const chosen =
			node.ref !== undefined &&
			!wrapper &&
			(roles.control(node) || (!inside && roles.clickable?.(node) === true && !holdsControl.has(node)));
		if (chosen) picked.add(node);
		for (const child of node.children) pick(child, inside || chosen);
	};
	for (const root of roots) pick(root, false);

	const candidates: ActCandidate[] = [];
	const ancestors: ActNode[] = [];
	let heading: string | undefined;
	const visit = (node: ActNode): void => {
		if (node.role === "heading") {
			const parts: string[] = [];
			collectText(node, parts, undefined, { left: FIELD_MAX });
			if (parts.length > 0) heading = clip(parts.join(" "), FIELD_MAX);
		}
		if (picked.has(node)) candidates.push(describe(node, ancestors, picked, heading));
		ancestors.push(node);
		for (const child of node.children) visit(child);
		ancestors.pop();
	};
	for (const root of roots) visit(root);
	return candidates;
}

function describe(
	node: ActNode,
	ancestors: readonly ActNode[],
	picked: ReadonlySet<ActNode>,
	under: string | undefined,
): ActCandidate {
	const own: string[] = [];
	if (!node.name) collectText(node, own, undefined, { left: LABEL_READ });
	const label = node.name ? shownName(node) : own.join(" ");
	const candidate: ActCandidate = {
		ref: node.ref!,
		role: node.role,
		label:
			label.length <= LABEL_HEAD + LABEL_TAIL
				? label
				: `${label.slice(0, LABEL_HEAD).trimEnd()} … ${label.slice(-LABEL_TAIL).trimStart()}`,
	};
	// The closest text around the element: a card's title or a field's label just before it, else what follows it.
	// It stays inside the element's named container: past a sidebar, the text is the pane beside it, not its own.
	let branch = node;
	for (let level = ancestors.length - 1; level >= Math.max(0, ancestors.length - NEAR_DEPTH); level--) {
		if (branch !== node && SCOPE_ROLES[branch.role] && branch.name) break;
		const siblings = ancestors[level]!.children;
		const at = siblings.indexOf(branch);
		const texts: string[] = [];
		for (let index = at - 1; index >= 0 && texts.length === 0; index--) {
			collectText(siblings[index]!, texts, picked, { left: NEAR_MAX });
		}
		for (let index = at + 1; index < siblings.length && texts.length === 0; index++) {
			collectText(siblings[index]!, texts, picked, { left: NEAR_MAX });
		}
		if (texts.length > 0) {
			candidate.near = clip(texts.join(" · "), NEAR_MAX);
			break;
		}
		branch = ancestors[level]!;
	}
	for (let level = ancestors.length - 1; level >= 0; level--) {
		const container = ancestors[level]!;
		if (SCOPE_ROLES[container.role] && container.name) {
			candidate.in = `${container.role} "${clip(container.name, FIELD_MAX)}"`;
			break;
		}
	}
	const menu = menuPath(node, ancestors, picked);
	if (menu) candidate.menu = menu;
	if (under && under !== candidate.label) candidate.under = under;
	if (node.name && node.text && node.text !== node.name) candidate.value = clip(node.text, FIELD_MAX);
	for (const child of node.children) {
		if (child.role === "/url" && node.role === "link" && child.text) candidate.url = clip(child.text, FIELD_MAX);
		else if (child.role === "/placeholder" && child.text) candidate.placeholder = clip(child.text, FIELD_MAX);
	}
	const states = node.attributes.filter(attribute => !DECORATION.test(attribute));
	if (states.length > 0) candidate.states = states;
	if (showsImage(node)) candidate.image = true;
	const box = node.attributes
		.find(attribute => attribute.startsWith("box="))
		?.slice(4)
		.split(",")
		.map(Number);
	if (box?.length === 4 && box.every(Number.isFinite)) {
		candidate.box = { x: box[0]!, y: box[1]!, width: box[2]!, height: box[3]! };
	}
	return candidate;
}

/** Whether `node` shows any text. */
function holdsText(node: ActNode): boolean {
	const texts: string[] = [];
	collectText(node, texts, undefined, { left: 1 });
	return texts.length > 0;
}

/**
 * The menu items `node` sits under, outermost first: the named control just before each submenu holding it
 * (`listitem: - link "Kart" - list: - … link "Kartlarım"`), menu-item controls around it (an AX `menubaritem`
 * holding its `menu`), and named menus.
 */
function menuPath(node: ActNode, ancestors: readonly ActNode[], picked: ReadonlySet<ActNode>): string | undefined {
	const levels: string[] = [];
	const add = (name: string): void => {
		const text = clip(name.replace(/\s+/g, " ").trim(), FIELD_MAX);
		if (text && levels.at(-1) !== text) levels.push(text);
	};
	for (let level = ancestors.length - 1; level >= 0; level--) {
		const holder = ancestors[level]!;
		const branch = ancestors[level + 1] ?? node;
		if (branch !== node && MENU_HOLDERS[holder.role] && SUBMENU_ROLES[branch.role]) {
			const siblings = holder.children;
			for (let index = siblings.indexOf(branch) - 1; index >= 0; index--) {
				const sibling = siblings[index]!;
				if (picked.has(sibling) && sibling.name) {
					add(shownName(sibling));
					break;
				}
				if (holdsText(sibling)) break;
			}
		}
		if (picked.has(holder) && holder.name && MENU_ITEM_ROLES[holder.role]) add(shownName(holder));
		else if (holder.role === "menu" && holder.name) add(holder.name);
	}
	return levels.length > 0 ? levels.reverse().join(MENU_SEPARATOR) : undefined;
}

/** Intent words that name a kind of container after its name: "under the Accounts menu". */
const CONTAINER_WORDS =
	"menu|submenu|sub-menu|dropdown|drop-down|nav|navigation|navbar|section|tab|panel|sidebar|header|footer|toolbar";
const QUOTE = "[\"'“”‘’«»]";
const NAMED = `(?:the\\s+)?(?:${QUOTE}(.+?)${QUOTE}|(.+?))`;
const WORD_START = "(?<![\\p{L}\\p{N}])";
const WORD_END = "(?![\\p{L}\\p{N}])";

/** Ways an intent names the menu or section its element sits in, tried in order. */
const PARENT_PATTERNS = [
	new RegExp(`${WORD_START}(?:under|beneath|below)\\s+${NAMED}\\s+(?:${CONTAINER_WORDS})${WORD_END}`, "iu"),
	new RegExp(`${WORD_START}(?:in|inside|within)\\s+${NAMED}\\s+(?:${CONTAINER_WORDS})${WORD_END}`, "iu"),
	new RegExp(`${WORD_START}(?:under|beneath)\\s+${NAMED}\\s*(?:[,.;:!?]|$)`, "iu"),
];

/** Levels of a menu path in an intent: `Kart › Kredi Kartı`, `Kart > Kredi Kartı`, `Kart » Kredi Kartı`. */
const PATH_LEVELS = /\s*[›»→]\s*|\s+>\s+/u;

/**
 * The menu, section or parent item `intent` places its element under, if it names one: `"click 'Hesap' under the
 * Hesap ve Ürün menu"` → `Hesap ve Ürün`; a path `"Kart › Kredi Kartı"` (or `>`, `»`) → `Kart`.
 */
export function intentParent(intent: string): string | undefined {
	const levels = intent.split(PATH_LEVELS);
	const found =
		levels.length > 1
			? levels.slice(0, -1).join(" ")
			: PARENT_PATTERNS.map(pattern => pattern.exec(intent))
					.map(match => match?.[1] ?? match?.[2])
					.find(parent => parent !== undefined);
	return found && words(found).some(word => FILLER[word] !== true) ? found.trim() : undefined;
}

/**
 * The candidates inside the parent `intent` names ({@link intentParent}): every word of it in their menu path,
 * container, heading or surrounding text, so the parent item itself does not win. All of them when the intent names
 * no parent, or none of them sits under it.
 */
export function withinParent(candidates: readonly ActCandidate[], intent: string): readonly ActCandidate[] {
	const parent = intentParent(intent);
	if (!parent) return candidates;
	const meant = words(parent).filter(word => FILLER[word] !== true);
	const inside = candidates.filter(candidate => {
		const context = new Set(
			words([candidate.menu, candidate.in, candidate.under, candidate.near].filter(Boolean).join(" ")),
		);
		return meant.every(word => context.has(word));
	});
	return inside.length > 0 ? inside : candidates;
}

/** Shortlist score of an intent naming every word of a candidate's label: more than word overlap reaches. */
const QUOTED_LABEL = 20;

/** Words an intent names elements by; the rest say what to do with one. */
const FILLER: Readonly<Record<string, true>> = {
	a: true,
	an: true,
	the: true,
	to: true,
	of: true,
	in: true,
	on: true,
	for: true,
	and: true,
	or: true,
	with: true,
	at: true,
	by: true,
	from: true,
	into: true,
	this: true,
	that: true,
	my: true,
	me: true,
	click: true,
	press: true,
	tap: true,
	open: true,
	select: true,
	choose: true,
	pick: true,
	type: true,
	enter: true,
	fill: true,
	go: true,
};

/** Intent words that name a role rather than an element's text, for ARIA and AX role names. */
const ROLE_WORDS: Readonly<Record<string, readonly string[]>> = {
	button: ["button"],
	link: ["link"],
	textbox: ["field", "box", "input", "textbox"],
	textfield: ["field", "box", "input", "textbox"],
	textarea: ["field", "box", "area", "input"],
	searchbox: ["search", "field", "box", "input"],
	combobox: ["dropdown", "combobox", "field", "select"],
	popupbutton: ["dropdown", "popup", "menu", "button"],
	menubutton: ["menu", "button"],
	checkbox: ["checkbox", "check", "box"],
	radio: ["radio", "option"],
	option: ["option"],
	tab: ["tab"],
	menuitem: ["menu", "item"],
	menubaritem: ["menu"],
	listitem: ["item", "row"],
	outlineitem: ["item", "row"],
	cell: ["cell", "row", "item"],
	slider: ["slider"],
	switch: ["switch", "toggle"],
	disclosuretriangle: ["disclosure", "triangle", "toggle"],
};

function words(text: string): string[] {
	return fold(text).match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Text without case, accents or compatibility variants. */
function fold(text: string): string {
	return text.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "");
}

/**
 * The symbols of a label without {@link words} ("+", "×"), which are all it reads as; empty for any other label.
 * Icon font glyphs and invisible characters read as nothing, like an unnamed control.
 */
function labelSymbols(label: string): string {
	const symbols = fold(label).replace(/[\s\p{C}]+/gu, "");
	return /[\p{L}\p{N}]/u.test(symbols) ? "" : symbols;
}

/**
 * Which of `labels` ({@link labelSymbols}) `intent` names. Where several fit, the longest does: "++" names "++", not
 * "+". Spaces between symbols do not matter, as in the labels.
 */
function namedSymbols(labels: readonly string[], intent: string): Set<string> {
	const patterns = [...new Set(labels)]
		.filter(label => label !== "")
		.sort((a, b) => b.length - a.length)
		.map(label => Array.from(label, symbol => RegExp.escape(symbol)).join("[\\s\\p{C}]*"));
	if (patterns.length === 0) return new Set();
	const named = new RegExp(`${WORD_START}(?:${patterns.join("|")})${WORD_END}`, "gu");
	return new Set(fold(intent).match(named)?.map(labelSymbols));
}

/**
 * The `limit` candidates `intent` points at most, best first. Each intent word scores the heaviest candidate field
 * it appears in (label and placeholder 3, near 2, the rest 1), weighted by how rare it is among the candidates, so
 * words every element shares ("tickets" on a ticket site) rank nothing; naming the candidate's role adds one. A
 * candidate whose every label word the intent names ranks above any overlap ({@link QUOTED_LABEL}), so a long
 * intent that quotes a short label ("Make" dropdown, while comparing used cars) keeps it. A label without words
 * ranks by its symbols the same way ({@link namedSymbols}), but not above overlaps when `limit` or more candidates
 * share them: those would fill the list, even when the intent only punctuates with "-". Ties keep document order.
 * Fewer candidates than `limit` come back as they are.
 */
export function shortlistCandidates(
	candidates: readonly ActCandidate[],
	intent: string,
	limit: number,
): ActCandidate[] {
	if (candidates.length <= limit) return [...candidates];
	const intentWords = words(intent).filter(word => FILLER[word] !== true);
	const fields = candidates.map((candidate): [string[], number][] => [
		[words(candidate.label), 3],
		[words(candidate.placeholder ?? ""), 3],
		[words(candidate.near ?? ""), 2],
		[words(candidate.under ?? ""), 1],
		[words(candidate.menu ?? ""), 1],
		[words(candidate.in ?? ""), 1],
		[words(candidate.url ?? ""), 1],
		[words(candidate.value ?? ""), 1],
	]);
	const named = new Set(intentWords);
	const scores = candidates.map((candidate, index) => {
		const roleWords = ROLE_WORDS[candidate.role];
		const labelWords = fields[index]![0]![0].filter(word => FILLER[word] !== true);
		const quoted = labelWords.length > 0 && labelWords.every(word => named.has(word));
		const namesRole = roleWords !== undefined && intentWords.some(word => roleWords.includes(word));
		const namesImage = candidate.image === true && intentWords.some(word => IMAGE_WORDS[word] === true);
		return (quoted ? QUOTED_LABEL : 0) + (namesRole ? 1 : 0) + (namesImage ? 1 : 0);
	});
	const weights: number[] = Array.from({ length: candidates.length }, () => 0);
	for (const word of intentWords) {
		let found = 0;
		for (let index = 0; index < candidates.length; index++) {
			let best = 0;
			for (const [fieldWords, weight] of fields[index]!) {
				// Equal words, or one a prefix of the other at four letters or more: "checkout" finds "check-out".
				const named = fieldWords.some(
					other =>
						other === word ||
						(other.length >= 4 && word.length >= 4 && (other.startsWith(word) || word.startsWith(other))),
				);
				if (weight > best && named) best = weight;
			}
			weights[index] = best;
			if (best > 0) found++;
		}
		if (found === 0) continue;
		const rarity = Math.log(1 + candidates.length / found);
		for (let index = 0; index < candidates.length; index++) scores[index]! += weights[index]! * rarity;
	}
	const symbolLabels = candidates.map(candidate => labelSymbols(candidate.label));
	for (const symbols of namedSymbols(symbolLabels, intent)) {
		const found = symbolLabels.filter(label => label === symbols).length;
		const score = 3 * Math.log(1 + candidates.length / found) + (found < limit ? QUOTED_LABEL : 0);
		for (let index = 0; index < candidates.length; index++) {
			if (symbolLabels[index] === symbols) scores[index]! += score;
		}
	}
	return candidates
		.map((candidate, index) => ({ candidate, index }))
		.sort((a, b) => scores[b.index]! - scores[a.index]! || a.index - b.index)
		.slice(0, limit)
		.map(entry => entry.candidate);
}

/** Words of everything that tells a candidate apart from others that read like it. */
function distinctWords(candidate: ActCandidate): Set<string> {
	return new Set(
		words(
			[
				candidate.label,
				candidate.near,
				candidate.in,
				candidate.under,
				candidate.menu,
				candidate.url,
				candidate.placeholder,
			]
				.filter(Boolean)
				.join(" "),
		),
	);
}

/**
 * Where a link candidate goes, when that is one known place; clicking any link with it does the same. `#` and
 * `javascript:` name no place, and a clipped URL may hide where two differ.
 */
export function destinationOf(candidate: ActCandidate): string | undefined {
	const url = candidate.url;
	return url && !/^(?:#?$|javascript:)/i.test(url) && !url.endsWith("…") ? url : undefined;
}

/** Words of the last path segment of a candidate's destination: `/wiki/Portal:Ancient_Rome` → portal, ancient, rome. */
function destinationWords(candidate: ActCandidate): string[] {
	const destination = destinationOf(candidate);
	if (!destination) return [];
	const path = destination.split(/[?#]/, 1)[0]!;
	return words(path.slice(path.lastIndexOf("/", path.length - 2) + 1));
}

/**
 * Look-alikes of `pick` among `candidates` (labels of the same words) that `intent` names nothing to tell apart
 * from it: no word of `pick`'s label or surrounding text that the look-alike lacks, nor `pick`'s role when theirs
 * differ, nor `pick`'s picture when theirs shows none, nor every word of `pick`'s destination, heading, card or
 * container when not every word of theirs ("the link to Ancient Rome" names `/wiki/Ancient_Rome`, not
 * `/wiki/Portal:Ancient_Rome`; "edit the History section" the edit link under "History", not the one under "Early
 * history"). Links to `pick`'s own destination are not look-alikes: clicking either does the same. A judge
 * answering among look-alikes picks one with confidence it has no grounds for, so a pick with any is ambiguous
 * whatever its probability. Labels without words are look-alikes only if their symbols match: "+" is not "−".
 */
export function unresolvedLookAlikes(
	pick: ActCandidate,
	candidates: readonly ActCandidate[],
	intent: string,
): ActCandidate[] {
	const label = new Set(words(pick.label));
	const symbols = labelSymbols(pick.label);
	const destination = destinationOf(pick);
	const twins = candidates.filter(candidate => {
		if (candidate === pick || (destination !== undefined && destinationOf(candidate) === destination)) return false;
		const other = new Set(words(candidate.label));
		if (other.size !== label.size) return false;
		for (const word of other) if (!label.has(word)) return false;
		return labelSymbols(candidate.label) === symbols;
	});
	if (twins.length === 0) return [];
	const intentWords = words(intent).filter(word => FILLER[word] !== true);
	const named = new Set(intentWords);
	const namesDestination = (candidate: ActCandidate): boolean => {
		const destination = destinationWords(candidate);
		return destination.length > 0 && destination.every(word => named.has(word));
	};
	const namesAll = (text: string | undefined): boolean => {
		const meant = words(text ?? "").filter(word => FILLER[word] !== true);
		return meant.length > 0 && meant.every(word => named.has(word));
	};
	// A heading that only repeats the label ("Creators" under "Creators") is named by naming the label.
	const namesContext = (text: string | undefined): boolean =>
		namesAll(text) && words(text ?? "").some(word => !label.has(word) && FILLER[word] !== true);
	// A container reads `role "name"`; only its name is something an intent says.
	const contexts = ({ under, near, in: scope, menu }: ActCandidate) => [
		under,
		near,
		scope?.slice(scope.indexOf(" ") + 1),
		menu,
	];
	const namesPickContext = contexts(pick).some(namesContext);
	const pickWords = distinctWords(pick);
	const pickRoleWords = ROLE_WORDS[pick.role] ?? [];
	const pickNamed = namesDestination(pick);
	const pictured = picturedBy(pick, intent);
	return twins.filter(twin => {
		if (pickNamed && !namesDestination(twin)) return false;
		if (pictured && !twin.image) return false;
		const twinContexts = contexts(twin);
		if (namesPickContext && !twinContexts.some(namesContext)) return false;
		const twinWords = distinctWords(twin);
		if (intentWords.some(word => pickWords.has(word) && !twinWords.has(word))) return false;
		if (twin.role === pick.role) return true;
		const twinRoleWords = ROLE_WORDS[twin.role] ?? [];
		return !intentWords.some(word => pickRoleWords.includes(word) && !twinRoleWords.includes(word));
	});
}
