/// <reference types="vite/client" />
import { invoke, isTauri } from '@tauri-apps/api/core';
import {ReadScheduler} from './read-scheduler';
import {desktopWidgets} from './desktop-widgets';
import type { LocalPreferences, PreferenceChange } from './local-preferences';
import type { DeviceUiResources } from './ui-schema';
import type {
  AccountProfile, AppError, ControlResult, DeviceContext, DevicePanel, Home, HomeSnapshot,
  Json, LoginPoll, Property, QrView, SessionView, SensorHistory, EnergySelection, EnergyReport,
} from './types';

import type {NoticeView,NoticeDirectory,NoticeAction} from './notifications';
export const notificationApi={
 settings:()=>call<NoticeView>('plugin:device-notifications|settings'),
 catalog:(homeId:string,account:string)=>call<NoticeDirectory>('plugin:device-notifications|catalog',{homeId,account}),
 status:()=>call<string>('plugin:device-notifications|status'),
 save:(view:NoticeView)=>call<NoticeView>('plugin:device-notifications|save',{account:view.scope,revision:view.revision,preferences:view.settings}),
 take:()=>call<NoticeAction>('plugin:device-notifications|take_activation')
};
const reads=new ReadScheduler(4);
const accountReads=new ReadScheduler(2,8);
const accountReadCommands=new Set(['list_homes','account_profile']);
const deduplicatedReads=new Set(['list_homes','account_profile','device_panel','device_preview','device_ui_resources','home_cards','home_card_presentations','home_card_large_available','home_scenes','home_scene_usage','home_scene_consumables','home_preferences','camera_features','scale_history']);
let lifecycleBound=false;
async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri()) {
    throw { kind: 'desktop_required', message: '请在 Windows 桌面客户端中使用。浏览器预览无法连接小米云。', retryable: false } satisfies AppError;
  }
  if(!lifecycleBound){lifecycleBound=true;window.addEventListener('pagehide',()=>{reads.reset();accountReads.reset();},{once:true});}
  // Debug-only global guard shared by every HMR module instance. UI tests must
  // remain unable to reach native writes even if an API hook targets an old URL.
  if(import.meta.env.DEV){
    const guard=(window as Window&{__MIJIA_UI_TEST_GUARD?:{blocked:number}}).__MIJIA_UI_TEST_GUARD;
    if(guard&&command==='plugin:device-notifications|take_activation')return null as T;
    const reads=['camera_features','session','account_profile','list_homes','select_home','refresh_devices','home_cards','device_panel','device_preview','device_ui_resources','read_properties','read_climate_mode','confirm_property','sensor_history','outlet_energy','home_preferences'];
    reads.push('dispenser_selfcheck_records','confirm_dispenser_selfcheck','washer_config','washer_program_preview','confirm_washer_program','dispenser_reminders');
    reads.push('camera_auxiliary','camera_power','fryer','ir_remote','speaker_player','camera_care','camera_care_thumbnail','camera_care_video','vacuum','bath_heater','ceiling_fan','doorbell_cloud');
    reads.push('router_overview','scale_history');
    const localOnly=['change_home_preferences'];

    reads.push('home_scenes','home_scene_usage','home_scene_consumables','application_settings','application_devices','application_mcp_channels');
    reads.push('home_card_presentations','plugin:device-notifications|settings','plugin:device-notifications|catalog','plugin:device-notifications|status');
    const groupConfirmation=command==='switch_group_control'&&args?.confirmOnly===true;
    const cardConfirmation=command==='home_card_control'&&(args?.change as {confirmOnly?:boolean}|undefined)?.confirmOnly===true;
    if(guard&&!reads.includes(command)&&!localOnly.includes(command)&&!cardConfirmation&&!groupConfirmation){guard.blocked++;throw {kind:'uiTestWriteBlocked',message:'界面验证已阻止原生写入。',retryable:false} satisfies AppError;}
  }
  if(['logout','start_login'].includes(command)){reads.reset();accountReads.reset();}
  else if(command==='select_home')reads.reset();
  // Writes, confirmations, property read batches and the sole media event reader
  // retain their original protocol scheduling.
  return deduplicatedReads.has(command)
    ? (accountReadCommands.has(command)?accountReads:reads).read(JSON.stringify([command,args??null]),()=>invoke<T>(command,args))
    : invoke<T>(command, args);
}

export const api = {
  pluginAction:<T>(session:string,action:Record<string,unknown>)=>call<T>("plugins_action",{session,action}),
  assistantStatus:(refresh=false)=>call<import('./assistant-authorization').AssistantStatus>('assistant_status',{refresh}),
  startAssistantAuthorization:()=>call<QrView>('start_assistant_authorization'),
  pollAssistantAuthorization:(attemptId:string)=>call<{status:string;authorization:import('./assistant-authorization').AssistantStatus}>('poll_assistant_authorization',{attemptId}),
  cancelAssistantAuthorization:(attemptId:string)=>call<void>('cancel_assistant_authorization',{attemptId}),
  revokeAssistantAuthorization:()=>call<void>('revoke_assistant_authorization'),
  appUpdateStatus:()=>call<import('./application-settings').AppUpdateStatus>('app_update_status'),
  checkAppUpdate:()=>call<import('./application-settings').AppUpdateStatus>('check_app_update'),
  startAppUpdate:()=>call<import('./application-settings').AppUpdateStatus>('start_app_update'),
  appUpdateResult:()=>call<import('./application-settings').AppUpdateResult|null>('app_update_result'),
  feedbackGuideStatus:()=>call<boolean>('feedback_guide_status'),
  completeFeedbackGuide:()=>call<void>('complete_feedback_guide'),
  acknowledgeAppUpdate:(id:string)=>call<void>('acknowledge_app_update',{id}),
  openAppReleaseNotes:()=>call<void>('open_app_release_notes'),
  previewFeedback:(scope:DeviceContext,previewId:string)=>call<void>('preview_device_feedback',{...scope,previewId}),
  cancelFeedback:(previewId:string)=>call<void>('cancel_device_feedback',{previewId}),
  sendFeedback:(payload:{homeId:string;generation:number;previewId:string;requestId:string;category:string;description:string;images:string[]})=>call<string>('send_device_feedback',payload),
  openAppProject:(page:'github')=>call<void>('open_app_project',{page}),
  applicationSettings:()=>call<import('./application-settings').ApplicationSettingsView>('application_settings'),
  changeApplicationSettings:(value:import('./application-settings').ApplicationSettings,autostart?:boolean)=>call<import('./application-settings').ApplicationSettingsView>('change_application_settings',{value,autostart:autostart??null}),
  changeDesktopOption:(option:keyof import('./application-settings').DesktopOptions,enabled:boolean)=>call<import('./application-settings').ApplicationSettingsView>('change_desktop_option',{option,enabled}),
  mcpConnectionConfig:()=>call<string>('mcp_connection_config'),
  mcpRotateKey:()=>call<import('./application-settings').ApplicationSettingsView>('mcp_rotate_key'),

  mediaStorage:()=>call<import('./ui/media-storage-settings').MediaStorageView>('media_storage'),
  chooseMediaStorage:()=>call<import('./ui/media-storage-settings').MediaStorageView|null>('choose_media_storage'),
  resetMediaStorage:()=>call<import('./ui/media-storage-settings').MediaStorageView>('reset_media_storage'),
  openMediaStorage:()=>call<void>('open_media_storage'),
  cameraAuxiliary:(c:DeviceContext)=>call<import('./camera-types').CameraAuxSnapshot>('camera_auxiliary',{...c}),
  changeCameraAuxiliary:(c:DeviceContext,kind:'alarm'|'light',active:boolean,expectedActive:boolean)=>call<{report:import('./camera-types').CameraAuxSnapshot;confirmed:boolean}>('change_camera_auxiliary',{...c,kind,active,expectedActive}),
  cameraPower:(c:DeviceContext)=>call<import('./camera-types').CameraPower>('camera_power',{...c}),
  changeCameraPower:(c:DeviceContext,awake:boolean,expectedAwake:boolean)=>call<import('./camera-types').CameraPowerChanged>('change_camera_power',{...c,awake,expectedAwake}),
  monitorDetailOpen:(c:import('./monitor').MonitorContext,viewerId:string,did:string,revision:number)=>call<import('./monitor').MonitorDetail>('monitor_detail_open',{target:{homeId:c.memberHomes?.[did]??c.homeId,generation:c.generation,viewerId,did,revision}}),
  monitorDetailCommand:(c:import('./monitor').MonitorContext,viewerId:string,did:string,revision:number,leaseId:string,operation:import('./camera-types').CameraOperation)=>call<import('./camera-types').CameraReply>('monitor_detail_command',{target:{homeId:c.memberHomes?.[did]??c.homeId,generation:c.generation,viewerId,did,revision},leaseId,operation}),
  monitorMicrophone:(c:import('./monitor').MonitorContext,viewerId:string,did:string,revision:number,leaseId:string|null,packet:string)=>call<void>('monitor_detail_microphone',{target:{homeId:c.memberHomes?.[did]??c.homeId,generation:c.generation,viewerId,did,revision},leaseId,packet}),
  monitorDetailClose:(c:import('./monitor').MonitorContext,viewerId:string,did:string,revision:number,leaseId:string)=>call<void>('monitor_detail_close',{target:{homeId:c.memberHomes?.[did]??c.homeId,generation:c.generation,viewerId,did,revision},leaseId}),
  monitorWindow:(enabled:boolean,startupTicket?:string)=>call<void>('monitor_window',{enabled,startupTicket}),
  openDetachedMonitor:(target:import('./application-settings').StartupMonitorTarget,explicitTarget=false,startupTicket?:string)=>call<string|null>('open_detached_monitor',{target,explicitTarget,startupTicket}),
  detachedMonitorStatus:()=>call<string|null>('detached_monitor_status'),
  closeDetachedMonitor:(label:string)=>call<void>('close_detached_monitor',{label}),
  returnCameraMini:(context:DeviceContext,sessionId:string)=>call<void>('return_camera_mini',{...context,sessionId}),
  focusCameraView:(context:DeviceContext)=>call<boolean>('focus_camera_view',{...context}),
  openGalleryCamera:(scope:string,context:DeviceContext)=>call<string>('camera_gallery_open',{scope,...context}),
  closeGalleryCamera:(galleryId:string)=>call<void>('camera_gallery_close',{galleryId}),
  galleryCameraLens:(context:DeviceContext,lensId?:number)=>call<number|null>('camera_gallery_lens',{...context,lensId}),
  monitorCatalog:(force=false,homeId?:string|null)=>call<import('./monitor-catalog').MonitorCatalog>('monitor_catalog',{force,homeId,allHomes:homeId===null}),
  changeMonitorOrder:(request:import('./monitor-catalog').MonitorOrderRequest)=>call<import('./monitor-catalog').MonitorOrderUpdate>('change_monitor_order',{request}),
  changeMonitorSelection:(scope:string,homeId:string,did:string,excluded:boolean)=>call<import('./monitor-catalog').MonitorCatalog>('change_monitor_selection',{scope,homeId,did,excluded}),
  createMonitor:(c:import('./monitor').MonitorContext,dids:string[],manual=false)=>c.allHomes
    ?call<string>('create_monitor_all',{generation:c.generation,dids,homeId:c.displayHomeId,allHomes:c.displayHomeId===undefined,splitLenses:c.splitLenses,manual})
    :call<string>('create_monitor',{homeId:c.homeId,generation:c.generation,dids,splitLenses:c.splitLenses,manual}),
  readMonitor:(c:import('./monitor').MonitorContext,viewerId:string)=>call<import('./monitor').MonitorRow[]>(c.allHomes?'read_monitor_all':'read_monitor',{homeId:c.homeId,generation:c.generation,viewerId}),
  retryMonitor:(c:import('./monitor').MonitorContext,viewerId:string,did:string,manual=false)=>call<void>(c.allHomes?'retry_monitor_all':'retry_monitor',{homeId:c.homeId,generation:c.generation,viewerId,did,manual}),
  stopMonitor:(c:import('./monitor').MonitorContext,viewerId:string)=>call<void>(c.allHomes?'stop_monitor_all':'stop_monitor',{homeId:c.homeId,generation:c.generation,viewerId}),
  monitorCommand:(c:import('./monitor').MonitorContext,viewerId:string,did:string,revision:number,operation:import('./monitor').MonitorOperation)=>call<import('./camera-types').CameraReply>('monitor_command',{target:{homeId:c.memberHomes?.[did]??c.homeId,generation:c.generation,viewerId,did,revision},operation}),
  monitorScreenshot:(c:import('./monitor').MonitorContext,viewerId:string,did:string,revision:number,png:string)=>call<import('./camera-types').SavedCameraMedia|null>('monitor_screenshot',{target:{homeId:c.memberHomes?.[did]??c.homeId,generation:c.generation,viewerId,did,revision},png}),
  fryer:(c:DeviceContext)=>call<import('./fryer').FryerSnapshot>('fryer',{...c}),
  changeFryer:(c:DeviceContext,baseline:string,change:import('./fryer').FryerChange)=>call<{report:import('./fryer').FryerSnapshot;confirmed:boolean}>('change_fryer',{...c,baseline,change,requestId:crypto.randomUUID()}),
  vacuum:(c:DeviceContext)=>call<import('./vacuum').VacuumReport>('vacuum',{...c}),
  vacuumMap:(c:DeviceContext)=>call<import('./vacuum').VacuumMap>('vacuum_map',{...c}),
  changeVacuum:(c:DeviceContext,baseline:string,change:import('./vacuum').VacuumChange)=>call<import('./vacuum').VacuumChanged>('change_vacuum',{...c,baseline,change}),
  doorbellCloud:(c:DeviceContext,date:string)=>call<import('./doorbell').DoorbellCloudReport>('doorbell_cloud',{...c,date}),
  ceilingFan:(c:DeviceContext)=>call<import('./ceiling-fan').CeilingFanReport>('ceiling_fan',{...c}),
  changeCeilingFan:(c:DeviceContext,baseline:string,change:import('./ceiling-fan').CeilingFanChange)=>call<{report:import('./ceiling-fan').CeilingFanReport;confirmed:boolean}>('change_ceiling_fan',{...c,baseline,change}),
  bathHeater:(c:DeviceContext)=>call<import('./bath-heater').BathHeaterReport>('bath_heater',{...c}),
  changeBathHeater:(c:DeviceContext,baseline:string,change:import('./bath-heater').BathHeaterChange)=>call<{report:import('./bath-heater').BathHeaterReport;confirmed:boolean}>('change_bath_heater',{...c,baseline,change}),
  cameraCare:(c:DeviceContext,date:string)=>call<import('./camera-care').CareReport>('camera_care',{...c,date}),
  cameraCareThumbnail:(c:DeviceContext,date:string,eventId:string)=>call<string>('camera_care_thumbnail',{...c,date,eventId}),
  saveCloudVideo:(c:DeviceContext,date:string,eventId:string)=>call<import('./camera-types').SavedCameraMedia|null>('camera_cloud_save',{...c,date,eventId}),
  cameraCareVideo:async(c:DeviceContext,date:string,eventId:string):Promise<import('./cloud-video-sequence').CloudVideoSession>=>{
   const {session,parts}=await call<{session:string;parts:number[]}>('camera_care_video',{...c,date,eventId});
   let sequence=0;
   return {parts,
    read:(index,prefetch)=>call<ArrayBuffer>('camera_care_video_part',{...c,session,index,prefetch,sequence:++sequence}),
    close:()=>{void call<void>('camera_care_video_close',{session,galleryId:c.galleryId}).catch(()=>{});},
   };
  },
  speakerPlayer:(c:DeviceContext)=>call<import('./speaker').SpeakerPlayer>('speaker_player',{...c}),
  changeSpeaker:(c:DeviceContext,change:import('./speaker').SpeakerChange)=>call<void>('change_speaker',{...c,change}),
  cameraFeatures:(c:DeviceContext)=>call<import('./camera-types').CameraFeatures>('camera_features',{...c}),
  cameraCommand:(c:DeviceContext,sessionId:string,operation:import('./camera-types').CameraOperation)=>call<import('./camera-types').CameraReply>('camera_command',{...c,sessionId,operation}),
  cameraMicrophone:(c:DeviceContext,sessionId:string,packet:string)=>call<void>('camera_microphone',{...c,sessionId,packet}),
  cameraScreenshot:(c:DeviceContext,sessionId:string,png:string)=>call<import('./camera-types').SavedCameraMedia|null>('camera_screenshot',{...c,sessionId,png}),
  cameraMediaFolder:(c:DeviceContext,exportId:string)=>call<void>('camera_media_folder',{...c,exportId}),
  startCamera:(c:DeviceContext,quality?:string,manual=false,requestId?:string,singleWake=false,connectionPreference?:import('./camera-types').CameraConnectionPreference)=>call<string>('start_camera',{...c,quality,manual,requestId,singleWake,connectionPreference}),
  readCamera:(c:DeviceContext,sessionId:string)=>call<import('./camera-types').CameraEvent[]>('read_camera',{...c,sessionId}),
  stopCamera:(c:DeviceContext,sessionId:string)=>call<void>('stop_camera',{...c,sessionId}),
  irRemote:(c:DeviceContext)=>call<import('./ir-remote').IrReport>('ir_remote',{...c}),
  sendIrKey:(c:DeviceContext,baseline:string,name:string,nonce:string)=>call<string>('send_ir_key',{...c,baseline,name,nonce}),
  changeDispenser:(context:DeviceContext,change:import('./dispenser').DispenserChange)=>call<ControlResult>('change_dispenser',{...context,change}),
  changeFridge:(context:DeviceContext,change:import('./fridge').FridgeChange)=>call<ControlResult>('change_fridge',{...context,change}),
  airerLift:(context:DeviceContext,change:import('./airer').AirerLiftChange)=>call<ControlResult>('airer_lift',{...context,change}),
  saveAirerNight:(context:DeviceContext,change:import('./airer').AirerNightChange)=>call<ControlResult>('save_airer_night',{...context,change}),
  dispenserSelfCheck:(context:DeviceContext,change:import('./dispenser-selfcheck').CheckChange)=>call<ControlResult>('dispenser_selfcheck',{...context,change}),
  confirmDispenserSelfCheck:(context:DeviceContext,change:import('./dispenser-selfcheck').CheckChange)=>call<ControlResult>('confirm_dispenser_selfcheck',{...context,change}),
  dispenserSelfCheckRecords:(context:DeviceContext)=>call<import('./dispenser-selfcheck').CheckRecords>('dispenser_selfcheck_records',{...context}),
  dispenserSterilization:(context:DeviceContext,change:import('./dispenser-sterilization').SterilizationChange)=>call<ControlResult>('dispenser_sterilization',{...context,change}),
  dispenserReminders:(context:DeviceContext)=>call<import('./dispenser-reminders').ReminderReport>('dispenser_reminders',{...context}),
  changeDispenserReminder:(context:DeviceContext,change:import('./dispenser-reminders').ReminderChange)=>call<import('./dispenser-reminders').ReminderResult>('change_dispenser_reminder',{...context,change}),
  washerProgramPreview:(context:DeviceContext,draft:import('./washer-commands').WasherProgramInput)=>call<import('./washer-commands').WasherProgramPreview>('washer_program_preview',{...context,draft}),
  startWasherProgram:(context:DeviceContext,requestId:string,draft:import('./washer-commands').WasherProgramInput)=>call<import('./washer-commands').WasherCommandResult>('start_washer_program',{...context,requestId,draft}),
  confirmWasherProgram:(context:DeviceContext,requestId:string)=>call<import('./washer-commands').WasherCommandResult>('confirm_washer_program',{...context,requestId}),
  washerConfig:(context:DeviceContext)=>call<import('./washer').WasherConfigReport>('washer_config',{...context}),
  session: () => call<SessionView>('session'),
  accountProfile:()=>call<AccountProfile>('account_profile'),
  homePreferences: (homeId: string, generation: number) => call<LocalPreferences>('home_preferences', { homeId, generation }),
  changeHomePreferences: (homeId: string, generation: number, change: PreferenceChange) => call<LocalPreferences>('change_home_preferences', {
    homeId,generation,change:change.operation==='setMonitorExcluded'
      ?{operation:change.operation,did:change.did,excluded:change.excluded}:change,
  }),
  startLogin: (region: string) => call<QrView>('start_login', { region }),
  pollLogin: (attemptId: string) => call<LoginPoll>('poll_login', { attemptId }),
  cancelLogin: (attemptId: string) => call<void>('cancel_login', { attemptId }),
  logout: () => call<void>('logout'),
  listHomes: (manual=false) => call<Home[]>('list_homes', { manual }),
  selectHome: (homeId: string, manual=false) => call<HomeSnapshot>('select_home', { homeId, manual }),
  refreshDevices: (homeId: string, generation: number, manual=false) => call<HomeSnapshot>('refresh_devices', { homeId, generation, manual }),
  devicePanel: (context: DeviceContext) => call<DevicePanel>('device_panel', { ...context }),
  homeCards:(homeId:string,generation:number,ids?:string[])=>call<import('./types').HomeCardReport>('home_cards',{homeId,generation,ids}),
  homeCardPresentations:(homeId:string,generation:number,ids:string[])=>call<import('./types').PresentationUpdate[]>('home_card_presentations',{homeId,generation,ids}),
  homeCardLargeAvailable:(homeId:string,generation:number,did:string)=>call<boolean>('home_card_large_available',{homeId,generation,did}),
  homeCardControl:(context:DeviceContext,change:import('./types').CardControlChange)=>call<import('./types').CardControlResult>('home_card_control',{...context,change}),
  changeSwitchGroup:(context:DeviceContext,groupId:string,on:boolean,requestId:string,confirmOnly=false)=>call<import('./types').SwitchGroupResult>('switch_group_control',{...context,groupId,on,requestId,confirmOnly}),
  homeScenes:(homeId:string,generation:number)=>call<import('./home-scenes').HomeSceneReport>('home_scenes',{homeId,generation}),
  homeSceneConsumables:(homeId:string,generation:number)=>call<import('./scene-consumables').ConsumablesReport>('home_scene_consumables',{homeId,generation}),
  homeSceneUsage:(homeId:string,generation:number)=>call<import('./scene-usage').SceneUsageReport>('home_scene_usage',{homeId,generation}),
  runHomeScene:(homeId:string,generation:number,sceneId:string,requestId:string)=>call<void>('run_home_scene',{homeId,generation,sceneId,requestId}),
  routerOverview:(context:DeviceContext)=>call<import('./types').RouterReport>('router_overview',{...context}),
  changeHomeCard:(context:DeviceContext,intent:import('./types').HomeCardIntent)=>desktopWidgets.control(intent,false,context),
  confirmHomeCard:(context:DeviceContext,intent:import('./types').HomeCardIntent)=>desktopWidgets.control(intent,true,context),
  deviceUiResources: (context: DeviceContext) => call<DeviceUiResources>('device_ui_resources', { ...context }),
  devicePreview:(context:DeviceContext)=>call<{panel:DevicePanel;cachedAt:number|null;hasCachedState:boolean}>('device_preview',{...context}),
  readProperties: (context: DeviceContext) => call<DevicePanel>('read_properties', { ...context }),
  readClimateMode: (context: DeviceContext) => call<Property>('read_climate_mode', { ...context }),
  observeProperties: (context: DeviceContext) => call<DevicePanel>('read_properties', { ...context, observed:true }),
  confirmWasherRuntime: (context: DeviceContext, expectedState?:string, intent?:string) => call<DevicePanel>('read_properties', { ...context, washerConfirmation:true, washerExpectedState:expectedState, washerIntent:intent }),
  sensorHistory: (context: DeviceContext,metric?:'temperature'|'humidity') => call<SensorHistory>('sensor_history', { ...context,metric }),
  scaleHistory: (context:DeviceContext,query:import('./scale-history').ScaleQuery) =>
    call<import('./scale-history').ScaleHistory>('scale_history',{...context,query}),
  changeScalePending: (context:DeviceContext,change:import('./scale-history').ScaleRecordUpdate) =>
    call<void>('change_scale_pending',{...context,change}),
  outletEnergy:(context:DeviceContext,selection:EnergySelection)=>call<EnergyReport>('outlet_energy',{...context,selection}),
  setProperty: (context: DeviceContext, siid: number, piid: number, value: Json, submission?:{requestId:string;expiresAt:number}) =>
    call<ControlResult>('set_property', { ...context, siid, piid, value, ...submission }),
  confirmProperty:(context:DeviceContext,siid:number,piid:number,value:Json)=>call<ControlResult>('confirm_property',{...context,siid,piid,value}),
  runAction: (context: DeviceContext, siid: number, aiid: number, inputs: Json[], washerIntent?:string, cookingMode?:Json) =>
    call<ControlResult>('run_action', { ...context, siid, aiid, inputs, washerIntent, cookingMode }),
};
