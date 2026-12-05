/** Lower-case, diacritics-free, punctuation-free form for search and name matching. */
export function normalizeText(s) {
  return String(s ?? '')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/**
 * Search key: the normalized text padded with spaces; names with initials also get the joined form,
 * so «IP Pavlova» finds «I. P. Pavlova» (key « i p pavlova  ip pavlova »).
 */
export function searchKey(s) {
  const n = normalizeText(s);
  const joined = n.replace(/(?<![^ ])\p{L}(?: \p{L}(?![^ ]))+/gu, (m) => m.replace(/ /g, ''));
  return joined === n ? ` ${n} ` : ` ${n}  ${joined} `;
}

/** Street-name key used to compare RÚIAN and OSM names ("nám." vs "náměstí" etc.). */
export function streetKey(s) {
  return normalizeText(s)
    .replace(/\bnam\b/g, 'namesti')
    .replace(/\bnabr\b/g, 'nabrezi')
    .replace(/\btr\b/g, 'trida')
    .replace(/\s+/g, ' ');
}
