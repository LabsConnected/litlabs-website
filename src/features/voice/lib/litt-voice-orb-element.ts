// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- verbatim third-party component, see below
// @ts-nocheck — Larry's component below is plain JavaScript by
// design (a dependency-free custom element he supplied as a single
// HTML file). It is integrated verbatim; the typed surface for the
// rest of the app is the LittVoiceOrbElement interface in this file
// plus the LittVoiceOrb React wrapper. Annotating his class into
// strict TS would mean rewriting it, which the integration ruling
// forbids ("use the uploaded component AS the orb; do not redraw it").
/**
 * litt-voice-orb-element.ts — Larry's approved voice orb component,
 * integrated verbatim (2026-12-18).
 *
 * Source: workspace/user/files/LiTT_Voice_Orb_Live_13_1iur.html — the
 * dependency-free <litt-voice-orb> custom element Larry supplied and
 * approved ("Yes very nice"). The class logic below is his component
 * unchanged; the only additions are TypeScript field declarations and
 * the register wrapper. Do not redraw or restyle it here.
 *
 * Battery (integration note): the element already pauses its frame
 * loop while the page is hidden. The Studio wrapper mounts it only
 * while the voice panel or mini orb is visible — unmounting runs
 * disconnectedCallback, which stops the loop and any mic capture.
 */

export interface LittVoiceOrbElement extends HTMLElement {
  setState: (state: "idle" | "listening" | "thinking" | "speaking" | "muted") => void;
  setAnalyser: (analyser: AnalyserNode | null) => void;
  setAudioFrame: (frame: { rms: number; bands?: number[] } | null) => void;
  startMicrophone: () => Promise<void>;
  stopMicrophone: () => void;
  readonly microphoneActive: boolean;
}

export function registerLittVoiceOrb(): void {
  if (typeof window === "undefined") return;

  if (customElements.get('litt-voice-orb')) return;
  const STATES = ['idle','listening','thinking','speaking','muted'];
  const clamp=(v,a=0,b=1)=>Math.max(a,Math.min(b,v));
  const TAU=Math.PI*2;
  class LiTTVoiceOrb extends HTMLElement {
    // Field declarations (TypeScript scaffolding only — every method
    // below is Larry's component logic, unchanged).
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D | null;
    state: string;
    demo: boolean;
    _energy: number;
    _bands: number[];
    _smooth: number[];
    _clock: number;
    _last: number;
    _rotation: number;
    _bound: (now: number) => void;
    _reduce: MediaQueryList;
    _observer: ResizeObserver;
    _stream: MediaStream | null;
    _context: AudioContext | null;
    _analyser: AnalyserNode | null;
    _external: AnalyserNode | null;
    _sampleFrame: { rms: number; bands: number[]; time: number } | null;
    _micPending: boolean;
    _captureGeneration: number;
    _frameId: number | null;
    _size: number;
    _timeData: Float32Array | null;
    _freqData: Uint8Array | null;
    static get observedAttributes(){return ['state','demo'];}
    constructor(){
      super();
      const root=this.attachShadow({mode:'open'});
      root.innerHTML='<style>:host{display:inline-block;width:320px;max-width:100%;aspect-ratio:1;contain:layout paint;vertical-align:middle}canvas{display:block;width:100%;height:100%;background:transparent;touch-action:none}</style><canvas aria-hidden="true"></canvas>';
      this.canvas=root.querySelector('canvas');
      this.ctx=this.canvas.getContext('2d',{alpha:true});
      this.state='idle';this.demo=false;this._energy=0;this._bands=Array(19).fill(0);
      this._smooth=Array(19).fill(12);this._clock=0;this._last=0;this._rotation=0;
      this._bound=this._frame.bind(this);
      this._reduce=matchMedia('(prefers-reduced-motion: reduce)');
      this._observer=new ResizeObserver(()=>this._resize());
      this._stream=null;this._context=null;this._analyser=null;this._external=null;
      this._sampleFrame=null;this._micPending=false;this._captureGeneration=0;this._frameId=null;
    }
    connectedCallback(){
      this.setAttribute('role','img');this._updateLabel();
      this._observer.observe(this);this._resize();
      if(this._frameId===null)this._frameId=requestAnimationFrame(this._bound);
    }
    disconnectedCallback(){
      this._observer.disconnect();if(this._frameId!==null)cancelAnimationFrame(this._frameId);
      this._frameId=null;this._last=0;this.stopMicrophone();this._external=null;
    }
    attributeChangedCallback(name,old,v){if(old===v)return;
      if(name==='state')this.setState(v||'idle');
      if(name==='demo')this.demo=v!==null&&v!=='false';
    }
    setState(state){
      if(!STATES.includes(state))throw new TypeError('Invalid orb state: '+state);
      const changed=this.state!==state;this.state=state;this._updateLabel();
      if(this.getAttribute('state')!==state)this.setAttribute('state',state);
      if(changed)this.dispatchEvent(new CustomEvent('orb-state',{detail:{state}}));
    }
    _updateLabel(){this.setAttribute('aria-label','LiTT NEXUS voice orb: '+this.state);}
    setAnalyser(analyser){
      if(analyser!==null && (!analyser || typeof analyser.getByteFrequencyData!=='function'))
        throw new TypeError('Expected a Web Audio AnalyserNode or null');
      this._external=analyser;
    }
    setAudioFrame(frame){
      if(!frame || !Number.isFinite(frame.rms)){this._sampleFrame=null;return;}
      this._sampleFrame={rms:clamp(frame.rms),bands:Array.from(frame.bands||[]).map(v=>clamp(Number(v)||0)),time:performance.now()};
    }
    async startMicrophone(){
      if(this._stream)return;
      if(this._micPending)throw new Error('Microphone permission is already pending.');
      if(!navigator.mediaDevices?.getUserMedia)throw new Error('Live mic needs a secure browser context (HTTPS or localhost).');
      this._micPending=true;const generation=++this._captureGeneration;
      let stream=null,context=null;
      try{
        stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true},video:false});
        if(generation!==this._captureGeneration){stream.getTracks().forEach(t=>t.stop());return;}
        const AudioContext=window.AudioContext||window.webkitAudioContext;
        context=new AudioContext();await context.resume();
        if(generation!==this._captureGeneration){stream.getTracks().forEach(t=>t.stop());await context.close();return;}
        const analyser=context.createAnalyser();analyser.fftSize=1024;analyser.smoothingTimeConstant=.65;
        context.createMediaStreamSource(stream).connect(analyser); // intentionally no connection to speakers
        this._context=context;this._stream=stream;this._analyser=analyser;
        stream.getAudioTracks().forEach(t=>t.addEventListener('ended',()=>{
          if(this._stream===stream){this.stopMicrophone();this.setState('idle');}
        },{once:true}));
        this.demo=false;this.setState('listening');
        this.dispatchEvent(new CustomEvent('orb-mic',{detail:{active:true}}));
      }catch(err){stream?.getTracks().forEach(t=>t.stop());if(context&&context.state!=='closed')await context.close().catch(()=>{});throw err;}
      finally{this._micPending=false;}
    }
    stopMicrophone(){
      this._captureGeneration++;
      const wasActive=Boolean(this._stream);
      const stream=this._stream,context=this._context;
      this._stream=null;this._context=null;this._analyser=null;
      stream?.getTracks().forEach(t=>t.stop());if(context&&context.state!=='closed')context.close().catch(()=>{});
      if(wasActive)this.dispatchEvent(new CustomEvent('orb-mic',{detail:{active:false}}));
    }
    get microphoneActive(){return Boolean(this._stream);}
    _resize(){
      const size=Math.max(1,Math.min(this.clientWidth||1,this.clientHeight||1));
      this._size=size;
      const dpr=Math.min(devicePixelRatio||1,2.5);
      const px=Math.max(1,Math.round(size*dpr));
      if(this.canvas.width!==px||this.canvas.height!==px){this.canvas.width=px;this.canvas.height=px;}
    }
    _measure(){
      const a=this._external||this._analyser;
      let rms=0,bands=[];
      if(a){
        if(!this._timeData||this._timeData.length!==a.fftSize)this._timeData=new Float32Array(a.fftSize);
        if(!this._freqData||this._freqData.length!==a.frequencyBinCount)this._freqData=new Uint8Array(a.frequencyBinCount);
        a.getFloatTimeDomainData(this._timeData);a.getByteFrequencyData(this._freqData);
        let sum=0;for(const z of this._timeData)sum+=z*z;rms=Math.sqrt(sum/this._timeData.length);
        for(let j=0;j<19;j++){
          // Log-spaced spectral bands in the vocal range.
          const m=Math.abs(j-9);const f1=90*Math.pow(1.37,m),f2=f1*1.55;
          const rate=a.context?.sampleRate||48000;
          const lower=Math.max(1,Math.floor(f1*a.fftSize/rate)),upper=Math.min(this._freqData.length-1,Math.max(lower+1,Math.ceil(f2*a.fftSize/rate)));
          let v=0;for(let k=lower;k<=upper;k++)v=Math.max(v,this._freqData[k]||0);
          bands.push(Math.pow(v/255,1.5));
        }
      }else if(this._sampleFrame&&performance.now()-this._sampleFrame.time<300){
        rms=this._sampleFrame.rms;bands=this._sampleFrame.bands;
      }else if(this.demo&&this.state==='speaking'){
        rms=.035+.045*Math.abs(Math.sin(this._clock*4.5))+.023*Math.sin(this._clock*11)**2;
        bands=Array.from({length:19},(_,j)=>.35+.65*Math.sin(this._clock*5+j*.83)**2);
      }
      const target=clamp((rms-.009)*8);
      this._energy+=(target-this._energy)*(target>this._energy?.20:.075);
      for(let j=0;j<19;j++){const v=bands.length?bands[Math.min(j,bands.length-1)]||0:0;this._bands[j]+=(v-this._bands[j])*.20;}
    }
    _frame(now){
      if(!this.isConnected){this._frameId=null;return;}
      const dt=this._last?Math.min(.05,(now-this._last)/1000):.016;this._last=now;
      if(!document.hidden){
        this._clock+=dt;this._measure();
        const speed=this.state==='thinking'?1.3:this.state==='speaking'?.71:this.state==='listening'?.53:.23;
        if(!this._reduce.matches)this._rotation+=dt*(speed+this._energy*.44);
        this._draw();
      }
      this._frameId=requestAnimationFrame(this._bound);
    }
    _draw(){
      const ctx=this.ctx;if(!ctx)return;
      const px=this.canvas.width;if(!px)return;
      const s=this._size||320, small=s<=180,tiny=s<=108;
      ctx.setTransform(px/1000,0,0,px/1000,0,0);ctx.clearRect(0,0,1000,1000);
      ctx.translate(500,500);const t=this._clock,rot=this._rotation;
      const reduced=this._reduce.matches;
      const muted=this.state==='muted',thinking=this.state==='thinking';
      const active=this.state==='speaking'||this.state==='listening';
      const e=active?this._energy:0;
      const beat=reduced?0:(.5+.5*Math.sin(t*1.7));
      const pulse=muted?.15:thinking?.76:active?.45+e*.55:.23+beat*.15;
      const lime=muted?'#777b79':'#B6FF00';
      const purple=muted?'#665878':'#B48AFF';
      // Transparent radial halo only; there is no filled canvas rectangle.
      const halo=ctx.createRadialGradient(0,0,304,0,0,475);
      halo.addColorStop(0,'rgba(79,22,155,0)');halo.addColorStop(.37,'rgba(142,50,244,'+(.065+pulse*.07)+')');
      halo.addColorStop(1,'rgba(139,43,245,0)');ctx.fillStyle=halo;
      ctx.beginPath();ctx.arc(0,0,475,0,TAU);ctx.fill();
      // Dim, glassy optical core with a softly illuminated center.
      const g=ctx.createRadialGradient(-126,-120,17,15,30,390);
      g.addColorStop(0,'#382063');g.addColorStop(.53,'#1E123A');g.addColorStop(1,'#0C0816');
      ctx.fillStyle=g;ctx.beginPath();ctx.arc(0,0,340,0,TAU);ctx.fill();
      ctx.save();ctx.clip();
      const inner=ctx.createRadialGradient(0,0,10,0,0,260);
      inner.addColorStop(0,'rgba(123,58,225,'+(.14+pulse*.14)+')');
      inner.addColorStop(.6,'rgba(103,45,200,0.065)');inner.addColorStop(1,'rgba(103,45,200,0)');
      ctx.fillStyle=inner;ctx.fillRect(-340,-340,680,680);
      const shine=ctx.createRadialGradient(-180,-230,4,-180,-230,275);
      shine.addColorStop(0,'rgba(204,163,255,0.11)');shine.addColorStop(1,'rgba(204,163,255,0)');
      ctx.fillStyle=shine;ctx.fillRect(-340,-340,680,680);
      ctx.restore();
      const line=(radius,width,color,start=0,end=TAU)=>{
        ctx.beginPath();ctx.arc(0,0,radius,start,end);ctx.lineWidth=width;
        ctx.strokeStyle=color;ctx.lineCap='round';ctx.stroke();
      };
      line(340,small?8:4,'rgba(157,98,247,0.65)');
      line(328,small?4.5:2,'rgba(183,137,253,0.17)');
      // Thicker mobile tracks and no decorative ticks at small sizes.
      const tracks=[366,397,430],trackW=tiny?11:small?7:3.2;
      for(const r of tracks)line(r,trackW,'rgba(147,104,214,'+(small?.28:.19)+')');
      if(!small){for(let j=0;j<48;j++){
        const a=j*TAU/48,l=j%4===0?9:4;
        ctx.beginPath();ctx.moveTo(Math.cos(a)*441,Math.sin(a)*441);
        ctx.lineTo(Math.cos(a)*(441+l),Math.sin(a)*(441+l));ctx.strokeStyle='rgba(161,129,211,.24)';ctx.lineWidth=j%4===0?2.4:1.2;ctx.stroke();
      }}
      const packet=(radius,angle,len,color,width,tailColor)=>{
        // Tapered moving trails, with a bright endpoint.
        for(let k=0;k<12;k++){
          ctx.globalAlpha=(k+1)/12;
          line(radius,width,tailColor,angle+len*k/12,angle+len*(k+1)/12+.018);
        }ctx.globalAlpha=1;
        line(radius,width,color,angle+len*.92,angle+len);
        ctx.beginPath();ctx.arc(radius*Math.cos(angle+len),radius*Math.sin(angle+len),width*.72,0,TAU);ctx.fillStyle=color;ctx.fill();
      };
      const width=small?11:5.2;
      for(const offset of [0,Math.PI]){
        packet(397,rot*1.7+offset,1.12,purple,width,'#A855F7');
        packet(430,-rot*2.2+offset+.66,.55,lime,small?8:3,'#84C800');
      }
      for(const off of [0,TAU/3,TAU*2/3]){
        packet(366,-rot*.8+off+.3,.45,'#D3B5FF',small?7:3.5,'#8650DA');
      }
      if(thinking){
        // A central, continuously turning swirl, distinct from a voice waveform.
        ctx.save();ctx.globalAlpha=.36;
        for(let j=0;j<3;j++)line(164+j*18,small?7:3.5,'#A855F7',rot*2.3+j*1.4,rot*2.3+j*1.4+1.3);
        ctx.restore();
      }else if(active&&e>.05&&!small){
        for(let j=0;j<40;j++){
          const a=j*TAU/40;const v=(.5+.5*Math.cos(a*3-rot*3))**4;
          ctx.beginPath();ctx.moveTo(Math.cos(a)*377,Math.sin(a)*377);
          ctx.lineTo(Math.cos(a)*(377+12*v*e),Math.sin(a)*(377+12*v*e));
          ctx.strokeStyle='rgba(169,113,255,'+(.18+.5*v*e)+')';ctx.lineWidth=2;ctx.stroke();
        }
      }
      const count=tiny?11:small?13:19;
      const spacing=tiny?35:small?29:21.5;
      const barW=tiny?18:small?14:10.5;
      const half=(count-1)/2;
      for(let j=0;j<count;j++){
        const m=j-half, normal=m/half;
        const idx=Math.round(j*(18/(count-1)));
        const shape=Math.exp(-Math.pow(normal*1.7,2));
        let height=muted?12:thinking?16+shape*12:active?15+shape*(10+e*(90+170*this._bands[idx])):17+shape*(14+beat*9);
        if(active&&this.state==='listening'&&e<.015)height=17+shape*5;
        const target=height;
        this._smooth[idx]+=(target-this._smooth[idx])*.23;
        height=Math.max(10,this._smooth[idx]);const yy=height/2;
        ctx.beginPath();ctx.moveTo(m*spacing,-yy);ctx.lineTo(m*spacing,yy);
        ctx.strokeStyle=lime;ctx.lineWidth=barW;ctx.lineCap='round';
        ctx.shadowColor=lime;ctx.shadowBlur=muted?0:small?6:12;ctx.stroke();ctx.shadowBlur=0;
      }
    }
  }
  customElements.define('litt-voice-orb',LiTTVoiceOrb);

}
