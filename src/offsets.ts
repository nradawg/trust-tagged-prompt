/**
 * UTF-16 code unit arithmetic and the placement lookup.
 *
 * Everything here counts in UTF-16 code units rather than code points, because that is what a
 * caller actually has: `indexOf` returns a code unit index, a regular expression match index is
 * a code unit index, and a span highlighted in a log viewer is a pair of them. Converting to
 * code points somewhere in the middle would mean the offset an operator pastes in is not the
 * offset this module answers about.
 */

import type { Placement } from './types.js';

export function isHighSurrogate(unit: number): boolean {
  return unit >= 0xd800 && unit <= 0xdbff;
}

export function isLowSurrogate(unit: number): boolean {
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/**
 * Index of the first unpaired surrogate code unit, or -1 when the string is well formed.
 *
 * An unpaired surrogate is not cosmetic. Anything downstream that normalizes, re-encodes, or
 * replaces it (a JSON round trip through a transport that enforces well formed UTF-8, say)
 * changes the length of the string, and every offset recorded before that point then names the
 * wrong source.
 */
export function findLoneSurrogate(text: string): number {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (isHighSurrogate(unit)) {
      if (!isLowSurrogate(i + 1 < text.length ? text.charCodeAt(i + 1) : -1)) return i;
      i++;
      continue;
    }
    if (isLowSurrogate(unit)) return i;
  }
  return -1;
}

/**
 * The largest cut index at or below `index` that does not split a surrogate pair.
 *
 * Cutting between the halves of a pair leaves a lone high surrogate at the end of the kept text.
 * Concatenating that with a separator or with the next segment does not merely produce mojibake:
 * if the following text starts with a low surrogate, the two halves pair up into a character
 * that was in neither source, so the render now contains a character no segment contributed
 * while every offset still looks perfectly valid.
 */
export function safeCut(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  const splitsPair =
    isHighSurrogate(text.charCodeAt(index - 1)) && isLowSurrogate(text.charCodeAt(index));
  return splitsPair ? index - 1 : index;
}

/**
 * Binary search for the placement covering `offset`, or null when the offset falls in the gap
 * between two placements.
 *
 * Returning null for separator text is deliberate. The nearest segment is not the source of a
 * separator, and answering with it would attribute text this module generated to a document
 * that did not produce it.
 */
export function findPlacement(placements: readonly Placement[], offset: number): Placement | null {
  let lo = 0;
  let hi = placements.length - 1;
  while (lo <= hi) {
    const mid = lo + ((hi - lo) >> 1);
    const candidate = placements[mid];
    if (candidate === undefined) return null;
    if (offset < candidate.start) hi = mid - 1;
    else if (offset >= candidate.end) lo = mid + 1;
    else return candidate;
  }
  return null;
}

/**
 * Index of the first placement whose `end` exceeds `offset`, which is where a half-open range
 * starts overlapping. Returns `placements.length` when the offset is past every placement.
 */
export function firstPlacementFrom(placements: readonly Placement[], offset: number): number {
  let lo = 0;
  let hi = placements.length;
  while (lo < hi) {
    const mid = lo + ((hi - lo) >> 1);
    const candidate = placements[mid];
    if (candidate === undefined) return placements.length;
    if (candidate.end <= offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
