import {pages,connect,until,delay} from './perf/cdp.mjs';
import fs from 'node:fs/promises';
const client=await connect((await pages(Number(process.env.FEEDBACK_CDP??9444)))[0]),checks=[];const output=process.argv[2]??'.tools/compat-media-browser.json';
const check=async(name,expression)=>{const passed=!!await client.evaluate(expression);checks.push({name,passed});if(!passed)throw Error(name);};
try{
 await client.call('Page.enable');await client.call('Page.bringToFront');await client.call('Emulation.setFocusEmulationEnabled',{enabled:true});await client.call('Runtime.enable');
 await client.call('Page.addScriptToEvaluateOnNewDocument',{source:"window.fixtureErrors=[];addEventListener('error',e=>fixtureErrors.push(e.message));addEventListener('unhandledrejection',e=>fixtureErrors.push(String(e.reason)));"});
 for(const render of ['', '?render2d=1']){
  const url='http://127.0.0.1:1421/scripts/compat-media-fixture.html'+render;
  const {errorText}=await client.call('Page.navigate',{url});
  if(errorText)throw Error(`Could not load the offline media fixture: ${errorText}`);
  try{await until(client,'!!window.compatFixture || !!window.fixtureErrors?.length');}
  catch(error){
   const state=await client.evaluate('({url:location.href,ready:document.readyState,errors:window.fixtureErrors??[]})');
   throw Error(`Offline media fixture did not initialize: ${JSON.stringify(state)}`,{cause:error});
  }
  const fixtureErrors=await client.evaluate('window.fixtureErrors??[]');
  if(fixtureErrors.length)throw Error(`Offline media fixture failed to start: ${fixtureErrors.join("; ")}`);
  await check(`${render} camera feedback captures a stalled secondary without identifiers or per-frame reports`,`(async()=>{
   const {CameraAttempt}=await import('/src/camera-diagnostic.ts');
   const {PlaybackTrace}=await import('/src/camera-playback-trace.ts');
   const {watchCamera}=await import('/src/feedback-camera.ts');
   const source=new CameraAttempt(),second=new PlaybackTrace();
   source.begin();
   const offset=compatFixture.calls.length;
   const end=watchCamera({target:{homeId:'CANARY-HOME',did:'CANARY-DID',generation:1}},source,()=>[source.playback,second]);
   const tick=()=>new Promise(done=>setTimeout(done,0));
   await tick();source.mark('authenticated');source.mark('firstMedia');
   source.observeTransport({transport:'udp',route:'relay',protocolId:1,uid:'CANARY',firstPacketMs:10});
   second.enter('software',2);second.worker('input');
   source.playback.enter('system',1);source.playback.rendered();source.rendered(640,360);await tick();
   for(let n=0;n<100;n++)source.rendered(640,360);
   await tick();end();await tick();
   const updates=compatFixture.calls.slice(offset).filter(c=>c.command==='feedback_observation');
   const info=updates.at(-1)?.args.camera;
   return updates.length===3&&info.playback.framePresented&&info.secondaryPlayback.ffmpegInput&&
    !info.secondaryPlayback.framePresented&&info.route==='relay'&&!/CANARY|identities|summary/.test(JSON.stringify(info));
  })()`);
  await check(`${render} auto-update label matches the footer links and uses the compact switch`,`(()=>{
   const label=document.querySelector('.settings-about-auto-check .settings-row-label');
   const link=document.querySelector('.settings-about-link');
   const toggle=document.querySelector('[data-focus-key=app-update-auto]');
   return getComputedStyle(label).fontSize===getComputedStyle(link).fontSize&&
    toggle.offsetWidth===34&&toggle.offsetHeight===20;
  })()`);
  for(const [mode,message]of [['current','当前已是最新版本。'],['available','发现新版本 v1.0.1，可以更新。'],['throw','检查更新失败，请重试。']]){
   await client.evaluate(`compatFixture.clearToast();compatFixture.setMode(${JSON.stringify(mode)});document.querySelector('[data-focus-key=app-update-check]').click();document.querySelector('[data-focus-key=app-update-check]').click();`);
   await until(client,`document.querySelector('.camera-media-toast')?.textContent.includes(${JSON.stringify(message)})`);
   await check(`${render} ${mode} has one toast and no inline result prose`,"document.querySelectorAll('.camera-media-toast').length===1&&!document.querySelector('.settings-update-message')&& !document.querySelector('main').textContent.includes('DO NOT DISPLAY BACKEND PROSE')");
   await client.evaluate('compatFixture.render()');await check(`${render} rerender retains one notification`,"document.querySelectorAll('.camera-media-toast').length===1");
  }
  await check(`${render} repeated clicks admitted three checks only`,'compatFixture.checks===3');
  await client.evaluate('compatFixture.clearToast();compatFixture.controller.acceptUpdate({...compatFixture.controller.data.update,revision:100,state:"current"})');await delay(80);await check(`${render} background status does not toast`,"!document.querySelector('.camera-media-toast')");
  if(!render){
   const toggle="document.querySelector('[data-focus-key=app-update-auto]')";
   await check('automatic updates start disabled',`${toggle}.getAttribute('aria-checked')==='false'&&!compatFixture.savedAutoCheck`);
   await client.evaluate(`compatFixture.setMode('available');compatFixture.setLatestVersion('1.0.2');${toggle}.click()`);
   await until(client,"document.querySelector('.camera-media-toast')?.textContent.includes('v1.0.2')");
   await check('opting in saves the preference and checks without starting installation',`compatFixture.savedAutoCheck&&${toggle}.getAttribute('aria-checked')==='true'&&!!document.querySelector('[data-focus-key=app-update-download]')&&!compatFixture.calls.some(c=>c.command==='start_app_update')`);
   await client.evaluate('compatFixture.clearToast();compatFixture.automaticTick()');await delay(100);
   await check('the periodic check does not repeat the same version toast',"compatFixture.checks===5&&!document.querySelector('.camera-media-toast')");
   await client.evaluate(`compatFixture.setLatestVersion('1.0.3');compatFixture.automaticTick();${toggle}.click()`);await delay(100);
   await check('turning off automatic checks suppresses a pending result',`!compatFixture.savedAutoCheck&&${toggle}.getAttribute('aria-checked')==='false'&&!document.querySelector('.camera-media-toast')`);
  }
  await client.evaluate('compatFixture.watch();compatFixture.open()');await until(client,'compatFixture.state.leases===1');await client.evaluate('compatFixture.send(2.5,2560,1440,false,2560,1440)');await until(client,'compatFixture.state.ready===2&&compatFixture.acknowledged()');
  await check(`${render} software frame keeps source dimensions and clock`,'compatFixture.state.width===2560&&compatFixture.state.height===1440&&compatFixture.state.time===2.5&&compatFixture.frameCallbacks===1');
  await check(`${render} screenshot and layout screenshot use the actual software frame`,"compatFixture.shot().startsWith('iVBOR')&&compatFixture.layoutShot().startsWith('iVBOR')");
  await client.call('Emulation.setDeviceMetricsOverride',{width:1500,height:960,deviceScaleFactor:2,mobile:false});
  await client.evaluate("compatFixture.viewport.style.width='1280px';compatFixture.viewport.style.height='720px';document.dispatchEvent(new Event('fullscreenchange'))");
  await delay(150);
  await check(`${render} window and DPI changes keep the original worker and source-sized output`,"compatFixture.calls.filter(c=>c.command==='camera_decode_open').length===1&&compatFixture.calls.find(c=>c.command==='camera_decode_open').args.preserveSource===true&&!compatFixture.calls.some(c=>c.command==='camera_decode_viewport')&&compatFixture.viewport.querySelector('canvas').width===2560&&compatFixture.state.leases===1");
  await client.evaluate('compatFixture.send(2.75,2560,1440,false,2560,1440)');
  await until(client,"compatFixture.viewport.querySelector('canvas').width===2560&&compatFixture.acknowledged()");
  await client.evaluate("compatFixture.viewport.style.width='640px';compatFixture.viewport.style.height='360px'");
  await delay(150);
  await client.call('Emulation.clearDeviceMetricsOverride');
  await check(`${render} shrinking the live player preserves its decoded pixels`,"compatFixture.viewport.querySelector('canvas').width===2560&&compatFixture.state.leases===1");
  if(!render){
   await client.call('Emulation.setDeviceMetricsOverride',{width:1500,height:960,deviceScaleFactor:2,mobile:false});
   await client.evaluate('compatFixture.monitorLayout()');
   await client.call('Runtime.evaluate',{expression:"document.querySelector('#fixture-fullscreen').click()",userGesture:true,awaitPromise:true,returnByValue:true});
   await until(client,"document.fullscreenElement===compatFixture.viewport");
   await client.evaluate('new Promise(requestAnimationFrame)');
   await client.evaluate(`(() => {
    const view=compatFixture.viewport,box=view.getBoundingClientRect();
    view.dispatchEvent(new WheelEvent('wheel',{deltaY:-240,clientX:box.left+box.width*.4,clientY:box.top+box.height*.4,bubbles:true,cancelable:true}));
   })()`);
   await until(client,"compatFixture.viewport.hasAttribute('data-camera-zoomed')");
   await check('software fullscreen zoom transforms the displayed canvas while preserving decoded dimensions',
    "getComputedStyle(compatFixture.viewport.querySelector('canvas')).transform!=='none'&&compatFixture.viewport.querySelector('canvas').width===2560&&compatFixture.state.leases===1");
   await client.evaluate('document.exitFullscreen()');
   await until(client,"document.fullscreenElement===null&&!compatFixture.viewport.hasAttribute('data-camera-zoomed')");
   await check('monitor tile enters and exits fullscreen without downsizing or reopening the worker',"compatFixture.calls.filter(c=>c.command==='camera_decode_open').length===1&&!compatFixture.calls.some(c=>c.command==='camera_decode_viewport')&&compatFixture.viewport.querySelector('canvas').width===2560");
   await client.call('Emulation.clearDeviceMetricsOverride');
   await check('two software lenses keep their own source resolution despite different tile sizes','compatFixture.secondLens()');
  }
  const lost=await client.evaluate(`(()=>{
   const canvas=compatFixture.viewport.querySelector('canvas');
   if(canvas.dataset.renderer!=='software-webgl')return false;
   const extension=canvas.getContext('webgl')?.getExtension('WEBGL_lose_context');
   if(!extension)return false;
   extension.loseContext();return true;
  })()`);
  if(lost){
   await until(client,"compatFixture.viewport.querySelector('canvas').dataset.renderer==='software-canvas'");
   await client.evaluate('compatFixture.send(3)');
   await until(client,'compatFixture.acknowledged()');
   await check(`${render} WebGL loss keeps the same worker and resumes on Canvas 2D`,"compatFixture.state.leases===1&&compatFixture.state.time===3&&compatFixture.shot().startsWith('iVBOR')");
  }
  await client.evaluate('compatFixture.close()');await until(client,'compatFixture.state.leases===0');await check(`${render} disposal releases its canvas and restores the video`,"!compatFixture.state.canvas&&compatFixture.video.style.visibility===''");
  await client.evaluate('compatFixture.open("mpegts",true)');
  await client.evaluate('compatFixture.send(0)');
  await until(client,'compatFixture.state.ready===2&&compatFixture.acknowledged()');
  await client.evaluate('compatFixture.pause();compatFixture.send(4)');
  await delay(150);
  await check(`${render} software SD replay holds the next frame and its clock during pause`,'compatFixture.state.paused&&!compatFixture.acknowledged()&&compatFixture.state.time<.25');
  await client.evaluate('compatFixture.rate(4);compatFixture.play()');await delay(150);
  await check(`${render} software SD replay schedules the held frame at the new rate`,'!compatFixture.acknowledged()&&compatFixture.state.time>.3&&compatFixture.state.time<4');
  await until(client,'compatFixture.acknowledged()',15);
  await check(`${render} switching rate and resuming use the existing SD decoder`,"compatFixture.state.time===4&&compatFixture.state.leases===1&&compatFixture.calls.filter(c=>c.command==='camera_decode_open'&&c.args.replay).length===1");
  await client.evaluate('compatFixture.close()');await until(client,'compatFixture.state.leases===0');
  await client.evaluate('compatFixture.open("mp4")');await until(client,'compatFixture.state.leases===1');await client.evaluate('compatFixture.send(0)');await until(client,'compatFixture.state.ready===2&&compatFixture.acknowledged()');
  await client.evaluate('compatFixture.pause();compatFixture.send(.08)');await delay(120);await check(`${render} paused playback holds only the bounded pending frame`,'!compatFixture.acknowledged()&&compatFixture.state.paused');await client.evaluate('compatFixture.play()');await until(client,'compatFixture.acknowledged()');
  await client.evaluate('compatFixture.seek(4)');await check(`${render} seeking delegates the existing timeline`,'compatFixture.seeks.length===1&&compatFixture.seeks[0]===4');
  await client.evaluate('compatFixture.stale()');await until(client,'compatFixture.state.leases===0');await check(`${render} stale context releases the failed surface and its last frame`,'compatFixture.errors.length===1&&!compatFixture.state.canvas&&compatFixture.state.ready===0');
  await check(`${render} cloud playback falls back when play rejects after metadata and produces a software frame`,'compatFixture.cloudFallback()');
  if(!render){
   await check('stacked lenses share a black loading surface and the first secondary frame returns the mini once', "compatFixture.automaticRemotePreview(false,'dual')");
   await check('gallery detail returns its own scoped camera once', "compatFixture.automaticRemotePreview(false,'gallery')");
   await check('an off-LAN camera starts one video-only preview with no extra action', 'compatFixture.automaticRemotePreview(false)');
   await check('an unsuccessful off-LAN preview shows only the reason and sanitized diagnostic', 'compatFixture.automaticRemotePreview(true)');
   await check('an incompatible v3 offer shows the negotiated protocol and diagnostic without a reconnect loop', "compatFixture.automaticRemotePreview('unsupported')");
   await check('monitor errors preserve their stage without showing raw backend data', 'compatFixture.cameraFailureStages()');
   await check('diagnostic preview shows whitelisted stages and closes cleanly', "(async()=>{const {cameraReport}=await import('/src/camera-diagnostic.ts');const {previewCameraReport}=await import('/src/ui/camera-diagnostic-dialog.ts');const report=await cameraReport({device:'browser-fixture-private'},{timings:{requested:0},error:{kind:'videoCloudRejected',message:'fixture-secret',retryable:false,cameraDiagnostic:{stage:'negotiation',businessCode:-6},cameraPriorDiagnostic:{stage:'power',businessCode:-6}}});const close=previewCameraReport(JSON.stringify(report,null,2),report.summary,document.body);const dialog=document.querySelector('.camera-diagnostic-dialog');const visible=dialog.open&&dialog.textContent.includes('视频协商被拒绝（代码 -6）')&&dialog.textContent.includes('prior_error')&&!dialog.textContent.includes('fixture-secret')&&!dialog.textContent.includes('browser-fixture-private');await new Promise(resolve=>{dialog.addEventListener('close',resolve,{once:true});close();});return visible&&!document.querySelector('.camera-diagnostic-dialog');})()");
   await check('TUTK status distinguishes the device generation and preserves the safe route', "(async()=>{const {cameraReport}=await import('/src/camera-diagnostic.ts');const {previewCameraReport}=await import('/src/ui/camera-diagnostic-dialog.ts');const report=await cameraReport({device:'fixture-private-camera'},{timings:{requested:0},evidence:{transport:'udp',protocolId:1,tutkVersion:16,route:'lan',sameSubnet:true,uid:'fixture-private-uid'},error:{kind:'videoProtocolUnsupported',retryable:false,cameraDiagnostic:{stage:'transport',protocolId:1,tutkVersion:16}}});const close=previewCameraReport(JSON.stringify(report,null,2),report.summary,document.body);const dialog=document.querySelector('.camera-diagnostic-dialog');const passed=dialog.open&&dialog.textContent.includes('TUTK/16')&&dialog.textContent.includes('same_subnet')&&report.negotiation.returned_vendor===1&&!dialog.textContent.includes('fixture-private');await new Promise(resolve=>{dialog.addEventListener('close',resolve,{once:true});close();});return passed;})()");
   await check('CS2 reports the chosen route and decoder separately without exposing network details',`(async()=>{
    const {CameraAttempt,cameraReport}=await import('/src/camera-diagnostic.ts');
    const attempt=new CameraAttempt();
    attempt.begin();attempt.mark('authenticated');
    attempt.observeTransport({protocolId:4,transport:'udp',route:'relay',lanStatus:'offSubnet',ip:'192.0.2.17'});
    attempt.mark('firstMedia');attempt.format('hevc');
    attempt.playback.enter('system',1);attempt.playback.enter('opening',2);
    attempt.playback.settled('system',1,true,true);
    attempt.playback.worker('started');attempt.playback.worker('input');
    attempt.playback.enter('software',2);attempt.playback.enter('failed',2);
    attempt.decoderFailure('software','decodeFailed');
    attempt.fail({kind:'videoDecode',message:'fixture-secret',retryable:true});
    const report=await attempt.document({did:'fixture-secret',homeId:'fixture-secret'});
    const malformed=await cameraReport({},{timings:{},decodeStage:'fixture-secret',
     evidence:{protocolId:4,transport:'udp',route:'lan',lanStatus:'fixture-secret'}});
    return report.transport?.route==='relay'&&report.transport.lan_status==='offSubnet'
     &&report.media.decoder==='software'&&report.media.decode_stage==='decodeFailed'
     &&report.media.playback.mode==='failed'&&report.media.playback.last_ignored_play.returned_in==='opening'
     &&report.media.playback.ffmpeg_input&&!report.media.playback.ffmpeg_frame&&!report.media.playback.frame_presented
     &&!JSON.stringify([report,malformed]).includes('fixture-secret')&&!JSON.stringify(report).includes('192.0.2.17');
   })()`);
   await check('distinct HD remains selectable in detail and monitor after same-size low frames',`(async()=>{
    const {cameraMediaProfile}=await import('/src/camera-profiles.ts');
    const {renderMonitorQuality,renderCameraQualityDialog}=await import('/src/ui/camera-control-view.ts');
    const low={width:640,height:360},sizes={sd:low,hd:low};
    for(const [model,wire] of [['mijia.camera.v3',2],['chuangmi.camera.ipc019',2],['chuangmi.camera.72ac1',3]]){
     const qualities=cameraMediaProfile(model,true).qualities.map(q=>({id:q.id,label:q.label,wireValue:q.value}));
     for(const render of [renderMonitorQuality,renderCameraQualityDialog]){
      const host=document.createElement('div');
      const selected=[];
      const select=id=>selected.push(qualities.find(q=>q.id===id)?.wireValue);
      render(host,qualities,'sd',select,sizes);
      const buttons=[...host.querySelectorAll('[data-quality]')];
      if(buttons.map(b=>b.textContent).join('')!=='高清流畅自动'||!buttons[1].matches('[aria-checked=true]'))return false;
      buttons[0].click();
      if(selected.length!==1||selected[0]!==wire)return false;
      render(host,qualities,'hd',select,sizes);
      if(!host.querySelector('[data-quality=hd][aria-checked=true]'))return false;
     }
    }
    return true;
   })()`);
   await check('Legacy diagnostics record protocol, credentials mode and bounded transport evidence',`(async()=>{
    const {cameraReport}=await import('/src/camera-diagnostic.ts');
    const {normalizeError}=await import('/src/logic.ts');
    const secret={pwd:'test-legacy-password',peer:'test-legacy-uid',ip:'203.0.113.29',auth:'test-legacy-key'};
    const error=normalizeError({kind:'videoLegacyUnsupported',message:secret.pwd,retryable:false,
     cameraDiagnostic:{stage:'transport',protocolId:1,tutkVersion:18,legacyMode:'password',...secret,
      network:{transport:'udp',route:'punch',phase:'handshake',remoteEligibility:'eligible',...secret}},
     cameraPriorDiagnostic:{stage:'negotiation',businessCode:-6}});
    const report=await cameraReport({}, {timings:{requested:0},error});
    return report.negotiation.branch==='legacy'&&report.negotiation.legacy_auth==='password'
     &&report.negotiation.miss_business_code===-6&&report.negotiation.returned_vendor===undefined
     &&report.transport.phase==='handshake'&&report.transport.tutk_version===18
     &&report.transport.remote_eligibility==='eligible'&&report.timeline.length===1
     &&Object.values(secret).every(value=>!JSON.stringify(report).includes(value));
   })()`);
   await check('MISS distinguishes an authenticated TUTK punch from a failed cloud playlist',`(async()=>{
    const {cameraReport}=await import('/src/camera-diagnostic.ts');
    const {previewCameraReport}=await import('/src/ui/camera-diagnostic-dialog.ts');
    const {normalizeError}=await import('/src/logic.ts');
    const privateData={did:'fixture-private',ip:'192.0.2.17',token:'canary-token',signedUrl:'https://fixture.invalid/video?sign=test'};
    const timings={requested:0,authenticated:636};
    const direct=await cameraReport({},{timings:{...timings,firstMedia:721},evidence:{...privateData,
     protocolId:1,tutkVersion:25,transport:'udp',route:'punch',sameSubnet:false}});
    const error=normalizeError({kind:'videoCloudLiveDenied',retryable:false,message:privateData.signedUrl,
     cameraDiagnostic:{stage:'cloudPlaylist',protocolId:1,businessCode:403},
     cameraPriorDiagnostic:{stage:'transport',protocolId:1,network:{...privateData,transport:'udp',route:'relay',
      phase:'relayRequest',directPhase:'rendezvous',relayStatus:'pending',directorySource:'dns',directoryCount:2,
      session:privateData.token,relayAddress:privateData.ip,path:'crossSubnet',sameSubnet:false,remoteProbe:{...privateData,
       sent:3,sendErrors:0,receiveErrors:0,otherSources:0,changedPorts:1,prefixReplies:2,
       matchingReplies:1,elapsedMs:1600,ioError:privateData.token}}}});
    const evidence={...privateData,protocolId:1,transport:'https',route:'cloud',videoOnly:true,remoteOffer:'tutkOnly',
     cloudRead:{...privateData,phase:'http',attempts:1,httpStatus:403,elapsedMs:2630}};
    const report=await cameraReport({},{timings,error,evidence});
    const forged=await cameraReport({},{timings,error,evidence:{...evidence,remoteOffer:privateData.token,
     cloudRead:{phase:privateData.signedUrl,attempts:1,elapsedMs:100}}});
    const close=previewCameraReport(JSON.stringify(report,null,2),report.summary,document.body);
    const dialog=document.querySelector('.camera-diagnostic-dialog');
    const ok=direct.timeline[1].stage==='authenticated'&&direct.transport.route==='punch'
     &&direct.transport.tutk_version===25&&direct.negotiation.returned_vendor===1
     &&dialog.open&&dialog.querySelector('.camera-diagnostic-copy')&&dialog.textContent.includes('云直播列表访问被拒绝（代码 403）')
     &&report.timeline[1].stage==='cloudReceipt'&&report.timeline.length===2
     &&report.transport.cloud_read.http_status===403&&report.transport.cloud_read.attempts===1
     &&report.prior_error.transport.phase==='relayRequest'&&report.negotiation.remote_cs2_offer==='tutkOnly'
     &&report.prior_error.transport.relay_status==='pending'&&report.prior_error.transport.direct_phase==='rendezvous'
     &&report.prior_error.transport.directory_source==='dns'&&report.prior_error.transport.directory_count===2
     &&report.prior_error.transport.remote_probe.sent===3&&report.prior_error.transport.remote_probe.prefix_replies===2
     &&report.prior_error.transport.remote_probe.matching_replies===1&&!report.prior_error.transport.remote_probe.io_error
     &&!forged.negotiation.remote_cs2_offer&&!forged.transport.cloud_read
     &&Object.values(privateData).every(v=>!JSON.stringify([direct,report,forged]).includes(v)&&!dialog.textContent.includes(v));
    await new Promise(resolve=>{dialog.addEventListener('close',resolve,{once:true});close();});
    return ok;
   })()`);
   await check('the diagnostic Canary strips secrets from the preview and clipboard',`(async()=>{
    const {cameraReport}=await import('/src/camera-diagnostic.ts');
    const {previewCameraReport}=await import('/src/ui/camera-diagnostic-dialog.ts');
    const {normalizeError}=await import('/src/logic.ts');
    const {cameraViewMessage}=await import('/src/playback-error.ts');
    const canary={ip:'192.0.2.17',mac:'aa:bb:cc:f0:01:17',did:'canary-device-17',token:'canary-token-17',
     signedUrl:'https://fixture.invalid/video?sign=canary-signature-17',interfaceName:'canary-adapter-17',ruleName:'canary-rule-17'};
    const network={...canary,transport:'udp',route:'lan',path:'onLink',phase:'discovery',sameSubnet:true,candidatesCount:1,
     targetReplies:2,unrecognizedReplies:2,unrecognizedLengths:[1,0,1,0,0],unidentifiedHeaders:1,tutkHeaders:1,
     udpPortUnreachable:false,arpReachable:false,firewallEnabled:true,firewallBlockRule:false,outboundDefaultBlocked:false};
    const fixture={kind:'videoTutkDiscoveryMismatch',message:Object.values(canary).join(' '),retryable:false,
     cameraDiagnostic:{stage:'transport',initialVendor:6,protocolId:1,...canary,network},
     cameraPriorDiagnostic:{stage:'power',businessCode:-6,...canary}};
    const report=await cameraReport({device:canary.did},{timings:{requested:0},error:normalizeError(fixture)});
    const forged=await cameraReport({},{timings:{requested:0},error:{...fixture,kind:canary.token,
     cameraDiagnostic:{...fixture.cameraDiagnostic,initialVendor:canary.signedUrl,network:{...network,phase:canary.ruleName,arpReachable:canary.ip,
      unrecognizedLengths:[0,canary.signedUrl,0,0,0]}}}});
    const text=JSON.stringify(report,null,2);
    const dismiss=previewCameraReport(text,report.summary,document.body);
    const dialog=document.querySelector('.camera-diagnostic-dialog');
    const visible=dialog.querySelector('pre').textContent===text&&dialog.textContent.includes('无法识别 TUTK 发现格式')
     &&Object.values(canary).every(secret=>!dialog.textContent.includes(secret)&&!JSON.stringify(forged).includes(secret));
    const original=Object.getOwnPropertyDescriptor(navigator,'clipboard');
    let copied,copyFailed,success;
    try{
     Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async()=>{throw Error('Mock denied');}}});
     const action=dialog.querySelector('.camera-diagnostic-copy');
     const status=dialog.querySelector('[role=status]');
     action.click();await Promise.resolve();
     copyFailed=dialog.open&&status.textContent.startsWith('复制失败');
     Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>{copied=value;}}});
     action.click();await Promise.resolve();
     success=action.textContent==='复制 JSON'&&dialog.open&&status.textContent==='已复制';
    }finally{
     if(original)Object.defineProperty(navigator,'clipboard',original);else delete navigator.clipboard;
     await new Promise(resolve=>{dialog.addEventListener('close',resolve,{once:true});dismiss();});
    }
    const exported=report.transport,invalid=forged.transport;
    return visible&&copyFailed&&success&&copied===text
     &&report.diagnostic.kind==='videoTutkDiscoveryMismatch'&&report.negotiation.returned_vendor===1
     &&report.negotiation.initial_vendor===6&&report.negotiation.requested_support_vendors==='TUTK_CS2'
     &&forged.negotiation.initial_vendor===undefined&&forged.negotiation.requested_support_vendors==='TUTK_CS2_MTP'
     &&cameraViewMessage(normalizeError(fixture),'')===report.summary&&exported.target_replies===2
     &&exported.unrecognized_lengths.join()===network.unrecognizedLengths.join()&&exported.arp_reachable===false
     &&exported.firewall_enabled===true&&exported.firewall_block_rule===false&&exported.outbound_default_blocked===false
     &&Object.values(canary).every(secret=>!copied.includes(secret))
     &&!forged.diagnostic.kind&&invalid.phase===undefined&&invalid.unrecognized_lengths===undefined&&invalid.arp_reachable===undefined;
   })()`);
   await client.call('Emulation.setDeviceMetricsOverride',{width:360,height:480,deviceScaleFactor:1,mobile:false});
   try{
    await check('camera diagnostics use opaque theme surfaces and keep long reports scrollable on narrow windows',`(async()=>{
     const {previewCameraReport}=await import('/src/ui/camera-diagnostic-dialog.ts');
     const page=document.documentElement,previousTheme=page.getAttribute('data-theme');
     const rgb=color=>color.match(/[\\d.]+/g)?.map(Number)??[];
     const luminance=([r,g,b])=>[r,g,b].map(value=>value/255)
      .map(value=>value<=.04045?value/12.92:((value+.055)/1.055)**2.4)
      .reduce((sum,value,index)=>sum+value*[.2126,.7152,.0722][index],0);
     const contrast=(ink,background)=>{
      const [low,high]=[luminance(rgb(ink)),luminance(rgb(background))].sort((a,b)=>a-b);
      return (high+.05)/(low+.05);
     };
     const card=document.createElement('article');
     card.className='device-page page-camera';
     card.style.cssText='width:300px;height:412px;position:absolute;left:9px;top:14px;z-index:50;border-radius:22px;overflow:hidden';
     const trigger=document.createElement('button');
     trigger.textContent='脱敏诊断';
     card.append(trigger);
     document.body.append(card);
     try{
      for(const theme of ['light','dark']){
       page.dataset.theme=theme;
       trigger.focus();
       previewCameraReport(JSON.stringify({stages:Array(60).fill('fixture'.repeat(50))},null,2),'视频传输连接失败。',card);
       await Promise.resolve();
       const backdrop=card.querySelector(':scope > .camera-diagnostic-backdrop');
       const dialog=backdrop.querySelector('.camera-diagnostic-dialog[open]'),report=dialog.querySelector('pre');
       const bounds=card.getBoundingClientRect(),shade=backdrop.getBoundingClientRect();
       const scoped=!dialog.matches(':modal')&&['left','right','top','bottom'].every(edge=>Math.abs(bounds[edge]-shade[edge])<.5)
        &&!backdrop.contains(document.elementFromPoint(bounds.right+8,bounds.top+24));
       const actions=[...dialog.querySelectorAll('button')];
       const panel=getComputedStyle(dialog),json=getComputedStyle(report);
       const box=dialog.getBoundingClientRect(),footer=actions[1].getBoundingClientRect();
       report.scrollTop=report.scrollHeight;
       const valid=[panel.backgroundColor,json.backgroundColor,...actions.map(button=>getComputedStyle(button).backgroundColor)]
        .every(color=>rgb(color).length===3)
        &&panel.backgroundColor!==json.backgroundColor&&contrast(panel.color,panel.backgroundColor)>=4.5
        &&contrast(json.color,json.backgroundColor)>=4.5&&actions.every(button=>{
         const style=getComputedStyle(button);return contrast(style.color,style.backgroundColor)>=4.5;
        })
        &&box.left>=8&&box.right<=innerWidth-8&&box.top>=8&&box.bottom<=innerHeight-8
        &&scoped&&document.activeElement===actions[0]&&box.width<=bounds.width-32
        &&Math.abs(box.left+box.right-bounds.left-bounds.right)<1
        &&Math.abs(box.top+box.bottom-bounds.top-bounds.bottom)<1
        &&box.top>=bounds.top+15&&box.bottom<=bounds.bottom-15
        &&footer.bottom<=box.bottom&&report.scrollTop>0&&report.scrollWidth<=report.clientWidth;
       card.style.width='256px';
       const followsCard=()=>dialog.getBoundingClientRect().width<=card.getBoundingClientRect().width-31.5;
       for(let n=0;n<20&&!followsCard();n++)await new Promise(resolve=>setTimeout(resolve,16));
       const resized=followsCard();
       card.style.width='300px';
       const key=(key,shiftKey=false)=>document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key,shiftKey,cancelable:true,bubbles:true}));
       key('Tab',true);
       const trapped=document.activeElement===actions[1];
       const closed=new Promise(resolve=>dialog.addEventListener('close',resolve,{once:true}));
       if(theme==='light')key('Escape');
       else{
        for(const type of ['pointerdown','pointerup','click'])backdrop.dispatchEvent(new PointerEvent(type,{isPrimary:true,pointerId:1,button:0,bubbles:true}));
       }
       if(dialog.open)return false;
       await closed;
       await new Promise(resolve=>requestAnimationFrame(resolve));
       if(!valid||!resized||!trapped||backdrop.isConnected||document.activeElement!==trigger)return false;
      }
      return true;
     }finally{
      card.remove();
      if(previousTheme===null)page.removeAttribute('data-theme');else page.setAttribute('data-theme',previousTheme);
     }
    })()`);
   }finally{await client.call('Emulation.clearDeviceMetricsOverride');}
   await check('decoder capacity preserves the monitor route and resumes its original input', 'compatFixture.decoderCapacity()');
   await check('saturated software preview resumes at the next keyframe in the existing worker', 'compatFixture.keyframeAfterSaturation()');
   await check('at capacity monitor main lenses and recordings take priority over insets', 'compatFixture.decoderMainLensPriority()');
   await check('a frame already posted when the last decoder closes is released', 'compatFixture.releaseClosingFrame()');
  }
  if(!render)await check('unavailable or silent system decoding reuses the paused 4x stream in one software worker','compatFixture.systemStartupTimeout()');
  await until(client,'compatFixture.state.leases===0');
  if(!render){
   for(const dual of [false,true]){
    await client.evaluate(`window.fullscreenCamera=compatFixture.fullscreenCamera(${dual});true`);
    await until(client,'!fullscreenCamera.sound.disabled&&!fullscreenCamera.talk.disabled');
    const soundHost=dual?'.camera-tool-actions':'.camera-live-actions';
    for(const lens of dual?['.camera-video-viewport','.camera-secondary-viewport']:['.camera-video-viewport']){
     await client.call('Runtime.evaluate',{expression:`fullscreenCamera.stage.querySelector('${lens} .camera-live-actions [aria-label="全屏"]').click()`,userGesture:true});
     await until(client,`document.fullscreenElement?.matches('${lens}')&&fullscreenCamera.sound.closest('.camera-fullscreen-audio')!==null`);
     await check(`${dual?'dual':'single'} ${lens} fullscreen shows both original audio buttons on the right`, `(()=>{
      const {sound,talk}=fullscreenCamera,viewport=document.fullscreenElement,bar=viewport.querySelector('.camera-fullscreen-audio');
      const bounds=bar.getBoundingClientRect(),video=viewport.getBoundingClientRect();
      return bar.children[0]===sound&&bar.children[1]===talk&&sound.getAttribute('aria-pressed')==='false'&&talk.getAttribute('aria-pressed')==='false'&&
       bounds.width>=44&&bounds.height>=88&&bounds.right<video.right&&bounds.left>video.left+video.width/2&&
       !!viewport.querySelector('.camera-live-actions [aria-label="全屏"]')&&(!${dual}||!!viewport.querySelector('.camera-live-actions [aria-label="截图"]'));
     })()`);
     await client.evaluate('document.exitFullscreen()');
     await until(client,`!document.fullscreenElement&&!!fullscreenCamera.sound.closest('${soundHost}')`);
     await check(`${lens} fullscreen exit restores the original audio placement`,"!!fullscreenCamera.talk.closest('.camera-tool-actions')&&!fullscreenCamera.stage.querySelector('.camera-fullscreen-audio')");
    }
    await client.evaluate('fullscreenCamera.dispose();delete window.fullscreenCamera');
   }
  }
  await check(`${render} all commands are local decoder, diagnostics, preferences, or update checks`,"compatFixture.calls.every(c=>c.command.startsWith('camera_decode_')||c.command.startsWith('plugin:event|')||(c.command==='camera_gallery_lens'&&c.args.galleryId==='gallery-lease'&&c.args.lensId===undefined)||['feedback_observation','home_preferences','change_home_preferences','check_app_update','change_desktop_option'].includes(c.command))");
  await check(`${render} no browser errors`,'fixtureErrors.length===0');
 }
 console.log(JSON.stringify({passed:checks.length,mockOnly:true,nativeAcceptance:false}));
}finally{await fs.writeFile(output,JSON.stringify({checks,mockOnly:true,nativeAcceptance:false},null,2));client.close();}
