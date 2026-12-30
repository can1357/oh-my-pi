import { useLocation } from '@solidjs/router';
import {
   BarBrand,
   Icon,
   type IconName,
   OmpMark,
   SearchKey,
   SiteBar,
   ThemeSwitch,
   Tooltip,
} from '@stencil-hq/ui';
import { For, type JSX, Show } from 'solid-js';
import { DISCORD_URL, GITHUB_URL } from './links';
import './omp-bar.css';

/** Props for {@link OmpBar}. */
export interface OmpBarProps {
   /** The docs search this bar's search key opens, by a click, `mod+K` or `/`: whether it is showing, and how to ask for it. */
   search?: { open: boolean; onOpen: () => void };
   /** Extra controls set before the bar's own keys. */
   tools?: JSX.Element;
}

/** Where omp lives outside its own site: icon keys on the wide bar, labelled rows in the folded menu. */
const ELSEWHERE: { label: string; name: string; href: string; icon: IconName }[] = [
   { label: 'GitHub', name: 'omp on GitHub', href: GITHUB_URL, icon: 'github' },
   { label: 'Discord', name: 'omp on Discord', href: DISCORD_URL, icon: 'discord' },
];

/**
 * The floating bar of omp.sh: the Stencil mark back to Stencil, a slash, the
 * π lockup home; Docs on the left, lit anywhere under `/docs`; on the right
 * one row of square keys: search (down and lit while the search is open),
 * GitHub, Discord and the polarity switch. Folded, the menu lists
 * the three links as labelled rows.
 */
export function OmpBar(props: OmpBarProps) {
   const location = useLocation();

   return (
      <SiteBar
         brand={<BarBrand product={{ name: 'omp', mark: OmpMark }} />}
         links={[
            {
               label: 'Docs',
               href: '/docs',
               active: location.pathname === '/docs' || location.pathname.startsWith('/docs/'),
            },
            ...ELSEWHERE.map(place => ({ label: place.label, href: place.href })),
         ]}
         tools={
            <>
               {props.tools}
               <Show when={props.search}>
                  {search => (
                     <SearchKey
                        open={search().open}
                        onOpen={search().onOpen}
                        label="Search the docs"
                        hotkeys
                     />
                  )}
               </Show>
               <For each={ELSEWHERE}>
                  {place => (
                     <Tooltip label={place.label} placement="bottom">
                        <a class="os-bar-key" href={place.href} aria-label={place.name}>
                           <Icon name={place.icon} size={14} aria-hidden="true" />
                        </a>
                     </Tooltip>
                  )}
               </For>
               <ThemeSwitch />
            </>
         }
      />
   );
}
