import assert from 'node:assert/strict';
import test from 'node:test';
import { createDetailDisplay } from '../src/web/public/detail-display.mjs';
import { element } from './helpers/controller-dom.mjs';
for (const startDate of ['2020-01-01','2027-01-01']) test(`detail dates use neutral labels for ${startDate}`,()=>{
  const panel=element(),displaySummary=element(),titleBlock=element();
  const display=createDetailDisplay({isCurrentDetail:()=>true,state:{user:{}},panel,
    titleLabel:()=>element(),item:{},setPendingTitleKind(){},earlyRequest:element(),
    displaySummary,element:(...args)=>{const node=element(...args);Object.defineProperty(node,'childElementCount',{get:()=>node.children.length});return node;},titleBlock});
  display.renderDisplay({state:'display',restricted:false,startDate,endDate:'2027-12-18'},'Example');
  const facts=displaySummary.querySelectorAll('dt').map(node=>node.textContent);
  assert.deepEqual(facts,['Start date','End date']);
  assert.deepEqual(displaySummary.querySelectorAll('dd').map(node=>node.textContent),[startDate,'2027-12-18']);
});
