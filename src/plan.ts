/**
 * Validation and budget planning.
 *
 * The point of this file is that the fit decision happens before the prompt exists in its final
 * form, and that every number it compares against the budget is a count of a complete candidate
 * render rather than a sum of counts of the parts.
 *
 * Summing per-segment counts is the obvious implementation and it is wrong in both directions.
 * Tokenizers do not respect the boundaries you assembled the text from. Two segments that each
 * cost one token can cost three together, when the join breaks a vocabulary entry that each half
 * matched on its own, and can cost one together when the join lets a merge run across the seam.
 * A planner that adds up the parts is therefore sometimes over budget and sometimes evicting for
 * no reason, and neither is visible from the parts. Counting the assembled candidate costs one
 * tokenizer call per decision and is exact whichever way the boundary goes.
 */

import { fenceFor } from './fence.js';
import { findLoneSurrogate, safeCut } from './offsets.js';
import { fail, TRUST_LEVELS, TRUST_RANK, type BuildOptions, type Segment, type TokenCounter } from './types.js';

/** One segment plus how much of its head survives, in UTF-16 code units. */
export interface Piece {
  segment: Segment;
  /** Always at least 1. A zero length piece would occupy no offsets. */
  keep: number;
  /**
   * Fence markers rendered immediately around the kept head, or empty strings. They live on the
   * piece so the planner counts them, eviction removes them, and truncation cuts in front of the
   * closing one.
   */
  open: string;
  close: string;
}

export interface Plan {
  pieces: Piece[];
  dropped: Segment[];
  /** The counter's number for `renderPieces(pieces, separator)`. */
  tokens: number;
  separator: string;
  limit: number;
}

export function renderPieces(pieces: readonly Piece[], separator: string): string {
  let out = '';
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    if (piece === undefined) continue;
    if (i > 0) out += separator;
    out += piece.open + piece.segment.text.slice(0, piece.keep) + piece.close;
  }
  return out;
}

/**
 * Calls the counter and refuses anything that is not a count.
 *
 * A NaN compares false against every budget, so an unguarded planner concludes that an
 * arbitrarily large prompt fits and hands it to the provider. That turns a tokenizer failure
 * into a request rejection far away from its cause, which is the kind of bug that gets
 * diagnosed as a provider outage.
 */
export function countTokens(counter: TokenCounter, text: string): number {
  const value = counter(text);
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    fail('counterFault', `The token counter returned ${String(value)} for a string of ${text.length} UTF-16 code units. A counter must return a non negative integer, because every budget decision here is a comparison against that number, and a NaN, a fraction, or a negative makes the comparison meaningless while still looking like it succeeded. Fix the counter, or wrap it so that it throws on failure instead of returning something that is not a count.`);
  }
  return value;
}

function validateOptions(options: BuildOptions): { separator: string; limit: number } {
  if (typeof options !== 'object' || options === null) {
    fail('badConfig', `buildPrompt requires an options object carrying a budget and a counter, and received ${String(options)} instead. Without a budget there is nothing to enforce, and without a counter there is no way to measure. Pass both.`);
  }

  if (typeof options.counter !== 'function') {
    fail('badConfig', 'buildPrompt requires a counter option and none was supplied. There is no default, because the only plausible default is a character count, and character counts are the precise failure this module exists to prevent: a segment that fits comfortably by characters can overflow by tokens once the tokenizer merges it with the text beside it, and the request is then rejected by the provider rather than by you. Pass the same tokenizer the provider uses, as a function from a string to a token count.');
  }

  if (!Number.isInteger(options.budget) || options.budget <= 0) {
    fail('badConfig', `buildPrompt was called with a budget of ${String(options.budget)}, which is not a positive integer. The budget is the number of tokens the request may occupy, and comparing against a value that is not a whole count either passes everything or fails everything instead of enforcing a limit. Pass a positive integer.`);
  }

  const reserve = options.reserveForOutput ?? 0;
  if (!Number.isInteger(reserve) || reserve < 0) {
    fail('badConfig', `buildPrompt was called with reserveForOutput of ${String(options.reserveForOutput)}, which is not a non negative integer. That value is subtracted from the budget to leave room for the reply, so anything that is not a count corrupts the limit the prompt is measured against. Pass a non negative integer, or leave it out.`);
  }

  const limit = options.budget - reserve;
  if (limit <= 0) {
    fail('badConfig', `A budget of ${options.budget} tokens with ${reserve} reserved for output leaves ${limit} tokens for the prompt itself, so no prompt can be built. Raise the budget, or reserve less for output.`);
  }

  const separator = options.separator ?? '\n\n';
  if (typeof separator !== 'string') {
    fail('badConfig', `buildPrompt was called with a separator of ${String(options.separator)}, which is not a string. The separator is rendered between segments and counted against the budget, so it has to be text. Pass a string, or leave it out for a blank line.`);
  }
  const separatorFault = findLoneSurrogate(separator);
  if (separatorFault !== -1) {
    fail('badConfig', `The separator contains an unpaired UTF-16 surrogate at code unit ${separatorFault}. It is copied into the render between every pair of segments, so an ill formed separator makes the whole render ill formed, and any consumer that repairs it shifts every offset after the first join. Pass a well formed separator.`);
  }

  return { separator, limit };
}

function validateSegments(segments: readonly Segment[]): void {
  if (!Array.isArray(segments)) {
    fail('badSegment', `buildPrompt expects an array of segments and received ${String(segments)}. Pass an array, even when it holds a single segment.`);
  }
  if (segments.length === 0) {
    fail('badSegment', 'buildPrompt was called with no segments, so there is nothing to render and nothing to attribute. An empty prompt is never the intent, and returning one would hide a caller bug behind a model answering from no context at all. Pass at least one segment.');
  }

  const seen = new Map<string, number>();
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (typeof segment !== 'object' || segment === null) {
      fail('badSegment', `The segment at index ${i} is ${String(segment)} rather than an object. Every entry needs an id, a trust level, an origin, and text.`);
    }

    if (typeof segment.id !== 'string' || segment.id.length === 0) {
      fail('badSegment', `The segment at index ${i} has an id of ${String(segment.id)}, which is not a non-empty string. The id is what locate reports when an operator asks where a span of the prompt came from, so a missing one makes that report useless at the exact moment it matters. Give every segment a stable id.`);
    }

    const previous = seen.get(segment.id);
    if (previous !== undefined) {
      fail('badSegment', `The segments at indexes ${previous} and ${i} share the id "${segment.id}". Ids are how locate names the source of a span, so a duplicate makes the answer ambiguous: an operator tracing an injected instruction would not learn which of the two sources produced it. Give every segment a unique id.`);
    }
    seen.set(segment.id, i);

    if (!(TRUST_LEVELS as readonly unknown[]).includes(segment.trust)) {
      fail('badSegment', `Segment "${segment.id}" has a trust level of ${String(segment.trust)}, which is not one of: ${TRUST_LEVELS.join(', ')}. Trust decides eviction order and it is what locateRange reports as the authority of a span, so an unrecognized level has no place in either. Use one of the listed levels.`);
    }

    if (typeof segment.origin !== 'string' || segment.origin.length === 0) {
      fail('badSegment', `Segment "${segment.id}" has an origin of ${String(segment.origin)}, which is not a non-empty string. The origin is the human readable half of an attribution, the part an operator actually acts on, so an absent one leaves them with an id and no lead. Pass a URL, a file path, a tool name, or whatever names the source in your system.`);
    }

    if (typeof segment.text !== 'string' || segment.text.length === 0) {
      fail('badSegment', `Segment "${segment.id}" has text of ${String(segment.text)}, which is not a non-empty string. An empty segment occupies no offsets in the render, so locate could never return it, and listing it among the placements would claim coverage that does not exist. Remove the segment, or give it text.`);
    }

    const fault = findLoneSurrogate(segment.text);
    if (fault !== -1) {
      fail('badSegment', `Segment "${segment.id}" contains an unpaired UTF-16 surrogate at code unit ${fault}. Offsets into the render are UTF-16 code units, and an unpaired surrogate means the render is not well formed text, so anything downstream that repairs or replaces it changes the length of the string and every offset past that point then names the wrong source. Repair the text before passing it in.`);
    }

    if (segment.pinned === true && segment.truncable === true) {
      fail('badSegment', `Segment "${segment.id}" is marked both pinned and truncable. Pinned means the segment is never removed or shortened under budget pressure, truncable means it may be shortened, and together they do not describe one behavior. Choose the one you meant.`);
    }
  }
}

/**
 * The next segment to give up: least trusted first, and within one trust level the one furthest
 * into the render, because retrieval and tool output are conventionally emitted best first so
 * the tail of a level is its weakest material. Returns -1 when every remaining piece is pinned.
 */
function pickVictim(pieces: readonly Piece[]): number {
  let index = -1;
  let rank = -1;
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i];
    if (piece === undefined || piece.segment.pinned === true) continue;
    const candidate = TRUST_RANK[piece.segment.trust];
    if (candidate >= rank) {
      rank = candidate;
      index = i;
    }
  }
  return index;
}

/**
 * Find the longest head of `pieces[index]` that leaves the whole render inside the limit, or
 * null when even one code unit is too much.
 *
 * Two things separate this from cutting a string to a token count.
 *
 * The search probes by counting the entire assembled candidate, not the shortened segment on
 * its own. The cost of a segment depends on what sits on both sides of it, so a head that
 * measures as fitting in isolation can push the total over once its new last token merges with
 * the separator that follows. Counting the assembly is the only measurement that answers the
 * question being asked.
 *
 * The search never trusts monotonicity for safety, only for speed. Real tokenizers are not
 * monotone in prefix length: a vocabulary entry that matches a whole word costs one token,
 * while the same word missing its last character falls back to several. The binary search
 * assumes monotonicity to choose where to probe next, so a non-monotone counter can make it
 * settle for a shorter head than strictly necessary. It cannot make it overflow, because every
 * length it returns is one that was measured against the limit.
 */
function truncateToFit(
  pieces: readonly Piece[],
  index: number,
  limit: number,
  counter: TokenCounter,
  separator: string,
): { keep: number; tokens: number } | null {
  const victim = pieces[index];
  if (victim === undefined) return null;

  const original = victim.keep;
  const text = victim.segment.text;
  let best: { keep: number; tokens: number } | null = null;
  let lo = 1;
  // The full length is already known not to fit, which is why we are here.
  let hi = original - 1;

  try {
    while (lo <= hi) {
      const mid = lo + ((hi - lo) >> 1);
      const keep = safeCut(text, mid);
      if (keep < 1) {
        // `mid` landed inside a surrogate pair at the very start of the text, so nothing
        // shorter than the whole pair is representable.
        lo = mid + 1;
        continue;
      }
      victim.keep = keep;
      const tokens = countTokens(counter, renderPieces(pieces, separator));
      if (tokens <= limit) {
        if (best === null || keep > best.keep) best = { keep, tokens };
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
  } finally {
    victim.keep = original;
  }

  return best;
}

/** Decide what survives, before any of it is rendered for real. */
export function planPrompt(segments: readonly Segment[], options: BuildOptions): Plan {
  const { separator, limit } = validateOptions(options);
  validateSegments(segments);
  const counter = options.counter;

  const pieces: Piece[] = segments.map((segment) => ({
    segment,
    keep: segment.text.length,
    ...fenceFor(options.fence, segment),
  }));
  const dropped: Segment[] = [];
  let tokens = countTokens(counter, renderPieces(pieces, separator));

  while (tokens > limit) {
    const index = pickVictim(pieces);
    if (index === -1) {
      fail('budgetTooSmall', `The pinned segments alone render to ${tokens} tokens and only ${limit} are available for the prompt. Pinned segments are never dropped and never shortened, so there is no fit to find, and quietly trimming one would change the instructions the model follows without anything in the output saying so. Raise the budget, reserve less for output, or unpin something. The pinned segments are: ${pieces.map((piece) => `"${piece.segment.id}"`).join(', ')}.`);
    }

    const victim = pieces[index];
    if (victim === undefined) break;

    if (victim.segment.truncable === true) {
      const fitted = truncateToFit(pieces, index, limit, counter, separator);
      if (fitted !== null) {
        victim.keep = fitted.keep;
        tokens = fitted.tokens;
        break;
      }
      // Not even one code unit of it fits, so shortening cannot help and it goes whole.
    }

    dropped.push(victim.segment);
    pieces.splice(index, 1);
    tokens = countTokens(counter, renderPieces(pieces, separator));
  }

  if (pieces.length === 0) {
    fail('budgetTooSmall', `Fitting the prompt into ${limit} tokens required dropping all ${segments.length} segments, so the render would be empty. An empty prompt is never the intended result, and returning one turns a budget mistake into a model answering with no context while every call still appears to succeed. Raise the budget, or shorten the segments before passing them in.`);
  }

  return { pieces, dropped, tokens, separator, limit };
}
