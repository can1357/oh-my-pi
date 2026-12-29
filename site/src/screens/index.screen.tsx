import { Rail, Wall } from '@stencil-hq/ui';
import { createSignal } from 'solid-js';
import { Catalogue } from '../home/Catalogue';
import { Compatible } from '../home/Compatible';
import { Hero } from '../home/Hero';
import { PageSky } from '../home/Sky';
import { Transmissions } from '../home/Transmissions';
import '../home/home.css';

const STOPS = [
   { id: 'overview', label: 'Overview' },
   { id: 'compatible', label: 'Compatible' },
   { id: 'transmissions', label: 'Transmissions' },
   { id: 'box', label: 'In the box' },
];

/**
 * The omp front page: the tool presented as a piece of bench equipment under
 * its eclipse, one sky fixed behind the whole page. The headline and install
 * line beside an opening onto that sky, the belt of providers it is
 * compatible with splitting the page, a bank of monitors playing recorded
 * sessions, and the catalogue of what is in the box.
 */
export default function HomeScreen() {
   const [hole, setHole] = createSignal<HTMLDivElement>();

   return (
      <main id="main" class="oh-home">
         <PageSky hole={hole()} />
         <Rail waypoints={STOPS} />
         <Wall>
            <div class="oh-home-clear" aria-hidden="true" />
            <Hero />
            <div ref={setHole} class="oh-hole" aria-hidden="true" />
            <Compatible />
         </Wall>
         <Transmissions />
         <Catalogue />
      </main>
   );
}
