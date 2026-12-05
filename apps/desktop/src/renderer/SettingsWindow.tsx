/**
 * The Settings window's React root.
 *
 * A document of its own — its own HTML entry, its own preload, its own theme —
 * because the app no longer has a main window to host it. It does one job beyond
 * mounting the form: it reads the route it was opened with, so the moss's cog,
 * the tray and `Ctrl/Cmd+K` all land where the person asked rather than on the
 * top of the screen.
 *
 * The route arrives two ways. The first load carries it as a query string, which
 * is what makes a cold start correct — an event sent before this component
 * subscribes is an event nobody hears. A window that is already open gets a
 * `settings.route` event instead, and the two are read by the same rules in
 * `settings-route.ts`.
 */
import {useEffect, useState} from 'react';

import type {AppInfo, Theme, ThemeMode} from '@marimo/protocol';

import {Search} from './components/Search.js';
import {Settings} from './components/Settings.js';
import {
  applyRoute,
  viewFromQuery,
  type SettingsView,
} from './settings-route.js';

export function SettingsWindow(): React.JSX.Element {
  /*
   * Read once, before the first paint: the query string is what the main
   * process put in the load URL, and re-reading it after a focus would be a
   * route that arrives twice.
   */
  const [view, setView] = useState<SettingsView>(() =>
    viewFromQuery(window.location.search),
  );
  const [themeMode, setThemeMode] = useState<ThemeMode>('system');
  const [systemTheme, setSystemTheme] = useState<Theme>('dark');

  /*
   * The colours, resolved the way the old window resolved them: `system` is
   * asked against what the OS reported, so a machine that switches to dark at
   * sunset takes this window with it. `app.info` carries both the preference and
   * the resolved answer; `theme.changed` moves the preference afterwards.
   */
  const theme: Theme = themeMode === 'system' ? systemTheme : themeMode;
  useEffect(() => {
    document.documentElement.dataset['theme'] = theme;
  }, [theme]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const info: AppInfo = await window.marimo.call('app.info', {});
        if (cancelled) {
          return;
        }
        setThemeMode(info.themeMode);
        setSystemTheme(info.theme);
      } catch {
        /*
         * The screen reports its own failures on load. A read that fails here
         * leaves the window dark, which is what `tokens.css` defaults to — not a
         * reason to refuse to draw the form.
         */
      }
    })();

    const off = window.marimo.onEvent((event) => {
      if (event.type === 'theme.changed') {
        setThemeMode(event.mode);
        return;
      }
      if (event.type === 'settings.route') {
        setView((current) => applyRoute(current, event));
      }
    });
    return () => {
      cancelled = true;
      off();
    };
  }, []);

  /*
   * `Ctrl/Cmd+K` is the search shortcut everywhere in this app. It is
   * window-scoped rather than a global hotkey, because an OS-wide `Ctrl+K`
   * takes the key from every other application on the machine.
   */
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setView((current) => ({...current, search: !current.search}));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  return (
    <>
      {/*
        Mounted for the whole life of the window with a route that may name no
        card: the tray's Settings… and the moss's cog send no route, and a
        window focused on the card somebody left open is what a person expects.
      */}
      <Settings
        {...(view.section === undefined
          ? {}
          : {openSection: view.section})}
      />
      {/*
        The Recall panel is a modal over the form rather than a card, so it is a
        sibling: closing it returns to whatever was on screen, and it can be
        opened over a card somebody was reading. `DEFAULT_VIEW` has search off,
        so the panel is unmounted until asked for.
      */}
      <Search
        open={view.search}
        onClose={() => {
          setView((current) => ({...current, search: false}));
        }}
      />
    </>
  );
}
