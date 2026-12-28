import { OmpMark, SiteFooter, StencilMark } from '@stencil-hq/ui';
import { DISCORD_URL, GITHUB_URL, STENCIL_URL } from './links';
import './omp-footer.css';

const COLUMNS = [
   {
      title: 'Manual',
      links: [
         { label: 'Overview', href: '/docs' },
         { label: 'Install & update', href: '/docs/install' },
         { label: 'Quickstart', href: '/docs/quickstart' },
         { label: 'CLI reference', href: '/docs/cli' },
      ],
   },
   {
      title: 'Source',
      links: [
         { label: 'GitHub', href: GITHUB_URL },
         { label: 'Discord', href: DISCORD_URL },
      ],
   },
];

/**
 * The closing plate of omp.sh: the π and a parting line, the manual and source
 * columns, and the legal strip crediting Stencil. `--site-footer-width` on an
 * ancestor sets its width.
 */
export function OmpFooter() {
   return (
      <div class="os-foot">
         <SiteFooter
            note={
               <>
                  <p class="os-foot-line">
                     <OmpMark class="os-foot-pi" />
                     Open all the way down.
                  </p>
                  <p class="os-foot-credit">MIT</p>
               </>
            }
            columns={COLUMNS}
            legal={
               <>
                  <a class="os-foot-stencil" href={STENCIL_URL}>
                     <StencilMark class="os-foot-stencil-mark" />
                     <b>Stencil</b>
                  </a>
                  <a href={`${STENCIL_URL}/legal/terms`}>Terms</a>
                  <a href={`${STENCIL_URL}/legal/privacy`}>Privacy</a>
                  <span class="os-foot-chip">Stencil Labs, Inc. © 2026</span>
               </>
            }
         />
      </div>
   );
}
