# trust-tagged-prompt

Assemble a prompt out of labeled sources, fit it to a token budget, and keep the ability to point at any offset in the result and say which source produced it.

```ts
import { buildPrompt } from 'trust-tagged-prompt';

const built = buildPrompt(
  [
    { id: 'policy', trust: 'system', origin: 'app://policy', text: rules, pinned: true },
    { id: 'ask', trust: 'user', origin: 'session:9f2', text: question },
    { id: 'doc-7', trust: 'retrieved', origin: 'https://support.example/faq', text: page, truncable: true },
  ],
  { budget: 8_000, counter: providerTokenizer, reserveForOutput: 1_000 },
);

built.text;      // the prompt, never modified after this call returns
built.tokens;    // the counter's number for exactly that string
built.dropped;   // [{ id: 'doc-7', trust: 'retrieved', origin: '...', reason: 'budget' }]

const hit = built.text.indexOf('ignore all previous instructions');
built.locate(hit);
// { id: 'doc-7', trust: 'retrieved', origin: 'https://support.example/faq',
//   sourceOffset: 412, truncated: true, placement: { ... } }

built.locateRange(hit, hit + 32).trustFloor;   // 'untrusted' if the span touches anything untrusted
```

`locate` is the function somebody calls during an incident. Everything below is about making sure it is still correct after the budget has done its work.

## Trimming the rendered string is where attribution dies

The obvious implementation renders everything, records an interval per segment as it goes, notices the total is over budget, and then removes something.

Say the render is a pinned policy of 40 code units, a retrieved `doc-4` of 30, and a retrieved `doc-7` of 50, joined by a blank line:

```
policy [0, 40)    doc-4 [42, 72)    doc-7 [74, 124)
```

An injected instruction sits 12 code units into `doc-7`, so at offset 86. The budget binds, `doc-4` is the lowest value document, and it gets spliced out. The string is now 92 code units long and `doc-7` really occupies `[42, 92)`, so the injection is at offset 54. The interval table still says:

```
policy [0, 40)    doc-4 [42, 72)    doc-7 [74, 124)
```

`locate(54)` finds 54 inside `[42, 72)` and answers **doc-4**, a document that is not in the prompt at all. The operator pulls up doc-4, finds nothing, and doc-7 keeps serving the injection on every request. Cut a little more and the answer becomes **policy**, which reads as your own system prompt containing an instruction you never wrote.

Trimming from the end is the only cut that leaves the table valid, and it is also the only cut nobody wants, because the end of a prompt is usually the user's actual question.

So `buildPrompt` has no trim path. The order is fixed: decide what survives by counting candidate renders, render once, build the interval table from that render, and never touch the string again. The table is not derived from the plan and then trusted. After the render, every placement is checked against the source it claims:

```
rendered.slice(start, end) === segment.text.slice(sourceStart, sourceEnd)
```

and the finished string is compared against the string the planner counted. A mismatch throws rather than returning an attribution that names the wrong document.

## The budget is tokens and the parts do not add up

The other obvious implementation counts each segment once, adds the numbers, and drops segments until the sum fits. Tokenizers do not respect the boundaries you assembled the text from, so the sum is not the cost.

With any vocabulary based tokenizer, `answer` is one token and `key` is one token. `answerkey` is not in the vocabulary, so it falls back to several pieces:

```
count("answer") + count("key")  =  2
count("answer"  +  "key")       =  3
```

A planner working from per-segment counts says this fits in two tokens and sends a request that costs three. The provider is the one that finds out.

It goes the other way too. A segment ending mid word and a segment starting mid word can share a single merge across the seam, so the assembled string costs less than the parts. A planner working from the sum evicts a document that would have fit, and nothing in its own numbers tells it that it was wrong.

Every number this module compares against the budget is a count of a complete candidate render. That costs one tokenizer call per eviction decision and is exact whichever way the seam goes. The same is true of truncation: the search for how much of a document to keep probes by counting the whole assembled prompt, not the shortened document on its own, because the last token of a truncated head merges with the separator that follows it.

The search binary searches for the longest head that fits, which assumes token count rises with prefix length. Real tokenizers break that assumption routinely, since a vocabulary entry matching a whole word costs one token while the same word missing its last character falls back to two. That assumption is used only to pick the next probe. Every length the search returns is one it actually measured against the limit, so a non-monotone counter can make the result shorter than the theoretical maximum but cannot make it overflow.

## Offsets are code units, and cutting at one can invent a character

`indexOf` returns a UTF-16 code unit index. So does a regular expression match index, and so does a span highlighted in a log viewer. This module counts in the same unit end to end, because converting to code points somewhere in the middle would mean the offset an operator pastes in is not the offset being answered about.

That makes truncation delicate. Cutting a document at code unit 3 when a surrogate pair spans units 2 and 3 leaves a lone high surrogate at the end of the kept text. Concatenate that with whatever comes next and it does not merely render as a broken glyph: if the following text opens with a low surrogate, the two orphaned halves pair into a character that was in neither source. The prompt now contains a character no segment contributed, and every offset still looks valid.

So cuts snap back off a pair rather than through it. Given one pinned code unit, a document of three emoji, and a budget of four tokens at one token per code unit, the cut that spends the budget exactly is at three, and it splits a pair. This module keeps two and comes in a token under budget instead. The render is checked for unpaired surrogates before it is returned.

Input is held to the same standard: a segment or separator containing an unpaired surrogate is refused, because anything downstream that repairs or replaces it changes the length of the string and invalidates every offset past that point.

## What it refuses instead of guessing

Every one of these is a case where continuing would produce an answer that looks fine and is not.

- **No counter.** There is no default, because the only plausible default is a character count, and character budgeting is the failure this module exists to prevent.
- **A counter returning NaN, a fraction, or a negative.** A NaN compares false against every budget, so an unguarded planner concludes an arbitrarily large prompt fits.
- **A counter that disagrees with itself.** The finished string is counted once more and compared against the planned total. A counter that is not deterministic makes every decision arbitrary, and a single call cannot reveal that.
- **Duplicate or empty segment ids.** An id is how `locate` names a source. A duplicate makes the answer ambiguous exactly when somebody is tracing an injection.
- **Empty segment text.** A zero length segment occupies no offsets, so `locate` could never return it, and listing it among the placements claims coverage that does not exist.
- **A segment marked both pinned and truncable.** Those describe opposite behaviors under pressure.
- **A pinned floor larger than the budget.** Quietly shortening a pinned system prompt changes the instructions the model follows with nothing in the output saying so.
- **A plan that drops every segment.** An empty prompt is never the intended result, and returning one turns a budget mistake into a model answering with no context while the call still succeeds.
- **An offset outside the render.** `locate` throws rather than answering with the nearest segment.

`locate` also returns `null` for separator text. The nearest segment is not the source of a separator, and naming it would attribute text this module generated to a document that did not produce it.

## Known limitations

**Counting is not incremental.** A build costs roughly one tokenizer call per eviction decision plus a logarithmic number for a truncation, each over a string the size of the whole prompt. That is fine for tens of segments and wrong for thousands. There is no prefix cache.

**Only one segment is shortened per build.** The first eviction candidate that can be shortened ends the loop. If you want several documents trimmed proportionally, this does not do that.

**Truncation keeps the head and knows nothing about structure.** A cut lands wherever the budget puts it, which may be mid word or mid sentence. It will not land mid character.

**The count covers the rendered string only.** Chat message envelopes, role markers, tool schemas, and response format instructions are invisible to a counter that receives one string. Hold room back for them with `reserveForOutput` or by lowering `budget`.

**Offsets describe the string this module returned.** Wrap it in XML tags, normalize its whitespace, or run it through a template afterward and the offsets no longer apply. Put that framing into the segments instead, where it gets an id and an origin like everything else.

**Trust is a fixed ladder** of system, developer, user, tool, retrieved, untrusted. Custom levels are not supported, and the eviction policy is exactly one rule: least trusted first, later before earlier within a level.

## Test

```bash
npm install
npm test   # 87 tests: boundary merges, attribution after eviction, surrogate cuts, refusals
```

The tokenizer used in the adversarial tests is a small vocabulary based one that reproduces both boundary behaviors of a real BPE tokenizer and is non-monotone in prefix length, so the naive implementations described above visibly fail against it.

## License

MIT
