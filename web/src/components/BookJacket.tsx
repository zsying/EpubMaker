import type { CSSProperties } from 'react';

/**
 * The cover of a book that has none.
 *
 * Books imported without a jacket used to print their whole title where the
 * picture goes: five lines of body text in a grey box. One book like that looks
 * unfinished; a shelf of them is a wall of grey paragraphs, and with the title
 * already spelled out below the cover it told the reader nothing they could not
 * read anyway.
 *
 * A real shelf solves the same problem with cloth bindings — one colour and one
 * weave per book, the title stamped on it. That is what this draws, and both
 * choices come from the title itself, so a book keeps its jacket forever with
 * no state to store and nothing to keep in sync with the shelf.
 */

/** Cloth tones, dark enough that one cream stamp reads on all of them. */
const CLOTH: ReadonlyArray<readonly [string, string]> = [
  ['#6d2b2b', '#421717'], // 酒红
  ['#24513f', '#123027'], // 墨绿
  ['#2b3f6b', '#172442'], // 靛蓝
  ['#7a4a22', '#4b2b0f'], // 赭石
  ['#4a3b55', '#2b2135'], // 灰紫
  ['#1f4a4e', '#103134'], // 暗青
  ['#4d5b2a', '#2f3a17'], // 苔绿
  ['#85381f', '#572211'], // 砖红
  ['#33414f', '#1d2733'], // 藏蓝灰
  ['#5c2b52', '#381934'], // 紫檀
  ['#6b4a2f', '#42291a'], // 铜棕
  ['#37505c', '#1f3239'], // 石板
];

/** Weaves. `0` is bare cloth — a shelf needs a few quiet ones. */
const WEAVES = 6;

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
  /** CSS custom properties for the cloth; spread onto the element's style. */
  vars: CSSProperties;
  /** Which weave to draw: the `jk-p<n>` class. */
  weave: number;
  /** For gates and debugging: which cloth was picked. */
  cloth: number;
}

/**
 * The jacket of `title`. Same title in, same jacket out — two imports of the
 * same book are allowed to look alike, and nothing about the shelf's order
 * changes it.
 */
export function jacketFor(title: string): Jacket {
  // An untitled import still needs a jacket, and must not fall on cloth 0 by
  // accident of an empty string hashing to the seed.
  const h = hash(title.trim() || '未命名');
  // Colour and weave are drawn from different parts of the hash: taking both
  // from `h % n` would tie each colour to one weave and halve the variety.
  const cloth = h % CLOTH.length;
  const weave = Math.floor(h / CLOTH.length) % WEAVES;
  const [a, b] = CLOTH[cloth];
  return {
    vars: { '--jk-a': a, '--jk-b': b } as CSSProperties,
    weave,
    cloth,
  };
}

/**
 * The jacket itself. Decorative on purpose: the card's own title line is the
 * accessible name, and a screen reader has no use for it twice.
 */
export default function BookJacket({ title }: { title: string }) {
  const { vars, weave } = jacketFor(title);
  return (
    <div className={`jacket jk-p${weave}`} style={vars} aria-hidden="true">
      <span className="jacket-title">{title}</span>
    </div>
  );
}
