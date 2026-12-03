/**
 * Where a route tooltip sends the person.
 *
 * A pinned tier is one chat's fact and is changed in the chooser that pinned
 * it; only the models behind the tiers live in Settings. Sending a per-chat pin
 * to the install-wide card left the person looking for a control that is not
 * there.
 */
import {describe, expect, it} from 'vitest';

import {routeTitle} from '../src/renderer/route-copy.js';

describe('routeTitle', () => {
  it('changes a pinned chat in its own menu, and names Settings for the models', () => {
    const title = routeTitle('deep');
    expect(title).toContain('Change it in this menu');
    expect(title).toContain('Settings → Model server');
  });

  it('still points Auto at the tier models in Settings', () => {
    expect(routeTitle('auto')).toContain('Settings → Model server');
  });
});
