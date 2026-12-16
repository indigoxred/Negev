// Audited catalogue classifications only. These never create proof or change acquisition.
// Japanese broadcast dates and clip programme listings verified against
// https://bulbapedia.bulbagarden.net/wiki/Clip_show (AG120, DP048, DP120).
const recaps = new Set([
  [1041,38161,121,'2005-03-24','Ash & May! Heated Battles in Hoenn!!'],
  [4728,83122,48,'2007-09-27','Ash and Dawn! Head for a New Adventure!!'],
  [4728,98002,120,'2009-03-26','Mysterious Animals Pocket Monsters!'],
].map(row=>JSON.stringify(row)));
export const reviewedRecap=(anime,e)=>recaps.has(JSON.stringify([anime,e.id,e.number,e.airDate,e.title]));
