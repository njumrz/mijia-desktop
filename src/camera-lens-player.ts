import {mediaView,mediaSource,requestMediaFrame,cancelMediaFrame,softwareSurface} from './media-surface';
import {nativeVideoPlayer,nativeVideoSupported,type NativeVideoPlayer} from './native-video';
import {cameraViewMessage,DECODER_WAITING,playbackIssue} from './playback-error';
import {CameraFrameClock,type CameraRecordingPoint} from './camera-frame-clock';
import {CameraLensRecovery} from './camera-lens-recovery';
import {PlaybackTrace} from './camera-playback-trace';
import {decodeCameraPacket} from './camera-packet';
import type {CameraEvent} from './camera-types';
import type {AppError} from './types';
import {cameraConnectDots} from './ui/camera-control-view';
import {button,element} from './ui/dom';

interface CameraLensFrameStats {count:number;width:number;height:number}
type LensStatus='waiting-frame'|'decoder-wait'|'playing'|'stopped'|'error';
const BUFFER_LIMIT=4*1024*1024;
const FRAME_TIMEOUT=15000;

/** A decoder for one lens only. The owning camera session supplies every event. */
export class CameraLensPlayer {
 playback=new PlaybackTrace();
 readonly viewport=document.createElement('div');
 readonly video=document.createElement('video');
 private dots=cameraConnectDots();
 private message=element('p','camera-state');
 private retry=button('重新播放','camera-retry',()=>{
  this.recovery.retry();this.warned=false;
  this.show('waiting-frame','等待画面…');
  this.armMissing(this.epoch);
 });
 private status=element('div','camera-secondary-state',this.dots,this.message,this.retry);
 private player?:NativeVideoPlayer;
 private revision=-1;
 private quality?:string;
 private clock=new CameraFrameClock();
 private lastRecordingPoint:CameraRecordingPoint={};
 private epoch=0;
 private request?:number;
 private timeout?:ReturnType<typeof setTimeout>;
 private presentationHidden=false;
 private statusVisible=true;
 private interactive=false;
 private disposed=false;
 private hasFrame=false;
 private warned=false;
 private stats:CameraLensFrameStats={count:0,width:0,height:0};

 constructor(readonly lensId:number,private onFrame:(stats:CameraLensFrameStats)=>void=()=>{},
  private onError:(issue:AppError)=>void=()=>{},private preview=false,public recovery=new CameraLensRecovery()) {
  this.viewport.className='camera-secondary-viewport';
  this.viewport.dataset.lensId=String(lensId);
  this.viewport.style.cssText='background:#000;aspect-ratio:16/9;overflow:hidden';
  mediaView(this.video).muted=true;this.video.autoplay=true;this.video.playsInline=true;
  this.video.setAttribute('aria-label',`摄像机镜头 ${lensId} 实时画面`);
  this.video.style.cssText='position:absolute;inset:0;display:block;width:100%;height:100%;object-fit:contain;object-position:center;background:#000';
  this.message.setAttribute('role','status');
  this.viewport.append(this.video,this.status);

  this.reset();
 }

 get playing():boolean{return this.hasFrame&&!this.disposed;}
 get waitingForDecoder():boolean{return this.player?.waitingForDecoder===true;}
 get hasMediaInput():boolean{return this.player!==undefined;}
 get streamRevision():number{return this.revision;}
 get liveQuality():string|undefined{return this.quality;}
 resumeAfterMove():void{this.player?.resumeAfterMove();}
 get recordingPoint(){return mediaView(this.video).readyState>=2?{...this.lastRecordingPoint,...this.clock.at(mediaView(this.video).currentTime)}:this.lastRecordingPoint;}

 setPresentationHidden(hidden:boolean):void{
  if(this.presentationHidden===hidden)return;
  this.presentationHidden=hidden;
  this.player?.setPresentationHidden(hidden);
  if(hidden&&this.request!==undefined){cancelMediaFrame(this.video,this.request);this.request=undefined;}
  if(!hidden&&this.player&&this.request===undefined)this.watchFrame(this.epoch);
  if(!hidden)this.resumeAfterMove();
  this.armMissing(this.epoch);
 }
 setLiveInteractive(interactive:boolean):void{
  this.interactive=interactive;
  this.player?.setLiveInteractive(interactive);
 }

 setStatusVisible(visible:boolean):void{
  if(this.statusVisible===visible)return;
  this.statusVisible=visible;this.updateStatusVisibility();
 }

 feed(event:CameraEvent&{lensId?:number}):void {
  if(this.disposed||event.lensId!==undefined&&event.lensId!==this.lensId)return;
  const revision=event.streamRevision??0;
  if(revision<this.revision)return;
  if(event.error){this.fail(event.error);return;}
  if(event.state==='stopped'){this.reset('此镜头已停止');return;}
  if(event.state==='waiting-frame'&&!this.hasFrame&&!this.waitingForDecoder&&this.viewport.dataset.videoState!=='error')this.show('waiting-frame','等待画面…');
  if(event.state!=='media'||!event.data)return;
  if(revision>this.revision||!this.player){
   if(event.keyframe===false)return;
   if(!this.recovery.accept(event.keyframe))return;
   this.clearDecoder();this.revision=revision;
   this.hasFrame=false;this.warned=false;this.show('waiting-frame','等待画面…');
   this.attach();
  }
  if(!this.player)return;
  this.quality=event.liveQuality;
  this.clock.observe(event,mediaView(this.video).currentTime);
  try {
   const bytes=decodeCameraPacket(event.data);
   if(bytes.byteLength>BUFFER_LIMIT){this.fail(playbackIssue('format'));return;}
   this.player.feed(bytes.buffer,event.keyframe);
  } catch {this.fail(playbackIssue('format'));}
 }

 /** A session restart resets its independent revision, buffers and frame counter. */
 reset(stoppedMessage?:string):void {
  const changed=this.playback.changed;
  this.playback=new PlaybackTrace();this.playback.changed=changed;
  if(this.disposed)return;
  this.clearDecoder();this.revision=-1;this.hasFrame=false;this.warned=false;
  this.lastRecordingPoint={};
  this.stats={count:0,width:0,height:0};
  this.viewport.dataset.decodedFrames='0';delete this.viewport.dataset.videoWidth;delete this.viewport.dataset.videoHeight;
  if(stoppedMessage)this.show('stopped',stoppedMessage);
  else this.show('waiting-frame','等待画面…');
 }

 unavailable(message:string,issue?:AppError):void {
  if(this.disposed)return;
  if(!this.preview&&issue?.retryable&&!this.player&&this.recovery.waitingForManualFrame)return;
  this.clearDecoder();this.hasFrame=false;this.show('error',message,issue?.retryable);
  if(issue){
   this.recovery.interrupted(issue.retryable);
   this.onError(issue);
  }
 }

 dispose():void {
  if(this.disposed)return;
  this.disposed=true;this.clearDecoder();this.hasFrame=false;
 }

 private updateStatusVisibility():void {
  this.status.hidden=!this.statusVisible||this.viewport.dataset.videoState==='playing';
 }
 private show(state:LensStatus,message='',retryable=false):void {
  const loading=state==='waiting-frame'||state==='decoder-wait';
  const caption=loading?'':message;
  this.viewport.dataset.videoState=state;
  this.dots.hidden=!loading;
  if(loading&&this.dots.getAttribute('aria-label')!==message)this.dots.setAttribute('aria-label',message);
  this.message.hidden=!caption;
  if(this.message.textContent!==caption)this.message.textContent=caption;
  this.retry.hidden=this.preview||state!=='error'||!retryable;
  this.updateStatusVisibility();
 }
 private fail(issue:AppError,allowRecovery=issue.retryable):void {
  this.clearDecoder();this.recovery.interrupted(allowRecovery);this.hasFrame=false;
  this.show('error',cameraViewMessage(issue,'此镜头暂时没有画面。'),issue.retryable);
  if(!this.warned){this.warned=true;this.onError(issue);}
 }
 private attach():void {
  if(!nativeVideoSupported()){this.fail(playbackIssue('unsupported'));return;}
  const epoch=this.epoch;
  try {
   const player=nativeVideoPlayer(this.video,kind=>{if(epoch===this.epoch&&!this.disposed)this.fail(playbackIssue(kind));},true,waiting=>{
    if(epoch!==this.epoch||this.disposed)return;
    if(waiting)this.hasFrame=false;
    this.show(waiting?'decoder-wait':'waiting-frame',waiting?DECODER_WAITING:'等待画面…');
    this.armMissing(epoch);
   },this.preview,this.recovery.preference,undefined,this.playback,this.interactive);
   if(epoch!==this.epoch||this.disposed){player.destroy();return;}
   this.player=player;player.setPresentationHidden(this.presentationHidden);
   this.watchFrame(epoch);
   void Promise.resolve(player.play()).catch(()=>{});
  } catch {if(epoch===this.epoch)this.fail(playbackIssue('start'));}
 }

 private watchFrame(epoch:number):void {
  if(epoch!==this.epoch||this.disposed||this.presentationHidden)return;
  this.request=requestMediaFrame(this.video,(_now,metadata)=>{
   this.request=undefined;
   if(epoch!==this.epoch||this.disposed||this.presentationHidden)return;
   if(this.player?.canPresent===false||metadata.width<=0||metadata.height<=0||metadata.presentedFrames<=0){this.watchFrame(epoch);return;}
   this.hasFrame=true;this.warned=false;
   this.lastRecordingPoint=this.clock.at(mediaView(this.video).currentTime);
   this.stats={count:this.stats.count+1,width:mediaView(this.video).videoWidth,height:mediaView(this.video).videoHeight};
   this.viewport.dataset.decodedFrames=String(this.stats.count);
   this.viewport.dataset.videoWidth=String(this.stats.width);this.viewport.dataset.videoHeight=String(this.stats.height);
   if(this.stats.width>0&&this.stats.height>0)this.viewport.style.aspectRatio=`${this.stats.width}/${this.stats.height}`;
   if(this.viewport.dataset.videoState!=='playing')this.show('playing');
   this.armMissing(epoch);this.onFrame(this.stats);this.watchFrame(epoch);
  });
 }

 private armMissing(epoch:number):void {
  if(this.timeout)clearTimeout(this.timeout);this.timeout=undefined;
  const manualWait=this.recovery.waitingForManualFrame&&!this.player;
  if((!this.hasFrame&&!manualWait)||this.presentationHidden||this.waitingForDecoder)return;
  this.timeout=setTimeout(()=>{
   this.timeout=undefined;
   if(epoch===this.epoch&&!this.disposed&&!this.player?.awaitingFirstFrame){
    this.fail({kind:'videoFrameTimeout',message:'暂未收到可播放的视频帧。',retryable:true},!manualWait);
   }
  },FRAME_TIMEOUT);
 }

 private clearDecoder():void {
  ++this.epoch;
  this.quality=undefined;
  this.clock.reset();
  if(this.timeout)clearTimeout(this.timeout);this.timeout=undefined;
  if(this.request!==undefined)cancelMediaFrame(this.video,this.request);this.request=undefined;
  const player=this.player;this.player=undefined;
  player?.destroy();
  this.video.removeAttribute('src');this.video.load();
 }
}

interface VideoLayout {video:HTMLVideoElement;rect:DOMRect;clip:{left:number;top:number;right:number;bottom:number};primary:boolean}

/** One decoded lens only, independent of page/fullscreen geometry and tools. */
export function captureCameraLens(video:HTMLVideoElement):string{
 if(mediaView(video).readyState<2||mediaView(video).videoWidth<=0||mediaView(video).videoHeight<=0)throw Error('等待该镜头的实际画面后可截图。');
 const scale=Math.min(1,4096/mediaView(video).videoWidth,4096/mediaView(video).videoHeight,Math.sqrt(16*1024*1024/(mediaView(video).videoWidth*mediaView(video).videoHeight)));
 const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(mediaView(video).videoWidth*scale));canvas.height=Math.max(1,Math.round(mediaView(video).videoHeight*scale));
 const ctx=canvas.getContext('2d');if(!ctx)throw Error('当前环境无法生成截图。');ctx.drawImage(mediaSource(video),0,0,canvas.width,canvas.height);return canvas.toDataURL('image/png').split(',')[1];
}

function visibleLayout(container:HTMLElement,video:HTMLVideoElement):VideoLayout|undefined {
 const visual=softwareSurface(video)?.canvas??video;
 if(!visual.isConnected||!container.contains(visual)||!visual.getClientRects().length)return;
 const viewport=visual.parentElement;
 const rect=(viewport?.hasAttribute('data-camera-zoomed')?viewport:visual).getBoundingClientRect();
 const bounds=container.getBoundingClientRect();
 if(rect.width<=0||rect.height<=0||bounds.width<=0||bounds.height<=0)return;
 const clip={left:Math.max(rect.left,bounds.left),top:Math.max(rect.top,bounds.top),right:Math.min(rect.right,bounds.right),bottom:Math.min(rect.bottom,bounds.bottom)};
 for(let current:HTMLElement|null=visual;current;current=current.parentElement){
  const style=getComputedStyle(current);
  if(style.display==='none'||style.visibility==='hidden'||style.visibility==='collapse'||Number(style.opacity)===0)return;
  if(current!==visual&&current!==container){
   const bounds=current.getBoundingClientRect();
   if(/hidden|clip|auto|scroll/.test(style.overflowX)){clip.left=Math.max(clip.left,bounds.left);clip.right=Math.min(clip.right,bounds.right);}
   if(/hidden|clip|auto|scroll/.test(style.overflowY)){clip.top=Math.max(clip.top,bounds.top);clip.bottom=Math.min(clip.bottom,bounds.bottom);}
  }
  if(current===container)break;
 }
 if(clip.left>=clip.right||clip.top>=clip.bottom)return;
 const primary=video.closest<HTMLElement>('[data-primary]')?.dataset.primary==='true';
 return {video,rect,clip,primary};
}

/** Capture video pixels only, following the current stacked or picture-in-picture layout. */
export function captureCameraLayout(container:HTMLElement,videos:readonly HTMLVideoElement[]):string {
 const layouts=videos.map(video=>visibleLayout(container,video)).filter((layout):layout is VideoLayout=>!!layout);
 if(!layouts.some(({video})=>mediaView(video).readyState>=2&&mediaView(video).videoWidth>0&&mediaView(video).videoHeight>0))throw new Error('等待视频画面后可截图。');
 const left=Math.min(...layouts.map(({clip})=>clip.left)),top=Math.min(...layouts.map(({clip})=>clip.top));
 const right=Math.max(...layouts.map(({clip})=>clip.right)),bottom=Math.max(...layouts.map(({clip})=>clip.bottom));
 const width=right-left,height=bottom-top;
 const main=layouts.find(layout=>layout.primary)??layouts[0];
 const scale=Math.min(Math.min(mediaView(main.video).videoWidth||main.rect.width,4096)/main.rect.width,8192/width,8192/height,Math.sqrt(16*1024*1024/(width*height)));
 const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(width*scale));canvas.height=Math.max(1,Math.round(height*scale));
 const context=canvas.getContext('2d');if(!context)throw new Error('当前环境无法生成截图。');
 context.fillStyle='#000';context.fillRect(0,0,canvas.width,canvas.height);
 // Draw the large image first, then the inset. Otherwise preserve the caller's DOM paint order.
 layouts.sort((a,b)=>Number(b.primary)-Number(a.primary));
 let painted=0;
 for(const {video,rect,clip}of layouts){
  if(mediaView(video).readyState<2||mediaView(video).videoWidth<=0||mediaView(video).videoHeight<=0)continue;
  const ratio=Math.min(rect.width/mediaView(video).videoWidth,rect.height/mediaView(video).videoHeight);
  const destinationWidth=mediaView(video).videoWidth*ratio,destinationHeight=mediaView(video).videoHeight*ratio;
  const x=rect.left+(rect.width-destinationWidth)/2,y=rect.top+(rect.height-destinationHeight)/2;
  context.save();context.beginPath();context.rect((clip.left-left)*scale,(clip.top-top)*scale,(clip.right-clip.left)*scale,(clip.bottom-clip.top)*scale);context.clip();
  try{context.fillStyle='#000';context.fillRect((rect.left-left)*scale,(rect.top-top)*scale,rect.width*scale,rect.height*scale);context.drawImage(mediaSource(video),(x-left)*scale,(y-top)*scale,destinationWidth*scale,destinationHeight*scale);++painted;}
  catch{/* A lens can lose its decoded image while the other lens remains usable. */}
  finally{context.restore();}
 }
 if(!painted)throw new Error('等待视频画面后可截图。');
 return canvas.toDataURL('image/png').split(',')[1];
}
