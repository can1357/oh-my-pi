import { MissingPage } from '../docs/shell/Missing';

/** Any address omp.sh does not serve: the shared 404 and the four docs pages most often wanted. */
export default function MissingScreen() {
   return (
      <main id="main" class="dx-lost">
         <MissingPage home="/" />
      </main>
   );
}
