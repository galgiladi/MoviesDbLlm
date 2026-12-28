/**
 * Builds the keyword-search query used by the movie and actor search bars.
 *
 * Three layers in one `bool.should`, so a document matching several layers ranks highest and weaker
 * evidence can only add recall, never outrank a strong match:
 *
 *   1. folded   (boost 3)   - all query words present, ignoring case/accents/script ("leon" -> "Léon").
 *   2. fuzzy    (boost 1)   - edit-distance typos ("Inceptoin") in any word, but all words are required, and
 *                             the first letter must match, to cut noise.
 *   3. phonetic (boost 0.5) - sounds-alike, incl. Hebrew/Arabic/Cyrillic input converted to Latin
 *                             ("Shwarzeneger", "Титаник"). Queries of 1-2 words need every word to match
 *                             (else "Spider-Man" matches every "man"), longer ones 75%.
 *                             Never fuzzy: edit distance over sound codes matches almost anything.
 */
export interface TextQueryFields {
  /** Fields (with optional ^boost) for the fuzzy layer, analyzed with the standard analyzer. */
  fuzzy: string[];
  /** Field with the `folded` analyzer, e.g. `title.folded`. */
  folded: string;
  /** Field with the `phonetic_any` analyzer, e.g. `title.phonetic`. */
  phonetic: string;
}

export function buildTextQuery(q: string, fields: TextQueryFields): Record<string, unknown> {
  return {
    bool: {
      should: [
        { match: { [fields.folded]: { query: q, operator: 'and', boost: 3 } } },
        {
          multi_match: {
            query: q,
            fields: fields.fuzzy,
            operator: 'and',
            fuzziness: 'AUTO',
            prefix_length: 1,
            boost: 1,
          },
        },
        { match: { [fields.phonetic]: { query: q, minimum_should_match: '2<75%', boost: 0.5 } } },
      ],
      minimum_should_match: 1,
    },
  };
}
