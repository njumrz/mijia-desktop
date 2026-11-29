import type{AppError,CameraDiagnostic,CameraLegacyMode,CameraTutkRemote}from './types';
// Maximum returned by one camera session read. Keep in sync with the native batch.
export const CAMERA_READ_BATCH=12;
export type CameraConnectionPreference='auto'|'direct'|'relay';
export interface CameraSessionControls {talk:boolean;ptz:boolean}
export interface CameraMediaEvidence {
  controls?:CameraSessionControls;
  transport?: string;
  initialVendor?: 1 | 3 | 6;
  remoteOffer?: 'tutkOnly' | 'unsupported' | 'unavailable';
  cloudRead?: {phase:string; attempts:number; elapsedMs:number; httpStatus?:number};
  protocolId?: number;
  tutkVersion?: number;
  route?: 'lan'|'punch'|'relay'|'cloud';
  lanStatus?: string;
  candidatesCount?: number;
  sameSubnet?: boolean;
  clientStartMs?: number;
  firstControlMs?: number;
  firstPacketMs?: number;
  firstVideoPacketMs?: number;
  firstKeyframeMs?: number;
  remoteEligibility?: CameraTutkRemote;
  relayStatus?: 'allocated';
  legacyMode?: CameraLegacyMode;
  videoSessionReady?: boolean;
  reassemblyReordered?: number;
  networkPackets?: number;
  reassemblyDrops?: number;
  queueDrops?: number;
  videoOnly?: boolean;
}
export interface CameraEvent{state:string;data?:string;codec?:string;error?:AppError;sampleRate?:number;timestamp?:number;file?:SavedCameraMedia;streamRevision?:number;talkRevision?:number;lensId?:number;mediaGeneration?:number;keyframe?:boolean;receiveBytesPerSecond?:number;liveQuality?:string;prior?:CameraDiagnostic;evidence?:CameraMediaEvidence}
export interface SavedCameraMedia{id:string;fileName:string;kind:'screenshot'|'recording'}
export interface CameraLens{id:number;label:string;ptz:boolean}
export interface CameraFeatures{qualities:{id:string;label:string;resolution?:string;wireValue?:number}[];preferredQuality?:string|null;listen:boolean;talk:boolean;ptz:boolean;playback:boolean;care?:boolean;reason?:string;talkFormat?:{codec:string;sampleRate:number;frameDurationMs?:number};lenses?:CameraLens[]|null}
export interface CameraClip{start:number;duration:number;event:boolean;channel:number}
export type CameraOperation={kind:'quality';quality:string}|{kind:'listen';enabled:boolean}|{kind:'talk';enabled:boolean}|{kind:'ptz';direction:'up'|'down'|'left'|'right'}|{kind:'record';enabled:boolean;width?:number;height?:number;lensId?:number;atTimestamp?:number;mediaGeneration?:number}|{kind:'recordings'}|{kind:'playback';start:number;channel:number;offset?:number;speed?:number}|{kind:'playbackSpeed';speed:number}|{kind:'live'};
export interface CameraReply{state:string;features?:CameraFeatures;clips?:CameraClip[];file?:SavedCameraMedia;streamRevision?:number;talkRevision?:number}
export interface CameraPower {awake:boolean|null;supported:boolean;writable:boolean;reason:string|null}
export interface CameraPowerChanged {report:CameraPower;confirmed:boolean}
export interface CameraAuxControl{supported:boolean;active:boolean|null;remainingSeconds:number|null;writable:boolean;reason:string|null}
export interface CameraAuxSnapshot{alarm:CameraAuxControl;light:CameraAuxControl}
