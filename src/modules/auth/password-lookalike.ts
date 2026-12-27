/**
 * How a password LOOKS, for one purpose only: refusing to keep a temporary password under another
 * spelling. It is never hashed, stored or used to sign in.
 *
 * NFKC (what hashing applies) folds full-width and other compatibility forms. On top of that,
 * invisible characters and leading or trailing spaces are dropped and the Cyrillic and Greek letters and the dashes that are
 * drawn like Latin ones are folded. This is a deliberately short list, not Unicode's full
 * confusables table.
 */
const DRAWN_ALIKE: Record<string, string> = {};
for (const [from, to] of [
  // Cyrillic small, then capital
  [
    '\u0430\u0435\u043e\u0440\u0441\u0443\u0445\u0455\u0456\u0458\u04bb\u0501\u051b\u051d',
    'aeopcyxsijhdqw',
  ],
  [
    '\u0410\u0412\u0415\u041a\u041c\u041d\u041e\u0420\u0421\u0422\u0425\u0405\u0406\u0408',
    'ABEKMHOPCTXSIJ',
  ],
  // Greek capitals, then small omicron
  [
    '\u0391\u0392\u0395\u0396\u0397\u0399\u039a\u039c\u039d\u039f\u03a1\u03a4\u03a5\u03a7\u03bf',
    'ABEZHIKMNOPTYXo',
  ],
  // hyphens, dashes and the minus sign
  ['\u2010\u2011\u2012\u2013\u2014\u2015\u2212', '-------'],
] as const) {
  Array.from(from).forEach((c, i) => {
    DRAWN_ALIKE[c] = to.charAt(i);
  });
}

/**
 * Draws nothing: default-ignorable characters, the annotation marks Unicode leaves out of that set,
 * and control characters. Tabs and line breaks are controls too, but they are white space and are
 * treated as such below.
 */
const INVISIBLE = /(?!\p{White_Space})[\p{Default_Ignorable_Code_Point}\p{Cc}\ufff9-\ufffb]/gu;

export function lookalikeForm(password: string): string {
  const visible = password
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    // the empty braille cell shows as a space, though Unicode does not count it as one
    .replace(/\u2800/gu, ' ')
    // not trim(): it leaves U+0085, which Unicode also counts as white space
    .replace(/^\p{White_Space}+|\p{White_Space}+$/gu, '');
  return Array.from(visible)
    .map((c) => DRAWN_ALIKE[c] ?? c)
    .join('');
}
