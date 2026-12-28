// A card can reflect exactly one regular target. Never collapse duplicate
// coordinates into whichever episode happened to be returned first.
export function weeklyCoordinates(roster,wanted){
  const unique=new Map(),seen=new Set();
  for(const ep of roster){
    const number=Number(ep.number);
    if(!Number.isSafeInteger(number)||number<1||(wanted&&!wanted.has(number)))continue;
    if(seen.has(number))unique.delete(number);
    else if(Number.isSafeInteger(ep.id)&&ep.id>0)unique.set(number,ep.id);
    seen.add(number);
  }
  return unique;
}
