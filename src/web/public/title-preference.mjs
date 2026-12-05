export function detailOriginalTitle(item, detail) {
  const original = detail?.originalTitle?.trim();
  if (original) return original;
  const cardTitle = item?.title?.trim();
  if (cardTitle && !/^Anime \d+$/.test(cardTitle)) return cardTitle;
  return detail?.title?.trim() || cardTitle || '';
}

export function displayTitlePunctuation(value) {
  return value?.replace(/(?<=\p{L})`(?=\p{L})/gu, '’');
}

export function detailAliasText(preferEnglish, originalTitle, englishTitle) {
  return preferEnglish ? `Original title: ${displayTitlePunctuation(originalTitle)}` :
    `Also known as ${displayTitlePunctuation(englishTitle)}`;
}
