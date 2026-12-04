/**
 * Which provider does which job, when the job is not a conversation.
 *
 * The model block names the endpoint that answers a turn, and routing names a
 * tier when the turn's *kind* matters. Neither answers "who looks at a picture"
 * or "who draws one": those are capabilities rather than turns, and a person may
 * well want a small local model to run the chat and a hosted one to draw.
 *
 * **Absent is a real answer, and the two are different answers.** No `vision` row
 * means "whoever answers the turn" — the chat model already sees pictures when
 * its projector can, and a second endpoint that agreed would be a setting that
 * did nothing. No `image` row means nobody draws pictures at all, so
 * `generate_image` is not offered: a tool that is present and always fails is
 * the failure the capability presets exist to avoid.
 *
 * Both rows are the same pair the tier rows store, because an address, a key and
 * a model are what a capability needs in this app — there is no second shape to
 * learn, and no provider metadata to duplicate.
 */
import {z} from 'zod';

import {tierChoiceSchema} from './routing.js';

export const capabilitiesSchema = z.object({
  /**
   * Who looks at an attached or captured picture.
   *
   * Absent: the model answering the turn, which is what every install did
   * before this block existed.
   */
  vision: tierChoiceSchema.optional(),
  /** Who draws a picture. Absent: nothing, and the tool is not offered. */
  image: tierChoiceSchema.optional(),
});

export type Capabilities = z.infer<typeof capabilitiesSchema>;

export function defaultCapabilities(): Capabilities {
  return {};
}

/**
 * A patch of the block: any subset, and `null` clears a row.
 *
 * Clearing rather than resetting to the default, because the default for one row
 * is "the chat model" and for the other is "nobody" — an empty object would mean
 * both at once and could not say which the person meant.
 */
export const capabilitiesPatchSchema = z.object({
  vision: tierChoiceSchema.nullable().optional(),
  image: tierChoiceSchema.nullable().optional(),
});

export type CapabilitiesPatch = z.infer<typeof capabilitiesPatchSchema>;
