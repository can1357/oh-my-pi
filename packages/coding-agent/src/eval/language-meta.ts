import type { EvalLanguage } from "../tools/details/eval";

/** Syntax highlighter languages available for eval cell code. */
export type EvalHighlightLang = "javascript" | "python";

/** Display and highlighting metadata for one eval language. */
export interface EvalLanguageMeta {
	readonly highlightLang: EvalHighlightLang;
	readonly label: string;
}

const registeredLanguageMeta = new Map<string, EvalLanguageMeta>();

/** Register display/highlighting metadata for an extension-provided eval backend. */
export function registerEvalLanguageMeta(id: string, meta: EvalLanguageMeta): void {
	registeredLanguageMeta.set(id, meta);
}

/** Highlighter language registered for a plugin eval language id, if any. */
export function getEvalLanguageHighlightLang(id: string): EvalHighlightLang | undefined {
	return registeredLanguageMeta.get(id)?.highlightLang;
}

/** Display label registered for a plugin eval language id, if any. */
export function getEvalLanguageLabel(id: string): string | undefined {
	return registeredLanguageMeta.get(id)?.label;
}

/** Resolve the syntax highlighter language for any built-in or plugin eval cell language. */
export function resolveEvalHighlightLanguage(
	language: EvalLanguage | undefined,
	cellHighlightLang?: EvalHighlightLang,
): EvalHighlightLang {
	if (cellHighlightLang === "javascript" || cellHighlightLang === "python") {
		return cellHighlightLang;
	}
	if (language === undefined || language === "python" || language === "py") {
		return "python";
	}
	if (language === "js") {
		return "javascript";
	}
	return getEvalLanguageHighlightLang(language) ?? "javascript";
}
