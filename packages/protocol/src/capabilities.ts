/**
 * Which endpoint reads a picture.
 *
 * The model block names the endpoint that answers a turn; this names the one
 * that looks at a picture when it is not the same model. A person running a
 * small text model on `:8080` and a small vision model on `:8081` is the setup
 * this exists for.
 *
 * **Absent is a real answer.** No `vision` row means the model answering the
 * turn — the chat model already sees pictures when its projector can, and a
 * second endpoint that agreed would be a setting that did nothing.
 */
import {z} from 'zod';

import {LOCAL_PROVIDER_ID, modelProviderIdSchema} from './providers.js';

/**
 * One endpoint, and the model to name there.
 *
 * The provider defaults to the local endpoint so a person who never typed one
 * still has a valid row; the model is blank-able because "the one that server
 * loaded" is a real answer and the probe fills it in.
 */
export const visionChoiceSchema = z.object({
  provider: modelProviderIdSchema.default(LOCAL_PROVIDER_ID),
  model: z.string().trim().max(200).default(''),
});

export type VisionChoice = z.infer<typeof visionChoiceSchema>;

export const capabilitiesSchema = z.object({
  /**
   * Who looks at an attached or captured picture.
   *
   * Absent: the model answering the turn, which is what every install did
   * before this block existed.
   */
  vision: visionChoiceSchema.optional(),
});

export type Capabilities = z.infer<typeof capabilitiesSchema>;

export function defaultCapabilities(): Capabilities {
  return {};
}

/**
 * A patch of the block: any subset, and `null` clears the row.
 *
 * Clearing rather than resetting to the default, because the default is "the
 * chat model" and an empty object cannot say that.
 */
export const capabilitiesPatchSchema = z.object({
  vision: visionChoiceSchema.nullable().optional(),
});

export type CapabilitiesPatch = z.infer<typeof capabilitiesPatchSchema>;
