// An embedded work can have its own episode sequence even when its parent
// assigns unrelated Special numbers to the same catalogue entries.
export function numberedSpecialWorks(episodes) {
  const matches = [];
  for (const episode of episodes) {
    if (episode.type !== 'Special' || typeof episode.title !== 'string' ||
        /[\x00-\x1f\x7f]/u.test(episode.title)) continue;
    const match = /^(.{3,100}?)\s+(OVA|OAD|ONA)\s+(\d{1,3})$/iu.exec(episode.title.trim());
    if (!match || !/\p{L}/u.test(match[1])) continue;
    const title = match[1].trim().replace(/\s+/gu, ' ');
    const format = match[2].toUpperCase();
    const key = `${format}:${title.toLowerCase()}`;
    matches.push({ key, title, format, episodeId: episode.id, number: Number(match[3]) });
  }
  const works = new Map();
  for (const [key, members] of Map.groupBy(matches, row => row.key)) {
    members.sort((a, b) => a.number - b.number);
    if (members.length < 2 || !members.every((row, index) => row.number === index + 1)) continue;
    const { title, format } = members[0];
    const work = { id: `numbered:${key}`, title, format };
    for (const { episodeId } of members) works.set(episodeId, work);
  }
  return works;
}
