/**
 * trust-tagged-prompt: build context out of typed, provenance-labeled segments, and map any
 * offset in the rendered prompt back to the source that produced it.
 *
 * The reason this is a module and not a `join('\n\n')` is that three units of measure are in
 * play at once and none of them convert to the others. The offsets a caller has are UTF-16 code
 * units, because that is what `indexOf` and a regular expression match index report. The budget
 * is tokens, which have no fixed ratio to code units, and the ratio is worst exactly where it
 * hurts, on the non-English and machine-generated text retrieval drags in. And tokenizers merge
 * across the seams the text was assembled from, so the cost of a segment is not a property of
 * the segment: a segment that fits by character count, or even by its own token count measured
 * alone, can overflow once it is placed next to something else.
 *
 * The naive implementation renders everything, notices the result is over budget, and trims the
 * rendered string. That is where attribution dies. Every interval recorded during the render
 * describes offsets in the pre-trim string, and a cut anywhere except the very end shifts
 * everything after it, so `locate` keeps answering, confidently, with the segment that used to
 * occupy that range. The operator asking is usually asking because they found an instruction in
 * the prompt that nobody meant to put there, and the answer names the system prompt instead of
 * the scraped page.
 *
 * So the order here is fixed: decide the budget over candidate renders, render once, index the
 * render that was counted, and never touch it again. `buildPrompt` has no trim path at all.
 */

import { findLoneSurrogate, findPlacement, firstPlacementFrom } from './offsets.js';
import { countTokens, planPrompt, renderPieces, type Piece } from './plan.js';
import { fail, TRUST_RANK } from './types.js';
import type {
  BuildOptions, BuiltPrompt, DroppedSegment, Location, Placement, RangeAttribution, Segment, TrustLevel,
} from './types.js';

export { fenceInstruction, fenceMarkers, isFenced, newNonce } from './fence.js';
export { PromptError, TRUST_LEVELS, TRUST_RANK } from './types.js';
export type {
  BuildOptions, BuiltPrompt, DroppedSegment, ErrorCode, FenceOptions, Location, Placement,
  RangeAttribution, Segment, TokenCounter, TrustLevel,
} from './types.js';

function failInternal(detail: string): never {
  fail('internal', `${detail} This is a bug in trust-tagged-prompt and not in the caller, and it is reported here rather than silently returning an attribution that names the wrong source. Please report it with the segments that produced it.`);
}

/**
 * Every check here covers an invariant this file is responsible for. They run on every build
 * because the failure they guard against is silent: a placement pointing at the wrong range
 * still returns a plausible looking segment id.
 */
function verifyRender(text: string, placements: readonly Placement[], pieces: readonly Piece[]): void {
  const fault = findLoneSurrogate(text);
  if (fault !== -1) {
    failInternal(`The render contains an unpaired UTF-16 surrogate at code unit ${fault} even though every input was well formed, which can only come from a cut landing inside a surrogate pair.`);
  }
  if (placements.length !== pieces.length) {
    failInternal(`The plan kept ${pieces.length} segments but the render produced ${placements.length} placements.`);
  }

  let previousEnd = -1;
  for (let i = 0; i < placements.length; i++) {
    const placement = placements[i];
    const piece = pieces[i];
    if (placement === undefined || piece === undefined) {
      failInternal(`Placement ${i} is missing from a render of ${placements.length} placements.`);
    }
    if (placement.end <= placement.start) {
      failInternal(`Segment "${placement.id}" produced the empty placement [${placement.start}, ${placement.end}), which no offset could ever resolve to.`);
    }
    if (placement.start < previousEnd) {
      failInternal(`Segment "${placement.id}" starts at ${placement.start}, before the previous placement ended at ${previousEnd}, so one offset would resolve to two sources.`);
    }
    previousEnd = placement.end;

    const rendered = text.slice(placement.start, placement.end);
    if (rendered !== piece.segment.text.slice(placement.sourceStart, placement.sourceEnd)) {
      failInternal(`The render at [${placement.start}, ${placement.end}) does not match the recorded source range of segment "${placement.id}", so locate would attribute that span to the wrong place.`);
    }
  }
}

class Built implements BuiltPrompt {
  constructor(
    readonly text: string,
    readonly tokens: number,
    readonly placements: readonly Placement[],
    readonly dropped: readonly DroppedSegment[],
  ) {}

  locate(offset: number): Location | null {
    if (!Number.isInteger(offset) || offset < 0 || offset >= this.text.length) {
      fail('outOfRange', `locate was called with an offset of ${String(offset)}. Valid offsets are integers from 0 to ${this.text.length - 1} inclusive, counted in UTF-16 code units of the rendered prompt, which is the unit indexOf and a regular expression match index both report. An offset outside that range names no character at all, and answering with the nearest segment would be a guess dressed up as an attribution. Check text.length before calling.`);
    }

    const placement = findPlacement(this.placements, offset);
    if (placement === null) return null;

    return {
      id: placement.id,
      trust: placement.trust,
      origin: placement.origin,
      // Valid because the render is a verbatim copy of the source range, an invariant checked
      // at build time rather than trusted.
      sourceOffset: placement.sourceStart + (offset - placement.start),
      truncated: placement.truncated,
      placement,
    };
  }

  locateRange(start: number, end: number): RangeAttribution {
    const ok =
      Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end <= this.text.length;
    if (!ok || end <= start) {
      fail('outOfRange', `locateRange was called with [${String(start)}, ${String(end)}). A range needs integer bounds with 0 <= start < end <= ${this.text.length}, counted in UTF-16 code units of the rendered prompt, and it is half open so end is one past the last code unit you mean. An empty or inverted range has no contents to attribute. Clamp the bounds before calling.`);
    }

    const touched: Placement[] = [];
    let covered = 0;
    for (let i = firstPlacementFrom(this.placements, start); i < this.placements.length; i++) {
      const placement = this.placements[i];
      if (placement === undefined || placement.start >= end) break;
      touched.push(placement);
      covered += Math.min(end, placement.end) - Math.max(start, placement.start);
    }

    let trustFloor: TrustLevel | null = null;
    for (const placement of touched) {
      if (trustFloor === null || TRUST_RANK[placement.trust] > TRUST_RANK[trustFloor]) {
        trustFloor = placement.trust;
      }
    }

    return { placements: touched, trustFloor, includesSeparator: covered < end - start };
  }
}

/**
 * Render `segments` into a prompt that fits the budget, and return it together with a map from
 * rendered offsets back to sources.
 *
 * Segments render in the order given. Trust decides only which segment is given up first when
 * the budget binds, never where a segment appears.
 */
export function buildPrompt(segments: readonly Segment[], options: BuildOptions): BuiltPrompt {
  const plan = planPrompt(segments, options);

  let text = '';
  const placements: Placement[] = [];
  for (let i = 0; i < plan.pieces.length; i++) {
    const piece = plan.pieces[i];
    if (piece === undefined) continue;
    if (i > 0) text += plan.separator;
    // Marker text goes in before the placement starts and after it ends, so a fence is counted
    // and rendered but never attributed to the segment it surrounds.
    text += piece.open;
    const body = piece.segment.text.slice(0, piece.keep);
    placements.push({
      id: piece.segment.id,
      trust: piece.segment.trust,
      origin: piece.segment.origin,
      start: text.length,
      end: text.length + body.length,
      sourceStart: 0,
      sourceEnd: piece.keep,
      truncated: piece.keep < piece.segment.text.length,
    });
    text += body + piece.close;
  }

  // The planner counted a string built by its own renderer. If the string being indexed here is
  // not that same string, the offsets and the budget describe two different documents.
  if (text !== renderPieces(plan.pieces, plan.separator)) {
    failInternal('The indexed render differs from the render the budget was measured on, so the offsets and the token count describe two different strings.');
  }
  verifyRender(text, placements, plan.pieces);

  // Counting the finished string once more is the last gate, and it catches two things. A
  // counter that is not deterministic makes every decision above arbitrary, and a single call
  // cannot reveal that. A total still over the limit means the planner is wrong, which is worth
  // failing on here rather than at the provider.
  const finalTokens = countTokens(options.counter, text);
  if (finalTokens !== plan.tokens) {
    fail('counterFault', `The token counter returned ${plan.tokens} for the planned prompt and ${finalTokens} for the same string counted again. The whole plan is built from repeated counts of candidate renders, so a counter that does not return the same number for the same input makes the fit decision arbitrary and the reported total untrue. Use a deterministic counter, or memoize the one you have.`);
  }
  if (finalTokens > plan.limit) {
    failInternal(`The finished prompt counts ${finalTokens} tokens against a limit of ${plan.limit}.`);
  }

  const dropped: DroppedSegment[] = plan.dropped.map((segment) => ({
    id: segment.id,
    trust: segment.trust,
    origin: segment.origin,
    reason: 'budget',
  }));

  return new Built(text, finalTokens, Object.freeze(placements), Object.freeze(dropped));
}
