// The subtitle is free text, never a second episode or an installment.
export function titledCaption(title) {
  if (typeof title!=='string' || title.length>500) return;
  const match=/^(\p{L}{3,}) and (\p{L}{3,}) S01E(\d{2}) 1080p YT WEB-DL DUAL AAC\d\.\d H\.264 \(([\p{L} ]+): ([\p{L} ]+ & [\p{L} ]+), English Dub, Japanese Dub\)$/iu.exec(title);
  if(!match || !Number(match[3]) || match[5]!==match[1]+' & '+match[2])return;
  return {episode:Number(match[3]),title:match[4]+': '+match[5],suffix:match[5]};
}

export function titledEpisode(title,files) {
  if(files?.length!==1)return;
  const anchor=titledCaption(title);
  if(!anchor)return;
  const match=/^(\p{L}{3,} & \p{L}{3,}) - Ep\. (\d{2}) - ([\p{L} ]{2,80})\.mkv$/iu.exec(files[0].name);
  if(!match || Number(match[2])!==anchor.episode || match[1].toLowerCase()!==anchor.suffix.toLowerCase() ||
    !match[3].trim() || /\b(?:season|part|cour|movie|specials?|ovas?|onas?|oads?|extras?|bonus|preview|op|ed|ncop|nced|episode|ep)\b/i.test(match[3]))return;
  return anchor;
}
