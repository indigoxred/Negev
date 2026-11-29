// Independent bounded lookup in Shoko's descending FileID index. An exact
// endpoint 404 alone cannot retire recent work while that index still lists it.
export async function readShokoFileIdPresence({readPage,fileId,pageSize=100,maxReads=18}) {
  if(typeof readPage!=='function'||!Number.isSafeInteger(fileId)||fileId<1||
      !Number.isSafeInteger(pageSize)||pageSize<1||pageSize>100||
      !Number.isSafeInteger(maxReads)||maxReads<2||maxReads>20)throw TypeError('Invalid file-ID presence lookup');
  const unknown={state:'unknown'};
  let reads=0,total;
  const read=async page=>{
    if(++reads>maxReads)return null;
    let value;try{value=await readPage({page,pageSize});}catch{return null;}
    if(value?.state!=='page'||value.page!==page||!Number.isSafeInteger(value.total)||value.total<0||
        total!==undefined&&value.total!==total||!Array.isArray(value.fileIds)||
        value.fileIds.length!==Math.max(0,Math.min(pageSize,value.total-(page-1)*pageSize))||
        value.fileIds.some((id,i)=>!Number.isSafeInteger(id)||id<1||i>0&&id>=value.fileIds[i-1]))return null;
    return value;
  };
  const head=await read(1);
  if(!head)return unknown;
  total=head.total;
  if(head.fileIds.includes(fileId))return {state:'listed'};
  let low=2,high=Math.ceil(total/pageSize);
  if(high>10000)return unknown;
  // IDs newer than the stable head, and IDs inside a gap on the head page,
  // need no deep search. Older IDs use logarithmically bounded page reads.
  if(head.fileIds.length&&fileId<head.fileIds.at(-1)){
    while(low<=high){
      if(reads>=maxReads-1)return unknown; // reserve a fresh head check
      const page=Math.floor((low+high)/2),value=await read(page);
      if(!value||!value.fileIds.length||value.fileIds[0]>=head.fileIds.at(-1))return unknown;
      if(value.fileIds.includes(fileId))return {state:'listed'};
      if(fileId>value.fileIds[0])high=page-1;
      else if(fileId<value.fileIds.at(-1))low=page+1;
      else break;
    }
  }
  const confirmed=await read(1);
  return confirmed&&JSON.stringify(confirmed.fileIds)===JSON.stringify(head.fileIds)
    ?{state:'absent'}:unknown;
}
