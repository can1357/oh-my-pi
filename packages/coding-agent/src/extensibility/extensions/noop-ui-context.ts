import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { extensionTheme } from "../../ui/extensions/render-output";
import { type ExtensionUIContext, unobservableInputActivity } from "./types";

/**
 * Build the inert UI context handed to extensions when no UI is attached; callers choose how
 * link-click availability is answered.
 */
export function createNoOpUIContext(getLinkClicksAvailable: () => boolean): ExtensionUIContext {
	return {
		select: async (_title, _options, _dialogOptions) => undefined,
		confirm: async (_title, _message, _dialogOptions) => false,
		input: async (_title, _placeholder, _dialogOptions) => undefined,
		notify: () => {},
		onTerminalInput: () => () => {},
		rerenderMessage: () => {},
		refreshTranscript: () => {},
		getLinkClicksAvailable,
		setStatus: () => {},
		setWorkingMessage: () => {},
		setWidget: () => {},
		setFooter: () => {},
		setHeader: () => {},
		setTitle: () => {},
		custom: async () => undefined as never,
		setEditorText: () => {},
		pasteToEditor: () => {},
		getEditorText: () => "",
		getInputActivity: unobservableInputActivity,
		editor: async () => undefined,
		addAutocompleteProvider: () => {},
		get theme() {
			return extensionTheme(currentTheme());
		},
		getAllThemes: () => Promise.resolve([]),
		getTheme: () => Promise.resolve(undefined),
		setTheme: _theme => Promise.resolve({ success: false, error: "UI not available" }),
		getToolsExpanded: () => false,
		setToolsExpanded: () => {},
	};
}
