// Fail closed for integrations still calling the retired operator interface.
export async function deleteStalledTorrent() {
  return { state: 'held', reason: 'destructive_retirement_disabled' };
}
