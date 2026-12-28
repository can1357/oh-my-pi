import { onCleanup, onMount } from 'solid-js';

/**
 * Keeps a content-sized plate a whole number of tiles tall on the desktop wall, so the plates
 * under it land on a seam. `plate` holds one child, the content being measured; `columns` is
 * the plate's width in tiles, from which the tile size is read.
 */
export function createTileFit(plate: () => HTMLElement | undefined, columns: number): void {
   onMount(() => {
      const element = plate();
      const content = element?.firstElementChild;
      if (!element || !(content instanceof HTMLElement)) return;
      const wall = window.matchMedia('(min-width: 1080px)');

      const fit = () => {
         if (!wall.matches) {
            element.style.minHeight = '';
            return;
         }
         const style = getComputedStyle(element);
         // The tile is fractional on a mid-sized window: the rounded `offsetWidth` would drift a pixel over thirty rows.
         const tile = (element.getBoundingClientRect().width + 2) / columns;
         const needed =
            content.offsetHeight + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) + 2;
         // One pixel of tolerance: a rounded height must not cost a whole tile.
         element.style.minHeight = `${Math.ceil((needed - 1) / tile) * tile - 2}px`;
      };

      const sizes = new ResizeObserver(fit);
      sizes.observe(content);
      sizes.observe(element);
      wall.addEventListener('change', fit);
      onCleanup(() => {
         sizes.disconnect();
         wall.removeEventListener('change', fit);
      });
   });
}
