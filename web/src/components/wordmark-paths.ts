/**
 * The four letters of the wordmark as SVG paths on a 292 by 100 grid.
 * Kept apart from the component so the script that draws the favicon and
 * the social card uses the same shapes.
 *
 * One rule: no two strokes touch, and every cut is the same width (7 units,
 * one lane). The stem of the D and its bowl, the stem of the B and its two
 * bowls, each sit in their own lane. That is the product in four letters.
 */

/** Width of the one cut used everywhere in the mark. */
export const LANE = 7;

export const D = 'M0 0H24V100H0Z M31 0H26A50 50 0 0 1 26 100H31Z';
export const I = 'M92 0H122V100H92Z';
export const B = 'M138 0H162V100H138Z M169 0H176A22.5 22.5 0 0 1 176 45H169Z M169 52H176A24 24 0 0 1 176 100H169Z';
export const S =
  'M246 0H292V22H246A8.5 8.5 0 0 0 246 39H262A30.5 30.5 0 0 1 262 100H218V78H262A8.5 8.5 0 0 0 262 61H246A30.5 30.5 0 0 1 246 0Z';
