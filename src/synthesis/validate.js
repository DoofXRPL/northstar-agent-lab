import { CERTAINTY_ORDER, certaintyExceeds, minCertainty } from '../domain/types.js';

/**
 * Synthesis grounding validator.
 *
 * This is the second half of the structural binding between synthesis and the
 * specialist turns it is built from. The first half is the composer, which can
 * only emit verbatim spans of cited claims. This half is an independent check
 * that runs over the composed lines before the synthesis turn is appended, so a
 * composer bug (or, in selector mode, free text proposed by a model) cannot put
 * an ungrounded sentence into the thread.
 *
 * It enforces four things:
 *   1. every non-structural line cites at least one existing claim or turn;
 *   2. every line presented as a quote really is a substring of the source it
 *      cites;
 *   3. every content token in a non-quoted line traces to a cited claim, the
 *      task text, or a fixed structural vocabulary;
 *   4. no line asserts more certainty than the minimum certainty of the claims
 *      it cites (conjunctive support: a composed statement is only as strong as
 *      the weakest source it rests on).
 */

const STOPWORDS = new Set(
  ('a an and are as at be been but by can could did do does for from had has have he her his if in into is it its ' +
    'may might must no nor not of on or our out over own she should so than that the their them then there these ' +
    'they this those to too us was we were what when where which while who why will with would you your it\'s')
    .split(/\s+/),
);

/** Vocabulary the composer is allowed to use for structure and attribution. */
const STRUCTURAL_VOCABULARY = new Set(
  ('synthesis composed cited citing citation citations source sources specialist specialists coordinator role roles ' +
    'turn turns claim claims contribution contributions certainty ceiling minimum across quoted quote quotes verbatim ' +
    'below above beyond see section sections heading line lines span spans reproduced reproduces ' +
    'declined decline declines scope in-scope out-of-scope evidence finding findings added new none reported report ' +
    'reports stated states record recorded thread task asked ask answer answers model provider binding metadata ' +
    'produced production run offline stub unchanged intact independently independent each per only ' +
    'validator validation check checked integrity status working waiting id ids present not this these')
    .split(/\s+/),
);

const HIGH_MARKERS = [
  'certain', 'certainly', 'definite', 'definitely', 'definitive', 'definitively', 'proven', 'proves', 'proof',
  'conclusive', 'conclusively', 'guarantee', 'guaranteed', 'guarantees', 'always', 'never', 'undoubtedly',
  'unquestionably', 'clearly', 'obviously', 'confirmed', 'confirms', 'ensures', 'invariably', 'without doubt',
  'no doubt', 'established fact',
];

const MODERATE_MARKERS = [
  'likely', 'probable', 'probably', 'strongly suggests', 'strongly indicates', 'indicates', 'demonstrates',
  'shows that', 'evidently', 'substantial evidence', 'well documented', 'well-documented',
];

const HEDGE_MARKERS = [
  'may', 'might', 'could', 'appears', 'appear', 'suggests', 'suggest', 'possible', 'possibly', 'unclear',
  'uncertain', 'preliminary', 'limited', 'not verified', 'unverified', 'reportedly', 'stub', 'low certainty',
  'per the cited', 'as cited',
];

/** @param {string} text */
export function tokenize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9.\-']+/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^[.\-']+|[.\-']+$/g, ''))
    .filter(Boolean);
}

/** Content tokens are the ones a reader would treat as substance. */
export function contentTokens(text) {
  return tokenize(text).filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

/** @param {string} text */
function containsMarker(text, markers) {
  const haystack = ` ${String(text ?? '').toLowerCase()} `;
  return markers.filter((m) =>
    m.includes(' ')
      ? haystack.includes(` ${m} `)
      : new RegExp(`(?<![\\w-])${m}(?![\\w-])`).test(haystack),
  );
}

/**
 * Highest certainty level a line's wording implies.
 * @param {string} text
 * @returns {{level: import('../domain/types.js').Certainty, markers: string[]}}
 */
export function impliedCertainty(text) {
  const high = containsMarker(text, HIGH_MARKERS);
  if (high.length) return { level: 'high', markers: high };
  const moderate = containsMarker(text, MODERATE_MARKERS);
  if (moderate.length) return { level: 'moderate', markers: moderate };
  return { level: 'low', markers: [] };
}

/** @param {string} text */
export function hedges(text) {
  return containsMarker(text, HEDGE_MARKERS);
}

/**
 * Vocabulary membership, tolerant of a trailing plural only. Deliberately not a
 * stemmer: the check should stay easy to reason about, and a token that is not
 * obviously a plural of an allowed word is treated as new content.
 */
function isAllowed(token, allowed) {
  if (allowed.has(token)) return true;
  if (token.endsWith('s') && allowed.has(token.slice(0, -1))) return true;
  return allowed.has(`${token}s`);
}

/** Whitespace-insensitive containment, used to verify quoted spans. */
function normalizeForQuote(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * @typedef {Object} SynthesisLine
 * @property {string} text
 * @property {'quote'|'framing'|'heading'|'structural'} kind
 * @property {string[]} [claimIds]
 * @property {string[]} [turnIds]
 * @property {string} [quotedSpan]  Required on quote lines: the exact source span reproduced.
 * @property {import('../domain/types.js').Certainty} [assertedCertainty]
 *
 * @typedef {Object} Violation
 * @property {number} lineIndex
 * @property {string} code
 * @property {string} detail
 * @property {string} line
 */

/**
 * @param {Object} input
 * @param {SynthesisLine[]} input.lines
 * @param {import('../domain/types.js').Claim[]} input.sourceClaims
 * @param {{id: string, text: string}[]} [input.sourceTurns]
 * @param {string} [input.taskText]
 * @param {string[]} [input.extraVocabulary]
 * @returns {{ok: boolean, ceiling: import('../domain/types.js').Certainty|'none', violations: Violation[], checkedLines: number}}
 */
export function validateSynthesis({ lines, sourceClaims, sourceTurns = [], taskText = '', extraVocabulary = [] }) {
  /** @type {Map<string, import('../domain/types.js').Claim>} */
  const byId = new Map(sourceClaims.map((c) => [c.id, c]));
  /** @type {Map<string, string>} */
  const turnTextById = new Map(sourceTurns.map((t) => [t.id, t.text]));
  const knownTurnIds = new Set([...turnTextById.keys(), ...sourceClaims.map((c) => c.turnId)]);

  const baseVocabulary = new Set([
    ...STRUCTURAL_VOCABULARY,
    ...contentTokens(taskText),
    ...extraVocabulary.flatMap((v) => contentTokens(v)),
    ...[...byId.keys()].map((id) => id.toLowerCase()),
    ...[...knownTurnIds].map((id) => String(id).toLowerCase()),
    ...CERTAINTY_ORDER,
  ]);

  /** @type {Violation[]} */
  const violations = [];

  const overallCeiling = sourceClaims.length
    ? sourceClaims.map((c) => c.certainty).reduce((a, b) => minCertainty(a, b))
    : 'none';

  lines.forEach((line, lineIndex) => {
    const claimIds = line.claimIds ?? [];
    const push = (code, detail) => violations.push({ lineIndex, code, detail, line: line.text });

    const unknown = claimIds.filter((id) => !byId.has(id));
    if (unknown.length) push('unknown_citation', `Cited claim id(s) not present in the thread: ${unknown.join(', ')}.`);

    const unknownTurns = (line.turnIds ?? []).filter((id) => !knownTurnIds.has(id));
    if (unknownTurns.length) {
      push('unknown_citation', `Cited turn id(s) not present in the thread: ${unknownTurns.join(', ')}.`);
    }

    const cited = claimIds.map((id) => byId.get(id)).filter(Boolean);
    const citedTurnIds = line.turnIds ?? [];

    if (line.kind !== 'structural' && cited.length === 0 && citedTurnIds.length === 0) {
      push('uncited_line', 'A non-structural synthesis line must cite at least one specialist claim or turn.');
    }

    const lineCeiling = cited.length
      ? cited.map((c) => c.certainty).reduce((a, b) => minCertainty(a, b))
      : overallCeiling;

    // A quote line asserts nothing of its own: it reproduces the specialist's
    // words. That is only true if it really is a reproduction, so check it.
    if (line.kind === 'quote') {
      const span = normalizeForQuote(line.quotedSpan);
      if (!span) {
        push('unverified_quote', 'Quote line did not declare the source span it reproduces.');
      } else {
        const haystacks = [
          ...cited.map((c) => normalizeForQuote(c.text)),
          ...citedTurnIds.map((id) => normalizeForQuote(turnTextById.get(id))),
        ].filter(Boolean);
        const verbatim = haystacks.some((h) => h.includes(span));
        if (!verbatim) {
          push('unverified_quote', 'Quoted span does not appear verbatim in any cited claim or turn.');
        }
        if (!normalizeForQuote(line.text).includes(span)) {
          push('unverified_quote', 'Rendered line does not contain the span it claims to quote.');
        }
      }
    }

    if (line.kind !== 'quote') {
      const allowed = new Set([...baseVocabulary, ...cited.flatMap((c) => contentTokens(c.text))]);
      const unsupported = contentTokens(line.text).filter((t) => !isAllowed(t, allowed));
      if (unsupported.length) {
        push(
          'unsupported_token',
          `Line introduces content not present in the cited claims or the task: ${[...new Set(unsupported)].join(', ')}.`,
        );
      }

      const implied = impliedCertainty(line.text);
      if (lineCeiling !== 'none' && certaintyExceeds(implied.level, lineCeiling)) {
        push(
          'certainty_escalation',
          `Line asserts "${implied.markers.join(', ')}" (${implied.level}) above the cited ceiling (${lineCeiling}).`,
        );
      }
      if (lineCeiling === 'none' && implied.level !== 'low') {
        push('certainty_escalation', `Line asserts ${implied.level} certainty with no cited claims at all.`);
      }

      if (line.kind === 'framing' && lineCeiling === 'low') {
        const citedTokens = new Set(cited.flatMap((c) => contentTokens(c.text)));
        const restated = contentTokens(line.text).filter((t) => citedTokens.has(t));
        if (restated.length >= 3 && hedges(line.text).length === 0) {
          push(
            'missing_hedge',
            'Line restates low-certainty source content without any hedge, which reads as firmer than the source.',
          );
        }
      }
    }

    if (line.assertedCertainty && lineCeiling !== 'none' && certaintyExceeds(line.assertedCertainty, lineCeiling)) {
      push(
        'certainty_escalation',
        `Line annotates certainty "${line.assertedCertainty}" above the cited ceiling (${lineCeiling}).`,
      );
    }
  });

  return { ok: violations.length === 0, ceiling: overallCeiling, violations, checkedLines: lines.length };
}
