// Shared by planning and selected-file checks without importing the planner
// into itself. These fields only delimit a caption. Eligibility and quality
// remain subject to the normal listing and file policy.
export function titledCaption(title) {
  if (typeof title!=='string' || title.length>500) return;
  const match=/^(\p{L}{3,}) and (\p{L}{3,}) S01E(\d{2}) (?:720|1080)p YT WEB-DL DUAL (?:AAC|DDP)\d\.\d H\.26[45] \(([\p{L} ]+): ([\p{L} ]+ & [\p{L} ]+), English Dub, Japanese Dub\)$/iu.exec(title);
  if(!match || !Number(match[3]) || match[5]!==match[1]+' & '+match[2])return;
  return {episode:Number(match[3]),title:match[4]+': '+match[5],suffix:match[5]};
}

// A complete clip label is different from an episode title such as
// "Opening the Door". Reject installment markers anywhere in the text.
const clip=/^(?:(?:creditless|clean|textless|non credit|special) +)?(?:openings?|endings?|shorts?|credits?|recap|summary|trailers?|promos?|teasers?|commercials?|samples?|previews?|music video|behind the scenes|bonus features?|unaired|pv|cm|sp|mv|op|ed|ncop|nced)(?: +(?:animation|sequence|video|clip|special|episode))?$/i;

export function titledEpisode(title,files) {
  if(files?.length!==1)return;
  const anchor=titledCaption(title);
  if(!anchor)return;
  const match=/^(\p{L}{3,} & \p{L}{3,}) - Ep\. (\d{2}) - ([\p{L} ]{2,80})\.mkv$/iu.exec(files[0].name);
  if(!match || Number(match[2])!==anchor.episode || match[1].toLowerCase()!==anchor.suffix.toLowerCase() ||
    !match[3].trim() || clip.test(match[3].trim()) || /\b(?:season|part|cour|movies?|specials?|oavs?|ovas?|onas?|oads?|extras?|bonus|preview|op|ed|ncop|nced|episode|ep)\b/i.test(match[3]))return;
  return anchor;
}
