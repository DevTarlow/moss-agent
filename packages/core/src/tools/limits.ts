/**
 * How much of a file one read may pull in.
 *
 * The first version of this was a flat megabyte, which is not a limit at all: a
 * megabyte of text is roughly 250,000 tokens, and the reference setup runs at 32,768
 * and llama.cpp's own example launches at 8,192. A single `read_file` could therefore
 * ask for eight to thirty times the window, and nothing would catch it — compaction
 * runs between turns, so the turn that made the read fails at the server with a
 * context error the person has to interpret.
 *
 * So the cap follows the window the server reported. An eighth of it, in roughly four
 * characters to the token, with a floor because eight kilobytes is about all a very
 * small window can spare and a ceiling because a much larger one does not need more
 * than a megabyte in a single result. A turn can make several reads and every result
 * stays in the conversation, which is why this is an eighth rather than a quarter.
 */
import {DEFAULT_CONTEXT_TOKENS} from '../model/probe.js';

/** The least a read may return, so a small window still gives something usable. */
export const MIN_READ_BYTES = 8 * 1024;

/** The most a read may return: the flat cap this replaced, kept as a ceiling. */
export const MAX_READ_BYTES = 1024 * 1024;

/** Roughly four characters to a token, the same estimate the context budget uses. */
const BYTES_PER_TOKEN = 4;

export function readLimitBytes(contextTokens?: number): number {
  const window =
    contextTokens !== undefined && contextTokens > 0
      ? contextTokens
      : DEFAULT_CONTEXT_TOKENS;
  const bytes = Math.floor(window / 8) * BYTES_PER_TOKEN;
  return Math.min(MAX_READ_BYTES, Math.max(MIN_READ_BYTES, bytes));
}
