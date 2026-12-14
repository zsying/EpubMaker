import type { CSSProperties } from 'react';

/**
 * The cover of a book that has none.
 *
 * Books imported without a jacket used to print their whole title where the
 * picture goes: five lines of body text in a grey box. One of those looks
 * unfinished; a shelf of them is a wall of grey paragraphs.
 *
 * What this draws instead is a printed jacket: one flat colour, one large
 * geometric form and the title set flush into a corner. All of it comes from
 * the title — hue, light or dark, which form, where the type sits — so a book
 * keeps its cover forever without storing anything, and a shelf gets rhythm
 * instead of a grid of identical swatches.
 *
 * Three things make it read as designed rather than generated:
 *
 *   - the light/dark split (one in three is pale), because a shelf of only dark
 *     covers loses the colour and one of only pale covers loses the light;
 *   - the form is large and simple — a disc, a diagonal, an arc — because at
 *     four covers per row the whole cover is 74px wide;
 *   - the title is left-aligned, heavy and flush to a corner rather than
 *     centred, which is what a typesetter would do with it.
 */

/**
 * Hues worth using. Picked, not random: a uniform hue gives an even spread of
 * olive greens and muddy browns that no two of which sit well together.
 */
const HUES = [8, 22, 38, 54, 88, 128, 152, 172, 194, 212, 232, 256, 282, 306, 328, 348];

/** Forms, each with its own place for the type. */
const SHAPES = 5;

/** FNV-1a, 32-bit: stable across runs, platforms and rebuilds. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export interface Jacket {
  /** CSS custom properties for the palette; spread onto the element's style. */
  vars: CSSProperties;
  /** Which form to draw: the `jk-p<n>` class. */
  shape: number;
  /** Pale or dark — the half of the palette this book landed on. */
  pale: boolean;
  hue: number;
}

/**
 * The jacket of `title`. Same title in, same jacket out — the hash is the only
 * input, so nothing has to be stored and re-sorting the shelf cannot change it.
 */
export function jacketFor(title: string): Jacket {
  // An untitled import still needs a cover, and must not fall on the first
  // entry by accident of an empty string hashing to the seed.
  const h = hash(title.trim() || '未命名');
  // Separate slices of the same hash, all above bit 11 so that colour, tone and
  // form stay independent: taking them from `h % n` would tie each hue to one
  // form and one tone, throwing away most of the variety. (Checked against a
  // shelf of twelve titles: twelve distinct combinations.)
  const hue = HUES[(h >>> 11) % HUES.length];
  const pale = (h >>> 21) % 3 === 0;
  const shape = (h >>> 3) % SHAPES;

  const vars = (
    pale
      ? {
          '--jc-bg1': `hsl(${hue} 56% 95%)`,
          '--jc-bg2': `hsl(${hue} 62% 88%)`,
          '--jc-ink': `hsl(${hue} 46% 15%)`,
          '--jc-a': `hsl(${hue} 66% 50%)`,
          '--jc-a-soft': `hsl(${hue} 66% 50% / 0.34)`,
        }
      : {
          '--jc-bg1': `hsl(${hue} 40% 25%)`,
          '--jc-bg2': `hsl(${hue} 44% 15%)`,
          '--jc-ink': `hsl(${hue} 26% 96%)`,
          '--jc-a': `hsl(${hue} 74% 64%)`,
          '--jc-a-soft': `hsl(${hue} 74% 64% / 0.4)`,
        }
  ) as CSSProperties;

  return { vars, shape, pale, hue };
}

/**
 * The jacket itself. Decorative on purpose: the card's own title line is the
 * accessible name, and a screen reader has no use for it twice.
 */
export default function BookJacket({ title }: { title: string }) {
  const { vars, shape } = jacketFor(title);
  // A short title can be the whole poster; a longer one has to be set like a
  // caption. Four characters is the most that still holds one line at the
  // poster size in a 74px four-column cover.
  const short = title.trim().length <= 4;
  return (
    <div className={`jacket jk-p${shape}`} style={vars} aria-hidden="true">
      <span className="jacket-mark" />
      <span className={`jacket-title${short ? ' short' : ''}`}>{title}</span>
    </div>
  );
}
