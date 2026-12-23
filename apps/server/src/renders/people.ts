/**
 * Generated pictures and clips must not depict real, identifiable people. Two layers:
 *
 * 1. This rule, in code, before any call: a generation prompt that asks for a person who could
 *    be recognised (a name, a portrait, a face, a celebrity, "our team", "our customer") is
 *    refused and the slot stays unresolved, with a check that says to use a consented photo
 *    from the library instead. It is deliberately simple and errs on the side of refusing.
 * 2. Every prompt that passes is sent with an instruction that any people shown are anonymous
 *    (no recognisable faces), and the provider's own content policy applies on top
 *    (a ContentPolicyError leaves the slot unresolved too).
 *
 * People who appear in a post are real photos with recorded consent (the media library); a
 * model is never asked to make them up.
 */

const CUES: Array<[RegExp, string]> = [
  [
    /\b(portrait|selfie|headshot|close-?up of (a|the|his|her|their) face|face of|faces of|likeness|look-?alike|lookalike|resembl\w*|deepfake)\b/i,
    'it asks for a portrait or a recognisable face',
  ],
  [
    /\b(celebrit(y|ies)|famous|politician|influencer|public figure|real (person|people|customer|customers|client|clients|employee|employees))\b/i,
    'it asks for a real or well-known person',
  ],
  [
    /\b(our|my|the company's|the brand's) (team|staff|employees?|technicians?|plumbers?|owner|founder|ceo|crew|customers?|clients?|neighbou?rs?)\b/i,
    "it asks for the brand's own people, who must come from consented photos",
  ],
  [/\b(photo|picture|image|video|clip|shot) of (mr|mrs|ms|dr)\.? [A-Z]/, 'it names a person'],
  [
    // Two capitalised words after "of", "with", "showing" or "featuring": a person's name.
    /\b(of|with|showing|featuring|starring|like)\s+[A-Z][a-z]+\s+[A-Z][a-z]+\b/,
    'it seems to name a person',
  ],
];

/** Why a prompt is refused under the people rule, or null when it may be generated. */
export function identifiablePeopleReason(prompt: string): string | null {
  for (const [pattern, why] of CUES) {
    if (pattern.test(prompt)) return why;
  }
  return null;
}

/** Appended to every generation prompt. */
export const ANONYMOUS_PEOPLE_RULE =
  'Do not depict any real or identifiable person. If people appear, they are anonymous: seen ' +
  'from behind, at a distance or cropped, with no recognisable face. No text, logos or watermarks.';

export const generationPrompt = (prompt: string) => `${prompt.trim()}\n\n${ANONYMOUS_PEOPLE_RULE}`;
