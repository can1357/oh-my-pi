import { type JSX } from 'solid-js';
interface WallProps {
    children: JSX.Element;
    class?: string;
}
/**
 * The tile grid everything is mounted in: 16 columns of `--u`, rows of `--u`,
 * centred on the page seams. Children are placed by dense auto-flow unless
 * they name a start, and settle into the wall one after another when it
 * mounts. The arrival plays once: a plate added later, or one that comes back
 * from `display: none`, is simply there. Below 1080px it is a single column
 * of full-width plates.
 */
export declare function Wall(props: WallProps): JSX.Element;
export {};
