/** An HTML tree node, as far as the unwrap step walks it. */
interface HtmlNode {
   type: string;
   children?: HtmlNode[];
}

/**
 * Rehype step: splices nested `root` nodes into their parent. `@shikijs/rehype` replaces a
 * fence with a `root`; inside a JSX element (`<Step>`, `<Callout>`) MDX would print that as a
 * fragment child, which the Solid JSX transform rejects.
 */
export function rehypeUnwrapRoots() {
   const walk = (node: HtmlNode): void => {
      const children = node.children;
      if (!children) return;
      for (let index = children.length - 1; index >= 0; index--) {
         const child = children[index];
         if (child.type === 'root') children.splice(index, 1, ...(child.children ?? []));
      }
      children.forEach(walk);
   };
   return (tree: HtmlNode): void => walk(tree);
}
