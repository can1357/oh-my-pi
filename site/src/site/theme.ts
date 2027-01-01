import { configureInks } from '@stencil-hq/ui';
import './palette.css';
import './column.css';

// Canvases cannot read the stylesheet: the same magenta and cyan as `palette.css`, for every dither surface of the app.
configureInks({
   light: {
      blue: { fill: '#e237b9', line: '#ac0089', star: '#530042' },
      purple: { fill: '#13a5b2', line: '#006871', star: '#003035' },
   },
   dark: {
      blue: { fill: '#a02a83', line: '#f84fcc', star: '#ffe5f7' },
      purple: { fill: '#008388', line: '#00dbe4', star: '#dcf8fa' },
   },
});

