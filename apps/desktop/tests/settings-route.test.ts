/**
 * The Settings window's route.
 *
 * Two paths into the same window: the query string it loads with, and an event
 * for a window that is already open. The failure this guards is the one that
 * prompted the window — a cold start that opened the screen instead of the card
 * somebody asked for — and it is silent, because the window looks healthy and
 * merely shows the wrong place.
 */
import {describe, expect, it} from 'vitest';

import {
  applyRoute,
  DEFAULT_VIEW,
  queryFor,
  viewFromQuery,
} from '../src/renderer/settings-route.js';

describe('viewFromQuery', () => {
  it('asks for nothing when the document was loaded plainly', () => {
    expect(viewFromQuery('')).toEqual(DEFAULT_VIEW);
    expect(viewFromQuery('?')).toEqual(DEFAULT_VIEW);
  });

  it('reads a card and the search panel', () => {
    expect(viewFromQuery('?section=Memory')).toEqual({
      section: 'Memory',
      search: false,
    });
    expect(viewFromQuery('?search=1')).toEqual({search: true});
    expect(viewFromQuery('?section=Recall&search=true')).toEqual({
      section: 'Recall',
      search: true,
    });
  });

  it('treats a blank card as no card', () => {
    // `?section=` is what a caller builds when it has a key and no value, and a
    // card named "" is not a card the screen can open.
    expect(viewFromQuery('?section=%20')).toEqual(DEFAULT_VIEW);
  });

  it('round-trips what queryFor writes', () => {
    for (const view of [
      DEFAULT_VIEW,
      {search: true},
      {section: 'Model server', search: false},
      {section: 'Voice input', search: true},
    ]) {
      expect(viewFromQuery(queryFor(view))).toEqual(view);
    }
  });
});

describe('applyRoute', () => {
  it('leaves the screen alone when the route asks for nothing', () => {
    // The tray's Settings… and the moss's cog carry no route: the window they
    // find should stay where it was left.
    const current = {section: 'Memory', search: false};
    expect(applyRoute(current, {})).toEqual(current);
  });

  it('opens a named card and closes search in front of it', () => {
    expect(applyRoute({search: true}, {section: 'Jobs'})).toEqual({
      section: 'Jobs',
      search: false,
    });
  });

  it('opens and closes the Recall panel on its own', () => {
    expect(applyRoute(DEFAULT_VIEW, {search: true})).toEqual({search: true});
    expect(applyRoute({search: true}, {search: false})).toEqual({search: false});
  });

  it('keeps the card when only search moves', () => {
    expect(applyRoute({section: 'Memory', search: false}, {search: true})).toEqual(
      {section: 'Memory', search: true},
    );
  });
});
