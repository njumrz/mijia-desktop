import {playbackTools} from './ui/touch-taps';
import {hasMediaFrame,mediaSource,mediaView,requestMediaFrame,cancelMediaFrame,setMediaContext,setMediaInset,softwareSurface} from './media-surface';
import {CloudVideoSequence} from './cloud-video-sequence';
import {dismissCameraDatePicker} from './ui/camera-date-picker';
import {PropertyOperations} from './property-operations';
import {canMoveLens,sessionControls} from './camera-live-controls';
import {CameraLensRecovery} from './camera-lens-recovery';
import {nativeVideoPlayer,loadVideoEngine,nativeVideoSupported,type NativeVideoPlayer} from './native-video';
import {cameraViewMessage,DECODER_WAITING,playbackIssue} from './playback-error';
import {CameraAttempt} from './camera-diagnostic';
import {watchCamera} from './feedback-camera';
import {dismissOnBackdrop} from './ui/dialog-dismiss';
import {CameraFrameWatchdog} from './camera-frame-watchdog';
import {CameraStreamRetry,isCameraInterruption} from './camera-stream-retry';
import {CameraLensPlayer,captureCameraLayout,captureCameraLens} from './camera-lens-player';
import {CameraMediaGate} from './camera-media-gate';
import {decodeCameraPacket} from './camera-packet';
import {CameraReplayBuffer,replayBufferedAhead} from './camera-replay-buffer';
import {CameraFrameClock,type CameraRecordingPoint} from './camera-frame-clock';
import {primaryCameraLens,rememberCameraLens} from './camera-lens-preferences';
import type {api} from './api';
import{button,element}from './ui/dom';
import {showToast} from './ui/toast';
import{icon,officialIcon}from './icons';
import{normalizeError,sameContext}from './logic';
import{capabilityProperty}from './device-capabilities';
import{booleanValue}from './panel-layout';
import{CameraAudio}from './camera-audio';
import{CameraBrowser}from './camera-browser';
import {cameraDate} from './camera-time';
import{CameraCare,type CareEvent}from './camera-care';
import{rememberedCameraQuality,cameraQualityOptions,cameraQualityButtonLabel,type CameraDecodedSize,type CameraQualitySizes}from './camera-quality';
import {CameraQualityReadings} from './camera-quality-readings';
import {cameraConnectDots,cameraIcon,cameraTool as tool,cameraReplaySeek,cameraReplayTimeline,layoutCameraLenses,paintReplayPause,paintReplayRate,renderCameraQualityDialog,cameraConnectionLabels,renderCameraConnectionDialog} from './ui/camera-control-view';
import{isCloudDoorbell}from './doorbell';
import type{AppError,Device,DeviceContext,DevicePanel,Property}from './types';
import {CAMERA_READ_BATCH} from './camera-types';
import type{CameraFeatures,CameraOperation,CameraClip,CameraPower,CameraAuxSnapshot,CameraEvent,CameraMediaEvidence,SavedCameraMedia,CameraConnectionPreference}from './camera-types';
export type CameraSource=Pick<typeof api,'cameraFeatures'|'startCamera'|'stopCamera'|'readCamera'|'cameraCommand'|'cameraMicrophone'|'cameraScreenshot'|
 'cameraPower'|'changeCameraPower'|'cameraAuxiliary'|'changeCameraAuxiliary'|
 'cameraCare'|'cameraCareVideo'|'cameraCareThumbnail'|'saveCloudVideo'>&Partial<Pick<typeof api,'focusCameraView'|'returnCameraMini'>>&{monitor?:boolean;miniLens?:number;feedbackMonitor?:()=>{viewerId:string;revision:number}|undefined;reopenQuality?:()=>void};
import './camera-player.css';
import {CloudVideoControls} from './ui/cloud-video-controls';
import {CameraLiveToolbar} from './ui/camera-live-toolbar';
import {cameraFillLightIcon} from './ui/camera-fill-light';
import {cameraStatusIcon} from './ui/camera-status-icons';
import {cameraOutlineIcon} from './ui/camera-outline-icons';
import {cameraSoundIcon} from './ui/camera-sound-icons';
import {showCameraMediaSaved,clearCameraMediaToast} from './ui/camera-media-toast';
import {cameraTalkingStatus} from './ui/camera-talking-status';
import {CameraFullscreenZoom} from './ui/camera-fullscreen-zoom';
import {nativeFullscreen} from './desktop-fullscreen';
export {cameraPageEligible} from './camera-eligibility';
import type {CameraCardHandoff} from './ui/camera-card';

export interface CameraPageData{
 openMini?:(context:DeviceContext,sessionId:string,quality:string,listening:boolean,lensId:number)=>Promise<void>;
 pauseOnOpen?:boolean;takeGesture?:()=>boolean;panel?:DevicePanel;loading?:boolean;cached?:boolean;busy?:boolean;error?:string;power?:(property:Property,value:boolean)=>Promise<void>;handoff?:CameraCardHandoff}
export interface CameraFrameNotice{lensId:number;count:number}
type CameraView='live'|'playback'|'care';
const recordingFailures=new Set(['recordingCodecChanged','recordingLimit','recordingBackpressure','mediaSaveFailed','recordingEmpty']);
/** One owner keeps video, overlays and audio alive across state polling. */
export class CameraPlayer{
 private frames=new CameraFrameWatchdog(()=>{
  if(this.browserView==='live'&&!this.clip&&!this.cloudEvent&&!this.player?.awaitingFirstFrame&&!this.primaryPresentationHidden){
   const message='此镜头暂未返回画面';
   this.failPrimary(message,{kind:'videoFrameTimeout',message,retryable:true},!this.primaryRecovery.waitingForManualFrame);
  }
 });
 private streamRetry=new CameraStreamRetry();
 private model='';private lastPower?:boolean;private externalError?:string;
 readonly stage=element('div','device-stage');
 readonly video=document.createElement('video');private state=element('p','camera-state');private name=element('h2');
 private receiveRate=element('span','camera-receive-rate','0 KB/S');
 private receiveRoute=element('span','camera-receive-route');
 private connectionStatus=element('div','camera-connection-status',this.receiveRate,this.receiveRoute);
 private nameBlock=element('div','camera-device-name',this.name,this.connectionStatus);
 private connectionPreference:CameraConnectionPreference='auto';
 private viewport=element('div','camera-video-viewport');private overlay=element('div','camera-video-overlay');private dots=cameraConnectDots();
 private handoffFrame?:HTMLCanvasElement;
 private usedHandoff?:CameraCardHandoff;
 private lensDeck=element('div','camera-lens-deck');private secondary?:CameraLensPlayer;private selectedLens=0;private lensChoiceVersion=0;private lensPreferenceKey='';private monitorPresentation=false;
 private touchTools=playbackTools(this.lensDeck,()=>!this.monitorPresentation);
 private zoom=new CameraFullscreenZoom(this.stage,()=>{
  const full=document.fullscreenElement;
  if(full===this.viewport)return this.video;
  if(this.secondary?.viewport===full)return this.secondary?.video;
  if(this.widgetFullscreenExit&&nativeFullscreen())return this.primaryVideo;
 },()=>this.touchTools.show());
 private monitorDeviceUnavailable=false;
 private monitorLensHost?:HTMLElement;
 private swap=button('','camera-lens-swap',()=>this.swapLens());
 private secondaryTools?:CameraLiveToolbar;
 private primaryLiveQuality?:string;
 private qualityReadings=new CameraQualityReadings();
 private liveActions=element('div','camera-live-actions camera-toolbar-motion');private outsideTools=element('div','camera-tool-actions');private fullscreenAudio=element('div','camera-fullscreen-audio');private controlsDual?:boolean;
 private recordingLens?:number;
 private recordingPending=0;private mediaGate=new CameraMediaGate();private primaryMediaKey?:string;private replayBuffer=new CameraReplayBuffer();private replayTimer?:ReturnType<typeof setInterval>;
 private frameClock=new CameraFrameClock();private lastRecordingPoint:CameraRecordingPoint={};
 private recordingBadge=element('div','camera-recording-status');private recordingSince=0;private recordingTimer?:ReturnType<typeof setInterval>;private savedRecordingId='';
 private talkingBadge=cameraTalkingStatus();
 private auxiliary?:CameraAuxSnapshot;private auxiliaryBusy=false;private auxiliarySettling=false;
 private auxiliaryVersion=0;private optionAnchor?:HTMLButtonElement;
 private qualityHost?:HTMLElement;
 private connectionDialog=false;
 private connectionSelectable=false;
 private alarmButton=tool('警报','warning',()=>{void this.changeAuxiliary('alarm');});private lightButton=tool('补光灯','light',()=>{void this.changeAuxiliary('light');});
 private playingElsewhere=false;
 private attempt=new CameraAttempt();
 private finishObservation?:()=>void;
 private observeStart(context:DeviceContext):void{
  this.finishObservation?.();this.attempt.begin();
  const member=this.source.feedbackMonitor?.();
  if(this.source.monitor&&!member)return;
  this.finishObservation=watchCamera(member?{monitor:{...context,...member}}:{target:{...context}},this.attempt,
   ()=>[undefined,this.secondary?.playback]);
 }
 private sharedViewing=false;
 private cloudLive=false;
 private closeDiagnostic?:()=>boolean;
 private diagnosticButton=button('脱敏诊断','camera-retry camera-diagnostic-export',()=>{void this.previewDiagnostic();});
 private waitingForPlay=false;
 private retry=button('重新连接','camera-retry',()=>{void this.retryConnection();});
 private powerButton=tool('休眠摄像机','power',()=>{void this.changePower();});private soundButton=tool('打开声音','volume-off',()=>{void this.toggleSound();});
 private wake=button('唤醒摄像机','camera-retry camera-wake',()=>{void this.changePower(true);});
 private powerSnapshot?:CameraPower;private powerTimer?:ReturnType<typeof setTimeout>;private powerEpoch=0;private powerActive=false;private powerReading=false;private preparedPower=false;private powerReadVersion=0;private auxiliaryReadVersion=0;
 private qualityButton=button('高清','camera-icon-button camera-quality-button',()=>this.openQuality(this.qualityButton));
 private connectionButton=button('','camera-icon-button camera-connection-button',()=>this.openConnection(this.connectionButton));
 private talkButton=tool('开始通话','microphone',()=>{void this.toggleTalk();});private shotButton=tool('截图','camera',()=>{void this.snapshot(this.dualLive()?0:undefined);});private recordButton=tool('开始录像','video',()=>{void this.toggleRecord(this.dualLive()?0:undefined);});private ptzButton=tool('云台控制','ptz',()=>{this.ptzPanel.hidden=!this.ptzPanel.hidden;this.ptzButton.setAttribute('aria-pressed',String(!this.ptzPanel.hidden));});
 private talkGlyph=element('span','camera-talk-glyph');private speaking=false;
 private secondaryShot=tool('截图','camera',()=>{if(this.secondary)void this.snapshot(this.secondary.lensId);});private secondaryRecord=tool('开始录像','video',()=>{if(this.secondary)void this.toggleRecord(this.secondary.lensId);});
 private fullscreenButton=tool('全屏','fullscreen',()=>this.toggleLensFullscreen(this.viewport));
 private replayShot=tool('回看截图','camera',()=>{void this.snapshot();});private replaySound=tool('打开声音','volume-off',()=>{void this.toggleSound();});
 private replayRecord=tool('开始回看录像','video',()=>{void this.toggleRecord();});
 private replayFullscreen=tool('回看全屏','fullscreen',()=>this.toggleLensFullscreen(this.viewport));
 private playbackRate=1;private rateButton=button('','camera-playback-rate',()=>{void this.cycleRate();});
 private playbackButton=button('回看','camera-playback-entry',()=>{void this.openPlayback();},'play');
 private careButton=button('看家助手','camera-care-entry camera-playback-entry',()=>{void this.openCare();},'shield');
 private qualityPanel=element('div','camera-quality-modal');private ptzPanel=element('div','camera-ptz-panel');private browser=new CameraBrowser((clip,offset)=>{void this.selectClip(clip,offset);},album=>this.albumChanged(album),()=>this.clearPlayback(),clips=>this.loadAlbumThumbnails(clips));private playbackPanel=this.browser.root;private care=new CameraCare(date=>{void this.openCare(date);},event=>{void this.playCare(event);},(c,date,id)=>this.source.cameraCareThumbnail(c,date,id));private carePanel=this.care.root;private careEpoch=0;private careDate='';private cloudEvent?:CareEvent;
 private albumAbort?:AbortController;private albumTask?:Promise<void>;private albumRestore?:{clip:CameraClip;offset:number;speed:number;paused:boolean};private pendingClip?:{clip:CameraClip;offset:number;speed:number;paused:boolean};private clipTask?:Promise<void>;private albumRate?:number;private clipSelection=0;private previewFrame?:{key:string;resolve:()=>void};
 private cloudSequence=new CloudVideoSequence(this.video,message=>this.cloudFailure(message),waiting=>this.setState(waiting?'decoder-wait':'waiting-frame',waiting?DECODER_WAITING:'等待画面…'));private cloudControls=new CloudVideoControls(this.video,this.viewport,message=>{this.setMessage(message);},async()=>{if(this.context&&this.cloudEvent)return this.source.saveCloudVideo(this.context,this.careDate,this.cloudEvent.id);},this.cloudSequence,message=>this.cloudFailure(message));
 private miniPending=false;
 private miniReturnArmed=false;
 private returningMini?:string;
 private miniButton=button('','page-icon-button camera-mini-open',()=>{void this.openMini();});
 private headerTitle=element('div','device-page-title');private browserView:CameraView='live';
 private diagnostic='';
 private clip?:CameraClip;private playbackTask?:Promise<void>;private replayEmpty=false;
 private replayResult?:'ended'|'failed';
 private replayRecoveryOffset?:number;
 private seek=cameraReplaySeek(seconds=>{if(this.clip)void this.selectClip(this.clip,seconds);});private playbackPause=button('','camera-replay-pause',()=>{void this.togglePlayback();});private thumbnailKey='';
 private sessionTutkVersion?:number;
 private liveControls=sessionControls();
 private player?:NativeVideoPlayer;private primaryRecovery=new CameraLensRecovery();private context?:DeviceContext;private data:CameraPageData={};private features?:CameraFeatures;private featureLoad?:Promise<CameraFeatures|undefined>;private session?:string;private epoch=0;private timer?:ReturnType<typeof setTimeout>;
 private primaryRetryable=false;
 private powerOps=new PropertyOperations((_key,value)=>this.powerRequest(value===true,false),(_key,value)=>this.powerRequest(value===true,true),()=>{if(this.powerValue()===false&&this.busy){this.stop();this.setState('stopped','摄像机休眠中');}this.updateButtons();});
 private auxiliaryOps=new PropertyOperations((key,value)=>this.auxiliaryRequest(key as 'alarm'|'light',value===true,false),(key,value)=>this.auxiliaryRequest(key as 'alarm'|'light',value===true,true),()=>this.updateAuxiliary());
 private get powerChanging(){return this.powerOps.pendingCount>0;}
 private qualityOps=new PropertyOperations((_key,value)=>this.submitQuality(String(value)),async()=>({outcome:'pending',message:'画质切换待确认'}),()=>{this.renderQuality();this.updateButtons();});
 private frameRequest?:number;private busy=false;private online=false;private stopping?:Promise<void>;private starting?:Promise<string>;private openingRequest?:string;private autoAttempted=false;private operation=false;private listening=false;private soundPending=false;private soundEpoch=0;private soundTask?:{enabled:boolean;promise:Promise<void>};private talking=false;private recording=false;private audio=new CameraAudio();private quality='auto';private mounted=false;
 constructor(private back:()=>void,private source:CameraSource,private failed:(issue?:AppError)=>void=()=>{}){
  this.viewport.tabIndex=0;this.viewport.setAttribute('aria-label','摄像机视频及播放工具');
  this.updateReceiveRoute();
  this.monitorPresentation=!!source.monitor;this.lensDeck.append(this.viewport);this.swap.hidden=true;this.swap.setAttribute('aria-label','切换主副镜头');for(const event of ['dblclick','pointerdown','click']as const)this.swap.addEventListener(event,e=>e.stopPropagation());
  this.alarmButton.replaceChildren(officialIcon('camera:alarm'));this.lightButton.replaceChildren(cameraFillLightIcon());this.alarmButton.hidden=this.lightButton.hidden=true;
  setMediaContext(this.video,()=>this.context);
  mediaView(this.video).muted=true;this.video.autoplay=true;this.video.playsInline=true;this.video.setAttribute('aria-label','摄像机实时画面');
  this.retry.hidden=this.wake.hidden=this.diagnosticButton.hidden=true;this.overlay.append(this.dots,this.state,this.retry,this.wake,this.diagnosticButton);this.state.setAttribute('role','status');
  this.liveActions.append(this.powerButton,this.soundButton,this.qualityButton,this.connectionButton,this.fullscreenButton);this.viewport.append(this.video,this.overlay,this.liveActions);
  this.fullscreenAudio.setAttribute('role','group');this.fullscreenAudio.setAttribute('aria-label','摄像机声音与通话');
  const page=element('section','device-page page-camera');page.dataset.presentationTemplate='camera';
  const backButton=tool('返回家庭','back',()=>{if(this.browser.closeAlbum())return;if(this.browserView!=='live'){void this.returnLive();}else this.back();});backButton.className='page-icon-button';
  this.talkGlyph.append(...this.talkButton.childNodes);this.talkButton.replaceChildren(this.talkGlyph);
  const tools=this.outsideTools;tools.append(this.talkButton,this.shotButton,this.recordButton,this.alarmButton,this.lightButton,this.ptzButton);
  this.playbackButton.querySelector('svg')?.replaceWith(cameraIcon('play'));this.careButton.querySelector('svg')?.replaceWith(officialIcon('camera:ai'));this.playbackButton.append(icon('chevron','camera-entry-arrow'));
  this.qualityPanel.hidden=this.ptzPanel.hidden=true;
  this.qualityButton.setAttribute('aria-haspopup','dialog');this.qualityButton.setAttribute('aria-expanded','false');
  this.connectionButton.setAttribute('aria-haspopup','dialog');this.connectionButton.setAttribute('aria-expanded','false');
  this.connectionButton.hidden=!!source.monitor;this.connectionStatus.hidden=!!source.monitor;this.renderConnectionButton();
  dismissOnBackdrop(this.qualityPanel,()=>this.closeCameraOptions());this.qualityPanel.addEventListener('keydown',e=>{if(e.key==='Escape'){e.preventDefault();e.stopPropagation();this.closeCameraOptions();}});
  const pad=element('div','camera-ptz-pad',officialIcon('camera:ptz-pad'));
  for(const [direction,label] of [['up','向上'],['left','向左'],['right','向右'],['down','向下']] as const){
   const b=button('','camera-ptz-direction',()=>{
    if(this.ptzButton.disabled||this.ptzPanel.hidden)return;
    void this.command({kind:'ptz',direction},false,false);
   });
   b.addEventListener('keydown',event=>{
    if(event.repeat&&(event.key==='Enter'||event.key===' '))event.preventDefault();
   });
   b.dataset.direction=direction;b.setAttribute('aria-label',label);pad.append(b);
  }
  this.ptzPanel.append(pad);
  this.seek.hidden=true;
  const replayRecord=this.replayRecord;
  this.replayShot.replaceChildren(cameraOutlineIcon('snapshot'));replayRecord.replaceChildren(cameraOutlineIcon('record'));
  const rate=this.rateButton;this.renderRate();
  this.renderPlaybackToggle();this.viewport.append(this.playbackPause,cameraReplayTimeline(this.seek,this.replayShot,replayRecord,rate,this.replaySound,this.replayFullscreen));
  this.viewport.append(this.cloudControls.root,this.cloudControls.top);
  this.miniButton.setAttribute('aria-label','小窗模式');
  this.miniButton.innerHTML='<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2.5"/><rect x="11" y="11" width="8" height="6" rx="1.2" fill="currentColor" stroke="none"/></svg>';
  this.qualityHost=page;page.append(element('header','device-page-header',backButton,this.headerTitle),element('div','device-page-scroll device-controls-region',element('div','camera-live-card',this.lensDeck,tools),this.ptzPanel,element('div','camera-page-footer',this.playbackButton,this.careButton),this.playbackPanel,this.carePanel),this.qualityPanel);this.stage.append(page);
  this.video.addEventListener('loadedmetadata',()=>this.updateVideoAspect());
  for(const event of ['play','pause'])this.video.addEventListener(event,()=>{if(!this.operation)this.syncCloudSelection();});

  this.video.addEventListener('ended',()=>{
   if(this.cloudEvent&&this.cloudSequence.ended){this.clipPaused=true;this.renderPlaybackToggle();this.care.select(this.cloudEvent.id,false);}
   if(this.clip&&!this.switchingMedia&&!this.operation&&mediaView(this.video).ended)this.finishReplay();
  });
  this.video.addEventListener('timeupdate',()=>{if(this.clip&&!this.pendingClip&&this.stage.dataset.cameraAlbum!=='true'&&!this.seek.matches(':active')){const offset=this.replayPosition();this.seek.value=String(offset);this.browser.position(this.clip,offset);}});
  this.showView('live');this.updateButtons();
 }
 get primaryLensId():number{return this.splitMonitorHost?0:this.selectedLens;}
 get qualityProfiles():CameraFeatures['qualities']{return this.features?.qualities??[];}
 get canStepMonitorLens():boolean{
  return !!this.session&&this.busy&&!this.stopping&&!this.operation&&!this.videoOnly&&this.controls.mode==='live'
   &&canMoveLens(this.features,this.primaryLensId,this.liveControls);
 }
 get canSwitchLiveQuality():boolean{return !this.sharedViewing&&!this.cloudLive&&this.sessionTutkVersion!==18;}
 get videoOnly():boolean{return this.cloudLive||this.sharedViewing;}
 applySessionTransport(evidence?:CameraMediaEvidence):void{
  const selectable=evidence?.protocolId===4;
  const connectionChanged=this.connectionSelectable!==selectable;
  this.connectionSelectable=selectable;
  this.updateReceiveRoute(evidence?.route);
  const version=evidence?.protocolId===1?evidence.tutkVersion:undefined;
  const cloudLive=evidence?.route==='cloud'&&evidence.videoOnly===true;
  const controls=sessionControls(evidence);
  if(!connectionChanged&&this.sessionTutkVersion===version&&this.cloudLive===cloudLive&&this.liveControls.talk===controls.talk&&this.liveControls.ptz===controls.ptz)return;
  this.liveControls=controls;
  if(!controls.talk&&(this.talking||this.talkPending))void this.endTalk();
  this.cloudLive=cloudLive;
  this.sessionTutkVersion=version;
  if(!this.canSwitchLiveQuality)this.closeCameraOptions();
  this.updateButtons();
 }
 qualitySizes(lensId=this.selectedLens):CameraQualitySizes{return this.qualityReadings.sizes(lensId);}
 qualityButtonLabel(id=this.quality):string{return cameraQualityButtonLabel(this.qualityProfiles,id,this.qualitySizes());}
 beginQualityChange(quality:string):void{this.qualityReadings.begin(quality);this.updateQualityLabels();}
 confirmQualityChange(quality:string):void{
  this.qualityReadings.confirm(quality);
  if(this.quality!==quality){this.primaryRecovery.newCycle();this.secondary?.recovery.newCycle();}
 }
 cancelQualityChange():void{this.qualityReadings.cancel();this.updateQualityLabels();}
 private get displayedQuality():string{const value=this.qualityOps.display('quality',this.quality).value;return typeof value==='string'?value:this.quality;}
 private updateQualityLabels():void{
  const label=this.qualityButtonLabel(this.displayedQuality),span=this.qualityButton.querySelector('span');
  if(span){if(span.textContent!==label)span.textContent=label;}else this.qualityButton.replaceChildren(element('span','',label));
  const title=`切换画质：${label}`;if((this.qualityButton.getAttribute('aria-description')??'')!==title)this.qualityButton.setAttribute('aria-description',title);if(this.qualityButton.getAttribute('aria-label')!==title)this.qualityButton.setAttribute('aria-label',title);
  if(!this.qualityPanel.hidden&&!this.connectionDialog){
   const lens=this.optionAnchor&&this.secondaryTools?.root.contains(this.optionAnchor)?this.secondary?.lensId??0:0;
   const options=cameraQualityOptions(this.qualityProfiles,this.qualitySizes(lens)),choices=[...this.qualityPanel.querySelectorAll<HTMLButtonElement>('[data-quality]')];
   if(options.length!==choices.length||options.some((q,i)=>q.id!==choices[i]?.dataset.quality)){
    this.renderQuality();
   }else for(const [i,choice]of choices.entries()){const q=options[i],reading=choice.querySelector('span'),checked=q.id===this.displayedQuality||q.aliases.includes(this.displayedQuality);if(reading&&reading.textContent!==q.label)reading.textContent=q.label;choice.setAttribute('aria-checked',String(checked));choice.setAttribute('aria-pressed',String(checked));}
  }
  this.secondaryTools?.sync();
 }
 private videoForLens(id:number):HTMLVideoElement|undefined{return id===0?this.video:this.secondary?.lensId===id?this.secondary.video:undefined;}
 private pointForLens(id:number):CameraRecordingPoint{if(!this.clip&&this.secondary?.lensId===id)return this.secondary.recordingPoint;return mediaView(this.video).readyState>=2?{...this.lastRecordingPoint,...this.frameClock.at(mediaView(this.video).currentTime)}:this.lastRecordingPoint;}
 private dualLive():boolean{return !!this.secondary&&this.browserView==='live'&&!this.clip&&!this.cloudEvent;}
 private arrangeControls(dual:boolean,fullscreen:Element|null):void{
  if(this.controlsDual===dual&&this.fullscreenAudio.parentElement===fullscreen)return;
  const active=document.activeElement;
  const focused=active instanceof HTMLElement&&(this.liveActions.contains(active)||this.outsideTools.contains(active)||this.fullscreenAudio.contains(active))?active:undefined;
  const live=[this.powerButton],outside=[];
  if(!fullscreen){outside.push(this.talkButton);(dual?outside:live).push(this.soundButton);}
  (dual?live:outside).push(this.shotButton,this.recordButton);
  this.liveActions.replaceChildren(...live,this.qualityButton,...(this.source.monitor?[]:[this.connectionButton]),this.fullscreenButton);
  this.outsideTools.replaceChildren(...outside,this.alarmButton,this.lightButton,this.ptzButton);
  if(fullscreen){this.fullscreenAudio.append(this.soundButton,this.talkButton);fullscreen.append(this.fullscreenAudio);}else this.fullscreenAudio.remove();
  this.liveActions.style.setProperty('--camera-live-tools',String(this.liveActions.childElementCount));if(focused?.isConnected)focused.focus({preventScroll:true});
  if(this.controlsDual!==dual){this.controlsDual=dual;this.stage.dataset.dualControls=String(dual);for(const b of [this.shotButton,this.recordButton,this.secondaryShot,this.secondaryRecord])delete b.dataset.mediaIcon;}
  this.renderSoundIcons();
 }
 get primaryVideo():HTMLVideoElement{return this.secondary&&this.dualLive()&&this.primaryLensId===this.secondary.lensId?this.secondary.video:this.video;}
 get primaryFramePresented():boolean{
  return this.primaryVideo===this.video?this.stage.dataset.videoState==='playing':this.secondary?.playing===true;
 }
 get primaryLensFailed():boolean{
  return (this.primaryVideo===this.video?this.stage:this.secondary?.viewport)?.dataset.videoState==='error';
 }
 get liveFramePresented():boolean{return this.stage.dataset.videoState==='playing'||this.secondary?.playing===true;}
 get hasDecodedVideo():boolean{return hasMediaFrame(this.video)||hasMediaFrame(this.secondary?.video);}
 private widgetFullscreenExit?:()=>void;
 setWidgetFullscreen(exit?:()=>void):void{
  this.widgetFullscreenExit=exit;
  this.stage.classList.toggle('camera-widget-expanded',!!exit);
  this.zoom.sync();
 }
 private toggleLensFullscreen(viewport:HTMLElement):void{if(this.widgetFullscreenExit){this.widgetFullscreenExit();return;}void(document.fullscreenElement===viewport?document.exitFullscreen():viewport.requestFullscreen()).catch(e=>this.showError(e));}
 private leaveLensFullscreen():void{const current=document.fullscreenElement;if(current&&(current===this.viewport||current===this.secondary?.viewport))void document.exitFullscreen().catch(()=>{});}
 screenshotPixels():string{return captureCameraLayout(this.lensDeck,this.secondary?[this.video,this.secondary.video]:[this.video]);}
 setMonitorPresentation(enabled:boolean):void{this.touchTools.clear();this.monitorPresentation=enabled;this.renderLenses();}
 setMonitorDeviceUnavailable(unavailable:boolean):void{
  if(this.monitorDeviceUnavailable===unavailable)return;
  this.monitorDeviceUnavailable=unavailable;this.updateStatusVisibility();
 }
 private get splitMonitorHost():HTMLElement|undefined{
  return this.monitorPresentation&&this.dualLive()?this.monitorLensHost:undefined;
 }
 get monitorSecondaryVideo():HTMLVideoElement|undefined{return this.splitMonitorHost?this.secondary?.video:undefined;}
 setMonitorLensHost(host?:HTMLElement):void{
  if(this.monitorLensHost===host)return;
  this.monitorLensHost=host;
  this.renderLenses();
 }
 private holdRecordingChange():()=>void{const epoch=this.epoch;this.recordingPending++;this.updateButtons();let released=false;return()=>{if(released)return;released=true;if(epoch===this.epoch){this.recordingPending=Math.max(0,this.recordingPending-1);this.updateButtons();}};}
 private renderLenses():void{
  const dual=this.dualLive(),full=document.fullscreenElement;
  const fullscreenLens=full===this.viewport||full===this.secondary?.viewport?full:null;
  this.arrangeControls(dual,this.browserView==='live'&&!this.clip&&!this.cloudEvent?fullscreenLens:null);
  const splitHost=this.splitMonitorHost,selected=this.primaryLensId,secondary=this.secondary?.viewport;
  // Both lenses are visible in a stacked detail view. Reordering them cannot
  // change which physical lens the device's direction command moves.
  const motorLens=dual&&!splitHost?0:selected;
  const allowPtz=!this.monitorPresentation&&!!this.session&&this.busy&&!this.stopping&&!this.sharedViewing&&!this.cloudLive
   &&!this.clip&&!this.cloudEvent&&canMoveLens(this.features,motorLens,this.liveControls);
  this.ptzButton.disabled=!allowPtz;
  if(!allowPtz&&!this.ptzPanel.hidden){
   this.ptzPanel.hidden=true;
   this.ptzButton.setAttribute('aria-pressed','false');
  }
  for(const direction of this.ptzPanel.querySelectorAll<HTMLButtonElement>('.camera-ptz-direction'))direction.disabled=!allowPtz;
  if(secondary){
   const host=splitHost??this.lensDeck;
   if(secondary.parentElement!==host){
    // Move the existing video and its decoder surface together.
    const target=host as HTMLElement & {moveBefore?:(node:Node,child:Node|null)=>void};
    if(secondary.isConnected&&host.isConnected&&target.moveBefore)target.moveBefore(secondary,null);
    else{host.append(secondary);this.secondary?.resumeAfterMove();}
   }
   secondary.tabIndex=splitHost?-1:0;
   if(splitHost){secondary.hidden=false;secondary.dataset.primary='true';}
  }
  const inset=selected===0?this.secondary?.video:this.video;
  const size=inset&&mediaView(inset);
  layoutCameraLenses(this.lensDeck,this.viewport,splitHost?undefined:secondary,{dual:dual&&!splitHost,pip:this.monitorPresentation,selected,secondaryId:this.secondary?.lensId,
   insetRatio:size&&size.videoWidth>0&&size.videoHeight>0?`${size.videoWidth}/${size.videoHeight}`:undefined});
  this.swap.hidden=!dual||!this.monitorPresentation||!!splitHost;this.swap.disabled=this.recording||this.operation||this.recordingPending>0;
  const owner=this.recordingLens??selected,target=!this.clip&&!this.cloudEvent&&this.secondary&&owner===this.secondary.lensId?this.secondary.viewport:this.viewport;
  if(this.recordingBadge.parentElement!==target)target.append(this.recordingBadge);
  this.recordingBadge.hidden=!this.recording;
  const optionalInset=dual&&this.monitorPresentation&&!splitHost;
  const recordingLens=this.recording||this.recordingPending||this.operation&&this.recordingLens!==undefined?owner:undefined;
  const canWait=(lensId:number,viewport:HTMLElement)=>optionalInset&&selected!==lensId&&recordingLens!==lensId&&full!==viewport;
  setMediaInset(this.video,canWait(0,this.viewport));
  if(this.secondary)setMediaInset(this.secondary.video,canWait(this.secondary.lensId,this.secondary.viewport));
  const talkTarget=full===this.viewport||full===this.secondary?.viewport?full:this.secondary&&selected===this.secondary.lensId?this.secondary.viewport:this.viewport;
  if(talkTarget&&this.talkingBadge.parentElement!==talkTarget)talkTarget.append(this.talkingBadge);
  this.talkingBadge.hidden=!this.talking||this.talkPending;
  this.syncLensPresentation();
  this.updateStatusVisibility();
  this.zoom.sync();
 }
 private configureLenses():void{
  const lens=this.features?.lenses?.find(l=>l.id!==0);
  if(this.secondary?.lensId!==lens?.id){this.secondary?.dispose();this.secondary?.viewport.remove();this.secondary=undefined;
   this.secondaryTools=undefined;
   if(lens){this.secondary=new CameraLensPlayer(lens.id,stats=>{this.clearHandoffFrame(lens.id);this.observeQuality(lens.id,stats,String(this.secondary?.streamRevision??-1),this.secondary?.liveQuality);this.updateQualityLabels();if(this.miniReturnArmed&&stats.width&&stats.height)this.returnMiniOnFrame();this.stage.dispatchEvent(new CustomEvent<CameraFrameNotice>('camera-frame',{detail:{lensId:lens.id,count:stats.count}}));},issue=>{this.attempt.fail(issue,lens.id);this.clearHandoffFrame(lens.id);this.lensUnavailable(lens.id);});
    this.secondary.playback.changed=this.attempt.changed;
    setMediaContext(this.secondary.video,()=>this.context);this.secondary.video.setAttribute('aria-label',lens.label+'实时画面');this.secondary.viewport.tabIndex=0;this.secondary.viewport.setAttribute('aria-label',lens.label+'视频及播放工具');this.secondaryTools=new CameraLiveToolbar([
    {source:this.powerButton,press:()=>{void this.changePower();}},
    {node:this.secondaryShot},
    {node:this.secondaryRecord},
    {source:this.qualityButton,press:()=>this.openQuality(this.secondaryTools?.root.querySelector<HTMLButtonElement>('.camera-quality-button')??this.qualityButton)},
    ...(this.source.monitor?[]:[{source:this.connectionButton,press:()=>this.openConnection(this.secondaryTools?.root.querySelector<HTMLButtonElement>('.camera-connection-button')??this.connectionButton)}]),
    {source:this.fullscreenButton,press:()=>{if(this.secondary)this.toggleLensFullscreen(this.secondary.viewport);}},
   ]);for(const event of ['loadeddata','emptied'])this.secondary.video.addEventListener(event,()=>this.updateMediaButtons(!!this.session&&this.busy&&!this.stopping));this.secondaryTools.root.style.setProperty('--camera-live-tools',String(this.secondaryTools.root.childElementCount));this.secondary.viewport.append(this.secondaryTools.root);this.lensDeck.append(this.secondary.viewport);}
  }
  this.lensDeck.append(this.swap);this.renderLenses();
  const context=this.context,key=context?JSON.stringify([context.homeId,context.generation,context.did,this.features?.lenses?.map(l=>l.id)]):'';
  if(context&&this.secondary&&key!==this.lensPreferenceKey){this.lensPreferenceKey=key;const version=this.lensChoiceVersion;
   if(this.source.miniLens!==undefined){
    this.selectedLens=this.source.miniLens===this.secondary.lensId?this.source.miniLens:0;
    this.renderLenses();return;
   }
   void primaryCameraLens(context,this.features?.lenses?.map(l=>l.id)??[0]).then(id=>{if(sameContext(context,this.context)&&version===this.lensChoiceVersion&&!this.recording&&!this.recordingPending){this.selectedLens=id;this.renderLenses();}}).catch(e=>this.showError(e));
  }
 }
 private swapLens():void{if(!this.monitorPresentation||!this.secondary||this.recording||this.operation||this.recordingPending||this.browserView!=='live')return;this.selectedLens=this.selectedLens===0?this.secondary.lensId:0;++this.lensChoiceVersion;this.renderLenses();if(this.context&&this.source.miniLens===undefined)void rememberCameraLens({...this.context},this.selectedLens).catch(e=>this.showError(e));}
 private failPrimary(message:string,issue?:AppError,allowRecovery=issue?.retryable===true):void{
  if(this.clip){
   if(this.replayResult)return;
   const offset=this.replayPosition();
   this.cancelPlaybackSelection();this.finishReplay(message);
   this.releaseDecoder();this.clipOffset=offset;this.updateButtons();
   return;
  }
  if(!this.secondary||this.cloudEvent){this.fail(message,issue);return;}
  this.attempt.fail(issue);this.diagnosticButton.hidden=!issue;
  this.primaryRecovery.interrupted(allowRecovery);
  this.primaryMediaKey=undefined;this.releaseDecoder();this.clearHandoffFrame(0);
  this.frames.reset();this.setState('error',message);
  this.primaryRetryable=issue?.retryable===true;
  this.retry.hidden=!this.primaryRetryable;
  this.retry.textContent='重新播放';
  this.lensUnavailable(0);
 }
 private lensUnavailable(lensId:number):void{
  this.updateButtons();
  this.stage.dispatchEvent(new CustomEvent('camera-lens-unavailable',{detail:{lensId}}));
 }
 private liveFrameLost(message:string,issue?:AppError):void{
  this.failPrimary(message,issue??{kind:'videoFrameTimeout',message,retryable:true});
 }
 unavailable(state:string,issue?:AppError,observe=true):void{
  if(observe&&issue&&this.context){
   if(!this.finishObservation)this.observeStart(this.context);
   this.attempt.fail(issue);
  }const message=state==='closed'?'摄像机休眠中':state==='offline'?'摄像机离线':cameraViewMessage(issue,'无法连接摄像机。');this.secondary?.unavailable(message);this.updateQualityLabels();this.setState(state==='error'?'error':'stopped',message);this.retry.disabled=state!=='error';if(issue?.retryable===false&&issue.kind!=='cameraInUse')this.retry.hidden=true;}
 activatePower(active:boolean):void{
  if(this.powerActive===active&&(active||!this.powerReading))return;
  this.powerActive=active;this.powerOps.setActive(active);this.auxiliaryOps.setActive(active);++this.powerEpoch;this.powerReading=false;
  clearTimeout(this.powerTimer);this.powerTimer=undefined;
  if(active){
   if(this.preparedPower){this.preparedPower=false;this.schedulePowerRead();}
   else void this.refreshPower();
  }
 }
 private schedulePowerRead():void{
  if(this.powerActive&&!this.backgrounded&&this.stage.isConnected)
   this.powerTimer=setTimeout(()=>{this.powerTimer=undefined;void this.refreshPower();},5000);
 }
 private async refreshPower(prepare=false):Promise<void>{
  const context=this.context;
  if(!context||this.backgrounded||isCloudDoorbell(this.model)||this.powerReading||
    (!prepare&&(!this.powerActive||!this.stage.isConnected)))return;
  const epoch=++this.powerEpoch,powerVersion=this.powerOps.version;
  const current=()=>epoch===this.powerEpoch&&sameContext(context,this.context)&&(prepare||this.powerActive);
  this.powerReading=true;
  try{
   const state=await this.source.cameraPower(context);
   if(!current())return;
   if(!this.powerChanging){this.powerReadVersion=powerVersion;this.acceptPower(state);}
   if(this.auxiliaryBusy)return;
   const version=this.auxiliaryVersion,readVersion=this.auxiliaryOps.version;
   const auxiliary=await this.source.cameraAuxiliary(context);
   if(current()&&version===this.auxiliaryVersion&&!this.auxiliaryBusy){
    this.auxiliary=auxiliary;this.auxiliaryReadVersion=readVersion;this.auxiliarySettling=false;this.updateAuxiliary();
   }
  }catch(error){if(current()&&!this.powerSnapshot){const issue=normalizeError(error);this.setMessage(cameraViewMessage(issue,issue.message));}}
  finally{
   if(epoch===this.powerEpoch){
    this.powerReading=false;
    this.preparedPower=prepare;
    this.schedulePowerRead();
   }
  }
 }
 private acceptPower(state:CameraPower):void{
  const previous=this.powerSnapshot?.awake;this.powerSnapshot=state;
  if(this.powerValue()===false){if(this.busy)this.stop();this.setState('stopped','摄像机休眠中');}
  else if(!this.waitingForPlay&&this.powerValue()===true&&state.awake===true&&previous===false){this.autoAttempted=false;if(!this.source.monitor&&this.online&&!this.data.loading)void this.start();}
  this.updateButtons();
 }
 private updateAuxiliary():void{
  for(const kind of ['alarm','light']as const){
   const raw=this.auxiliary?.[kind],value=this.auxiliaryOps.display(kind,raw?.active??undefined,this.auxiliaryReadVersion).value,control=raw?{...raw,active:typeof value==='boolean'?value:raw.active}:undefined,b=kind==='alarm'?this.alarmButton:this.lightButton;
   b.hidden=!control?.supported;b.disabled=!control?.writable||control.active===null||!this.online||this.powerValue()===false;
   b.setAttribute('aria-pressed',String(control?.active===true));b.setAttribute('aria-busy',String(this.auxiliaryBusy||this.auxiliarySettling));
   b.setAttribute('aria-label',kind==='alarm'?(control?.active?'停止警报':'启动警报'):(control?.active?'关闭补光灯':'打开补光灯'));
  }
  this.outsideTools.style.setProperty('--camera-tools',String(isCloudDoorbell(this.model)?2:(this.dualLive()?3:4)+Number(!!this.auxiliary?.alarm.supported)+Number(!!this.auxiliary?.light.supported)));this.updateStatusIcons();
 }
 private updateStatusIcons():void{
  for(const [b,kind,active]of [[this.talkButton,'talk',this.talking],[this.lightButton,'light',this.lightButton.getAttribute('aria-pressed')==='true'],[this.alarmButton,'alarm',this.alarmButton.getAttribute('aria-pressed')==='true']]as const){
   const state=active?kind:'off';if(b.dataset.statusIcon===state)continue;b.dataset.statusIcon=state;
   const glyph=active?cameraStatusIcon(kind):kind==='light'?cameraFillLightIcon():officialIcon(kind==='talk'?'camera:microphone':'camera:alarm');
   if(kind==='talk')this.talkGlyph.replaceChildren(glyph);else b.replaceChildren(glyph);
  }
 }
 private updateTalkActivity():void{
  const speaking=this.talking&&this.audio.microphoneActive&&this.audio.microphoneSpeaking;
  if(speaking===this.speaking)return;this.speaking=speaking;this.talkButton.classList.toggle('is-speaking',speaking);this.emitAudioState();
 }
 private renderSoundIcons():void{
  for(const [b,outside]of [[this.soundButton,this.dualLive()||this.fullscreenAudio.contains(this.soundButton)],[this.replaySound,false]]as const){
   const kind=this.listening?'sound':'muted',key=`${outside?'outside':'inside'}-${kind}`;
   if(b.dataset.soundIcon!==key){b.dataset.soundIcon=key;b.replaceChildren(cameraSoundIcon(this.listening,outside));}
   b.setAttribute('aria-description',this.listening?'关闭声音':'打开声音');b.setAttribute('aria-label',(b.getAttribute('aria-description')??''));b.setAttribute('aria-pressed',String(this.listening));
  }
  this.emitAudioState();
 }
 private async auxiliaryRequest(kind:'alarm'|'light',on:boolean,read:boolean){
  const context=this.context,version=this.auxiliaryOps.version,expected=this.auxiliary?.[kind].active;
  if(!context||expected===null||expected===undefined)throw {kind:'staleContext',message:'摄像头状态尚未读取。'};
  const result=read?{report:await this.source.cameraAuxiliary(context),confirmed:false}:await this.source.changeCameraAuxiliary(context,kind,on,expected);
  if(context!==this.context)throw {kind:'staleContext',message:'摄像头已经切换。'};
  this.auxiliary=result.report;this.auxiliaryReadVersion=version;this.updateAuxiliary();
  return{outcome:result.report[kind].active===on?'confirmed' as const:'pending' as const,actual:result.report[kind].active??undefined,message:''};
 }
 private async changeAuxiliary(kind:'alarm'|'light'):Promise<void>{
  const control=this.auxiliary?.[kind],value=this.auxiliaryOps.display(kind,control?.active??undefined,this.auxiliaryReadVersion).value;
  if(!this.context||!control?.writable||typeof value!=='boolean'||!this.online||this.powerValue()===false)return;
  ++this.auxiliaryVersion;this.auxiliaryOps.write(kind,!value,control.active??value);
 }

 private placeCameraOverlays():void{
  const full=document.fullscreenElement,host=full===this.viewport||full===this.secondary?.viewport?full:this.qualityHost;
  if(host&&this.qualityPanel.parentElement!==host)host.append(this.qualityPanel);
  this.qualityPanel.classList.toggle('camera-quality-fullscreen',host===full);
  const statusHost=host===full&&full?full:this.nameBlock;
  if(this.connectionStatus.parentElement!==statusHost)statusHost.append(this.connectionStatus);
 }
 private closeCameraOptions(focus=true):void{
  const anchor=this.optionAnchor??this.qualityButton;
  this.qualityPanel.hidden=true;this.connectionDialog=false;
  for(const control of [this.qualityButton,this.connectionButton,anchor])control.setAttribute('aria-expanded','false');
  this.secondaryTools?.sync();
  if(focus){
   const toolbar=anchor.closest('.camera-live-actions');
   toolbar?.classList.add('camera-toolbar-focus');
   anchor.focus({preventScroll:true});
   toolbar?.classList.remove('camera-toolbar-focus');
  }
 }
 private fullscreenChanged=()=>{this.touchTools.clear();const open=!this.qualityPanel.hidden;this.closeCameraOptions(false);this.placeCameraOverlays();this.renderLenses();if(open&&(this.optionAnchor??this.qualityButton).isConnected)(this.optionAnchor??this.qualityButton).focus({preventScroll:true});};
 private openQuality(anchor:HTMLButtonElement):void{this.openCameraOptions(anchor,false);}
 private openConnection(anchor:HTMLButtonElement):void{if(this.canChangeConnection())this.openCameraOptions(anchor,true);}
 private openCameraOptions(anchor:HTMLButtonElement,connection:boolean):void{
  const closing=!this.qualityPanel.hidden&&anchor===this.optionAnchor;
  this.closeCameraOptions(closing);
  if(closing)return;
  this.optionAnchor=anchor;this.connectionDialog=connection;this.placeCameraOverlays();
  if(connection)renderCameraConnectionDialog(this.qualityPanel,this.connectionPreference,id=>{void this.changeConnection(id);});
  else this.renderQuality();
  this.qualityPanel.hidden=false;
  (connection?this.connectionButton:this.qualityButton).setAttribute('aria-expanded','true');
  anchor.setAttribute('aria-expanded','true');
  this.qualityPanel.querySelector<HTMLButtonElement>('[aria-checked=true]')?.focus();
 }
 private updateReceiveRoute(route?:CameraMediaEvidence['route']):void{
  const label=route==='lan'?'局域网直连':route==='punch'?'P2P 直连':route==='relay'?'中继':'';
  if(this.receiveRoute.textContent!==label)this.receiveRoute.textContent=label;
  this.receiveRoute.hidden=!label;
 }
 private renderConnectionButton():void{
  const label=cameraConnectionLabels[this.connectionPreference];
  this.connectionButton.replaceChildren(element('span','',this.connectionPreference==='auto'?'连接':label));
  this.connectionButton.setAttribute('aria-label',`连接方式：${label}`);
  this.secondaryTools?.sync();
 }
 private canChangeConnection():boolean{
  return !this.source.monitor&&this.connectionSelectable&&!this.sharedViewing&&!this.cloudLive&&!!this.context&&this.online&&this.powerValue()!==false&&!isCloudDoorbell(this.model)
   &&this.browserView==='live'&&!this.clip&&!this.cloudEvent&&!this.backgrounded&&!this.switchingMedia&&!this.protectedWork;
 }
 private async changeConnection(preference:CameraConnectionPreference):Promise<void>{
  this.closeCameraOptions();
  const context=this.context;
  if(!context||preference===this.connectionPreference||!this.canChangeConnection())return;
  this.connectionPreference=preference;
  this.renderConnectionButton();
  this.autoAttempted=true;
  this.cleanup();
  const epoch=this.epoch;
  try{await this.stopping;}
  catch(error){if(epoch===this.epoch)this.fail(normalizeError(error).message);return;}
  if(epoch===this.epoch&&sameContext(context,this.context)&&this.browserView==='live'&&!this.backgrounded)await this.start();
 }
 get controls(){return {recording:this.recording,recordingLens:this.recordingLens,quality:this.quality,mode:this.cloudEvent?'cloud':this.clip||this.replayEmpty?'playback':'live'};}
 get waitingForDecoder():boolean{return !!(this.dualLive()&&this.selectedLens===this.secondary?.lensId?this.secondary?.waitingForDecoder:this.player?.waitingForDecoder);}
 get acceleratedReplay():boolean{return !!this.clip&&this.playbackRate>1&&!this.replayResult;}
 private get recordingOrTalking():boolean{return this.recording||this.recordingPending>0||this.talking||this.talkPending;}
 get protectedWork():boolean{return this.recordingOrTalking||this.operation||this.listening||this.soundPending||!!this.starting||!!this.stopping||this.busy&&!this.session&&!this.cloudEvent||!mediaView(this.video).muted&&!mediaView(this.video).paused||this.cloudControls.blocksSuspension||this.powerOps.pendingCount>0||this.auxiliaryOps.pendingCount>0||this.qualityOps.pendingCount>0;}
 get blocksSuspension():boolean{return this.protectedWork||!this.resourceResume&&(!!this.session||this.busy);}
 get audioControls(){return {listening:this.listening,soundPending:this.soundPending,talking:this.talking,talkPending:this.talkPending,talkEpoch:this.talkEpoch,speaking:this.speaking,soundDisabled:this.soundButton.disabled,talkDisabled:this.talkButton.disabled,talkLabel:this.talkButton.getAttribute('aria-label')??'开始通话'};}
 private emitAudioState():void{this.stage.dispatchEvent(new CustomEvent('camera-audio-state'));}
 async stopTalk():Promise<void>{if(this.talking||this.talkPending)await this.endTalk();}
 syncControls(quality:string,recording:boolean,lensId?:number):void{const ownerChanged=recording&&lensId!==undefined&&this.recordingLens!==lensId;if(this.quality===quality&&this.recording===recording&&!ownerChanged)return;if(this.quality!==quality){this.confirmQualityChange(quality);this.quality=quality;this.renderQuality();}if(ownerChanged)this.recordingLens=lensId;this.setRecording(recording);}
 private recordingClock():string{const seconds=Math.floor(Math.max(0,performance.now()-this.recordingSince)/1000);return `${String(Math.floor(seconds/60)).padStart(2,'0')}:${String(seconds%60).padStart(2,'0')}`;}
 private updateRecordingBadge():void{this.recordingBadge.textContent=`正在录制 ${this.recordingClock()}`;this.recordingBadge.hidden=!this.recording;this.stage.dispatchEvent(new CustomEvent('camera-recording-state',{detail:{recording:this.recording,text:this.recordingBadge.textContent}}));}
 private setRecording(active:boolean,file?:SavedCameraMedia):void{
  if(active)this.recordingLens??=this.clip?.channel??this.selectedLens;
  else{this.recordingLens=undefined;}
  if(this.recording!==active){this.recording=active;if(this.recordingTimer)clearInterval(this.recordingTimer);this.recordingTimer=undefined;if(active){this.recordingSince=performance.now();if(!this.backgrounded)this.recordingTimer=setInterval(()=>this.updateRecordingBadge(),1000);}const glyph=officialIcon(active?'camera:recording':'camera:replay-record');if(active)glyph.setAttribute('viewBox','4 4 24 24');this.replayRecord.replaceChildren(glyph);this.replayRecord.setAttribute('aria-description',active?'结束录制':'开始回看录像');}
  this.updateRecordingBadge();this.updateButtons();
  if(file&&file.id!==this.savedRecordingId){this.savedRecordingId=file.id;this.showRecordingNotice(`录像已保存：${file.fileName}`,file);showCameraMediaSaved(this.stage,file);this.stage.dispatchEvent(new CustomEvent('camera-recording-saved',{detail:file}));}
 }
 private showRecordingNotice(message:string,_file?:SavedCameraMedia):void{this.setMessage(message);}
 async leaveDetail():Promise<void>{
  ++this.talkEpoch;this.audio.stopMicrophone();if(this.talking||this.talkPending)await this.endTalk();
  await this.soundTask?.promise;
  if(this.listening)await this.toggleSound();
  const deadline=performance.now()+30000;while(this.operation&&!this.cloudEvent&&performance.now()<deadline)await new Promise(r=>setTimeout(r,25));
  if(this.clip||this.cloudEvent||this.browserView!=='live')await this.returnLive();
  this.ptzPanel.hidden=true;this.closeCameraOptions(false);
 }
 dismissPopup():boolean{
  if(this.closeDiagnostic?.()||dismissCameraDatePicker(this.stage)||this.care.dismissFilter())return true;
  if(!this.qualityPanel.hidden){this.closeCameraOptions();return true;}
  if(!this.ptzPanel.hidden){this.ptzPanel.hidden=true;this.ptzButton.setAttribute('aria-pressed','false');this.ptzButton.focus({preventScroll:true});return true;}
  return false;
 }
 retryStream():void{this.autoAttempted=false;this.stop();}
 private switchingMedia=false;private modeTimer?:ReturnType<typeof setTimeout>;private mediaEpoch=0;private clipOffset=0;private clipPaused=false;private replayIntent=0;private talkEpoch=0;private talkPending=false;private talkRequested=false;
 private talkRevision?:number;
 private lastTalkStop=0;
 private blur=()=>{if(this.talking||this.talkPending&&this.audio.microphoneActive){this.setMessage('窗口失去焦点，通话已结束。');void this.endTalk();}};
 async prepareDetail(context:DeviceContext,device:Device,lensId?:number):Promise<void>{
  this.update(context,device,{loading:true});
  await this.prepareDetailControls();
  if(lensId!==undefined&&sameContext(this.context,context)&&this.features?.lenses?.some(lens=>lens.id===lensId)){
   this.selectedLens=lensId;++this.lensChoiceVersion;this.renderLenses();
  }
 }
 async prepareDetailControls():Promise<void>{
  await Promise.all([this.featureLoad,this.refreshPower(true)]);
 }
 update(context:DeviceContext,device:Device,data:CameraPageData={}):HTMLElement{
  // Overlap the feature download with independent panel/feature reads. No stream is opened here.
  if(!sameContext(this.context,context))void loadVideoEngine().catch(()=>{});
  const changed=!sameContext(this.context,context);if(changed){this.connectionPreference='auto';this.connectionSelectable=false;this.renderConnectionButton();this.selectedLens=0;this.lensPreferenceKey='';++this.lensChoiceVersion;this.auxiliary=undefined;this.auxiliarySettling=false;this.auxiliaryBusy=false;++this.auxiliaryVersion;this.secondaryTools=undefined;this.optionAnchor=undefined;this.secondary?.dispose();this.secondary?.viewport.remove();this.secondary=undefined;this.activatePower(false);this.powerSnapshot=undefined;this.powerOps.reset();this.auxiliaryOps.reset();this.stop();this.care.clear();this.context={...context};this.model=device.model;this.thumbnailKey='';this.lastPower=undefined;this.externalError=undefined;this.features=undefined;this.featureLoad=undefined;this.autoAttempted=false;this.quality=this.source.monitor?'sd':rememberedCameraQuality(context,device.model);this.qualityReadings.bind(context,device.model);this.qualityReadings.reset(this.quality);this.primaryMediaKey=undefined;this.switchingMedia=false;this.clip=undefined;this.ptzPanel.hidden=this.qualityPanel.hidden=true;this.showView('live');this.setMessage('');
   this.preparedPower=false;this.miniReturnArmed=false;
   void this.loadFeatures(context);
  }
  if(!this.mounted){window.addEventListener('blur',this.blur);window.addEventListener('desktop-fullscreen-state',this.fullscreenChanged);document.addEventListener('fullscreenchange',this.fullscreenChanged);this.mounted=true;}
  if(changed||data.pauseOnOpen!==this.data.pauseOnOpen)this.waitingForPlay=!!data.pauseOnOpen;
  this.data=data;this.online=device.online;this.name.textContent=device.name;
  const doorbell=isCloudDoorbell(this.model);if(changed)this.viewport.style.aspectRatio=doorbell?'4/3':'';this.stage.classList.toggle('doorbell-live',doorbell);this.stage.querySelector<HTMLElement>('.device-page')!.dataset.presentationTemplate=doorbell?'doorbell-live':'camera';
  for(const b of [this.powerButton,this.ptzButton,this.playbackButton,this.careButton,this.talkButton,this.qualityButton])b.hidden=doorbell;
  this.connectionButton.hidden=this.connectionStatus.hidden=doorbell||!!this.source.monitor;
  this.stage.querySelector<HTMLElement>('.camera-page-footer')!.hidden=doorbell;
  this.stage.querySelector<HTMLButtonElement>('.page-icon-button')!.setAttribute('aria-label',doorbell?'返回门铃':'返回家庭');if(doorbell)this.name.textContent='实时画面';
  if(data.error!==this.externalError){if(data.error)this.setMessage(data.error);else if(this.diagnostic===this.externalError)this.setMessage('');this.externalError=data.error;}
  const power=this.powerValue();if(this.lastPower===false&&power===true)this.autoAttempted=false;this.lastPower=power;
  if(!this.cloudEvent&&(!this.online||power===false)){
   if(this.busy)this.stop();
   if(!this.online){this.autoAttempted=false;this.streamRetry.reset();}
   this.setState('stopped',!this.online?'摄像机离线':'摄像机休眠中');
  }
  if(!this.source.monitor&&!isCloudDoorbell(this.model))queueMicrotask(()=>{if(this.stage.isConnected&&sameContext(this.context,context))this.activatePower(true);});
  this.updateButtons();
  const guard=import.meta.env.DEV?(window as Window&{__MIJIA_UI_TEST_GUARD?:{allowCameraAutoplay?:boolean}}).__MIJIA_UI_TEST_GUARD:undefined;
  const opening=!data.loading&&!!data.takeGesture?.()&&!this.source.monitor;
  if(opening&&(data.openMini||context.galleryId))this.miniReturnArmed=true;
  const gesture=opening&&!data.handoff;
  if(!data.pauseOnOpen&&!this.backgrounded&&!this.autoAttempted&&!data.loading&&this.online&&power!==false&&(!guard||guard.allowCameraAutoplay||this.source.monitor)){this.autoAttempted=true;queueMicrotask(()=>{if(this.stage.isConnected&&sameContext(this.context,context))void this.start(true,false,gesture);});}
  return this.stage;
 }
 private powerProperty():Property|undefined{return isCloudDoorbell(this.model)?undefined:capabilityProperty(this.data.panel,'camera-control.on');}
 private powerValue():boolean|undefined{const value=this.powerOps.display('power',this.powerSnapshot?this.powerSnapshot.awake??undefined:booleanValue(this.powerProperty()),this.powerReadVersion).value;return typeof value==='boolean'?value:undefined;}
 private updateMediaButtons(active:boolean):void{
  const dual=this.dualLive();
  for(const [record,shot,lensId]of [[this.recordButton,this.shotButton,0],[this.secondaryRecord,this.secondaryShot,this.secondary?.lensId]]as const){
   const recording=this.recording&&(!dual||lensId===this.recordingLens);
   const style=recording?'recording':dual?'outline':'solid';if(record.dataset.mediaIcon!==style){const glyph=recording?officialIcon('camera:recording'):dual?cameraOutlineIcon('record'):officialIcon('camera:record');if(recording)glyph.setAttribute('viewBox','4 4 24 24');record.replaceChildren(glyph);record.dataset.mediaIcon=style;}record.dataset.recording=String(recording);
   const shotStyle=dual?'outline':'solid';if(shot.dataset.mediaIcon!==shotStyle){shot.replaceChildren(dual?cameraOutlineIcon('snapshot'):officialIcon('camera:snapshot'));shot.dataset.mediaIcon=shotStyle;}
   record.setAttribute('aria-description',recording?'结束录像':'开始录像');record.setAttribute('aria-label',(record.getAttribute('aria-description')??''));record.setAttribute('aria-pressed',String(recording));
   if(dual&&lensId!==undefined){const ready=hasMediaFrame(this.videoForLens(lensId)),other=this.recording&&!recording;
    shot.disabled=!active||!ready||this.operation;
    record.disabled=this.sharedViewing||!active||this.operation||this.recordingPending>0||other||!this.recording&&!ready;
   }
  }
 }
 // Wait for a decoded live frame, including a secondary lens arriving first.
 // A card's frozen handoff image does not constitute a successful return.
 private returnMiniOnFrame():void{
  const {context,session}=this;
  if(!this.miniReturnArmed||!context||!session||this.stopping||this.backgrounded
    ||this.browserView!=='live'||this.clip||this.cloudEvent||this.switchingMedia||!this.stage.isConnected)return;
  this.miniReturnArmed=false;
  if(!this.sharedViewing||this.miniPending||!this.source.returnCameraMini)return;
  this.returningMini=session;this.syncMini();
  // A stale or protected viewer stays open and the detail remains a mirror.
  void this.source.returnCameraMini(context,session).catch(()=>{}).finally(()=>{
   if(this.returningMini!==session)return;
   this.returningMini=undefined;
   if(this.session===session)this.syncMini();
  });
 }
 private syncMini():void{
  const target=this.headerTitle.parentElement;
  if(!this.data.openMini||this.browserView!=='live'||!target){this.miniButton.remove();return;}
  if(this.miniButton.parentElement!==target)target.append(this.miniButton);
  this.miniButton.disabled=!this.online||!this.session||!this.primaryFramePresented||!this.hasDecodedVideo
    ||this.recordingOrTalking||this.miniPending||this.returningMini===this.session||!!this.stopping||!!this.starting||this.operation||this.soundPending||!!this.qualityOps.pendingCount;
 }
 private async openMini():Promise<void>{
  this.syncMini();
  const {context,session,epoch}=this;
  if(!this.data.openMini||!context||!session||this.miniButton.disabled||this.browserView!=='live')return;
  const current=()=>this.epoch===epoch&&this.session===session&&sameContext(context,this.context);
  this.miniPending=true;this.stage.inert=true;this.syncMini();
  try{
   await this.data.openMini(context,session,this.quality,this.listening,this.primaryLensId);
   if(current())this.back();
  }catch(error){if(current())showToast(this.stage,normalizeError(error).message,false);}
  finally{this.miniPending=false;this.stage.inert=false;this.syncMini();}
 }
 private updateButtons():void{
  this.syncMini();
  const active=!!this.session&&this.busy&&!this.stopping,power=this.powerValue(),canControl=active&&!this.sharedViewing&&!this.cloudLive;
  this.connectionButton.disabled=!this.canChangeConnection();
  const interactive=this.liveInteractive();
  this.player?.setLiveInteractive(interactive);
  this.secondary?.setLiveInteractive(interactive);
  const powerAllowed=!!this.data.power||!!this.powerSnapshot?.writable,powerDisabled=!this.online||!powerAllowed||power===undefined;
  this.powerButton.disabled=powerDisabled;this.powerButton.setAttribute('aria-label',power===false?'唤醒摄像机':'休眠摄像机');this.powerButton.setAttribute('aria-description',this.powerButton.getAttribute('aria-label')!);this.powerButton.setAttribute('aria-pressed',String(power===true));this.powerButton.setAttribute('aria-busy',String(this.powerChanging));
  this.wake.hidden=power!==false;this.wake.disabled=powerDisabled;
  this.soundButton.disabled=this.soundPending||(this.cloudEvent?mediaView(this.video).playbackRate:this.clip?this.playbackRate:1)!==1||!this.cloudEvent&&(!canControl||!this.features?.listen);this.soundButton.setAttribute('aria-busy',String(this.soundPending));this.qualityButton.disabled=!canControl||!this.canSwitchLiveQuality||!this.features?.qualities.length||this.recording||!!this.clip;
  this.talkButton.disabled=!canControl||!this.liveControls.talk||!this.features?.talk||!this.features.talkFormat||!!this.clip||!!this.cloudEvent||this.operation&&!this.talkPending&&!this.talking;
  this.shotButton.disabled=!active||!this.hasDecodedVideo||this.operation;this.recordButton.disabled=!canControl||this.operation||this.recordingPending>0||(!this.recording&&(!hasMediaFrame(this.primaryVideo)||!!this.clip));
  this.playbackButton.disabled=!canControl||this.sessionTutkVersion!==undefined||!this.features?.playback||this.recordingOrTalking||this.operation;
  this.careButton.disabled=!this.context||this.recordingOrTalking||this.features?.care!==true;
  this.replayShot.disabled=!this.clip||!active||mediaView(this.video).readyState<2||this.operation;
  this.replaySound.disabled=!this.clip||this.soundButton.disabled;this.replayFullscreen.disabled=!this.clip;
  this.seek.disabled=!this.clip||this.operation||this.recording||this.recordingPending>0;
  this.replayRecord.disabled=!active||!this.clip||this.operation||this.recordingPending>0||(!this.recording&&(mediaView(this.video).readyState<2||this.clipPaused));this.replayRecord.setAttribute('aria-label',this.recording?'结束回看录像':'开始回看录像');this.replayRecord.setAttribute('aria-pressed',String(this.recording));
  this.playbackPanel.inert=this.recording||this.recordingPending>0||this.recordingLens!==undefined;
  this.rateButton.disabled=!active||!this.clip||this.operation||this.recording||this.soundPending;
  this.playbackPause.disabled=(!active||!this.clip)&&!this.cloudEvent||mediaView(this.video).readyState<2||this.operation||this.recording;this.stage.dataset.playbackPaused=String(this.clipPaused);
  this.talkButton.setAttribute('aria-pressed',String(this.talking));this.talkButton.setAttribute('aria-label',this.talkPending?'正在建立通话，点击取消':this.talking?'结束通话':'开始通话');this.talkButton.setAttribute('aria-description',this.talkButton.getAttribute('aria-label')!);this.talkButton.dataset.pending=String(this.talkPending);
  this.updateTalkActivity();this.renderLenses();this.updateAuxiliary();this.updateMediaButtons(active);
  if(this.waitingForPlay&&this.browserView==='live'&&this.online&&power!==false&&!this.busy){
   this.setState('stopped','');
   this.retry.textContent='播放';
  }
  this.retry.disabled=this.cloudEvent?this.operation:!!this.stopping||!this.online||this.waitingForPlay&&!!this.data.loading;
  this.updateQualityLabels();
  this.emitAudioState();
 }
 private liveInteractive():boolean{return this.listening||this.soundPending||this.talking||this.talkPending;}
 private updateStatusVisibility():void{
  const wallStatus=this.monitorPresentation&&this.monitorDeviceUnavailable;
  this.overlay.hidden=wallStatus||this.stage.dataset.videoState==='playing'||this.handoffFrame?.parentElement===this.viewport;
  this.secondary?.setStatusVisible(!wallStatus||!!this.splitMonitorHost);
 }
 private setState(state:string,message:string):void{
  const loading=['connecting','waiting-frame','decoder-wait'].includes(state);
  const caption=loading||message==='已停止'?'':message;
  this.stage.dataset.videoState=state;
  this.dots.hidden=!loading;
  if(loading&&this.dots.getAttribute('aria-label')!==message)this.dots.setAttribute('aria-label',message);
  this.state.hidden=!caption;
  if(this.state.textContent!==caption)this.state.textContent=caption;
  this.updateStatusVisibility();
  this.retry.textContent=this.cloudEvent||this.browserView==='playback'?'重试':'重新连接';
  this.retry.hidden=this.cloudEvent?state!=='error':!['error','stopped'].includes(state)||this.powerValue()===false||!this.online;
 }
 private setMessage(message:string):void{this.diagnostic=message;this.stage.setAttribute('aria-description',message);}
 private showError(error:unknown):void{const issue=normalizeError(error);if(issue.kind==='cameraOperationRejected')return;this.setMessage(cameraViewMessage(issue,issue.message));}
 private cancelPlaybackSelection():void{
  this.albumAbort?.abort();this.albumRestore=this.pendingClip=undefined;this.albumRate=undefined;++this.clipSelection;
  this.replayResult=undefined;this.replayRecoveryOffset=undefined;
  clearTimeout(this.modeTimer);this.modeTimer=undefined;
 }
 private clearPlayback():void{
  this.cancelPlaybackSelection();
  if(!this.replayEmpty){
   this.replayEmpty=true;this.clip=undefined;this.clipOffset=0;this.clipPaused=true;
   this.switchingMedia=false;this.mediaGate.reset();this.primaryMediaKey=undefined;
   this.frames.reset();this.replayBuffer.reset();this.frameClock.reset();this.lastRecordingPoint={};
   clearInterval(this.replayTimer);this.replayTimer=undefined;
   this.releaseDecoder();this.audio.clearPlayback();
   this.syncReplayAudio(true);
   this.seek.max=this.seek.value='0';this.renderPlaybackToggle();
  }
  this.stage.dataset.videoMode='playback';
  this.setState('stopped','此日期没有存储卡录像。');this.updateButtons();
 }
 private clearHandoffFrame(lensId?:number):void{
  if(lensId!==undefined&&lensId!==(this.usedHandoff?.lensId??0))return;
  this.handoffFrame?.remove();this.handoffFrame=undefined;
 }
 private cleanup():void{
  this.finishObservation?.();this.finishObservation=undefined;
  this.closeDiagnostic?.();this.closeDiagnostic=undefined;
  this.sharedViewing=false;this.returningMini=undefined;
  this.cloudLive=false;
  this.streamRetry.cancel();
  this.clearHandoffFrame();
  this.cancelPlaybackSelection();
  this.clipTask=this.albumTask=this.playbackTask=undefined;
  clearCameraMediaToast(this.stage);this.closeCameraOptions(false);
  // Stop explicitly enabled audio before discarding the shared monitor player.
  // Use the captured session so a late result cannot affect a replacement route.
  if(this.context&&this.session){const c={...this.context},s=this.session;
   if(this.talkRequested)void this.source.cameraCommand(c,s,{kind:'talk',enabled:false}).catch(()=>{});
   if(this.listening||this.soundPending)void this.source.cameraCommand(c,s,{kind:'listen',enabled:false}).catch(()=>{});
  }
  this.receiveRate.textContent='0 KB/S';this.updateReceiveRoute();this.qualityReadings.reset(this.quality);
  this.primaryRecovery.newCycle(true);this.primaryRetryable=false;this.secondary?.recovery.newCycle(true);this.frames.reset();this.secondary?.reset();this.frameClock.reset();this.lastRecordingPoint={};this.mediaGate.reset();this.primaryMediaKey=undefined;this.replayBuffer.reset();this.recordingPending=0;if(this.replayTimer)clearInterval(this.replayTimer);this.replayTimer=undefined;
  this.qualityOps.reset();
  ++this.epoch;if(this.timer)clearTimeout(this.timer);this.timer=undefined;
  ++this.soundEpoch;this.soundPending=false;this.soundTask=undefined;this.audio.dispose();++this.talkEpoch;this.talkPending=this.talkRequested=false;this.talkRevision=undefined;this.lastTalkStop=0;this.clipPaused=false;this.cloudEvent=undefined;mediaView(this.video).muted=true;this.cloudSequence.dispose();this.video.controls=false;this.talking=this.listening=false;this.setRecording(false);this.playbackRate=1;mediaView(this.video).playbackRate=1;this.renderRate();delete this.stage.dataset.playbackRate;this.renderSoundIcons();this.stage.dataset.audioFrames='0';delete this.stage.dataset.audioCodec;
  const session=this.session,context=this.context;this.session=undefined;this.sessionTutkVersion=undefined;this.liveControls=sessionControls();this.primaryLiveQuality=undefined;this.monitorFreshLenses=undefined;
  const request=this.openingRequest;this.openingRequest=undefined;
  if(context&&request&&!session)void this.source.stopCamera(context,request).catch(()=>{});
  const closing=context?(session?this.source.stopCamera(context,session):this.starting?.then(id=>this.source.stopCamera(context,id))):undefined;
  if(closing){this.stopping=closing;void closing.then(()=>{if(this.stopping===closing){this.stopping=undefined;this.updateButtons();}},()=>{if(this.stopping===closing){this.stopping=undefined;this.updateButtons();}});}
  this.releaseDecoder();this.busy=false;this.operation=false;this.updateButtons();
 }
 private backgrounded=false;
 private monitorHidden=false;
 private monitorPanes:[boolean,boolean]=[true,true];
 private primaryPresentationHidden=false;
 setMonitorHidden(hidden:boolean):void {
  if(this.monitorHidden===hidden)return;
  this.monitorHidden=hidden;this.syncLensPresentation();
 }
 setMonitorPanes(primary:boolean,secondary:boolean):void {
  this.monitorPanes=[primary,secondary];this.syncLensPresentation();
 }
 private syncLensPresentation():void {
  const split=this.splitMonitorHost;
  const hidden=this.monitorHidden||this.backgrounded&&!this.source.monitor;
  const offPage=!!split&&!this.monitorPanes[0];
  this.secondary?.setPresentationHidden(hidden||!!split&&!this.monitorPanes[1]);
  this.player?.setPresentationHidden(hidden||offPage);
  const primaryHidden=offPage||this.backgrounded&&!this.source.monitor;
  if(primaryHidden===this.primaryPresentationHidden)return;
  this.primaryPresentationHidden=primaryHidden;
  if(primaryHidden){
   this.frames.reset();
   if(this.frameRequest!==undefined)cancelMediaFrame(this.video,this.frameRequest);
   this.frameRequest=undefined;
  }else if(this.player){this.player.resumeAfterMove();this.watchFrames(this.epoch);}
  else if(this.primaryRecovery.waitingForManualFrame)this.frames.data();
 }
 private monitorPreviewPaused=false;
 private monitorPreviewVersion=0;
 private monitorFreshLenses?:Set<number>;
 setMonitorPreviewPaused(paused:boolean):void {
  if(!this.source.monitor||this.monitorPreviewPaused===paused)return;
  this.monitorPreviewPaused=paused;++this.monitorPreviewVersion;
  if(paused){
   this.backgroundPause();
   if(this.timer)clearTimeout(this.timer);this.timer=undefined;
   this.frames.reset();this.primaryLiveQuality=undefined;
   this.qualityReadings.reset(this.quality);this.primaryMediaKey=undefined;this.secondary?.reset();
   this.releaseDecoder();this.monitorFreshLenses=new Set();
  }else{
   this.backgroundResume();
   if(this.context&&this.session){this.watchFrames(this.epoch);void this.poll(this.context,this.session,this.epoch);}
  }
 }
 private resourceResume?:{kind:'live'|'clip'|'cloud';context:DeviceContext;clip?:CameraClip;offset:number;speed:number;paused:boolean};
 backgroundPause():void{
  if(!this.backgrounded){++this.powerEpoch;this.powerReading=false;if(this.powerTimer)clearTimeout(this.powerTimer);this.powerTimer=undefined;}
  this.backgrounded=true;
  if(!this.source.monitor)this.syncLensPresentation();
  this.care.setResourcePaused(true);this.albumAbort?.abort();if(this.recordingTimer)clearInterval(this.recordingTimer);this.recordingTimer=undefined;
  if(this.source.monitor&&this.monitorPreviewPaused)return;
  if(this.resourceResume||this.protectedWork||!this.context||!this.session&&!this.starting&&!this.cloudEvent)return;
  const restore={kind:this.cloudEvent?'cloud' as const:this.clip?'clip' as const:'live' as const,context:{...this.context},clip:this.clip,offset:this.clip?this.replayPosition():mediaView(this.video).currentTime,speed:this.cloudEvent?mediaView(this.video).playbackRate:this.playbackRate,paused:this.cloudEvent?mediaView(this.video).paused:this.clipPaused};
  this.resourceResume=restore;
  if(restore.kind==='cloud'){this.cloudSequence.suspend();this.frames.reset();if(this.frameRequest!==undefined)cancelMediaFrame(this.video,this.frameRequest);this.frameRequest=undefined;}
  else{this.cleanup();this.autoAttempted=false;}
 }
 backgroundResume():void{
  const wasBackground=this.backgrounded;this.backgrounded=false;
  if(!this.source.monitor)this.syncLensPresentation();
  this.care.setResourcePaused(false);if(wasBackground&&this.powerActive)void this.refreshPower();if(this.recording&&!this.recordingTimer){this.recordingTimer=setInterval(()=>this.updateRecordingBadge(),1000);this.updateRecordingBadge();}const restore=this.resourceResume;this.resourceResume=undefined;
  if(!restore||!sameContext(restore.context,this.context)||!this.online)return;
  if(restore.kind==='cloud'){if(!this.cloudSequence.resourceSuspended){mediaView(this.video).playbackRate=restore.speed;if(!restore.paused)void this.cloudSequence.play().catch(e=>{if(e?.name!=='AbortError')this.cloudFailure(normalizeError(e).message);});this.watchFrames(this.epoch);return;}const epoch=this.epoch;void this.cloudSequence.resume().then(()=>{if(epoch===this.epoch&&!this.backgrounded)this.watchFrames(epoch);}).catch(e=>{if(epoch===this.epoch&&e?.name!=='AbortError')this.cloudFailure(normalizeError(e).message);});return;}
  if(this.source.monitor&&restore.kind==='live'){this.autoAttempted=false;return;}
  this.autoAttempted=true;void(async()=>{await this.start();if(restore.kind==='clip'&&restore.clip&&sameContext(restore.context,this.context)&&!this.backgrounded)await this.playClip(restore.clip,restore.offset,restore.speed,restore.paused);})().catch(e=>this.showError(e));
 }
 stop():void{++this.careEpoch;this.streamRetry.reset();this.cleanup();if(!this.replayEmpty)this.setState('stopped','已停止');}
 private releaseDecoder():void {
  ++this.mediaEpoch;
  if(this.frameRequest!==undefined)cancelMediaFrame(this.video,this.frameRequest);
  this.frameRequest=undefined;
  this.player?.destroy();this.player=undefined;
  this.video.loop=false;this.video.removeAttribute('src');this.video.load();
 }
 dispose():void{this.touchTools.clear();this.resourceResume=undefined;this.backgrounded=false;this.monitorPreviewPaused=false;++this.monitorPreviewVersion;this.leaveLensFullscreen();this.activatePower(false);this.stop();this.zoom.close();if(this.qualityHost)this.qualityHost.append(this.qualityPanel);this.nameBlock.append(this.connectionStatus);this.secondary?.dispose();this.secondary?.viewport.remove();this.secondary=undefined;this.secondaryTools=undefined;this.optionAnchor=undefined;++this.auxiliaryVersion;this.auxiliaryBusy=false;this.care.clear();this.context=undefined;this.featureLoad=undefined;this.autoAttempted=false;window.removeEventListener('blur',this.blur);window.removeEventListener('desktop-fullscreen-state',this.fullscreenChanged);document.removeEventListener('fullscreenchange',this.fullscreenChanged);this.mounted=false;}
 async previewDiagnostic(host?:HTMLElement):Promise<void>{
  const context=this.context,epoch=this.epoch;
  if(!context)return;
  try{
   const report=await this.attempt.document(context,this.secondary?.playback);
   const {previewCameraReport}=await import('./ui/camera-diagnostic-dialog');
   const card=host??this.diagnosticButton.closest<HTMLElement>('.camera-video-viewport:fullscreen, .page-camera');
   if(epoch!==this.epoch||!sameContext(context,this.context)||!card?.isConnected||card.querySelector('.camera-diagnostic-dialog[open]'))return;
   this.closeDiagnostic=previewCameraReport(JSON.stringify(report,null,2),report.summary??'摄像机连接诊断',card);
  }catch{if(epoch===this.epoch&&sameContext(context,this.context))this.setMessage('诊断暂不可用。');}
 }
 private fail(message:string,issue?:AppError):void{this.attempt.fail(issue);this.cleanup();this.setState('error',message);this.diagnosticButton.hidden=!issue;if(issue?.retryable===false&&issue.kind!=='cameraInUse')this.retry.hidden=true;this.failed(issue);}
 private attachPlayer(epoch:number):void{
  this.releaseDecoder();const media=this.mediaEpoch;
  this.frames.reset();this.updateQualityLabels();this.replayBuffer.reset();this.frameClock.reset();
  this.video.autoplay=!this.clip;this.video.playbackRate=this.video.defaultPlaybackRate=this.clip?this.playbackRate:1;
  const current=()=>epoch===this.epoch&&media===this.mediaEpoch;
  const player=nativeVideoPlayer(this.video,kind=>{if(current()){const issue=playbackIssue(kind);this.failPrimary(cameraViewMessage(issue,issue.message),issue);}},!this.clip,waiting=>{
   if(!current())return;
   if(waiting){
    this.frames.reset();clearTimeout(this.modeTimer);this.modeTimer=undefined;
    this.setState('decoder-wait',DECODER_WAITING);
   }else{
    this.setState('waiting-frame','等待画面…');
    if(this.clip&&this.replayTimer!==undefined)this.armPlaybackFrameTimeout();
   }
   this.updateMediaButtons(!!this.session&&this.busy&&!this.stopping);
  },false,this.clip?undefined:this.primaryRecovery.preference,(decoder,stage)=>{
   if(current())this.attempt.decoderFailure(decoder,stage);
  },this.attempt.playback,this.liveInteractive());
  if(epoch!==this.epoch||media!==this.mediaEpoch){player.destroy();return;}
  this.player=player;this.syncLensPresentation();this.watchFrames(epoch);
 }
 private loadFeatures(context:DeviceContext):Promise<CameraFeatures|undefined>{
  if(this.featureLoad)return this.featureLoad;
  const request=this.source.cameraFeatures(context).then(features=>{
   if(this.featureLoad===request&&sameContext(context,this.context))this.applyFeatures(features);
   return features;
  }).catch(error=>{
   if(this.featureLoad===request&&sameContext(context,this.context)){
    this.featureLoad=undefined;this.showError(error);
   }
   return undefined;
  });
  return this.featureLoad=request;
 }
 private async retryConnection():Promise<void>{
  if(this.browserView==='care'&&this.cloudEvent){await this.playCare(this.cloudEvent,true);return;}
  if(this.browserView==='playback'){await this.retryPlayback();return;}
  if(this.dualLive()&&this.session&&this.primaryRetryable&&this.stage.dataset.videoState==='error'){
   this.primaryRecovery.retry();this.primaryRetryable=false;this.diagnosticButton.hidden=true;this.setState('waiting-frame','等待画面…');
   if(!this.primaryPresentationHidden)this.frames.data();
   return;
  }
  const context=this.context,epoch=this.epoch;
  if(this.playingElsewhere&&context&&this.source.focusCameraView){
   if(await this.source.focusCameraView(context).catch(()=>false)||epoch!==this.epoch)return;
  }
  this.streamRetry.reset();await this.start(true,true);
 }
 private streamFailure(error:unknown,allowRenewal:boolean):void{
  const failure=normalizeError(error);
  const live=!this.cloudLive&&!this.source.monitor&&!isCloudDoorbell(this.model)&&this.browserView==='live'&&!this.clip&&!this.cloudEvent;
  this.fail(cameraViewMessage(failure,'摄像机视频连接失败。'),failure);
  this.playingElsewhere=failure.kind==='cameraInUse'&&!!this.source.focusCameraView;
  if(this.playingElsewhere)this.retry.textContent='查看播放窗口';
  if(this.source.miniLens===undefined&&allowRenewal&&failure.kind==='monitorSessionRenewed'){
   const epoch=this.epoch;
   this.timer=setTimeout(()=>{if(epoch===this.epoch)void this.start(false);},1000);
  }else if(live&&isCameraInterruption(failure)&&this.canRetryStream()){
   const epoch=this.epoch;
   if(this.streamRetry.schedule(()=>{if(epoch===this.epoch&&this.canRetryStream())void this.start();}))
    this.setState('connecting','正在重新连接摄像机…');
  }
 }
 private canRetryStream():boolean{
  return this.stage.isConnected&&!this.backgrounded&&this.browserView==='live'&&this.online&&this.powerValue()!==false;
 }
 private async start(allowRenewal=true,manual=false,singleWake=manual):Promise<void>{
  const requested=this.context;
  // A notification opens the details only. All live start paths, including
  // wake reports and background restoration, share this explicit play gate.
  if(this.waitingForPlay&&!manual)return;
  if(!requested||this.busy||!this.online||this.backgrounded||this.powerValue()===false)return;
  if(this.stopping){
   await this.stopping.catch(()=>{});
   if(!sameContext(requested,this.context)||this.busy||!this.online||this.backgrounded||this.powerValue()===false)return;
  }
  if(this.waitingForPlay){
   if(!manual)return;
   this.waitingForPlay=false;
   this.autoAttempted=true;
  }
  this.cleanup();this.observeStart(requested);this.diagnosticButton.hidden=true;this.playingElsewhere=false;this.primaryMediaKey=undefined;this.switchingMedia=false;this.clip=undefined;this.renderLenses();this.stage.dataset.videoMode=this.replayEmpty?'playback':'live';const context={...requested},epoch=this.epoch;
  const handoff=this.data.handoff===this.usedHandoff?undefined:this.data.handoff;
  if(handoff){
   this.usedHandoff=handoff;
   const lensId=handoff.lensId??0;
   const viewport=lensId===0?this.viewport:lensId===this.secondary?.lensId?this.secondary?.viewport:undefined;
   if(viewport){
    this.handoffFrame=handoff.frame;
    viewport.insertBefore(handoff.frame,viewport===this.viewport?this.overlay:this.secondaryTools?.root??null);
    viewport.style.aspectRatio=`${handoff.frame.width} / ${handoff.frame.height}`;
   }
  }
  this.busy=true;this.updateButtons();if(!this.replayEmpty)this.setState('connecting','正在连接摄像机…');this.stage.dataset.decodedFrames='0';
  try{
   if(handoff){
    const opening=handoff.take();const inherited=await opening;
    if(epoch!==this.epoch||!sameContext(context,this.context)){if(inherited)void this.source.stopCamera(context,inherited.id).catch(()=>{});return;}
    if(inherited){
     this.session=inherited.id;this.monitorFreshLenses=new Set();
     if(inherited.transport)this.applySessionTransport(inherited.transport);
     if(inherited.videoOnly)this.cloudLive=true;
     this.primaryRecovery=inherited.recoveries?.get(0)??this.primaryRecovery;
     if(this.secondary){
      this.secondary.recovery=inherited.recoveries?.get(this.secondary.lensId)??this.secondary.recovery;
     }
     if(inherited.quality&&this.features?.qualities.some(q=>q.id===inherited.quality)){
      this.quality=inherited.quality;this.qualityReadings.confirm(this.quality);
     }
     this.updateButtons();void this.poll(context,inherited.id,epoch);return;
    }
    this.clearHandoffFrame();
    this.setState('connecting','正在连接摄像机…');
   }
   await loadVideoEngine().catch(error=>{if(!nativeVideoSupported())throw error;});if(epoch!==this.epoch||!sameContext(context,this.context))return;
   if(!nativeVideoSupported())throw Error('当前系统视频组件 不支持 MediaSource 视频播放。');
   const features=this.features??await this.loadFeatures(context);
   if(epoch!==this.epoch||!sameContext(context,this.context))return;
   const quality=features?.qualities.some(q=>q.id===this.quality)?this.quality:'auto';
   const request=this.source.monitor?undefined:crypto.randomUUID();this.openingRequest=request;
   const opening=this.source.startCamera(context,quality,manual,request,singleWake,this.connectionPreference);this.starting=opening;const session=await opening;
   if(this.starting===opening)this.starting=undefined;
   if(this.openingRequest===request)this.openingRequest=undefined;
   if(epoch!==this.epoch){if(!this.stopping)void this.source.stopCamera(context,session).catch(()=>{});return;}this.session=session;this.updateButtons();
   void this.poll(context,session,epoch);
  }catch(error){if(epoch===this.epoch){this.starting=undefined;this.openingRequest=undefined;this.streamFailure(error,allowRenewal);}}
 }
 private updateVideoAspect():void{
  const {videoWidth,videoHeight}=mediaView(this.video);if(!videoWidth||!videoHeight)return;
  const aspect=`${videoWidth} / ${videoHeight}`;if(this.viewport.style.aspectRatio!==aspect)this.viewport.style.aspectRatio=aspect;
 }
 private observeQuality(lens:number,size:CameraDecodedSize,stream:string,quality?:string):boolean{
  if(this.cloudLive||this.clip||this.cloudEvent||this.stage.dataset.videoMode!=='live')return false;
  const changed=this.qualityReadings.observe(lens,size,stream,quality);
  const mayReopen=()=>!!this.session&&this.canRetryStream()&&!this.protectedWork&&!this.monitorHidden;
  if(mayReopen()&&this.qualityReadings.takeLowQualityRetry(lens,this.qualityProfiles)){
   const epoch=this.epoch;
   queueMicrotask(()=>{
    if(epoch!==this.epoch||!mayReopen())return;
    if(this.source.monitor)this.source.reopenQuality?.();
    else{this.cleanup();void this.start();}
   });
  }
  return changed;
 }
 private watchFrames(epoch:number):void{
  if(this.replayEmpty||this.primaryPresentationHidden||this.monitorPreviewPaused||this.frameRequest!==undefined)return;
  const media=this.mediaEpoch;
  this.frameRequest=requestMediaFrame(this.video,(_time,metadata)=>{
   this.frameRequest=undefined;
   if(epoch!==this.epoch||this.monitorPreviewPaused||this.primaryPresentationHidden)return;
   if(media!==this.mediaEpoch){this.watchFrames(epoch);return;}
   if(this.player?.canPresent===false||metadata.width<=0||metadata.height<=0||metadata.presentedFrames<=0){this.watchFrames(epoch);return;}
   const view=mediaView(this.video),width=String(view.videoWidth),height=String(view.videoHeight);
   this.attempt.rendered(metadata.width,metadata.height);
   if(!this.diagnosticButton.hidden)this.diagnosticButton.hidden=true;
   const sizeChanged=this.stage.dataset.videoWidth!==width||this.stage.dataset.videoHeight!==height;
   if(sizeChanged){this.stage.dataset.videoWidth=width;this.stage.dataset.videoHeight=height;this.updateVideoAspect();}
   const qualityChanged=this.observeQuality(0,{width:view.videoWidth,height:view.videoHeight},this.primaryMediaKey??'initial',this.primaryLiveQuality);
   if(this.clip)this.replayBuffer.frame(metadata.mediaTime);
   this.lastRecordingPoint=this.frameClock.at(view.currentTime);
   if(!this.clip&&!this.cloudEvent&&!this.monitorHidden&&!this.player?.waitingForDecoder){this.frames.data();this.frames.frame();}
   this.clearHandoffFrame(0);
   this.stage.dataset.decodedFrames=String(metadata.presentedFrames);
   let readyChanged=false;
   const waitingToPlay=this.stage.dataset.videoMode==='live'&&view.paused;
   if(!waitingToPlay&&!this.switchingMedia&&!this.replayResult&&(this.browserView==='live'||this.browserView==='care'||!!this.clip||!!this.cloudEvent)){
    if(this.modeTimer)clearTimeout(this.modeTimer);this.modeTimer=undefined;
    readyChanged=this.stage.dataset.videoState!=='playing';
   if(readyChanged){
    if(this.browserView==='live')this.streamRetry.reset();
    this.setState('playing',this.cloudEvent?'云端录像':this.clip?'存储卡回看':'实时画面');
   }
    if(this.cloudEvent)this.care.select(this.cloudEvent.id,!this.clipPaused&&!view.paused);
    this.captureClipThumbnail();
   }
   if(readyChanged||sizeChanged)this.updateButtons();else if(qualityChanged)this.updateQualityLabels();
   if(this.miniReturnArmed)this.returnMiniOnFrame();
   this.stage.dispatchEvent(new CustomEvent<CameraFrameNotice>('camera-frame',{detail:{lensId:0,count:metadata.presentedFrames}}));
   this.watchFrames(epoch);
  });
 }
 private consumeEvents(events:CameraEvent[],epoch:number):void{
  for(const event of events){
   this.attempt.observeTransport(event.evidence);
   if(event.state!=='authenticated'&&(event.evidence?.controls||event.evidence?.route==='cloud'))this.applySessionTransport(event.evidence);
   if(event.state==='authenticated'){
    this.attempt.mark('authenticated');this.attempt.retainPrior(event.prior);
    this.applySessionTransport(event.evidence);
   }
   if(event.state==='live-owner'){
    this.sharedViewing=false;this.updateButtons();this.stage.dispatchEvent(new Event('camera-live-role'));continue;
   }
   if(event.state==='shared-live'){
    this.sharedViewing=true;
    if(this.talking||this.talkPending)void this.endTalk();
    this.updateButtons();this.stage.dispatchEvent(new Event('camera-live-role'));continue;
   }
   if(event.state==='media'){this.attempt.mark('firstMedia');this.attempt.format(event.codec);}
   if(event.state==='audio'&&event.sampleRate)this.attempt.format(undefined,event.sampleRate);
   if(event.state==='throughput'){const bytes=event.receiveBytesPerSecond;if(bytes!==undefined&&Number.isFinite(bytes)&&bytes>=0){const rate=bytes/1024;this.receiveRate.textContent=`${rate>=10?Math.round(rate):Number(rate.toFixed(1))} KB/S`;}continue;}
   if(event.state==='talk-stopped'){
    const revision=event.talkRevision;
    if(revision!==undefined)this.lastTalkStop=Math.max(this.lastTalkStop,revision);
    if((this.talking||this.talkPending&&this.talkRevision!==undefined)&&revision===this.talkRevision){
     this.talkRequested=false;
     void this.endTalk();
     this.setMessage('摄像头已结束通话，请重新开启。');
    }
    continue;
   }
   if(event.state==='audio'&&this.stage.dataset.cameraAlbum==='true')continue;
   const lensFailure=event.state==='lens-unavailable'||event.state==='error'&&event.lensId!==undefined;
   const media=lensFailure||['media','audio','playback-preview-limit'].includes(event.state);
   if(media){if(this.replayEmpty||this.replayResult)continue;if(this.mediaGate.transitioning){this.mediaGate.hold(event);continue;}if(!this.mediaGate.accept(event))continue;}
   if(event.state==='playback-preview-limit'){
    if(this.clip)this.replayBuffer.halted=true;
    continue;
   }
   const lens=event.lensId??0,secondary=this.secondary,other=secondary?.lensId===lens;
   if(lensFailure){
    if(!this.clip&&!this.cloudEvent){
     const message=cameraViewMessage(event.error,'此镜头暂时没有画面');
     this.clearHandoffFrame(lens);
     if(other&&this.dualLive())secondary.unavailable(message,event.error);
     else if(lens===0&&!(this.primaryRecovery.waitingForManualFrame&&event.error?.retryable!==false))this.liveFrameLost(message,event.error);
     this.updateQualityLabels();
    }
    continue;
   }
   if(event.error){
    if(event.state==='operation-error'){
     // A partial file in an error event is not a successful recording.
     if(event.file||recordingFailures.has(event.error.kind)){
      this.setRecording(false);this.showRecordingNotice(event.error.message);
     }
     this.showError(event.error);this.updateButtons();continue;
    }
    this.streamFailure(event.error,this.browserView==='live');return;
   }
   if(event.state==='recording'){this.setRecording(true);continue;}if(event.state==='recording-stopped'){this.setRecording(false,event.file);continue;}
   if(event.state==='stopped'){if(this.source.miniLens!==undefined||this.sharedViewing)this.streamFailure({kind:'cameraSessionClosed',message:'播放已停止，请重新连接。',retryable:true},false);else this.stop();return;}
   if(event.state==='waiting-frame'&&!this.replayEmpty&&!this.player?.waitingForDecoder&&(!this.dualLive()||this.stage.dataset.videoState!=='error'))this.setState('waiting-frame','等待首帧…');
   if(event.file)this.setRecording(false,event.file);
   if(!event.data||this.cloudEvent)continue;
   if(event.state==='audio'){
    if((this.listening||this.soundPending)&&(!this.clip||this.playbackRate===1&&!this.replayBuffer.halted))this.audio.receive(event,()=>{
     this.stage.dataset.audioCodec=event.codec;
     this.stage.dataset.audioFrames=String(this.audio.decoded);
    });
    continue;
   }
   if(event.state!=='media')continue;
   if(this.monitorFreshLenses&&!this.monitorFreshLenses.has(lens)){
    if(!event.keyframe)continue;
    this.monitorFreshLenses.add(lens);
   }
   // A list or album can be open while the device is still sending live video.
   if(!this.clip&&other){
    if(this.dualLive()){
     const playing=secondary.playing;
     secondary.feed(event);
     if(playing&&!secondary.playing)this.updateQualityLabels();
    }
    continue;
   }
   if(this.clip?event.lensId!==undefined&&lens!==this.clip.channel:lens!==0)continue;
   const key=this.mediaGate.decoderKey(event);
   const changed=key!==this.primaryMediaKey;
   if(changed){
    if(event.keyframe===false||!this.clip&&!this.primaryRecovery.accept(event.keyframe))continue;
    this.primaryMediaKey=key;this.attachPlayer(epoch);
   }
   if(epoch!==this.epoch)return;
   if(!this.player)continue;
   this.primaryLiveQuality=event.liveQuality;
   if(this.clip&&!this.replayBuffer.append(event,mediaView(this.video).currentTime))continue;
   this.frameClock.observe(event,mediaView(this.video).currentTime,!!this.clip);this.stage.dataset.videoCodec=event.codec;
   this.player.feed(decodeCameraPacket(event.data).buffer,event.keyframe);
   if(changed&&(!this.clip||!this.clipPaused&&!this.operation))void this.player?.play().catch(()=>{});
  }
 }
 private async poll(context:DeviceContext,session:string,epoch:number):Promise<void>{
  if(this.monitorPreviewPaused)return;
  const version=this.monitorPreviewVersion,current=()=>epoch===this.epoch&&version===this.monitorPreviewVersion;
  try{
   const events=await this.source.readCamera(context,session);
   if(!current())return;
   this.consumeEvents(events,epoch);
   if(!current())return;
   // Drain packets already waiting for either lens without inserting the normal polling gap.
   const waitingForLens=this.dualLive()&&(!hasMediaFrame(this.video)||!this.secondary?.playing);
   const catchUp=events.length>=CAMERA_READ_BATCH&&(waitingForLens||this.acceleratedReplay);
   this.timer=setTimeout(()=>{void this.poll(context,session,epoch);},catchUp?0:40);
  }
  catch(error){if(current())this.streamFailure(error,this.browserView==='live');}
 }
 private async command(operation:CameraOperation,propagate=false,clearMessage=true,current=()=>true){
  if(!this.context||!this.session)return;
  const context={...this.context},session=this.session;
  const valid=()=>session===this.session&&sameContext(context,this.context)&&current();
  try{
   const reply=await this.source.cameraCommand(context,session,operation);
   if(!valid())return;
   if(clearMessage&&!this.data.error)this.setMessage('');
   if(reply.features)this.applyFeatures(reply.features);
   return reply;
  }catch(error){
   if(valid()&&operation.kind!=='ptz'&&operation.kind!=='talk')this.showError(error);
   if(propagate)throw error;
  }
 }
 private async powerRequest(awake:boolean,read:boolean){
  const context=this.context,version=this.powerOps.version;if(!context)throw {kind:'staleContext',message:'摄像头已经关闭。'};
  let state:CameraPower;
  if(read)state=await this.source.cameraPower(context);
  else{const property=this.powerProperty();if(this.data.power&&property){await this.data.power(property,awake);return{outcome:'pending' as const,message:''};}
   const expected=this.powerSnapshot?.awake??booleanValue(property);if(typeof expected!=='boolean')throw {kind:'unavailable',message:'摄像头状态尚未读取。'};
   const result=await this.source.changeCameraPower(context,awake,expected);state=result.report;
  }
  if(context!==this.context)throw {kind:'staleContext',message:'摄像头已经切换。'};
  this.powerReadVersion=version;this.acceptPower(state);
  return{outcome:state.awake===awake?'confirmed' as const:'pending' as const,actual:state.awake??undefined,message:''};
 }
 private async changePower(desired?:boolean):Promise<void>{
  const value=this.powerValue();if(typeof value!=='boolean'||!this.context||!this.online)return;
  const awake=desired??!value;if(awake===value)return;this.powerOps.write('power',awake,this.powerSnapshot?.awake??value);
 }

 toggleSound():Promise<void>{
  if(this.soundTask)return this.soundTask.promise;
  if(this.soundButton.disabled)return Promise.resolve();
  return this.setSound(!this.listening);
 }
 private setSound(enabled:boolean,clearMessage=true):Promise<void>{
  const pending=this.soundTask;
  if(pending?.enabled===enabled)return pending.promise;
  if(!pending&&this.listening===enabled)return Promise.resolve();
  const task={enabled,promise:this.changeSound(enabled,clearMessage,enabled?pending?.promise:undefined)};
  this.soundTask=task;
  const clear=()=>{if(this.soundTask===task)this.soundTask=undefined;};
  void task.promise.then(clear,clear);
  return task.promise;
 }
 private async changeSound(enabled:boolean,clearMessage:boolean,previousMute?:Promise<void>):Promise<void>{
  if(this.cloudEvent){if(mediaView(this.video).playbackRate!==1)return;mediaView(this.video).muted=!enabled;this.listening=enabled;this.renderSoundIcons();return;}

  const epoch=++this.soundEpoch,session=this.session,context=this.context,current=()=>epoch===this.soundEpoch&&session===this.session&&sameContext(context,this.context);
  let requested=false;
  this.soundPending=true;this.updateButtons();
  try{
   const output=this.audio.listen(enabled).then(()=>{
    if(enabled&&this.clipPaused&&current())this.syncReplayAudio(true);
   });
   if(!enabled){this.listening=false;this.renderSoundIcons();}
   // Audio and the acknowledgement arrive independently. Consume packets while
   // opening and confirm the UI only after the local output has accepted a frame.
   const submit=async()=>{
    if(previousMute)await previousMute;
    if(!current())return;
    requested=true;
    return this.command({kind:'listen',enabled},true,clearMessage,()=>current()&&this.soundPending);
   };
   const [,result]=await Promise.all([output,submit()]);
   if(!current())return;
   if(!result||result.state!==(enabled?'listening':'muted'))throw Error('声音切换未完成。');
   if(enabled){
    await this.audio.waitForOutput();
    if(current()){this.listening=true;this.renderSoundIcons();}
   }
  }
  catch(e){if(current()){this.audio.closeListening();this.listening=false;this.renderSoundIcons();this.showError(e);if(enabled&&requested)void this.command({kind:'listen',enabled:false},false,false,current);}}
  finally{if(current()){this.soundPending=false;this.updateButtons();this.secondaryTools?.sync();}}
 }
 async toggleTalk():Promise<void>{
  if(this.talking||this.talkPending){await this.endTalk();return;}if(this.talkButton.disabled||!this.context||!this.session||!this.features?.talkFormat)return;
  const context={...this.context},session=this.session,attempt=++this.talkEpoch,current=()=>attempt===this.talkEpoch&&sameContext(context,this.context)&&session===this.session;
  this.talkPending=true;this.operation=true;this.updateButtons();
  try{
   const sound=this.setSound(true,false).then(async()=>{if(current()&&!this.listening)await this.endTalk();});
   await this.audio.startMicrophone(this.features.talkFormat.sampleRate,packet=>current()&&this.talking?this.source.cameraMicrophone(context,session,packet):Promise.resolve(),message=>{if(current()){this.setMessage(message);void this.endTalk();}},this.features.talkFormat.codec,()=>{if(current())this.updateTalkActivity();},this.features.talkFormat.frameDurationMs);
   if(!current())return;if(!this.audio.microphoneActive)throw Error('麦克风未能启动，请检查录音设备和权限。');
   this.talkRequested=true;const reply=await this.command({kind:'talk',enabled:true},true,false,current);
   if(!current())return;
   if(reply?.state!=='talking')throw Error('摄像头未建立通话，请重试。');
   if(reply.talkRevision!==undefined&&reply.talkRevision<=this.lastTalkStop){
    this.talkRequested=false;
    throw Error('摄像头已结束通话，请重新开启。');
   }
   this.talkRevision=reply.talkRevision;
   await sound;
   if(!current())return;
   if(!this.listening){await this.endTalk();return;}
   this.talking=true;
  }catch(error){
   if(current()){
    // Preserve local microphone permission errors. A rejected camera command
    // only releases capture and restores the inactive button.
    if(!this.talkRequested)this.setMessage(normalizeError(error).message);
    await this.endTalk();
   }
  }
  finally{if(current()){this.talkPending=false;this.operation=false;this.updateButtons();}}
 }
 private async endTalk():Promise<void>{
  const requested=this.talkRequested;
  const attempt=++this.talkEpoch;
  if(this.talkPending)this.operation=false;
  this.talkPending=this.talkRequested=false;
  this.talkRevision=undefined;
  this.audio.stopMicrophone();this.talking=false;
  const stopped=requested?this.command({kind:'talk',enabled:false},false,false,()=>attempt===this.talkEpoch):undefined;
  const muted=this.setSound(false,false);
  this.updateButtons();
  await Promise.all([stopped,muted]);
 }
 private async snapshot(lensId?:number):Promise<void>{
  const video=lensId===undefined?undefined:this.videoForLens(lensId);
  if(!this.context||!this.session||this.operation||(lensId===undefined?!this.hasDecodedVideo:!hasMediaFrame(video)))return;
  const context={...this.context},session=this.session;this.operation=true;this.updateButtons();
  try{const file=await this.source.cameraScreenshot(context,session,video?captureCameraLens(video):this.screenshotPixels());if(file&&sameContext(context,this.context)&&session===this.session){this.setMessage(`截图已保存：${file.fileName}`);showCameraMediaSaved(this.stage,file);}}
  catch(e){if(sameContext(context,this.context))this.showError(e);}
  finally{if(sameContext(context,this.context)&&session===this.session){this.operation=false;this.updateButtons();}}
 }
 async toggleRecord(requestedLens?:number):Promise<void>{
  if(this.clip&&!this.recording&&this.clipPaused)return;
  if(this.operation||this.recordingPending)return;
  if(this.recording&&requestedLens!==undefined&&requestedLens!==this.recordingLens)return;
  if(this.clip&&!this.recording&&this.playbackRate!==1){
   const epoch=this.epoch,clip=this.clip;
   await this.playClip(clip,this.replayPosition(),1);
   if(epoch!==this.epoch||this.clip!==clip)return;
   const release=this.holdRecordingChange(),deadline=performance.now()+8000;
   try{while(epoch===this.epoch&&mediaView(this.video).readyState<2&&performance.now()<deadline)await new Promise(resolve=>setTimeout(resolve,50));}
   finally{release();}
   if(epoch!==this.epoch||this.clip!==clip||mediaView(this.video).readyState<2||this.clipPaused){this.showRecordingNotice('尚未取得可录制的1倍回看画面。');return;}
  }
  const enabled=!this.recording,lensId=enabled?(this.clip?.channel??requestedLens??this.selectedLens):(this.recordingLens??this.selectedLens),video=this.clip?this.video:this.videoForLens(lensId);
  if(!this.context||!this.session||!video||enabled&&!hasMediaFrame(video))return;
  const context=this.context,session=this.session,point=this.pointForLens(lensId);if(enabled){this.recordingLens=lensId;}this.operation=true;this.updateButtons();
  if(!enabled)this.showRecordingNotice('正在保存录像…');
  try{const reply=await this.command(enabled?{kind:'record',enabled:true,width:mediaView(video).videoWidth,height:mediaView(video).videoHeight,lensId,...point}:{kind:'record',enabled:false,...point},true);if(reply&&reply.state!=='cancelled')this.setRecording(reply.state==='recording',reply.file);}
  catch(error){
   if(sameContext(context,this.context)&&session===this.session){
    const failure=normalizeError(error);
    if(!enabled&&recordingFailures.has(failure.kind))this.setRecording(false);
    this.showRecordingNotice(failure.message);
   }
  }
  finally{if(sameContext(context,this.context)&&session===this.session){if(!this.recording)this.recordingLens=undefined;this.operation=false;this.updateButtons();}}
 }
 applyFeatures(features:CameraFeatures):void{
  if(JSON.stringify(this.features)===JSON.stringify(features))return;
  if((!features.talk||JSON.stringify(features.talkFormat)!==JSON.stringify(this.features?.talkFormat))&&(this.talking||this.talkPending))void this.endTalk();
  this.features=features;
  const preferred=!this.source.monitor&&!this.session?features.preferredQuality??this.quality:this.quality;
  const quality=features.qualities.some(q=>q.id===preferred)?preferred:'auto';
  if(this.quality!==quality){this.quality=quality;this.qualityReadings.reset(quality);}
  this.configureLenses();this.renderQuality();this.updateButtons();
 }
 private renderQuality():void{
  this.qualityButton.setAttribute('aria-busy',String(this.qualityOps.pendingCount>0));
  const lens=this.optionAnchor&&this.secondaryTools?.root.contains(this.optionAnchor)?this.secondary?.lensId??0:0;
  if(!this.connectionDialog)renderCameraQualityDialog(this.qualityPanel,this.qualityProfiles,this.displayedQuality,id=>{void this.changeQuality(id);},this.qualitySizes(lens));
  this.updateQualityLabels();
 }
 private async changeQuality(quality:string):Promise<void>{if(this.operation&&!this.qualityOps.pendingCount||!this.session||!this.canSwitchLiveQuality||!this.features?.qualities.some(q=>q.id===quality))return;this.closeCameraOptions();this.setMessage('正在切换画质…');this.qualityOps.write('quality',quality,this.quality);}
 private async submitQuality(quality:string){
  const context=this.context,session=this.session,epoch=this.epoch;
  if(!context||!session)throw{kind:'staleContext',message:'视频会话已关闭。'};
  this.operation=true;this.beginQualityChange(quality);this.updateButtons();
  try{
   const reply=await this.command({kind:'quality',quality},true);
   if(epoch!==this.epoch||session!==this.session||!sameContext(context,this.context)||reply?.state!=='confirmed')
    throw{kind:'staleContext',message:'视频会话已改变。'};
   this.confirmQualityChange(quality);this.quality=quality;
   this.setState('waiting-frame','正在切换画质…');void (this.player?.play()??mediaView(this.video).play()).catch(()=>{});
   return{outcome:'confirmed' as const,actual:quality,message:''};
  }catch(error){
   if(epoch===this.epoch&&session===this.session){
    this.cancelQualityChange();
    if(!this.source.monitor&&normalizeError(error).kind==='cameraQualityUncertain'){
     this.cleanup();this.renderQuality();await this.start();
    }
   }
   throw error;
  }finally{
   if(epoch===this.epoch&&session===this.session){this.operation=false;this.updateButtons();}
  }
 }

 private showView(view:CameraView):void{
  const leavingLive=this.browserView==='live'&&view!=='live';
  if(this.browserView==='playback'&&view!=='playback'){this.cancelPlaybackSelection();this.replayEmpty=false;}
  if(this.browserView==='care'&&view!=='care')this.care.clear();
  this.browserView=view;this.stage.dataset.cameraView=view;this.syncMini();
  if(leavingLive)this.secondary?.reset();
  this.playbackPanel.hidden=view!=='playback';this.carePanel.hidden=view!=='care';
  if(view!=='playback')delete this.stage.dataset.cameraAlbum;
  if(view==='live'){
   if(this.nameBlock.parentElement!==this.headerTitle)this.headerTitle.replaceChildren(this.nameBlock);
  }else this.headerTitle.replaceChildren(element('span','',view==='playback'?'microSD卡':'看家助手'));
  this.renderLenses();
 }
 private async openPlayback():Promise<void>{
  if(isCloudDoorbell(this.model)||!this.session||this.sessionTutkVersion!==undefined||!this.features?.playback||this.operation||this.recordingOrTalking)return;
  const attempt=++this.careEpoch,current=()=>attempt===this.careEpoch&&this.browserView==='playback';
  this.showView('playback');this.ptzPanel.hidden=true;this.closeCameraOptions(false);
  this.stage.querySelector('.device-page-scroll')?.scrollTo(0,0);this.browser.loading();
  this.setState('waiting-frame','正在读取存储卡录像…');
  const reply=await this.command({kind:'recordings'},false,false,current);
  if(!current())return;
  if(!reply?.clips){this.browser.failure();this.setState('error','存储卡录像读取失败。');return;}
  this.browser.update(reply.clips);
  const latest=this.browser.latestClip();
  if(latest)void this.selectClip(latest,Math.max(0,latest.duration-30));
  else this.clearPlayback();
 }
 private async retryPlayback():Promise<void>{
  if(this.operation)return;
  if(this.session&&this.clip){await this.selectClip(this.clip,this.replayPosition());return;}
  const context=this.context;
  if(!this.session)await this.start();
  if(this.browserView==='playback'&&sameContext(context,this.context))await this.openPlayback();
 }
 private async openCare(date=cameraDate(Date.now()/1000)):Promise<void>{
  if(!this.context||!this.features?.care||this.recordingOrTalking)return;
  const context={...this.context};
  if(this.browserView!=='care'&&(this.clip||this.replayEmpty)){
   await this.returnLive();
   if(!sameContext(context,this.context)||this.browserView==='playback'||this.recordingOrTalking)return;
  }
  if(this.cloudEvent&&this.careDate!==date){this.cleanup();this.setState('stopped','选择事件查看录像。');this.retry.hidden=true;}
  const attempt=++this.careEpoch;this.careDate=date;this.showView('care');this.ptzPanel.hidden=true;this.closeCameraOptions(false);
  this.care.loading(context,date);this.stage.querySelector('.device-page-scroll')?.scrollTo(0,0);
  try{const result=await this.source.cameraCare(context,date);if(attempt!==this.careEpoch||!sameContext(context,this.context))return;this.care.update(result);}
  catch(error){if(attempt===this.careEpoch&&sameContext(context,this.context))this.care.failure(normalizeError(error).message);}
 }
 private cloudFailure(message:string):void{
  if(this.browserView!=='care'||!this.cloudEvent)return;
  if(this.frameRequest!==undefined)cancelMediaFrame(this.video,this.frameRequest);
  this.frameRequest=undefined;this.cloudSequence.dispose();this.operation=false;this.clipPaused=true;
  this.setState('error',message);this.care.select(this.cloudEvent.id,false);this.updateButtons();
 }
 private async playCare(event:CareEvent,retry=false):Promise<void>{
  if(!this.context||this.recordingOrTalking||this.operation&&!this.cloudEvent||!event.playbackAvailable)return;
  if(this.cloudEvent?.id===event.id&&!retry){if(this.operation)return;if(this.cloudSequence.active){await this.togglePlayback();return;}}
  const context={...this.context},date=this.careDate,attempt=this.careEpoch;
  this.cleanup();this.cloudEvent=event;this.video.autoplay=false;this.clip=undefined;this.operation=true;this.busy=true;this.stage.dataset.videoMode='cloud';this.renderPlaybackToggle();this.setState('waiting-frame','正在读取云端录像…');this.care.select(event.id,false);this.updateButtons();
  const epoch=this.epoch;
  try{
   const report=await this.source.cameraCareVideo(context,date,event.id);
   if(attempt!==this.careEpoch||epoch!==this.epoch||!sameContext(context,this.context)||this.browserView!=='care'){report.close();return;}
   this.watchFrames(epoch);await this.cloudSequence.load(report,true);if(attempt!==this.careEpoch||epoch!==this.epoch||!sameContext(context,this.context))return;
   this.operation=false;this.syncCloudSelection();this.updateButtons();
  }catch(error){if((error as {name?:string}|null)?.name!=='AbortError'&&attempt===this.careEpoch&&epoch===this.epoch&&sameContext(context,this.context))this.cloudFailure(normalizeError(error).message);}
 }
 private syncCloudSelection():void{
  if(!this.cloudEvent||!this.cloudSequence.active)return;
  this.clipPaused=mediaView(this.video).paused;
  this.renderPlaybackToggle();this.care.select(this.cloudEvent.id,!this.clipPaused);
 }
 private renderRate():void{paintReplayRate(this.rateButton,this.playbackRate);}
 private replayPosition(time=mediaView(this.video).currentTime):number{
  if(!this.clip)return 0;
  // Both the MSE remuxer and the compatibility decoder use a zero-based playback clock.
  const position=this.clipOffset+time;
  return Math.max(0,Math.min(this.clip.duration-1,position));
 }
 private muteReplaySound():void{
  if(!this.listening&&!this.soundPending)return;
  ++this.soundEpoch;this.soundTask=undefined;
  this.audio.closeListening();this.listening=this.soundPending=false;
  if(this.context&&this.session)void this.source.cameraCommand({...this.context},this.session,{kind:'listen',enabled:false}).catch(()=>{});
  this.renderSoundIcons();
 }
 private syncReplayAudio(paused:boolean):void{
  const intent=++this.replayIntent,epoch=this.epoch,selection=this.clipSelection,sound=this.soundEpoch;
  const output=paused?this.audio.pausePlayback():this.audio.resumePlayback();
  void output.catch(error=>{
   if(epoch!==this.epoch||selection!==this.clipSelection||intent!==this.replayIntent||sound!==this.soundEpoch||
      !this.listening&&!this.soundPending)return;
   this.muteReplaySound();
   this.updateButtons();
   this.showError(error);
  });
 }
 private async cycleRate():Promise<void>{
  if(!this.clip||this.operation||this.recording||this.soundPending)return;
  const rates=[.5,1,2,4],previous=this.playbackRate,next=rates[(rates.indexOf(previous)+1)%rates.length],epoch=this.epoch,clip=this.clip;
  // Keep the decoder, buffered frames, paused state and source clock in place.
  const changeTransport=(previous>1)!==(next>1);
  this.playbackRate=mediaView(this.video).playbackRate=next;this.renderRate();this.stage.dataset.playbackRate=String(next);
  if(!changeTransport){if(next!==1)this.muteReplaySound();this.updateButtons();return;}
  this.operation=true;this.updateButtons();
  const current=()=>epoch===this.epoch&&this.clip===clip;
  try{
   const reply=await this.command({kind:'playbackSpeed',speed:next>1?4:1},false,false,current);
   if(current()){
    if(reply?.state!=='speed-set'){
     this.playbackRate=mediaView(this.video).playbackRate=previous;
     this.renderRate();this.stage.dataset.playbackRate=String(previous);
    }else if(next!==1)this.muteReplaySound();
   }
  }finally{
   if(epoch===this.epoch){this.operation=false;this.updateButtons();}
  }
 }
 private async bufferPlayback(speed:number,current:()=>boolean,remaining:number):Promise<void>{
  if(speed===1||softwareSurface(this.video))return;
  mediaView(this.video).pause();
  const target=Math.min(speed*1.5,Math.max(.5,remaining*.6)),deadline=performance.now()+10000;
  while(current()&&performance.now()<deadline){
   const view=mediaView(this.video);
   const ahead=replayBufferedAhead(view);
   if(this.player?.waitingForDecoder||softwareSurface(this.video)||ahead>=target||this.replayBuffer.halted&&ahead>0)return;
   await new Promise(r=>setTimeout(r,100));
  }
 }
 private async refillPlayback(now=performance.now()):Promise<void>{
  if(!this.clip||this.replayResult||this.pendingClip||this.clipPaused||this.operation||this.recording||this.recordingPending||this.stage.dataset.videoState!=='playing'||
    this.backgrounded||this.monitorHidden||document.hidden||!this.stage.isConnected||this.stage.dataset.cameraAlbum==='true'){
   this.replayBuffer.resetProgress();return;
  }
  const view=mediaView(this.video),displayed=this.replayBuffer.displayedTime(view.currentTime);
  const stalled=this.replayBuffer.stalled(displayed,now);
  const displayedOffset=this.replayPosition(displayed);
  const offset=stalled?displayedOffset:this.replayPosition(view.currentTime);
  if(view.ended||stalled&&offset>=this.clip.duration-1){this.finishReplay();return;}
  if(offset>=this.clip.duration-1)return;
  if(this.replayRecoveryOffset!==undefined&&displayedOffset>=this.replayRecoveryOffset+1)this.replayRecoveryOffset=undefined;
  if(!stalled&&!this.replayBuffer.needsRefill(view,!!softwareSurface(this.video)))return;
  if(this.replayRecoveryOffset!==undefined){
   if(stalled)this.finishReplay('存储卡回看中断，请重试。');
   return;
  }
  // The previous playback request succeeded. Resume this clip at the last
  // position, on its existing camera session, and require progress before another retry.
  this.replayRecoveryOffset=offset;
  this.replayBuffer.resetProgress();
  await this.playClip(this.clip,offset,this.playbackRate);
 }
 private finishReplay(error?:string):void{
  if(!this.clip||this.replayResult)return;
  this.replayResult=error?'failed':'ended';
  this.switchingMedia=false;this.mediaGate.reset();
  clearInterval(this.replayTimer);this.replayTimer=undefined;
  clearTimeout(this.modeTimer);this.modeTimer=undefined;
  this.pausePlayback();
  if(error)this.setState('error',error);
  this.updateButtons();
 }
 private playClip(clip:CameraClip,offset=0,speed=this.playbackRate,paused=false,thumbnail=false):Promise<void>{
  if(!this.session||this.operation||this.recording||this.recordingPending)return Promise.resolve();
  const task=this.loadPlayback(clip,offset,speed,paused,thumbnail);
  this.playbackTask=task;
  return task.finally(()=>{if(this.playbackTask===task)this.playbackTask=undefined;});
 }
 private async loadPlayback(clip:CameraClip,offset:number,speed:number,paused:boolean,thumbnail:boolean):Promise<void>{
  const epoch=this.epoch,selection=this.clipSelection,current=()=>epoch===this.epoch&&selection===this.clipSelection;
  clearTimeout(this.modeTimer);this.modeTimer=undefined;
  clearInterval(this.replayTimer);this.replayTimer=undefined;
  this.operation=true;
  let loaded=false;
  try{
   this.replayEmpty=false;this.replayResult=undefined;
   this.switchingMedia=true;this.clipPaused=paused;this.clip=clip;this.playbackRate=speed;this.primaryMediaKey=undefined;
   this.clipOffset=Math.max(0,Math.min(Number.isFinite(offset)?Math.floor(offset):0,clip.duration-1));
   this.renderRate();this.renderLenses();this.setState('waiting-frame','正在读取存储卡录像…');
   this.mediaGate.begin();this.releaseDecoder();this.audio.clearPlayback();this.audio.setPlaybackBuffered(true);
   this.syncReplayAudio(paused||thumbnail);
   this.updateButtons();
   const reply=await this.command({kind:'playback',start:clip.start,offset:this.clipOffset,channel:clip.channel,speed:speed>1?4:1},false,true,current);
   if(!current())return;
   this.switchingMedia=false;
   if(reply){
    this.consumeEvents(this.mediaGate.commit(reply.streamRevision),epoch);
    if(!current())return;
    await this.bufferPlayback(speed,current,clip.duration-this.clipOffset);
    if(!current())return;
    loaded=true;
   }
   if(loaded){
    const view=mediaView(this.video);view.playbackRate=speed;
    if(speed!==1)this.muteReplaySound();
    this.stage.dataset.videoMode='playback';this.stage.dataset.playbackRate=String(speed);
    this.seek.max=String(clip.duration);this.seek.value=String(this.clipOffset);this.renderPlaybackToggle();
    if(!thumbnail)this.browser.position(clip,this.clipOffset);
    const playback=this.player;
    if(paused)playback?.pause();
    else void playback?.play().catch(error=>{if(current())this.showError(error);});
    if(!thumbnail){
     this.replayTimer=setInterval(()=>{void this.refillPlayback().catch(e=>this.showError(e));},250);
     this.armPlaybackFrameTimeout();
    }
   }
  }catch{
   loaded=false;
  }finally{
   if(epoch===this.epoch){this.operation=false;this.updateButtons();}
  }
  if(!loaded&&current()){
   if(thumbnail){this.replayResult='failed';this.switchingMedia=false;this.mediaGate.reset();}
   else this.finishReplay('未能继续播放存储卡录像，请重试。');
  }
 }
 private armPlaybackFrameTimeout():void{
  clearTimeout(this.modeTimer);this.modeTimer=undefined;
  if(!this.clip||this.player?.waitingForDecoder)return;
  const epoch=this.epoch,selection=this.clipSelection;
  this.modeTimer=setTimeout(()=>{
   this.modeTimer=undefined;
   if(epoch!==this.epoch||selection!==this.clipSelection||this.clipPaused||this.stage.dataset.videoState==='playing')return;
   this.finishReplay('未能取得存储卡录像画面，请重试。');
  },25000);
 }
 private renderPlaybackToggle():void{paintReplayPause(this.playbackPause,this.clipPaused);this.stage.dataset.playbackPaused=String(this.clipPaused);}
 private pausePlayback():void{if(!this.clip||this.clipPaused)return;this.clipPaused=true;this.replayBuffer.resetProgress();if(this.player)this.player.pause();else mediaView(this.video).pause();this.syncReplayAudio(true);this.renderPlaybackToggle();this.updateButtons();}
 private async togglePlayback():Promise<void>{
  if(this.cloudEvent){
   if(this.operation)return;
   const event=this.cloudEvent,epoch=this.epoch;
   await this.cloudControls.toggle();
   if(epoch===this.epoch&&event===this.cloudEvent)this.syncCloudSelection();
   return;
  }
  if(!this.clip||this.operation||this.recording)return;
  if(!this.clipPaused){this.pausePlayback();return;}
  if(this.replayResult||!this.player?.waitingForDecoder&&this.replayBuffer.needsRefill(mediaView(this.video),!!softwareSurface(this.video))){await this.selectClip(this.clip,this.replayResult==='ended'?0:this.replayPosition());return;}
  this.replayBuffer.resetProgress();this.clipPaused=false;
  this.renderPlaybackToggle();this.updateButtons();this.armPlaybackFrameTimeout();
  this.syncReplayAudio(false);
  const epoch=this.epoch,clip=this.clip,selection=this.clipSelection,intent=this.replayIntent;
  try{await (this.player??mediaView(this.video)).play();}
  catch(error){
   if(epoch===this.epoch&&clip===this.clip&&selection===this.clipSelection&&intent===this.replayIntent){
    this.pausePlayback();this.showError(error);
   }
  }
 }
 private captureClipThumbnail():void{const clip=this.clip;if(!clip||mediaView(this.video).readyState<2)return;const key=`${clip.channel}:${clip.start}`;if(this.thumbnailKey===key)return;try{const canvas=document.createElement('canvas');canvas.width=320;canvas.height=180;canvas.getContext('2d')!.drawImage(mediaSource(this.video),0,0,320,180);this.browser.thumbnail(clip,canvas.toDataURL('image/jpeg',.7));this.thumbnailKey=key;if(this.previewFrame?.key===key)this.previewFrame.resolve();}catch{/* A failed cover stays retryable rather than using a different hour's frame. */}}
 private albumChanged(album:boolean):void{
  this.stage.dataset.cameraAlbum=String(album);this.stage.querySelector('.device-page-scroll')?.scrollTo(0,0);
  if(album){++this.clipSelection;this.albumRestore=this.pendingClip??this.albumRestore??(this.clip?{clip:this.clip,offset:this.replayPosition(),speed:this.playbackRate,paused:this.clipPaused}:undefined);this.albumRate=this.albumRestore?.speed??this.playbackRate;this.pausePlayback();this.audio.clearPlayback();}
  else{this.albumAbort?.abort();const restore=this.albumRestore;if(restore)void this.selectClip(restore.clip,restore.offset,restore.speed,restore.paused);}
 }
 private selectClip(clip:CameraClip,offset=0,speed=this.albumRate??this.playbackRate,paused=false):Promise<void>{
  const selection=++this.clipSelection,epoch=this.epoch,previous=this.clipTask,album=this.albumTask,playing=this.playbackTask;
  this.pendingClip={clip,offset,speed,paused};this.albumAbort?.abort();
  return this.clipTask=(async()=>{
   await album;await previous;await playing;
   if(selection!==this.clipSelection||epoch!==this.epoch)return;
   this.albumRate=undefined;this.replayRecoveryOffset=undefined;await this.playClip(clip,offset,speed,paused);
   if(selection===this.clipSelection&&epoch===this.epoch)this.albumRestore=this.pendingClip=undefined;
  })();
 }
 private loadAlbumThumbnails(clips:CameraClip[]):void{
  const previous=this.albumTask,foreground=this.clipTask;this.albumAbort?.abort();const abort=new AbortController();this.albumAbort=abort;const epoch=this.epoch;
  this.albumTask=(async()=>{await previous;await foreground;if(abort.signal.aborted||epoch!==this.epoch)return;
   for(const clip of clips){if(abort.signal.aborted||epoch!==this.epoch)break;if(this.browser.hasThumbnail(clip))continue;
    let finish!:()=>void,timeout:ReturnType<typeof setTimeout>|undefined;const frame=new Promise<void>(resolve=>finish=resolve);abort.signal.addEventListener('abort',finish,{once:true});
    const previewFrame={key:`${clip.channel}:${clip.start}`,resolve:finish};this.previewFrame=previewFrame;
    try{await this.playClip(clip,0,1,false,true);if(!abort.signal.aborted&&this.replayResult!=='failed'){timeout=setTimeout(finish,7000);await frame;}if(epoch===this.epoch)this.pausePlayback();}catch{/* Other hours can still have readable frames. */}
    finally{clearTimeout(timeout);abort.signal.removeEventListener('abort',finish);if(this.previewFrame===previewFrame)this.previewFrame=undefined;if(!abort.signal.aborted&&epoch===this.epoch&&!this.browser.hasThumbnail(clip))this.browser.thumbnailUnavailable(clip);}
   }
  })();
 }
 private async returnLive():Promise<void>{
  if(this.playbackTask&&!this.recordingPending){
   const pending=this.playbackTask,epoch=this.epoch;
   this.cancelPlaybackSelection();
   const selection=this.clipSelection;
   await pending;
   if(epoch!==this.epoch||selection!==this.clipSelection)return;
  }
  if(this.operation&&!this.cloudEvent||this.recordingPending)return;if(this.recording){await this.toggleRecord();if(this.recording||this.operation)return;}
  const leavingPlayback=!!this.clip||this.replayEmpty;
  ++this.careEpoch;this.showView('live');
  if(this.cloudEvent){this.cleanup();await this.start();return;}
  if(!leavingPlayback||!this.session){if(!this.busy)await this.start();return;}
  clearInterval(this.replayTimer);this.replayTimer=undefined;
  clearTimeout(this.modeTimer);this.modeTimer=undefined;
  this.replayResult=undefined;this.replayRecoveryOffset=undefined;
  this.operation=true;this.switchingMedia=true;this.mediaGate.begin();this.clip=undefined;this.clipPaused=false;this.playbackRate=1;this.primaryMediaKey=undefined;
  this.releaseDecoder();this.audio.clearPlayback();this.audio.setPlaybackBuffered(false);this.syncReplayAudio(false);this.setState('waiting-frame','正在返回实时画面…');
  const epoch=this.epoch,reply=await this.command({kind:'live'});if(epoch!==this.epoch)return;this.switchingMedia=false;this.operation=false;
  if(reply){this.secondary?.reset();this.renderRate();this.stage.dataset.videoMode='live';this.renderLenses();this.consumeEvents(this.mediaGate.commit(reply.streamRevision),epoch);}
  else this.fail('无法恢复实时画面，请重新连接摄像机。');this.updateButtons();
 }
}
