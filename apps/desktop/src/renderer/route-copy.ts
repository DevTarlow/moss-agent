/**
 * The words for the model route, next to the approval mode's.
 *
 * A route is a fact about one chat, like the mode, and the two choosers sit
 * beside each other for the same reason: both answer "what will this message
 * do" while the person is typing it. The labels are here rather than in the
 * composer so the Settings card and the chooser cannot name one route two ways.
 */
import {MODEL_ROUTES, MODEL_TIER_LABELS, routeOf} from '@marimo/protocol';
import type {ModelRoute} from '@marimo/protocol';

/** The order the menu draws: the default first, then cheapest to strongest. */
export const ROUTE_ORDER: readonly ModelRoute[] = MODEL_ROUTES;

export const ROUTE_LABELS: Record<ModelRoute, string> = {
  auto: 'Auto',
  quick: MODEL_TIER_LABELS.quick,
  standard: MODEL_TIER_LABELS.standard,
  deep: MODEL_TIER_LABELS.deep,
};

/**
 * What each route means for this message.
 *
 * Auto names the cases it judges, because "smart" with no explanation is a
 * promise the router cannot keep: a person reading the menu should be able to
 * predict where a turn will go without reading the classifier.
 */
export const ROUTE_DESCRIPTIONS: Record<ModelRoute, string> = {
  auto: 'Choose per message: a short question in a Read Only chat may go to Quick, while code, pictures and long requests go to Deep.',
  quick: 'The cheapest model you set up. Best for short questions.',
  standard:
    'The ordinary model. This is where a turn goes unless something else fits better.',
  deep: 'The strongest model you set up. Best for code, pictures and long work.',
};

export function routeLabel(route: ModelRoute | undefined): string {
  return ROUTE_LABELS[routeOf(route)];
}

/** The tooltip on the composer's route button. */
export function routeTitle(route: ModelRoute | undefined): string {
  const chosen = routeOf(route);
  return chosen === 'auto'
    ? 'Model route: Auto. Settings → Model server decides which models it may choose from.'
    : `Model route: ${ROUTE_LABELS[chosen]}. Change it in this menu; the models each tier uses are in Settings → Model server.`;
}
