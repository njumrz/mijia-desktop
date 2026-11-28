const MONITOR_BUFFER = 4;
const MONITOR_LIMIT = 8;
const MAX_REFILL_MS = 4500;
const MIN_PLAYABLE = 0.15;
const TIME_TOLERANCE = 0.03;

interface PlaybackDecision {
 hold: boolean;
 seek?: number;
 rate?: number;
}

export function livePlaybackDecision(
 buffered: TimeRanges, time: number, interactive: boolean, refilling: boolean, refillMs: number,
): PlaybackDecision {
 if (!buffered.length) return {hold:true};
 const last=buffered.length-1, edge=buffered.end(last);
 const limit=interactive ? 2 : MONITOR_LIMIT;
 const target=interactive ? .5 : MONITOR_BUFFER;
 const minimum=interactive ? .02 : MIN_PLAYABLE;
 if (edge-time>limit) {
  const start=buffered.start(last);
  if(edge-start>=minimum)return {hold:false,seek:Math.max(start,edge-target),rate:1};
 }

 for(let i=0;i<buffered.length;i++){
  const start=buffered.start(i), end=buffered.end(i);
  const ahead=end-Math.max(start,time);
  if(ahead<minimum)continue;
  const seek=start>time+TIME_TOLERANCE?start:undefined;
  if(!interactive&&(refilling||seek!==undefined)&&ahead<MONITOR_BUFFER&&refillMs<MAX_REFILL_MS)return {hold:true};
  return {hold:false,seek,rate:!interactive&&ahead>MONITOR_BUFFER+1?1.06:1};
 }
 return {hold:true};
}

/** Pace MSE playback using its existing encoded buffer. */
export class LiveVideoBuffer {
 private timer?: ReturnType<typeof setInterval>;
 private refillSince?: number;
 private pendingPlay?: Promise<void>;
 private playBlocked=false;
 private interactive: boolean;

 constructor(private video: HTMLVideoElement, interactive: boolean, private resume: () => Promise<void>) {
  this.interactive=interactive;
 }
 start(): void {
  this.playBlocked=false;
  if(this.timer===undefined){
   this.refillSince=performance.now();
   this.timer=setInterval(()=>this.update(),150);
  }
  this.update();
 }
 stop(): void {
  clearInterval(this.timer);
  this.timer=undefined;
  this.refillSince=undefined;
  this.video.playbackRate=1;
 }
 setInteractive(interactive: boolean): void {
  if(this.interactive===interactive)return;
  this.interactive=interactive;
  this.refillSince=interactive?undefined:performance.now();
  this.update();
 }
 private update(): void {
  if(this.timer===undefined||this.video.seeking||this.video.error)return;
  const now=performance.now();
  const {buffered,currentTime}=this.video;
  const decision=livePlaybackDecision(buffered,currentTime,this.interactive,this.refillSince!==undefined,now-(this.refillSince??now));
  if(decision.hold){
   this.refillSince??=now;
   if(!this.video.paused)this.video.pause();
   return;
  }
  this.refillSince=undefined;
  if(decision.seek!==undefined)this.video.currentTime=decision.seek;
  if(decision.rate!==undefined&&this.video.playbackRate!==decision.rate)this.video.playbackRate=decision.rate;
  if(this.video.paused&&!this.pendingPlay&&!this.playBlocked){
   this.pendingPlay=this.resume().catch(error=>{
    if(error?.name==='NotAllowedError')this.playBlocked=true;
   }).finally(()=>{this.pendingPlay=undefined;});
  }
 }
}
