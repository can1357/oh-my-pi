import { type JSX } from 'solid-js';
/** One way to install: its lettering, its command and the platform it is for. */
export interface InstallMethod {
    id: string;
    /** Method lettering, e.g. `curl`. */
    label: string;
    command: string;
    /** Lettered quietly at the end of the method row, e.g. `macOS · Linux`. */
    hint?: string;
}
/** Props for {@link InstallTabs}. */
export interface InstallTabsProps {
    /** Shown in order; the first one starts selected. */
    methods: InstallMethod[];
    'aria-label': string;
    /** Wrap a long command onto more lines instead of ending it in an ellipsis, for narrow slots. */
    wrap?: boolean;
    /** Called with the chosen method's command once it is on the clipboard. */
    onCopy?: (command: string) => void;
    /** Holds the confirmed look (lit rule, key reading "Copied") on while true, for a copied state that outlives the press. */
    copied?: boolean;
}
/**
 * The install line: one command set large on a hairline rule, its methods lettered under the rule,
 * a lit square riding the rule to the chosen one. Choosing a method types its command in; the copy
 * key at the end of the line confirms in place and lights the rule. Open on the page (no box) and
 * as wide as its slot, which also sets the size of the line. Its accent is the blue family.
 */
export declare function InstallTabs(props: InstallTabsProps): JSX.Element;
