/** Types, the trust ranking, and the single error class. */

/** Where a segment came from, in descending order of the authority it carries. */
export type TrustLevel = 'system' | 'developer' | 'user' | 'tool' | 'retrieved' | 'untrusted';

/**
 * Lower rank is more trusted, and eviction always starts at the highest rank, so budget
 * pressure removes scraped web text before it removes the operator's own instructions.
 *
 * Rank is declared, never inferred from position in the render. A retrieved document placed
 * first is still the first thing to go, because "earlier in the prompt" is a layout decision
 * while "trusted" is a claim about the source.
 */
export const TRUST_RANK: Readonly<Record<TrustLevel, number>> = Object.freeze({
  system: 0,
  developer: 1,
  user: 2,
  tool: 3,
  retrieved: 4,
  untrusted: 5,
});

export const TRUST_LEVELS: readonly TrustLevel[] = Object.freeze(
  Object.keys(TRUST_RANK) as TrustLevel[],
);

/** One labeled piece of context, before any budget decision is made. */
export interface Segment {
  /** Unique across the build. Reported by `locate`, so it has to identify exactly one source. */
  id: string;
  trust: TrustLevel;
  /** Free-form provenance: a URL, a file path, a tool name, a ticket id. */
  origin: string;
  /** Non-empty, and free of unpaired surrogates. */
  text: string;
  /** Never dropped and never shortened. Mutually exclusive with `truncable`. */
  pinned?: boolean;
  /** May be shortened from the tail instead of dropped whole. */
  truncable?: boolean;
}

/**
 * Where one segment ended up in the rendered prompt.
 *
 * `[start, end)` are UTF-16 code unit offsets into the rendered string, the unit `indexOf` and
 * every other JavaScript scanner reports. `[sourceStart, sourceEnd)` index the original
 * `Segment.text`. The invariant that makes attribution trustworthy is
 * `rendered.slice(start, end) === segment.text.slice(sourceStart, sourceEnd)`, and it is checked
 * on every build rather than assumed.
 */
export interface Placement {
  id: string;
  trust: TrustLevel;
  origin: string;
  start: number;
  end: number;
  sourceStart: number;
  sourceEnd: number;
  /** True when the segment was shortened to fit the budget. */
  truncated: boolean;
}

/** What `locate` reports for one offset. */
export interface Location {
  id: string;
  trust: TrustLevel;
  origin: string;
  /** The matching offset in the original `Segment.text`, in UTF-16 code units. */
  sourceOffset: number;
  truncated: boolean;
  placement: Placement;
}

/** What `locateRange` reports for a span. */
export interface RangeAttribution {
  /** Every placement the range touches, in render order. */
  placements: Placement[];
  /**
   * The least trusted level the range touches, or null when the range covers only separator
   * text. This is the minimum rather than the maximum: one untrusted code unit is enough to
   * taint the span, so the floor is what an operator has to act on.
   */
  trustFloor: TrustLevel | null;
  /** True when the range includes rendered text belonging to no segment. */
  includesSeparator: boolean;
}

/** A segment that did not make it into the render. */
export interface DroppedSegment {
  id: string;
  trust: TrustLevel;
  origin: string;
  reason: 'budget';
}

/** Counts tokens for a complete string. Injected, so the number is the provider's number. */
export type TokenCounter = (text: string) => number;

/** How low-trust segments are marked off in the render. See `fenceInstruction`. */
export interface FenceOptions {
  /**
   * 8 to 64 characters of letters, digits, underscore, and hyphen, new for every conversation.
   * A fenced segment whose text contains it is refused. Use `newNonce()`.
   */
  nonce: string;
  /** The most trusted level that is still fenced. Defaults to `tool`. */
  atOrBelow?: TrustLevel;
}

export interface BuildOptions {
  /** Total tokens the request may occupy, including `reserveForOutput`. */
  budget: number;
  /** Required. The error thrown when it is missing explains why there is no default. */
  counter: TokenCounter;
  /** Rendered between adjacent segments. Defaults to a blank line. */
  separator?: string;
  /** Tokens held back from `budget` for the reply. Defaults to 0. */
  reserveForOutput?: number;
  /**
   * Render low-trust segments between nonce-carrying markers. The markers are counted against
   * the budget, dropped with their segment, kept when it is truncated, and belong to no
   * placement. Leave it out and the render is exactly what it was without this option.
   */
  fence?: FenceOptions;
}

export interface BuiltPrompt {
  /** The finished prompt. Never modified after construction. */
  readonly text: string;
  /** The counter's number for exactly the string in `text`. */
  readonly tokens: number;
  /** Sorted by `start`, non-overlapping, all of them non-empty. */
  readonly placements: readonly Placement[];
  readonly dropped: readonly DroppedSegment[];
  /** Attribution for one UTF-16 offset. Returns null for separator and fence marker text. */
  locate(offset: number): Location | null;
  /** Attribution for a half-open UTF-16 range. */
  locateRange(start: number, end: number): RangeAttribution;
}

export type ErrorCode =
  | 'badConfig'
  | 'badSegment'
  | 'budgetTooSmall'
  | 'counterFault'
  | 'outOfRange'
  | 'internal';

export class PromptError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode,
  ) {
    super(message);
    this.name = 'PromptError';
  }
}

/** Throws a `PromptError`. Declared as `never` so control flow narrows after the call site. */
export function fail(code: ErrorCode, message: string): never {
  throw new PromptError(message, code);
}
