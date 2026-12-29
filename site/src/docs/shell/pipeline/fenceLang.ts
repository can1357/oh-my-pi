import type { ShikiTransformer } from 'shiki';

/** Shiki transformer: stamps a fence's language on its `pre` (`data-lang`), for the code block's language plate. */
export const fenceLang: ShikiTransformer = {
   name: 'omp-fence-lang',
   pre(node) {
      node.properties['data-lang'] = this.options.lang;
   },
};
