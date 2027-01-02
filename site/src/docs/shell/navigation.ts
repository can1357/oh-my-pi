/** Whether the route change being rendered came from a Back/Forward history traversal. */
let traversal = false;

/** Record how the next route renders: a traversal (Back/Forward) or a push/replace. */
export function markTraversal(value: boolean): void {
   traversal = value;
}

/** True while rendering a route reached by a browser history traversal. */
export function isTraversal(): boolean {
   return traversal;
}
