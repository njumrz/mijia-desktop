import type mpegts from 'mpegts.js';
import {isTauri} from '@tauri-apps/api/core';
import {cancelMediaFrame,detachSurface,mediaView,requestMediaFrame,type MediaView} from './media-surface';
import {forceCameraSoftware,PlaybackTrace,type PlayerMode} from './camera-playback-trace';
import {canUseSoftware,decoderRuntimeMissing,playFailure,systemPlaybackFailure,type PlaybackFailure} from './playback-error';
import {REPLAY_FORWARD_BYTES} from './camera-replay-buffer';
import {LiveVideoBuffer} from './live-video-buffer';
let engine:typeof mpegts|undefined;
let loading:Promise<typeof mpegts>|undefined;
/** One shared, retryable feature load; does not create a transport or decoder. */
export function loadVideoEngine():Promise<typeof mpegts>{
 return loading??=import('mpegts.js').then(module=>engine=module.default).catch(error=>{loading=undefined;throw error;});
}
export function nativeVideoSupported():boolean{return isTauri()||!!engine?.isSupported();}

export interface NativeVideoPlayer {
 readonly waitingForDecoder:boolean;
 readonly canPresent:boolean;
 readonly awaitingFirstFrame:boolean;
 setPresentationHidden(hidden:boolean):void;
 resumeAfterMove():void;
 feed(data:ArrayBuffer,keyframe?:boolean):void;
 play():Promise<void>;
 pause():void;
 setLiveInteractive(interactive:boolean):void;
 destroy():void;
}
/** Shared inert MPEG-TS IPC loader for the detail viewer and monitor tiles. */
function systemVideoPlayer(video:HTMLVideoElement,attach:(feed:(buffer:ArrayBuffer)=>void)=>()=>void,error:(type:string,detail:string)=>void,live=true,latencyChasing=live):mpegts.Player {
 const mpegts=engine;if(!mpegts)throw Error('视频组件尚未加载，请重试。');
 class IpcLoader implements mpegts.BaseLoader {
  _status=0;_needStash=false;readonly type='xiaomi-native-session';get status(){return this._status}get needStashBuffer(){return false}
  onContentLengthKnown!:(length:number)=>void;onURLRedirect!:(url:string)=>void;onDataArrival!:(data:ArrayBuffer,start:number,length?:number)=>void;onError!:(type:mpegts.LoaderErrors,error:mpegts.LoaderErrorMessage)=>void;onComplete!:(from:number,to:number)=>void;
  private offset=0;private detach?:()=>void;
  isWorking(){return this._status===2}
  open(){this._status=2;this.detach=attach(buffer=>{if(this._status!==2)return;const start=this.offset;this.offset+=buffer.byteLength;this.onDataArrival(buffer,start,this.offset);});}
  abort(){this._status=4;this.detach?.();this.detach=undefined;}
  destroy(){this.abort();}
 }
 mpegts.LoggingControl.applyConfig({enableAll:false,enableDebug:false,enableInfo:false,enableWarn:false,enableError:false});
 const player=mpegts.createPlayer({type:'mpegts',isLive:live,hasAudio:false,hasVideo:true,url:'native-session'},{customLoader:IpcLoader,enableWorker:false,enableStashBuffer:false,lazyLoad:false,liveBufferLatencyChasing:latencyChasing,liveBufferLatencyMaxLatency:2,liveBufferLatencyMinRemain:.5,autoCleanupSourceBuffer:true,autoCleanupMaxBackwardDuration:live?30:8,autoCleanupMinBackwardDuration:live?15:4});
 player.on(mpegts.Events.ERROR,error);player.attachMediaElement(video);player.load();return player;
}

export const SYSTEM_FIRST_FRAME_MS=12000;
export const SOFTWARE_FIRST_FRAME_MS=15000;
const LIVE_GOP_LIMIT=4*1024*1024;

export class LiveGop {
 private packets:ArrayBuffer[]=[];
 private size=0;
 private gap=true;
 private initial=true;
 constructor(private limit=LIVE_GOP_LIMIT){}
 push(data:ArrayBuffer,keyframe?:boolean):void{
  if(keyframe===true){this.clear();this.gap=false;}
  else if(keyframe===undefined&&this.initial)this.gap=false;
  this.initial=false;
  if(this.gap)return;
  if(this.size+data.byteLength>this.limit){this.gap=true;return;}
  this.packets.push(data);this.size+=data.byteLength;
 }
 pending():{packets:readonly ArrayBuffer[];needsKeyframe:boolean}{
  return {packets:this.packets,needsKeyframe:this.gap||!this.packets.length};
 }
 take():{packets:readonly ArrayBuffer[];needsKeyframe:boolean}{
  const result=this.pending();
  this.clear();return result;
 }
 clear():void{this.packets=[];this.size=0;this.gap=true;this.initial=true;}
}

interface DecoderPreference {software:boolean;startupRetryUsed?:boolean}
const owners=new WeakMap<HTMLVideoElement,()=>void>();
let generationSerial=0;

/** A decoder switch only consumes packets already delivered to this lens. */
export function nativeVideoPlayer(video:HTMLVideoElement,error:(kind:PlaybackFailure)=>void,live=true,capacityChanged?:(waiting:boolean)=>void,preview=false,
 preference:DecoderPreference={software:false},reportFailure?:(decoder:PlayerMode,stage:string)=>void,trace=new PlaybackTrace(),interactive?:boolean):NativeVideoPlayer{
 owners.get(video)?.();
 let system:mpegts.Player|undefined,soft:import('./software-video').CompatVideo|undefined,push:((data:ArrayBuffer)=>void)|undefined;
 let mode:PlayerMode='system',generation=++generationSerial,playSerial=0;
 trace.enter(mode,generation);
 const enter=(next:PlayerMode)=>{mode=next;trace.enter(mode,generation);};
 let closed=false,hidden=false,wantsPlayback=video.autoplay,presented=false,received=false;
 let timer:ReturnType<typeof setTimeout>|undefined,frame:number|undefined;
 let waitingForDecoder=false,needsKeyframe=false;
 let moveResumePending=false;
 const gop=new LiveGop();
 let replayCache:ArrayBuffer[]=[],replayBytes=0;
 const lifetime=new AbortController();
 const playMedia=async()=>{try{await mediaView(video).play();}catch(issue){if(closed)return;const kind=playFailure(issue,video.error?.code);if(!kind||kind==='policy')throw issue;if(!soft&&canUseSoftware(kind)){await fallback();return;}error(kind);}};
 const liveBuffer=live?new LiveVideoBuffer(video,interactive,playMedia):undefined;
 if(liveBuffer)video.autoplay=false;
 const setDecoderWaiting=(waiting:boolean)=>{
  if(waitingForDecoder===waiting)return;
  waitingForDecoder=waiting;
  if(!closed)capacityChanged?.(waiting);
 };
 const clearInput=()=>{gop.clear();replayCache=[];replayBytes=0;};
 const stopWatching=()=>{
  clearTimeout(timer);timer=undefined;
  if(frame!==undefined)cancelMediaFrame(video,frame);
  frame=undefined;
 };
 const arm=()=>{
  if(closed||hidden||presented||timer!==undefined)return;
  const current=mode,started=generation;
  if(current!=='software'&&current!=='keyframe'&&(current!=='system'||!received))return;
  timer=setTimeout(()=>{
   if(closed||hidden||presented||mode!==current||generation!==started)return;
   timer=undefined;
   if(current==='system')void fallback('timeout');
   else fail(current==='keyframe'?'decode':'timeout');
  },current==='system'?SYSTEM_FIRST_FRAME_MS:SOFTWARE_FIRST_FRAME_MS);
 };
 const watch=()=>{
  if(closed||hidden||presented||frame!==undefined||mode!=='system'&&mode!=='software')return;
  const started=generation;
  frame=requestMediaFrame(video,(_now,metadata)=>{
   if(closed||hidden||started!==generation||mode!=='system'&&mode!=='software')return;
   frame=undefined;
   if(metadata.width<=0||metadata.height<=0||metadata.presentedFrames<=0){watch();return;}
   presented=true;trace.rendered();clearInput();stopWatching();
  });
 };
 const cache=(data:ArrayBuffer,keyframe?:boolean)=>{
  if(live){gop.push(data,keyframe);return;}
  if(data.byteLength>REPLAY_FORWARD_BYTES)return;
  while(replayBytes+data.byteLength>REPLAY_FORWARD_BYTES&&replayCache.length)replayBytes-=replayCache.shift()!.byteLength;
  replayCache.push(data);replayBytes+=data.byteLength;
 };
 const feed=(data:ArrayBuffer,keyframe?:boolean)=>{
  if(closed||mode==='failed'||!data.byteLength)return;
  if(mode==='keyframe'){
   if(keyframe!==true)return;
   cache(data,true);void openSoftware();return;
  }
  if(soft){
   if(needsKeyframe&&keyframe===false)return;
   needsKeyframe=false;void soft.feed(data,keyframe).catch(()=>{});return;
  }
  if(!presented)cache(data,keyframe);
  received=true;arm();
  if(push&&(!needsKeyframe||keyframe!==false)){
   needsKeyframe=false;push(data);
  }
 };
 const clearSystem=()=>{
  liveBuffer?.stop();
  push=undefined;const player=system;system=undefined;
  if(player)for(const command of [()=>player.pause(),()=>player.unload(),()=>player.detachMediaElement(),()=>player.destroy()]){
   try{command();}catch{/* Failed MSE paths may already be detached. */}
  }
 };
 const fail=(kind:PlaybackFailure,stage:string=kind)=>{
  if(closed||mode==='failed')return;
  reportFailure?.(mode,mode==='keyframe'?'keyframeTimeout':stage);
  enter('failed');liveBuffer?.stop();stopWatching();clearInput();setDecoderWaiting(false);error(kind);
 };
 // A rejected play promise belongs to the view and decoder generation that
 // issued it. A later fallback may already have rendered on the same element.
 const playCurrent=async(source:MediaView)=>{
  const startedIn=mode,startedGeneration=generation,request=++playSerial;
  const stale=()=>closed||startedIn!==mode||startedGeneration!==generation||
   request!==playSerial||source!==mediaView(video);
  try{await source.play();}
  catch(issue){
   const ignored=stale();
   trace.settled(startedIn,startedGeneration,true,ignored);
   if(ignored)return;
   const kind=playFailure(issue,source.error?.code);
   if(!kind||kind==='policy')throw issue;
   if(mode==='system'&&canUseSoftware(kind)){await fallback(kind);return;}
   fail(kind);
   return;
  }
  trace.settled(startedIn,startedGeneration,false,stale());
 };
 const liveBuffer=live&&interactive!==undefined?new LiveVideoBuffer(video,interactive,()=>playCurrent(mediaView(video))):undefined;
 const autoplay=video.autoplay;
 if(liveBuffer)video.autoplay=false;
 const openSoftware=async()=>{
  const started=++generationSerial;
  generation=started;enter('opening');presented=false;stopWatching();
  const current=()=>!closed&&generation===started&&(mode==='opening'||mode==='software');
  try{
   const {CompatVideo}=await import('./software-video');if(!current())return;
   const next=await CompatVideo.open(video,{
    format:'mpegts',preserveSource:live&&!preview,replay:!live,signal:lifetime.signal,
    progress:step=>{if(current())trace.worker(step);},
    error:(_message,kind)=>{if(current())softwareFailure(kind);},
    capacity:waiting=>{if(current()&&waiting)setDecoderWaiting(true);},
    yielded:live?()=>{
     if(!current()||mode!=='software')return;
     soft=undefined;setDecoderWaiting(true);void openSoftware();
    }:undefined,
   });
   if(!current()){detachSurface(video,next);return;}
   soft=next;soft.setPresentationHidden(hidden);enter('software');setDecoderWaiting(false);
   if(!current())return;
   const pending=live?gop.take():{packets:replayCache,needsKeyframe:false};
   clearInput();needsKeyframe=pending.needsKeyframe;
   watch();arm();
   for(const data of pending.packets){
    if(!current())return;
    void next.feed(data).catch(()=>{});
   }
   if(!current())return;
   if(wantsPlayback)await playCurrent(next);else next.pause();
  }catch(reason){if(current())fail(decoderRuntimeMissing(reason)?'runtime':'start');}
 };
 const softwareFailure=(kind:string)=>{
  if(live&&mode==='software'&&!presented&&kind==='decodeFailed'&&!preference.startupRetryUsed){
   // The failing surface releases its worker. Resume on a fresh keyframe in this media session.
   preference.startupRetryUsed=true;
   soft=undefined;enter('keyframe');stopWatching();clearInput();arm();
   return;
  }
  fail(kind==='decodeRender'?'render':'decode',kind);
 };
 const fallback=async(reason:PlaybackFailure='unsupported')=>{
  if(closed||mode!=='system')return;
  if(!isTauri()){fail(reason);return;}
  preference.software=true;enter('opening');
  const rate=video.playbackRate;wantsPlayback||=!video.paused;
  stopWatching();clearSystem();
  try{video.removeAttribute('src');video.load();video.playbackRate=rate;}
  catch{/* A failed system surface must not prevent worker admission. */}
  await openSoftware();
 };
 const failed=()=>{
  if(closed||mode!=='system')return;
  const kind=systemPlaybackFailure(video.error?.code);
  if(kind&&canUseSoftware(kind))void fallback(kind);else if(kind)fail(kind);
 };
 const destroy=()=>{
  if(closed)return;
  closed=true;lifetime.abort();stopWatching();video.removeEventListener('error',failed);
  clearSystem();if(liveBuffer)video.autoplay=autoplay;if(soft)detachSurface(video,soft);soft=undefined;clearInput();
  if(owners.get(video)===destroy)owners.delete(video);
 };
 owners.set(video,destroy);
 video.addEventListener('error',failed);
 try{
  if(forceCameraSoftware()||preference.software||!engine?.isSupported()||!video.requestVideoFrameCallback)void fallback();
  else{
   system=systemVideoPlayer(video,next=>{
    if(closed||mode!=='system')return()=>{};
    // A synchronous demux failure can occur both on first attach and on a later packet.
    const deliver=(packet:ArrayBuffer)=>{
     try{next(packet);}catch{if(push===deliver)void fallback('format');}
    };
    push=deliver;
    // The IPC reader can already have delivered a complete batch before MSE
    // opens its loader. Feed its bounded startup cache in arrival order.
    if(received){
     const startup=live?gop.pending():{packets:replayCache,needsKeyframe:false};
     needsKeyframe=startup.needsKeyframe;
     for(const packet of startup.packets){
      if(push!==deliver||mode!=='system')break;
      deliver(packet);
     }
    }
    return()=>{if(push===deliver)push=undefined;};
   },(type,detail)=>{
    if(closed||mode!=='system')return;
    const kind=systemPlaybackFailure(video.error?.code);
    if(type===engine?.ErrorTypes.NETWORK_ERROR||kind==='network')fail('network');
    else if(detail===engine?.ErrorDetails.MEDIA_CODEC_UNSUPPORTED||detail===engine?.ErrorDetails.MEDIA_MSE_ERROR||live)void fallback('format');
    else fail('format');
   },live,live&&!liveBuffer);
   if(mode!=='system')clearSystem();
   else{watch();if(wantsPlayback)liveBuffer?.start();}
  }
 }catch{void fallback();}
 const play=async()=>{
  wantsPlayback=true;
  if(closed||mode==='opening'||mode==='keyframe'||mode==='failed')return;
  if(liveBuffer&&mode==='system'){if(!hidden)liveBuffer.start();return;}
  await playCurrent(mediaView(video));
 };
 const resumeAfterMove=()=>{
  if(moveResumePending||closed||mode!=='system'||!wantsPlayback)return;
  moveResumePending=true;
  // A legacy DOM move can pause the media asynchronously. Wait until the moved
  // element is attached again and check the same player's current play intent.
  requestAnimationFrame(()=>{
   moveResumePending=false;
   if(!closed&&mode==='system'&&wantsPlayback&&!hidden&&video.isConnected&&video.paused)void play().catch(()=>{});
  });
 };
 const setPresentationHidden=(value:boolean)=>{
  if(hidden===value)return;
  hidden=value;soft?.setPresentationHidden(value);
  if(hidden){liveBuffer?.stop();stopWatching();}
  else{watch();arm();if(mode==='system'&&wantsPlayback)liveBuffer?.start();}
 };
 const pause=()=>{if(!closed){wantsPlayback=false;++playSerial;liveBuffer?.stop();mediaView(video).pause();}};
 return {get waitingForDecoder(){return waitingForDecoder;},get canPresent(){return !closed&&(mode==='system'||mode==='software');},get awaitingFirstFrame(){return !presented&&mode!=='failed';},setPresentationHidden,resumeAfterMove,setLiveInteractive:value=>liveBuffer?.setInteractive(value),feed,play,pause,destroy};
}
