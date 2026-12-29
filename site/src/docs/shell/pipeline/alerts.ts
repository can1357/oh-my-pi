/** An attribute of an MDX JSX element in the Markdown tree. */
interface MdAttribute {
   type: 'mdxJsxAttribute';
   name: string;
   value: string;
}

/** A Markdown tree node, as far as the alert step reads and rewrites it. */
interface MdNode {
   type: string;
   value?: string;
   name?: string;
   attributes?: MdAttribute[];
   children?: MdNode[];
}

/** GitHub alert kinds and the callout each one becomes. */
const ALERTS: Record<string, { tone: string; lead: string }> = {
   note: { tone: 'blue', lead: 'Note' },
   tip: { tone: 'blue', lead: 'Tip' },
   important: { tone: 'purple', lead: 'Important' },
   warning: { tone: 'purple', lead: 'Warning' },
   caution: { tone: 'red', lead: 'Caution' },
};

/** The marker that opens an alert blockquote: `[!NOTE]`, alone at the start of its first line. */
const MARK = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\r?\n|$)/i;

/** Strips the marker from a blockquote's first paragraph and returns its kind, or `undefined` for a plain quote. */
function takeMark(quote: MdNode): string | undefined {
   const paragraph = quote.children?.[0];
   const text = paragraph?.children?.[0];
   if (paragraph?.type !== 'paragraph' || text?.type !== 'text' || text.value === undefined)
      return undefined;
   const mark = MARK.exec(text.value);
   if (!mark) return undefined;
   text.value = text.value.slice(mark[0].length);
   if (text.value === '') paragraph.children?.shift();
   // A marker on a line of its own leaves a `break` or an empty paragraph behind.
   if (paragraph.children?.[0]?.type === 'break') paragraph.children.shift();
   if (paragraph.children?.length === 0) quote.children?.shift();
   return mark[1].toLowerCase();
}

/**
 * Remark step: `> [!NOTE]`-style blockquotes become `<Callout tone lead>` elements, so the
 * page gets the same note whether the author wrote the Markdown alert or the component.
 */
export function remarkAlerts() {
   const walk = (node: MdNode): void => {
      if (node.type === 'blockquote') {
         const kind = takeMark(node);
         const alert = kind === undefined ? undefined : ALERTS[kind];
         if (alert) {
            node.type = 'mdxJsxFlowElement';
            node.name = 'Callout';
            node.attributes = [
               { type: 'mdxJsxAttribute', name: 'tone', value: alert.tone },
               { type: 'mdxJsxAttribute', name: 'lead', value: alert.lead },
            ];
         }
      }
      node.children?.forEach(walk);
   };
   return (tree: MdNode): void => walk(tree);
}
