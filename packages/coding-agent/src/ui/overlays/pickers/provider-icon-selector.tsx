/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The provider icon sheet (Tern's /model hub, `Set icon`): the pending mark
 * large at the top, a grid of icons and provider logos to pick from, and a
 * button for a picture of one's own. Save writes the pick; Cancel drops it.
 *
 * {@link PictureBrowser} is the in-terminal way to that picture where no
 * desktop file dialog can open (over SSH, no display): a path typed or dropped
 * in its search lists that directory's folders and pictures.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { batch, computed, effect, type JSXNode, type KeyEvent, onCleanup, signal } from "@oh-my-pi/pi-tui";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { errorMessage, logger } from "@oh-my-pi/pi-utils";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import {
	configuredProviderIcon,
	isImagePath,
	providerIconPictureFailed,
	PROVIDER_ICON_SIDE,
	type ProviderIconChoice,
	providerIconPng,
	resolveUserPath,
	TERN_LOGOS,
	ternLogo,
} from "../../../config/provider-icons";
import { providerDisplayName as catalogProviderDisplayName } from "@oh-my-pi/pi-catalog/compat/auth";
import { defaultProviderMark } from "../../../modes/view-model/overlays/model-browser";
import { cancelKbd, confirmKbd } from "../../keys/hints";
import { editLine, type LineState } from "../settings/line-edit";
import { closeAction, PICKER_KEY, pickerAction } from "./select-sheet";

/** Icons offered for any provider: names Tern ships an icon for (a name it lacks draws nothing). */
const ICONS = [
	"cpu",
	"brain",
	"sparkle",
	"bolt",
	"flame",
	"star",
	"diamond",
	"sun",
	"moon",
	"globe",
	"server",
	"database",
	"cube",
	"box",
	"code",
	"terminal",
	"rocket",
	"shield",
	"key-round",
	"wrench",
	"gauge",
	"compass",
	"eye",
	"bug",
] as const;

/** Picture formats the sheet names (all decode; see `providerIconPng`). */
export const PICTURE_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico"] as const;

/** One cell of the grid: what it sets and how it draws. */
interface Tile {
	readonly id: string;
	readonly title: string;
	/** Icon name the tile draws (`provider:<id>` draws that logo); none draws `initials`. */
	readonly icon?: string;
	readonly initials?: string;
	readonly choice: ProviderIconChoice;
}

/** The pending pick; a picture carries its preview blob once read. */
type Pending =
	| { readonly kind: "tile"; readonly tile: Tile }
	| { readonly kind: "image"; readonly path: string; readonly blob?: string; readonly error?: string };

export interface ProviderIconSheetProps {
	readonly providerId: string;
	/** The configured value: an icon name, or an absolute picture path. */
	readonly current: string | undefined;
	/** Display label for a provider id; absent shows the catalog label. */
	readonly providerDisplayName?: (id: string) => string;
	/** Ask for a picture file: its path, or `undefined` when the user backed out. */
	choosePicture(): Promise<string | undefined>;
	onSave(choice: ProviderIconChoice): void;
	onCancel(): void;
}

export function ProviderIconSheet(props: ProviderIconSheetProps): JSXNode {
	const providerName = (id: string): string => props.providerDisplayName?.(id) ?? catalogProviderDisplayName(id);
	const builtIn = ternLogo(props.providerId);
	const defaultTile: Tile = {
		id: "default",
		title: builtIn ? "Default: Tern's logo for this provider" : "Default: the provider's initials",
		...(builtIn ? { icon: builtIn } : { initials: defaultProviderMark(props.providerId).text }),
		choice: { kind: "default" },
	};
	const iconTiles: Tile[] = ICONS.map(name => ({
		id: `icon:${name}`,
		title: name,
		icon: name,
		choice: { kind: "icon", name },
	}));
	const logoTiles: Tile[] = TERN_LOGOS.map(id => ({
		id: `logo:${id}`,
		title: providerName(id),
		icon: `provider:${id}`,
		choice: { kind: "icon", name: `provider:${id}` },
	}));
	const tiles: Tile[] = [defaultTile, ...iconTiles, ...logoTiles];
	const current = props.current;
	if (
		current !== undefined &&
		!isImagePath(current) &&
		!tiles.some(tile => tile.icon === current && tile.id !== "default")
	)
		tiles.splice(1, 0, {
			id: `icon:${current}`,
			title: current,
			icon: current,
			choice: { kind: "icon", name: current },
		});
	const initial: Pending =
		current === undefined
			? { kind: "tile", tile: tiles[0]! }
			: isImagePath(current)
				? { kind: "image", path: current }
				: { kind: "tile", tile: tiles.find(tile => tile.id !== "default" && tile.icon === current)! };
	const pending = signal<Pending>(initial);
	const choosing = signal(false);
	const changed = (): boolean => {
		const now = pending();
		return now.kind === "tile"
			? initial.kind !== "tile" || now.tile !== initial.tile
			: initial.kind !== "image" || now.path !== initial.path;
	};

	const save = (): void => {
		const now = pending();
		if (!changed() || (now.kind === "image" && !now.blob)) return;
		props.onSave(now.kind === "tile" ? now.tile.choice : { kind: "image", path: now.path });
	};
	const step = (delta: number): void => {
		const now = pending();
		const at = now.kind === "tile" ? tiles.indexOf(now.tile) : -1;
		const next = tiles[Math.max(0, Math.min(tiles.length - 1, at + delta))];
		if (next) pending.set({ kind: "tile", tile: next });
	};
	const choosePicture = async (): Promise<void> => {
		if (choosing.peek()) return;
		choosing.set(true);
		try {
			const file = await props.choosePicture();
			if (!file) return;
			pending.set({ kind: "image", path: file });
			try {
				const blob = registerBlob(await providerIconPng(await fs.readFile(file)), "image/png");
				if (pending.peek().kind === "image") pending.set({ kind: "image", path: file, blob });
			} catch (error) {
				pending.set({ kind: "image", path: file, error: `Not a picture omp can read: ${errorMessage(error)}` });
			}
		} finally {
			choosing.set(false);
		}
	};
	const onAction = (act: string): void => {
		if (act === "save") save();
		else if (act === "cancel") props.onCancel();
		else if (act === "upload") void choosePicture();
		else if (act.startsWith("tile:")) {
			const tile = tiles.find(candidate => candidate.id === act.slice("tile:".length));
			if (tile) pending.set({ kind: "tile", tile });
		}
	};
	const onKey = (key: KeyEvent): boolean => {
		switch (key.id) {
			case "left":
			case "shift+tab":
				step(-1);
				return true;
			case "right":
			case "tab":
				step(1);
				return true;
			case "home":
				step(-tiles.length);
				return true;
			case "end":
				step(tiles.length);
				return true;
			case "enter":
				save();
				return true;
			case "escape":
				props.onCancel();
				return true;
		}
		return false;
	};

	const preview = (): JSXNode => {
		const now = pending();
		if (now.kind === "tile")
			return now.tile.icon ? (
				<icon key="mark" name={now.tile.icon} />
			) : (
				<text key="mark" spans={[{ s: "strong", t: now.tile.initials ?? "" }]} wrap="none" />
			);
		// The configured picture loads in the store; a newly chosen one carries its own preview.
		const configured = now.path === current && !now.blob && !now.error;
		const blob = configured ? configuredProviderIcon(props.providerId)?.blob : now.blob;
		if (configured && providerIconPictureFailed(props.providerId))
			return <text key="mark" spans={[{ s: "error", t: "unreadable" }]} wrap="none" />;
		if (blob)
			return (
				<image
					key="mark"
					blob={blob}
					alt={path.basename(now.path)}
					w={PROVIDER_ICON_SIDE}
					h={PROVIDER_ICON_SIDE}
					max={{ w: "6ch", h: "3lines" }}
				/>
			);
		return <spinner key="mark" style="dots" />;
	};
	/** A labeled block of square tiles that wraps to the sheet's width. */
	const grid = (key: string, label: string, group: readonly Tile[]): JSXNode => (
		<col key={key} gap="sm">
			<text key="label" spans={[{ s: "muted", t: label }]} wrap="none" />
			<row key="tiles" role="omp.provider-icon.grid" gap="sm" wrap>
				{group.map(tile => (
					<button
						key={tile.id}
						role="omp.provider-icon.tile"
						size="md"
						{...(tile.icon ? { icon: tile.icon } : { text: tile.initials })}
						title={tile.title}
						aria={tile.title}
						on={() => {
							const now = pending();
							return now.kind === "tile" && now.tile === tile ? true : undefined;
						}}
						actions={{ click: `tile:${tile.id}` }}
					/>
				))}
			</row>
		</col>
	);
	const caption = (): string => {
		const now = pending();
		return now.kind === "tile" ? now.tile.title : path.basename(now.path);
	};

	return (
		<overlay
			key="provider-icon"
			role="omp.provider-icon"
			anchor="center"
			size="lg"
			modal
			head="Provider icon"
			onKey={onKey}
			onAction={act => onAction(act)}
		>
			<col gap="lg">
				<row key="head" gap="md" align="center">
					<card key="preview" role="omp.provider-icon.preview">
						{preview}
					</card>
					<col key="name" gap="xs">
						<text key="provider" spans={[{ s: "strong", t: providerName(props.providerId) }]} wrap="none" />
						<text key="caption" spans={() => [{ s: "muted", t: caption() }]} truncate="middle" lines={1} />
					</col>
				</row>
				{grid("icons", "Icons", tiles.slice(0, tiles.length - logoTiles.length))}
				{grid("logos", "Logos", logoTiles)}
				<row key="upload" gap="sm" align="center">
					<button
						key="choose"
						icon="image"
						text="Choose your own picture"
						busy={() => choosing() || undefined}
						actions={{ click: "upload" }}
					/>
					<text key="formats" spans={[{ s: "muted", t: "PNG · JPG · WebP · GIF · BMP · ICO" }]} wrap="none" />
				</row>
				{() => {
					const now = pending();
					return now.kind === "image" && now.error ? (
						<text key="error" spans={[{ s: "error", t: now.error }]} wrap="word" />
					) : undefined;
				}}
				<row key="actions" gap="sm" justify="end">
					<button key="cancel" text="Cancel" keys={cancelKbd()} actions={{ click: "cancel" }} />
					<button
						key="save"
						text="Save"
						variant="primary"
						keys={confirmKbd()}
						disabled={() => {
							const now = pending();
							if (!changed()) return "Nothing changed";
							return now.kind === "image" && !now.blob ? (now.error ?? "Reading the picture…") : undefined;
						}}
						actions={{ click: "save" }}
					/>
				</row>
			</col>
		</overlay>
	);
}

export interface PictureBrowserProps {
	/** Where a relative path resolves; also where the listing starts. */
	readonly cwd: string;
	onPick(file: string): void;
	onCancel(): void;
}

/** A listed directory entry. */
interface PathEntry {
	readonly id: string;
	readonly name: string;
	readonly dir: boolean;
}

/** The directory typed path text lists and the name prefix it filters by. */
function pathTarget(typed: string, cwd: string): { dir: string; prefix: string } {
	if (typed === "") return { dir: cwd, prefix: "" };
	const resolved = resolveUserPath(typed, cwd);
	if (/[\\/]$/.test(typed) || typed === "~" || /^[A-Za-z]:$/.test(typed)) return { dir: resolved, prefix: "" };
	return { dir: path.dirname(resolved), prefix: path.basename(typed) };
}

/** Most directory entries a listing shows. */
const MAX_LISTED = 200;

/** Folders and pictures under the typed path; picking a folder opens it, a picture returns it. */
export function PictureBrowser(props: PictureBrowserProps): JSXNode {
	const start = `~${path.sep}`;
	const search = signal<LineState>({ text: start, cursor: start.length });
	const listing = signal<{ dir: string; entries: readonly PathEntry[]; error?: string }>({ dir: "", entries: [] });
	// A drop pastes the path quoted when it has spaces.
	const typed = computed(() =>
		search()
			.text.trim()
			.replace(/^(["'])(.*)\1$/, "$2"),
	);
	const selected = signal<string | null>(null);

	effect(() => {
		const { dir, prefix } = pathTarget(typed(), props.cwd);
		let stale = false;
		onCleanup(() => {
			stale = true;
		});
		void (async () => {
			try {
				const needle = prefix.toLowerCase();
				const entries = (await fs.readdir(dir, { withFileTypes: true }))
					.filter(entry => {
						const name = entry.name.toLowerCase();
						if (!name.startsWith(needle) || (name.startsWith(".") && !needle.startsWith("."))) return false;
						return entry.isDirectory() || (entry.isFile() && isImagePath(entry.name));
					})
					.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
					.slice(0, MAX_LISTED)
					.map(entry => ({ id: path.join(dir, entry.name), name: entry.name, dir: entry.isDirectory() }));
				if (stale) return;
				batch(() => {
					listing.set({ dir, entries });
					selected.set(entries[0]?.id ?? null);
				});
			} catch (error) {
				if (!stale) listing.set({ dir, entries: [], error: `Cannot read ${dir}` });
				logger.debug("picture browser listing failed", { dir, error: String(error) });
			}
		})();
	});

	const items = computed((): TspPickerItem[] =>
		listing().entries.map(entry =>
			entry.dir
				? { id: entry.id, label: `${entry.name}/`, icon: "folder", mono: true }
				: { id: entry.id, label: entry.name, icon: "image", mono: true },
		),
	);
	const activate = (id: string): void => {
		const entry = listing.peek().entries.find(candidate => candidate.id === id);
		if (!entry) return;
		if (!entry.dir) {
			props.onPick(entry.id);
			return;
		}
		// Keep the typed form (`~/Pi` → `~/Pictures/`).
		const text = typed();
		const { prefix } = pathTarget(text, props.cwd);
		const separator = text.includes("\\") && !text.includes("/") ? "\\" : text.includes("/") ? "/" : path.sep;
		const base =
			prefix === ""
				? text === "" || /[\\/]$/.test(text)
					? text
					: `${text}${separator}`
				: text.slice(0, -prefix.length);
		const next = `${base}${entry.name}${separator}`;
		search.set({ text: next, cursor: next.length });
	};
	const onKey = (key: KeyEvent): boolean => {
		const id = selected();
		if (key.id === "tab" && id !== null) {
			activate(id);
			return true;
		}
		const next = editLine(search(), key);
		if (!next) return false;
		search.set(next);
		return true;
	};

	return (
		<col>
			<picker
				key={PICKER_KEY}
				title="Choose a picture"
				icon="image"
				noun="files"
				size="md"
				layout="rows"
				preview="none"
				query={() => search().text}
				cursor={() => search().cursor}
				placeholder="Type or drop a path…"
				items={items}
				selected={selected}
				empty={() => listing().error ?? "No folders or pictures here"}
				actions={() => [
					pickerAction(
						"confirm",
						listing().entries.find(entry => entry.id === selected())?.dir ? "Open" : "Use",
						"enter",
						{ primary: true },
					),
					closeAction(),
				]}
				confirm={null}
				onKey={onKey}
				onSelect={id => selected.set(id)}
				onActivate={id => {
					selected.set(id);
					activate(id);
				}}
				onAction={act => {
					if (act === "close" || act === "cancel") props.onCancel();
					else if (act === "confirm") {
						const id = selected();
						if (id !== null) activate(id);
					}
				}}
			/>
		</col>
	);
}
