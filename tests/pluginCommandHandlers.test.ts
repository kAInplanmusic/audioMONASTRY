import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
const boundary=vi.hoisted(()=>({setDrumKit:vi.fn(),setup:vi.fn(),mode:vi.fn(),program:vi.fn(),triggerEvent:vi.fn(),holder:vi.fn(),write:vi.fn(),saved:{} as Record<string,Record<string,unknown>>}));
vi.mock('../src/utils/audioEngine',()=>({audioEngine:{setDrumKit:boundary.setDrumKit,triggerEvent:boundary.triggerEvent,updateToneShiftEQ:()=>{},setSpatialSetup:boundary.setup,setSpatialMode:boundary.mode}}));
vi.mock('../src/core/instrument/InstrumentBackend',()=>({instrumentBackend:{handleProgramChange:boundary.program}}));
vi.mock('../src/utils/pluginSettings',()=>({
  isPluginSettingsHolder:boundary.holder,writePluginSettings:boundary.write,
  readPluginSettings:(id:string,o?:{section?:string})=>(o?.section?boundary.saved[id]?.[o.section]:boundary.saved[id])??null,
}));
import '../src/core/voice/pluginCommandRegistry';
import { DESK_CHANNEL_EVENT } from '../src/core/input/shortcuts';
import { voiceControlService } from '../src/core/voice/VoiceControlService';
import { SOURCE_CHANNEL } from '../src/plugins/sourceChannels';
import { controlBus } from '../src/core/events/ControlBus';
import { subscribePluginSettings } from '../src/utils/pluginSettingsEvents';

describe('real registered command handlers',()=>{
  beforeEach(()=>vi.clearAllMocks());
  afterEach(()=>vi.unstubAllGlobals());
  it('selects the requested 909 rather than silently falling back to the 808 kit',async()=>{
    boundary.holder.mockReturnValue(true);
    expect((await voiceControlService.executePluginCommand('test','drumsampler','kit(909)')).handled).toBe(true);
    expect(boundary.setDrumKit).toHaveBeenCalledWith('tr-909');
    expect((await voiceControlService.executePluginCommand('test','drumsampler','kit(unknown)')).handled).toBe(false);
  });
  // Vorher landeten alle drei auf dem Bus eines anderen Plugins (stem, instru, song).
  it.each(['sound','syntisampler','drumsampler'] as const)('%s trigger plays the bus of that plugin',async(id)=>{
    expect((await voiceControlService.executePluginCommand('test',id,'trigger')).handled).toBe(true);
    expect(boundary.triggerEvent).toHaveBeenCalledTimes(1);
    expect(boundary.triggerEvent.mock.calls[0][0]).toBe(SOURCE_CHANNEL[id]);
  });
  // Vorher meldete der Befehl Erfolg, traf aber nur ein Worklet, das im V2-Pfad nie entsteht.
  it('effect automate writes the session state that Backend-Main and monitor read',async()=>{
    boundary.holder.mockReturnValue(true);
    boundary.saved={effect:{backendMain:{wet:0.4,depth:0.1}}};
    expect((await voiceControlService.executePluginCommand('test','effect','automate')).handled).toBe(true);
    expect(boundary.write.mock.calls).toEqual([['effect',{wet:0.4,depth:0.8},{section:'backendMain'}]]);
  });
  // Vorher nur die eigene Engine: Fenster, Session und die anderen Nutzer blieben beim alten Stand.
  it.each([
    ['drumsampler','kit(909)',{patterns:{a:[true]},kit:'tr-808'},{patterns:{a:[true]},kit:'tr-909'},'setDrumKit'],
    ['spatial','setup(8.0)',{setup:'2.0',mode:'ON_TOP'},{setup:'8.0',mode:'ON_TOP'},'setup'],
    ['spatial','mode(SEPARATION)',{setup:'2.0',mode:'ON_TOP'},{setup:'2.0',mode:'SEPARATION'},'mode'],
  ] as const)('%s %s lands in the session state, keeps the rest, needs the lock',async(id,command,before,after,engine)=>{
    boundary.saved={[id]:{...before}};
    boundary.holder.mockReturnValue(false);
    expect((await voiceControlService.executePluginCommand('test',id,command)).handled).toBe(false);
    expect(boundary[engine]).not.toHaveBeenCalled();
    boundary.holder.mockReturnValue(true);
    const seen=vi.fn();const off=subscribePluginSettings(id,seen);
    expect((await voiceControlService.executePluginCommand('test',id,command)).handled).toBe(true);
    off();
    expect(boundary.write.mock.calls).toEqual([[id,after,{}]]);
    expect(boundary[engine]).toHaveBeenCalledTimes(1);
    expect(seen).toHaveBeenCalledWith(expect.anything(),{local:true});
  });
  it('effect automate is refused without the lock',async()=>{
    boundary.holder.mockReturnValue(false);
    expect((await voiceControlService.executePluginCommand('test','effect','automate')).handled).toBe(false);
    expect(boundary.write).not.toHaveBeenCalled();
  });
  it('mixer channel moves the desk (Main follows it), not just the local strip',async()=>{
    const target=new EventTarget();vi.stubGlobal('window',target);
    const seen:unknown[]=[];target.addEventListener(DESK_CHANNEL_EVENT,e=>seen.push((e as CustomEvent).detail));
    await voiceControlService.executePluginCommand('test','mixer','channel',{channel:'channel3',gain:0.5,pan:-1});
    expect(seen).toEqual([{index:2,patch:{fader:0.5}},{index:2,patch:{pan:-1}}]);
  });
  it('forwards the actual library search query',async()=>{
    const receive=vi.fn();const off=controlBus.on('monk:library-search',receive);
    try {
      await voiceControlService.executePluginCommand('test','biblio','search(kick)');
      expect(receive).toHaveBeenCalledWith('kick');
    } finally {off();}
  });
  it('reports a failed cloud sync as a failed command',async()=>{
    vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response('{}',{status:503})));
    const result=await voiceControlService.executePluginCommand('test','biblio','sync');
    expect(result.handled).toBe(false);
    expect(result.error).toContain('503');
  });
  it('waits for actual instrument loading before acknowledging the program change',async()=>{
    let finish!:()=>void;let settled=false;
    boundary.program.mockImplementation(()=>new Promise<void>(resolve=>{finish=resolve}));
    const result=voiceControlService.executePluginCommand('test','instru','program(40)').then(value=>{settled=true;return value});
    await vi.waitFor(()=>expect(boundary.program).toHaveBeenCalledWith(40));
    expect(settled).toBe(false);finish();
    expect((await result).handled).toBe(true);
  });
});
