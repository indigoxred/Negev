import test from 'node:test';
import assert from 'node:assert/strict';
import { requestNeedsReleaseChoice,requestHasPendingAcquisition,requestCanEditReleasePreference } from '../src/web/public/request-progress-text.mjs';

const waiting = {status:'held',releaseSelection:{mode:'manual',phase:'selecting'},progress:{state:'saved',targetCount:24,publicAvailability:'unverified',publicVerifiedTargets:0}};
test('release tools are offered only while a request needs a choice',()=>{
  assert.equal(requestNeedsReleaseChoice(waiting),true);
  assert.equal(requestNeedsReleaseChoice({...waiting,releaseSelection:{mode:'auto',phase:'proposal'}}),true);
  for(const phase of ['chosen','consumed',undefined])assert.equal(requestNeedsReleaseChoice({...waiting,releaseSelection:{phase}}),false);
  assert.equal(requestNeedsReleaseChoice({...waiting,releaseSelection:null}),false);
  assert.equal(requestNeedsReleaseChoice({...waiting,status:'cancelled'}),false);
  assert.equal(requestNeedsReleaseChoice({...waiting,progress:{...waiting.progress,oneTimeAcquisitionComplete:true}}),false);
  assert.equal(requestNeedsReleaseChoice({...waiting,progress:{...waiting.progress,publicAvailability:'verified_recently',publicVerifiedTargets:24}}),false);
  assert.equal(requestNeedsReleaseChoice({...waiting,progress:{...waiting.progress,transfer:{transferState:'active'}}}),false);
  assert.equal(requestNeedsReleaseChoice({...waiting,progress:{...waiting.progress,transfer:{transferState:'queued'}}}),false);
  assert.equal(requestNeedsReleaseChoice({...waiting,progress:{...waiting.progress,publicAvailability:'verified_recently',publicVerifiedTargets:8}}),true);
});

import { createRequestController } from '../src/web/public/request-controller.mjs';
const { requestItemPresentation: present } = createRequestController({});
test('a consumed Manual choice offers continuation after the earlier release settles', () => {
  const item = { ...waiting, kind: 'series', releaseSelection: { mode: 'manual', phase: 'consumed' } };
  assert.equal(requestNeedsReleaseChoice(item), true);
  assert.match(present(item).detail, /enable Auto-Pick/);
  for (const state of ['torrent_stopped', 'download_unverified', 'import_unverified', 'review_needed']) {
    const processing = { ...item, progress: { ...item.progress, state } };
    assert.equal(requestNeedsReleaseChoice(processing), false);
    assert.notEqual(present(processing).stage, 'Choose remaining episodes');
  }
  assert.equal(requestNeedsReleaseChoice({ ...item, progress: { ...item.progress, targetCount: 0 } }), false);
});
test('a fulfilled stale manual or auto proposal presents completion rather than an inaccessible picker',()=>{
 for(const releaseSelection of [{mode:'manual',phase:'selecting'},{mode:'auto',phase:'proposal'}]){
  const item={...waiting,kind:'series',releaseSelection,monitorFuture:true,watchClosed:false,progress:{...waiting.progress,publicAvailability:'verified_recently',publicVerifiedTargets:24}};
  assert.equal(requestNeedsReleaseChoice(item),false);
  assert.equal(present(item).stage,'Watching for the next episode');
 }
});

test('future preference controls remain independent of completion and consumed choices',()=>{
 const item={...waiting,kind:'series',monitorFuture:true,watchClosed:false,releaseSelection:null,progress:{...waiting.progress,publicAvailability:'verified_recently',publicVerifiedTargets:24}};
 assert.equal(requestCanEditReleasePreference(item),true);
 for(const extra of [{status:'cancelled'},{kind:'movie'},{monitorFuture:false},{watchClosed:true}])assert.equal(requestCanEditReleasePreference({...item,...extra}),false);
 assert.equal(present({...item,preferredWait:{group:'SubsPlease',deadlineMs:Date.now()+3600000}}).stage,'Watching for the next episode');
 assert.equal(present({...item,status:'cancelled'}).stage,'Cancelled');
});

test('legacy subset disposition offers a guarded Manual reselection without masking completion',()=>{
 const item={...waiting,kind:'series',releaseSelection:{mode:'manual',phase:'chosen',reselectionRequired:true}};assert.equal(requestNeedsReleaseChoice(item),true);assert.equal(present(item).stage,'Choose remaining episodes');assert.match(present(item).detail,/Manual Pick/);
 assert.equal(requestNeedsReleaseChoice({...item,releaseSelection:{mode:'manual',phase:'chosen'}}),false);assert.equal(requestNeedsReleaseChoice({...item,progress:{...item.progress,publicAvailability:'verified_recently',publicVerifiedTargets:24}}),false);
});
for(const transferState of ['queued','active'])test('explicit legacy reselection remains actionable while an older subset is '+transferState,()=>{
 const item={...waiting,kind:'series',releaseSelection:{mode:'manual',phase:'chosen',reselectionRequired:true},progress:{...waiting.progress,transfer:{transferState}}};assert.equal(requestNeedsReleaseChoice(item),true);assert.equal(present(item).stage,'Choose remaining episodes');assert.equal(requestNeedsReleaseChoice({...item,status:'cancelled'}),false);assert.equal(requestNeedsReleaseChoice({...item,progress:{...item.progress,oneTimeAcquisitionComplete:true}}),false);
});

test('a Manual release blocked by an existing torrent offers another choice', () => {
  const item = { ...waiting, kind: 'series', releaseSelection: { mode: 'manual', phase: 'chosen' },
    progress: { ...waiting.progress, releaseConflict: true } };
  assert.equal(requestNeedsReleaseChoice(item), true);
  assert.equal(present(item).stage, 'Choose another release');
  assert.equal(requestNeedsReleaseChoice({ ...item, status: 'cancelled' }), false);
});
