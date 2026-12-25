// Text typed with the Korean/English (한/영) key the wrong way round, read the
// other way: "ㅈ디" was meant as "web", "tjfwjd" as "설정" (the standard
// 2-set Korean keyboard). For searches that found nothing; only the typed
// text is converted, never what is searched.

/** Initial consonants, vowels and finals in the order of the Hangul syllables block. */
const CHO = "ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ";
const JUNG = "ㅏㅐㅑㅒㅓㅔㅕㅖㅗㅘㅙㅚㅛㅜㅝㅞㅟㅠㅡㅢㅣ";
const JONG = ["", "ㄱ", "ㄲ", "ㄳ", "ㄴ", "ㄵ", "ㄶ", "ㄷ", "ㄹ", "ㄺ", "ㄻ", "ㄼ", "ㄽ", "ㄾ", "ㄿ", "ㅀ", "ㅁ", "ㅂ", "ㅄ", "ㅅ", "ㅆ", "ㅇ", "ㅈ", "ㅊ", "ㅋ", "ㅌ", "ㅍ", "ㅎ"];

/** The key under each letter; Shift gives the doubled consonants and ㅒ ㅖ. */
const KEY_JAMO: Record<string, string> = {
  q: "ㅂ", w: "ㅈ", e: "ㄷ", r: "ㄱ", t: "ㅅ", y: "ㅛ", u: "ㅕ", i: "ㅑ", o: "ㅐ", p: "ㅔ",
  a: "ㅁ", s: "ㄴ", d: "ㅇ", f: "ㄹ", g: "ㅎ", h: "ㅗ", j: "ㅓ", k: "ㅏ", l: "ㅣ",
  z: "ㅋ", x: "ㅌ", c: "ㅊ", v: "ㅍ", b: "ㅠ", n: "ㅜ", m: "ㅡ",
  Q: "ㅃ", W: "ㅉ", E: "ㄸ", R: "ㄲ", T: "ㅆ", O: "ㅒ", P: "ㅖ",
};
/** Back to keys: lower case (searches ignore case), ㄲ as "r". */
const JAMO_KEY: Record<string, string> = Object.fromEntries(Object.entries(KEY_JAMO).map(([k, j]) => [j, k.toLowerCase()]));

/** Two keys that make one vowel or one final, and back. */
const PAIRS: Record<string, string> = {
  ㅗㅏ: "ㅘ", ㅗㅐ: "ㅙ", ㅗㅣ: "ㅚ", ㅜㅓ: "ㅝ", ㅜㅔ: "ㅞ", ㅜㅣ: "ㅟ", ㅡㅣ: "ㅢ",
  ㄱㅅ: "ㄳ", ㄴㅈ: "ㄵ", ㄴㅎ: "ㄶ", ㄹㄱ: "ㄺ", ㄹㅁ: "ㄻ", ㄹㅂ: "ㄼ", ㄹㅅ: "ㄽ", ㄹㅌ: "ㄾ", ㄹㅍ: "ㄿ", ㄹㅎ: "ㅀ", ㅂㅅ: "ㅄ",
};
const SPLIT: Record<string, string> = Object.fromEntries(Object.entries(PAIRS).map(([two, one]) => [one, two]));

const HANGUL = /[\u3131-\u318e\uac00-\ud7a3]/;

/** Keys typed in Korean mode, composed as the 2-set keyboard composes them:
 * "tjfwjd" → "설정", "dkssud" → "안녕". Other characters are kept. */
function compose(keys: string): string {
  let out = "";
  let cho = "", jung = "", jong = "";
  const flush = () => {
    out += cho && jung ? String.fromCharCode(0xac00 + (CHO.indexOf(cho) * 21 + JUNG.indexOf(jung)) * 28 + JONG.indexOf(jong)) : cho + jung;
    cho = jung = jong = "";
  };
  for (const key of keys) {
    const j = KEY_JAMO[key] ?? KEY_JAMO[key.toLowerCase()];
    if (!j) {
      flush();
      out += key;
    } else if (JUNG.includes(j)) {
      if (jong) {
        // A vowel takes the last consonant into the next syllable: 닭 + ㅣ → 달기.
        const two = SPLIT[jong];
        const next = two ? two[1] : jong;
        jong = two ? two[0] : "";
        flush();
        cho = next;
        jung = j;
      } else if (jung) {
        if (PAIRS[jung + j]) jung = PAIRS[jung + j];
        else {
          flush();
          jung = j;
        }
      } else jung = j;
    } else if (cho && jung && !jong && JONG.includes(j)) jong = j;
    else if (jong && PAIRS[jong + j]) jong = PAIRS[jong + j];
    else {
      flush();
      cho = j;
    }
  }
  flush();
  return out;
}

/** Korean text back to the keys that typed it: "ㅈ디" → "web". */
function keysOf(text: string): string {
  const keys = (jamo: string) => [...(SPLIT[jamo] ?? jamo)].map((p) => JAMO_KEY[p] ?? p).join("");
  let out = "";
  for (const ch of text) {
    const n = ch.charCodeAt(0) - 0xac00;
    if (n >= 0 && n <= 11171) out += keys(CHO[Math.floor(n / 588)]) + keys(JUNG[Math.floor((n % 588) / 28)]) + keys(JONG[n % 28]);
    else out += keys(ch);
  }
  return out;
}

/** The text as it reads with the 한/영 key the other way, or null when that
 * changes nothing useful: Korean letters become the English keys under them,
 * English letters the Korean they would have typed. */
export function otherKeyboard(text: string): string | null {
  if (HANGUL.test(text)) {
    const keys = keysOf(text);
    return keys !== text ? keys : null;
  }
  if (!/[a-z]/i.test(text)) return null;
  const korean = compose(text);
  return HANGUL.test(korean) ? korean : null;
}
