import assert from 'node:assert/strict';
import test from 'node:test';
import {correctionSeasonQueries} from '../src/acquisition/trusted-release-queries.mjs';

const main='Northern Castle! (2026)',other='Pale Fortress! (2026)';
const detail={anidbId:42,title:main,format:'TV',airDate:'2026-04-12'};
const alias='northern castle 2nd season';

for(const [reason,values] of Object.entries({
  current:[alias],missing:[],other:['Pale Fortress Season 2'],unrelated:['Another Series 2nd Season'],
  conflict:[alias,'Pale Fortress Season 3'],invalid:['Northern Castle 2th Season'],control:[alias+'\n'],
  duplicate:[alias,alias.toUpperCase()],unrelatedChange:[alias,'Another Series Season 3'],
}))test('current correction title after handover '+reason,()=>{
  const allowed=['current','duplicate','unrelatedChange'].includes(reason);
  const source={aliases:id=>id===42?values:[]};
  assert.deepEqual(correctionSeasonQueries(detail,[main,other],source),allowed?[alias]:[]);
  assert.deepEqual(correctionSeasonQueries({...detail,format:'Movie'},[main],source),[]);
  assert.deepEqual(correctionSeasonQueries({...detail,airDate:'2025-04-12'},[main],source),[]);
});
