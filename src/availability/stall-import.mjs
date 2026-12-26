const hold=safetyCause=>({state:'held',reason:'import_activity_unverified',safetyCause});
export async function observeStallImport(input,readActivity,inspect){
  const scope={...input,emptyRecovery:true};
  const sample=async()=>{
    try{return await readActivity(true,scope);}catch{return null;}
  };
  const before=await sample();
  if(before?.state!=='quiet_observed'||!before.fingerprint)return hold(before?.safetyCause??2);
  const result=await inspect();
  if(result?.state==='held')return result;
  const after=await sample();
  if(after?.state!=='quiet_observed')return hold(100+(after?.safetyCause??2));
  if(before.fingerprint!==after.fingerprint)return hold(105);
  if(JSON.stringify(before.unrelatedPendingKeys)!==JSON.stringify(after.unrelatedPendingKeys))return hold(106);
  return result;
}
