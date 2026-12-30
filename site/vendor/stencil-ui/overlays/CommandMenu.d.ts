import { type JSX } from 'solid-js';
import { type IconName } from '../icons';
/** One runnable row of a {@link CommandMenu} group. */
export interface CommandItem {
    /** Stable key, unique across every group. */
    id: string;
    /** Row text; the first word of the query is marked in it. */
    label: string;
    /** Quieter second line under the label: a package's summary, a channel's title. One line, cut with an ellipsis. */
    description?: string | undefined;
    /** Right-aligned machine string: a shortcut, a route, a version. */
    hint?: string | undefined;
    /** Leading 16px icon. */
    icon?: IconName | undefined;
    /** A leading mark of the item's own (a product mark, an avatar, an app tile), drawn in place of `icon`. */
    mark?: JSX.Element;
    /** Runs on Enter or click, right after the menu has closed. */
    onSelect: () => void;
}
/** A lettered section of {@link CommandMenu} results; groups without items are skipped. */
export interface CommandGroup {
    label: string;
    items: CommandItem[];
}
/** Props for {@link CommandMenu}. */
export interface CommandMenuProps {
    /** Whether the palette is shown. */
    open: boolean;
    /** Requested by Escape, the scrim, and just before a chosen item runs. */
    onClose: () => void;
    /** Controlled value of the query field. */
    query: string;
    /** Called on every keystroke: filter or fetch `groups` from it. */
    onQueryChange: (query: string) => void;
    /** Results in display order, already filtered. */
    groups: CommandGroup[];
    /** Results are on their way: runs the sweep under the field and marks the list busy. */
    loading?: boolean;
    /** Placeholder of the query field. Default `Type a command or search…`. */
    placeholder?: string;
    /** Shown when no group has items. Default names the query. */
    emptyText?: string;
}
/**
 * The command line behind ⌘K: heavy glass over the dimmed wall with a query field,
 * lettered groups of results, Up/Down/Enter/Esc and keycap hints in the foot. The
 * caller owns the results: derive `groups` from `query`, synchronously or not.
 */
export declare function CommandMenu(props: CommandMenuProps): JSX.Element;
