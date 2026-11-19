# Scrapling's adaptive element tracking, and what Riff takes from it

Researched 2026-11-18 from the source on `main` (D4Vinci/Scrapling), the docs, and the issue tracker. Sources are listed at the end.

## How Scrapling does it

### Fingerprint
`_StorageTools.element_to_dict`, in `scrapling/core/utils/_utils.py`, builds the stored fingerprint:

| Field | Content |
|---|---|
| `tag` | tag name |
| `attributes` | all attributes with non-blank values (values stripped) |
| `text` | the element's *own* leading text node, stripped (not descendants) |
| `path` | tuple of tag names from the root |
| `parent_name`, `parent_attribs`, `parent_text` | the immediate parent (attributes not cleaned) |
| `siblings` | tuple of sibling tag names |
| `children` | tuple of child tag names (stored, but **not used** in scoring) |

### Storage
- SQLite, keyed by `(registrable domain, identifier)`. The identifier defaults to the selector string.
- `save()` is `INSERT OR REPLACE`. With `auto_save=True`, every successful selection overwrites the fingerprint with the **first** matched element, so the stored element drifts with the site.

### Scoring
`Selector.__calculate_similarity_score`, in `scrapling/parser.py`, is an **unweighted mean** of these checks, returned as a percentage:
- tag equality (1 or 0)
- `difflib.SequenceMatcher` ratios for: own text (only if the original had text), the attribute dict (0.5 × keys + 0.5 × values, order-sensitive), each of `class`, `id`, `href`, and `src` (only if present), the path tuple, the parent (name, attributes, text), and the siblings tuple

The number of checks varies with which fields exist, so an element with few fields is judged on few checks.

### Relocation
`relocate(element, percentage=40)`:
- It runs **only when the selector matches nothing**.
- It scores **every** element on the page (`.//*`) and buckets them by rounded score.
- It returns **all** elements tied at the top score, provided that score is at least `percentage`.
- Below the threshold it logs a warning. Success is logged only at DEBUG.

### `find_similar(similarity_threshold=0.2, ignore_attributes=("href", "src"))`
This finds siblings-in-kind, such as the other cards in a list:
- Candidates have the same depth, tag, parent tag, and grandparent tag.
- Per-attribute `SequenceMatcher` similarity must be at least the threshold (0–1).
- Text is compared only if asked.

### Selector generation (`core/mixins.py`)
- It walks up from the element and stops at the first ancestor (or the element itself) that has an `id`.
- Classes are deliberately unused, because sites share exact classes between elements.
- It adds `:nth-of-type(n)` when same-tag siblings exist.
- It doesn't check uniqueness. The result is a structural path, not a stable selector.

### Known problems (issue tracker)
- **#574 (open):** when the saved titles are removed, relocation returns 12 `<span class="price">` elements at 69% against a 40% threshold. Tag, path, parent, and sibling matches carry the score because the text check only counts when the original had text. Proposed fix (PR #588, open): an opt-in `min_text_similarity` floor that skips candidates whose own-text similarity is below 0.2 before scoring.
- **#260:** a tag change (`h2`→`h3`, `article`→`div`) drops the score to about 59%, so it is only found at thresholds of 59% or lower. The maintainer: "I don't use weights in the match algorithm."
- **#259 (wontfix):** only the first element of a saved selection is remembered, so lists aren't tracked. The suggested workaround is `find_similar`.

## How Riff compares (src/heal/)

| Concern | Scrapling | Riff |
|---|---|---|
| When healing runs | only when the selector matches nothing | **also scores selector matches**. A selector that silently matches the wrong element is the dangerous case. |
| Weights | none (unweighted mean) | weighted. Accessible name ×3, role/text/attributes ×2, structure ×1, siblings ×0.5. Attribute keys are sorted, so order doesn't matter. |
| Accessibility | none | role, accessible name, and landmark are in the fingerprint |
| Attributes | all of them | stable attributes only. Generated ids and classes are dropped. |
| Acceptance | top score ≥ 40% | score ≥ 0.80 **and** a lead of ≥ 0.10 over the runner-up **and** ≥ 0.60 against golden |
| Ties | returns every tied element | ties are *uncertain*, so the tweak does not act |
| Drift | overwritten on every save | golden (set at install) + latest (only advances on confident matches that stay within the drift floor of golden) |
| Silent failures | DEBUG log only | every verdict becomes a health event, and health status is shown in the panel |
| Lists | first element only | `multiple` anchors aren't fingerprinted yet (same gap) |
| Cost | scans every element per relocation | bounded pools (see below) |

## Changes made in M2 because of this research
1. **Identity floor** (`identityCompatible`, `IDENTITY_FLOOR = 0.2`). During relocation, a candidate must keep some of the stored element's identity: name, own text, or stable attribute values with similarity ≥ 0.2. Riff's version of PR #588's floor covers all three kinds of identity, and it's always on. Scrapling's #574 scenario is a test case (`test/relocate.test.ts`): Riff returns *missing*, never the price labels.
2. **No relocation on structure alone.** A stored element with no name, no text, and no stable attributes is never relocated (`hasIdentity`). Its selectors still work.
3. **Family pool** (`familySelector`). If the same-tag pool finds nothing confident, relocation tries the same *kind* of element: headings, clickables, text containers, sections, and so on. So a tag change like #260's is survivable without scanning the whole page. The runtime caps each pool at 2,000 elements, and the test tab at 300 marks.
4. The runtime and the test tab run the same two-stage relocation, so tests see the element the tweak will use.

## Ideas for later
- **Lists (`multiple` anchors):** store an exemplar fingerprint and heal with `find_similar`-style matching (same depth, tag, parent and grandparent tags, attribute similarity), instead of fingerprinting each item.
- **Selector suggestions:** a tool that proposes durable selectors for a ref, following Riff's rules (stable attributes, then role and name, then text). That's the opposite of Scrapling's id + `nth-of-type` paths, which break when the layout shifts.

## Sources
- https://github.com/D4Vinci/Scrapling (`scrapling/parser.py`, `scrapling/core/utils/_utils.py`, `scrapling/core/storage.py`, `scrapling/core/mixins.py`)
- https://scrapling.readthedocs.io/en/latest/parsing/adaptive.html
- https://github.com/D4Vinci/Scrapling/issues/574 · https://github.com/D4Vinci/Scrapling/pull/588 · https://github.com/D4Vinci/Scrapling/issues/260 · https://github.com/D4Vinci/Scrapling/issues/259
