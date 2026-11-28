import {describe,expect,it,vi} from 'vitest';
import {LiveVideoBuffer,livePlaybackDecision} from './live-video-buffer';

const ranges=(...values:[number,number][]):TimeRanges=>({
 length:values.length,start:i=>values[i][0],end:i=>values[i][1],
});

describe('live camera playout',()=>{
 it('fills a monitoring reserve and bounds the wait on slow links',()=>{
  expect(livePlaybackDecision(ranges([0,2]),0,false,true,4000)).toEqual({hold:true});
  expect(livePlaybackDecision(ranges([0,4]),0,false,true,4000)).toMatchObject({hold:false,rate:1});
  expect(livePlaybackDecision(ranges([0,2]),0,false,true,4500)).toMatchObject({hold:false,rate:1});
  expect(livePlaybackDecision(ranges([0,4]),4,false,false,0)).toEqual({hold:true});
 });
 it('counts uninterrupted video and only crosses a gap after the current range is exhausted',()=>{
  const video=ranges([0,3],[6,7.5]);
  expect(livePlaybackDecision(video,2,false,false,0)).toMatchObject({hold:false,seek:undefined});
  expect(livePlaybackDecision(video,3,false,false,0)).toEqual({hold:true});
  expect(livePlaybackDecision(video,3,false,true,4500)).toMatchObject({hold:false,seek:6});
 });
 it('catches up gradually and bounds delays after large bursts',()=>{
  expect(livePlaybackDecision(ranges([0,6]),0,false,false,0)).toMatchObject({hold:false,seek:undefined,rate:1.06});
  expect(livePlaybackDecision(ranges([0,10]),0,false,false,0)).toMatchObject({hold:false,seek:6});
 });
 it('releases the monitoring hold during audio and rebuilds the reserve afterwards',async()=>{
  vi.useFakeTimers();
  try{
   const state={buffered:ranges([0,3]),currentTime:0,paused:true,playbackRate:1,pause:vi.fn()};
   const resume=vi.fn(async()=>{state.paused=false;});
   state.pause.mockImplementation(()=>{state.paused=true;});
   const player=new LiveVideoBuffer(state as unknown as HTMLVideoElement,false,resume);
   player.start();
   expect(resume).not.toHaveBeenCalled();
   player.setInteractive(true);
   expect(state.currentTime).toBe(2.5);
   expect(resume).toHaveBeenCalledTimes(1);
   await vi.advanceTimersByTimeAsync(150);
   player.setInteractive(false);
   expect(state.pause).toHaveBeenCalledTimes(1);
   player.stop();
   await vi.advanceTimersByTimeAsync(6000);
   expect(resume).toHaveBeenCalledTimes(1);
  }finally{vi.useRealTimers();}
 });
});
