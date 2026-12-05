/**
 * The Settings window's entry point.
 *
 * A separate document from the companion's, like the splash's, because it is a
 * separate window with its own chrome, its own density and its own job. It
 * imports the settings stylesheet rather than the companion's: the two windows
 * share the design tokens and nothing else, and a form at 740 pixels has no use
 * for a 340-pixel bubble's rules.
 */
import {StrictMode} from 'react';
import {createRoot} from 'react-dom/client';

import {SettingsWindow} from './SettingsWindow.js';

import './styles/tokens.css';
import './styles/global.css';
import './styles/settings.css';

/*
 * The roomier density, set before React mounts so the first paint is the size
 * the window keeps. The companion keeps the compact scale because it measured
 * that size; this window is a normal one.
 */
document.documentElement.dataset['density'] = 'comfortable';

const container = document.getElementById('root');
if (container === null) {
  throw new Error('the Settings window has no #root to mount into');
}

createRoot(container).render(
  <StrictMode>
    <SettingsWindow />
  </StrictMode>,
);
