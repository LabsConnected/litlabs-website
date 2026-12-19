// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- verbatim third-party component, see below
// @ts-nocheck — Larry's component below is plain JavaScript by
// design (a dependency-free custom element he supplied as a single
// HTML file). It is integrated verbatim; the typed surface for the
// rest of the app is the LittVoiceOrbElement interface in this file
// plus the LittVoiceOrb React wrapper. Annotating his class into
// strict TS would mean rewriting it, which the integration ruling
// forbids ("use the uploaded component AS the orb; do not redraw it").
/**
 * litt-voice-orb-element.ts — Larry's approved voice orb component
 * v2, integrated verbatim (2026-12-18, replacing the v1 element from
 * PR #1324 on Larry's "fix it right" order).
 *
 * Source: workspace/user/files/LiTT_Voice_Orb_v2_3_58cd.html — the
 * dependency-free <litt-voice-orb> custom element Larry supplied.
 * The class logic below is his component unchanged; the only
 * additions are TypeScript field declarations and the register
 * wrapper. Do not redraw or restyle it here.
 *
 * v2 over v1: honeycomb-sphere rendering with per-cell voice
 * response (19 log-spaced bands), word-onset ripples, two moods
 * (lime while the user talks, pink-purple while LiTT speaks),
 * thinking swirl, orbiting sparks, glass rim/shine, tap-to-talk
 * (the "interactive" attribute), 30fps idle, no per-frame shadow
 * blur. Same public API as v1: setState / setAnalyser /
 * setAudioFrame / startMicrophone / stopMicrophone, events
 * orb-state / orb-mic / orb-tap.
 *
 * Battery (integration note): the element already pauses its frame
 * loop while the page is hidden or the element is off screen. The
 * Studio wrapper mounts it only while the voice panel or mini orb
 * is visible — unmounting runs disconnectedCallback, which stops
 * the loop and any mic capture.
 */

export interface LittVoiceOrbElement extends HTMLElement {
  setState: (state: "idle" | "listening" | "thinking" | "speaking" | "muted") => void;
  setAnalyser: (analyser: AnalyserNode | null) => void;
  setAudioFrame: (frame: { rms: number; bands?: number[] } | null) => void;
  startMicrophone: () => Promise<void>;
  stopMicrophone: () => void;
  readonly microphoneActive: boolean;
  readonly energy: number;
}

export function registerLittVoiceOrb(): void {
  if (typeof window === "undefined") return;

  if (customElements.get('litt-voice-orb')) return;
  /* LiTT NEXUS voice orb v2 • dependency-free, transparent canvas.
     Same API as v1:
       <litt-voice-orb state="idle" interactive></litt-voice-orb>
       orb.setState('idle'|'listening'|'thinking'|'speaking'|'muted')
       orb.setAnalyser(analyserNode|null)   // connect LiTT's voice output here for real speaking
       orb.setAudioFrame({rms, bands:[...]}) // or push levels from an existing pipeline
       orb.startMicrophone() / orb.stopMicrophone()
     Events: orb-state, orb-mic, orb-tap (when the "interactive" attribute is set).
     v2: per-cell voice response, speech ripples, thinking swirl, user/LiTT colours,
     orbiting sparks, no per-frame shadow blur, 30fps idle, pauses off screen. */
    const STATES=['idle','listening','thinking','speaking','muted'];
    const clamp=(v,a=0,b=1)=>Math.max(a,Math.min(b,v));
    const TAU=Math.PI*2, BANDS=19;
    const PALETTE={ // bar colour, highlight colour, cell base colour
      idle:     {bar:[182,255,0],  hi:[182,255,0],  cell:[121,52,212]},
      listening:{bar:[182,255,0],  hi:[200,255,60], cell:[110,52,200]},
      thinking: {bar:[205,170,255],hi:[214,176,255],cell:[132,62,226]},
      speaking: {bar:[176,118,255],hi:[192,140,255],cell:[128,50,214]},
      muted:    {bar:[119,123,121],hi:[140,140,150],cell:[100,90,112]}
    };
    const rgba=(c,a)=>`rgba(${c[0]|0},${c[1]|0},${c[2]|0},${clamp(a).toFixed(3)})`;
    const mix=(a,b,t)=>[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t,a[2]+(b[2]-a[2])*t];
    const meshCache={};
    function honeycomb(level){
      if(meshCache[level])return meshCache[level];
      const norm=v=>{const n=Math.hypot(...v);return v.map(x=>x/n)};
      const cross=(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]];
      const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
      const g=(1+Math.sqrt(5))/2;
      const V=[[-1,g,0],[1,g,0],[-1,-g,0],[1,-g,0],[0,-1,g],[0,1,g],[0,-1,-g],[0,1,-g],[g,0,-1],[g,0,1],[-g,0,-1],[-g,0,1]].map(norm);
      let F=[[0,11,5],[0,5,1],[0,1,7],[0,7,10],[0,10,11],[1,5,9],[5,11,4],[11,10,2],[10,7,6],[7,1,8],[3,9,4],[3,4,2],[3,2,6],[3,6,8],[3,8,9],[4,9,5],[2,4,11],[6,2,10],[8,6,7],[9,8,1]];
      for(let n=0;n<level;n++){
        const cache=new Map(),next=[];
        const mid=(i,j)=>{const key=i<j?i+':'+j:j+':'+i;if(cache.has(key))return cache.get(key);const k=V.length;V.push(norm([V[i][0]+V[j][0],V[i][1]+V[j][1],V[i][2]+V[j][2]]));cache.set(key,k);return k};
        for(const [a,b,c] of F){const d=mid(a,b),e=mid(b,c),f=mid(c,a);next.push([a,d,f],[b,e,d],[c,f,e],[d,e,f])}F=next;
      }
      // Dual mesh: each vertex becomes a hex/pent cell whose corners are shared face centres.
      const pts=F.map(f=>norm([0,1,2].map(k=>V[f[0]][k]+V[f[1]][k]+V[f[2]][k])));
      const adj=V.map(()=>[]);F.forEach((f,fi)=>f.forEach(i=>adj[i].push(fi)));
      const cells=V.map((c,i)=>{
        const u=norm(cross(c,Math.abs(c[1])>.9?[1,0,0]:[0,1,0])),v=cross(c,u);
        const idx=adj[i].sort((a,b)=>Math.atan2(dot(pts[a],v),dot(pts[a],u))-Math.atan2(dot(pts[b],v),dot(pts[b],u)));
        return {c,idx,band:Math.round((c[1]+1)/2*(BANDS-1)),seed:(i*.618)%1};
      });
      return meshCache[level]={pts,cells};
    }

    class LiTTVoiceOrb extends HTMLElement{
    // Field declarations (TypeScript scaffolding only — every method
    // below is Larry's component logic, unchanged).
    canvas: HTMLCanvasElement;
    ctx: CanvasRenderingContext2D | null;
    state: string;
    demo: boolean;
    _energy: number;
    _slow: number;
    _bands: Float32Array;
    _smooth: Float32Array;
    _mesh: { flatten: number; warp: number; brightness: number };
    _pal: { bar: number[]; hi: number[]; cell: number[] };
    _clock: number;
    _last: number;
    _lastDraw: number;
    _rotation: number;
    _ripples: { t: number; amp: number }[];
    _lastRipple: number;
    _press: number;
    _sparks: { a: number; r: number; sp: number; sz: number; ph: number }[];
    _bound: (now: number) => void;
    _reduce: MediaQueryList;
    _resizeObs: ResizeObserver;
    _visible: boolean;
    _io: IntersectionObserver | null;
    _stream: MediaStream | null;
    _context: AudioContext | null;
    _analyser: AnalyserNode | null;
    _external: AnalyserNode | null;
    _sampleFrame: { rms: number; bands: number[]; time: number } | null;
    _micPending: boolean;
    _gen: number;
    _frameId: number | null;
    _onTap: () => void;
    _onKey: (e: KeyboardEvent) => void;
    _size: number;
    _td: Float32Array | null;
    _fd: Uint8Array | null;
    _pp: number[][] | null;
    _cp: number[][] | null;
    _order: number[] | null;
      static get observedAttributes(){return ['state','demo','interactive'];}
      constructor(){
        super();
        const root=this.attachShadow({mode:'open'});
        root.innerHTML='<style>:host{display:inline-block;width:320px;max-width:100%;aspect-ratio:1;contain:layout paint;vertical-align:middle;-webkit-tap-highlight-color:transparent}:host([interactive]){cursor:pointer}canvas{display:block;width:100%;height:100%;background:transparent;touch-action:manipulation}</style><canvas aria-hidden="true"></canvas>';
        this.canvas=root.querySelector('canvas');this.ctx=this.canvas.getContext('2d',{alpha:true});
        this.state='idle';this.demo=false;
        this._energy=0;this._slow=0;this._bands=new Float32Array(BANDS);this._smooth=new Float32Array(BANDS).fill(12);
        this._mesh={flatten:0,warp:.12,brightness:.44};
        this._pal={bar:[...PALETTE.idle.bar],hi:[...PALETTE.idle.hi],cell:[...PALETTE.idle.cell]};
        this._clock=0;this._last=0;this._lastDraw=0;this._rotation=0;this._ripples=[];this._lastRipple=0;this._press=0;
        this._sparks=Array.from({length:36},(_,i)=>({a:Math.random()*TAU,r:470+Math.random()*40,sp:(.15+Math.random()*.35)*(i%2?1:-1),sz:1.5+Math.random()*2.5,ph:Math.random()*TAU}));
        this._bound=this._frame.bind(this);
        this._reduce=matchMedia('(prefers-reduced-motion: reduce)');
        this._resizeObs=new ResizeObserver(()=>this._resize());
        this._visible=true;
        this._io=('IntersectionObserver' in window)?new IntersectionObserver(es=>{this._visible=es[es.length-1].isIntersecting}):null;
        this._stream=null;this._context=null;this._analyser=null;this._external=null;
        this._sampleFrame=null;this._micPending=false;this._gen=0;this._frameId=null;
        this._onTap=()=>{if(!this.hasAttribute('interactive'))return;this._press=1;this.dispatchEvent(new CustomEvent('orb-tap',{bubbles:true}));};
        this._onKey=e=>{if(this.hasAttribute('interactive')&&(e.key==='Enter'||e.key===' ')){e.preventDefault();this._onTap();}};
      }
      connectedCallback(){
        this._applyInteractive();this._updateLabel();
        this.addEventListener('click',this._onTap);this.addEventListener('keydown',this._onKey);
        this._resizeObs.observe(this);this._io?.observe(this);this._resize();
        if(this._frameId===null)this._frameId=requestAnimationFrame(this._bound);
      }
      disconnectedCallback(){
        this.removeEventListener('click',this._onTap);this.removeEventListener('keydown',this._onKey);
        this._resizeObs.disconnect();this._io?.disconnect();
        if(this._frameId!==null)cancelAnimationFrame(this._frameId);
        this._frameId=null;this._last=0;this.stopMicrophone();this._external=null;
      }
      attributeChangedCallback(name,old,v){
        if(old===v)return;
        if(name==='state')this.setState(v||'idle');
        if(name==='demo')this.demo=v!==null&&v!=='false';
        if(name==='interactive')this._applyInteractive();
      }
      _applyInteractive(){
        if(this.hasAttribute('interactive')){this.setAttribute('role','button');if(!this.hasAttribute('tabindex'))this.tabIndex=0;}
        else{this.setAttribute('role','img');this.removeAttribute('tabindex');}
      }
      setState(state){
        if(!STATES.includes(state))throw new TypeError('Invalid orb state: '+state);
        const changed=this.state!==state;this.state=state;this._updateLabel();
        if(this.getAttribute('state')!==state)this.setAttribute('state',state);
        if(changed)this.dispatchEvent(new CustomEvent('orb-state',{detail:{state}}));
      }
      _updateLabel(){this.setAttribute('aria-label','LiTT voice orb: '+this.state+(this.hasAttribute('interactive')?'. Tap to talk.':''));}
      setAnalyser(a){
        if(a!==null&&(!a||typeof a.getByteFrequencyData!=='function'))throw new TypeError('Expected a Web Audio AnalyserNode or null');
        this._external=a;
      }
      setAudioFrame(f){
        if(!f||!Number.isFinite(f.rms)){this._sampleFrame=null;return;}
        this._sampleFrame={rms:clamp(f.rms),bands:Array.from(f.bands||[]).map(v=>clamp(Number(v)||0)),time:performance.now()};
      }
      async startMicrophone(){
        if(this._stream)return;
        if(this._micPending)throw new Error('Microphone permission is already pending.');
        if(!navigator.mediaDevices?.getUserMedia)throw new Error('Live mic needs a secure page (HTTPS or localhost).');
        this._micPending=true;const gen=++this._gen;let stream=null,ctx=null;
        try{
          stream=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:true,noiseSuppression:true,autoGainControl:true},video:false});
          if(gen!==this._gen){stream.getTracks().forEach(t=>t.stop());return;}
          const AC=window.AudioContext||window.webkitAudioContext;ctx=new AC();await ctx.resume();
          if(gen!==this._gen){stream.getTracks().forEach(t=>t.stop());await ctx.close();return;}
          const an=ctx.createAnalyser();an.fftSize=1024;an.smoothingTimeConstant=.6;
          ctx.createMediaStreamSource(stream).connect(an); // never connected to speakers
          this._context=ctx;this._stream=stream;this._analyser=an;
          stream.getAudioTracks().forEach(t=>t.addEventListener('ended',()=>{if(this._stream===stream){this.stopMicrophone();this.setState('idle');}},{once:true}));
          this.demo=false;this.setState('listening');
          this.dispatchEvent(new CustomEvent('orb-mic',{detail:{active:true}}));
        }catch(err){stream?.getTracks().forEach(t=>t.stop());if(ctx&&ctx.state!=='closed')await ctx.close().catch(()=>{});throw err;}
        finally{this._micPending=false;}
      }
      stopMicrophone(){
        this._gen++;const was=Boolean(this._stream),s=this._stream,c=this._context;
        this._stream=null;this._context=null;this._analyser=null;
        s?.getTracks().forEach(t=>t.stop());if(c&&c.state!=='closed')c.close().catch(()=>{});
        if(was)this.dispatchEvent(new CustomEvent('orb-mic',{detail:{active:false}}));
      }
      get microphoneActive(){return Boolean(this._stream);}
      get energy(){return this._energy;}
      _resize(){
        const size=Math.max(1,Math.min(this.clientWidth||1,this.clientHeight||1));this._size=size;
        const px=Math.max(1,Math.round(size*Math.min(devicePixelRatio||1,2.5)));
        if(this.canvas.width!==px||this.canvas.height!==px){this.canvas.width=px;this.canvas.height=px;}
      }
      _measure(){
        const a=this._external||this._analyser;let rms=0,bands=null;
        if(a){
          if(!this._td||this._td.length!==a.fftSize)this._td=new Float32Array(a.fftSize);
          if(!this._fd||this._fd.length!==a.frequencyBinCount)this._fd=new Uint8Array(a.frequencyBinCount);
          a.getFloatTimeDomainData(this._td);a.getByteFrequencyData(this._fd);
          let sum=0;for(let i=0;i<this._td.length;i++)sum+=this._td[i]*this._td[i];rms=Math.sqrt(sum/this._td.length);
          const rate=a.context?.sampleRate||48000;bands=[];
          // 19 log-spaced bands from 80 Hz to ~6 kHz, low on the left, high on the right.
          for(let j=0;j<BANDS;j++){
            const f1=80*Math.pow(1.27,j),f2=f1*1.27;
            const lo=Math.max(1,Math.floor(f1*a.fftSize/rate)),hi=Math.min(this._fd.length-1,Math.max(lo+1,Math.ceil(f2*a.fftSize/rate)));
            let v=0;for(let k=lo;k<=hi;k++)v=Math.max(v,this._fd[k]);
            bands.push(Math.pow(v/255,1.4));
          }
        }else if(this._sampleFrame&&performance.now()-this._sampleFrame.time<300){
          rms=this._sampleFrame.rms;bands=this._sampleFrame.bands;
        }else if(this.demo&&this.state==='speaking'){
          // Simulated speech: syllables inside phrases, with short pauses between phrases.
          const t=this._clock,phrase=Math.sin(t*.9)>-.55?1:0,syl=Math.pow(Math.abs(Math.sin(t*6.3)),.7);
          rms=phrase*(.03+.06*syl*(.6+.4*Math.sin(t*1.7)**2));
          bands=Array.from({length:BANDS},(_,j)=>phrase*(.25+.75*Math.pow(Math.sin(t*5.1+j*.71)**2,1.3))*Math.exp(-Math.pow((j-6)/9,2)));
        }
        const target=clamp((rms-.009)*8);
        this._energy+=(target-this._energy)*(target>this._energy?.24:.08);
        this._slow+=(this._energy-this._slow)*.04;
        for(let j=0;j<BANDS;j++){const v=bands&&bands.length?(bands[Math.min(j,bands.length-1)]||0):0;this._bands[j]+=(v-this._bands[j])*.22;}
        // Speech onset: send a ripple across the honeycomb.
        if(this._energy-this._slow>.16&&this._clock-this._lastRipple>.28&&this._ripples.length<4){
          this._ripples.push({t:this._clock,amp:clamp(this._energy*1.3,.4,1)});this._lastRipple=this._clock;
        }
        this._ripples=this._ripples.filter(r=>this._clock-r.t<1.1);
      }
      _frame(now){
        if(!this.isConnected){this._frameId=null;return;}
        this._frameId=requestAnimationFrame(this._bound);
        if(document.hidden||!this._visible){this._last=now;return;}
        const dt=this._last?Math.min(.05,(now-this._last)/1000):.016;this._last=now;
        this._clock+=dt;this._measure();
        const st=this.state,active=st==='listening'||st==='speaking';
        const speed=st==='thinking'?1.3:st==='speaking'?.71:st==='listening'?.53:.23;
        if(!this._reduce.matches)this._rotation+=dt*(speed+this._energy*.5);
        const m=this._mesh,e=this._energy;
        const target=st==='thinking'?[.22,.75,.95]:st==='speaking'?[.02,.35+e*.75,.78+e*.22]:st==='listening'?[.01,.16+e*.68,.64+e*.32]:st==='muted'?[0,0,.15]:[0,.12,.44];
        const ease=1-Math.exp(-dt*5);
        m.flatten+=(target[0]-m.flatten)*ease;m.warp+=(target[1]-m.warp)*ease;m.brightness+=(target[2]-m.brightness)*ease;
        const P=PALETTE[st],ce=1-Math.exp(-dt*4);
        for(const k of ['bar','hi','cell'])this._pal[k]=mix(this._pal[k],P[k],ce);
        this._press=Math.max(0,this._press-dt*3);
        // Idle and muted draw at 30fps (15fps with reduced motion) to save battery.
        const calm=!active&&st!=='thinking'&&e<.02&&this._press===0&&!this._ripples.length;
        const minGap=this._reduce.matches?66:calm?33:0;
        if(now-this._lastDraw<minGap)return;
        this._lastDraw=now;this._draw();
      }
      _drawGrid(ctx,small,muted,reduced){
        const m=this._mesh,t=reduced?0:this._clock,rot=reduced?.4:this._rotation,e=this._energy;
        const thinking=this.state==='thinking',active=this.state==='listening'||this.state==='speaking';
        const {pts,cells}=honeycomb(small?1:2);
        const yaw=rot*.65,tilt=.30+.23*Math.sin(rot*.5),cy=Math.cos(yaw),sy=Math.sin(yaw),cx=Math.cos(tilt),sx=Math.sin(tilt);
        const r=300;
        const project=(p,out)=>{
          const a=p[0],b=p[1],c=p[2],th=Math.atan2(c,a);
          const wave=reduced?0:Math.sin(th*3+b*8-t*3.3)*.65+Math.sin(b*12+th*2+t*2)*.35;
          const sc=r*(1+wave*m.warp*.11+e*.06+this._press*.04);
          let x=a*sc,y=b*sc*(1-m.flatten*.6),z=c*sc;
          const q=x*cy+z*sy,w=z*cy-x*sy;x=q;z=w;
          const f=y*cx-z*sx,h=y*sx+z*cx;y=f;z=h;
          const ps=850/(850-z)*.84;out[0]=x*ps;out[1]=y*ps;out[2]=z;return out;
        };
        if(!this._pp||this._pp.length!==pts.length)this._pp=pts.map(()=>[0,0,0]);
        if(!this._cp||this._cp.length!==cells.length){this._cp=cells.map(()=>[0,0,0]);this._order=cells.map((_,i)=>i);}
        for(let i=0;i<pts.length;i++)project(pts[i],this._pp[i]);
        for(let i=0;i<cells.length;i++)project(cells[i].c,this._cp[i]);
        const cp=this._cp;this._order.sort((a,b)=>cp[a][2]-cp[b][2]);
        const pal=this._pal,inset=small?.84:.9;
        ctx.save();ctx.beginPath();ctx.arc(0,0,332,0,TAU);ctx.clip();ctx.lineJoin='round';
        for(const ci of this._order){
          const cell=cells[ci],C=cp[ci],z=C[2]/r;
          if(z<-.45)continue;
          const back=z<-.05,depth=Math.max(0,z);
          const d=Math.hypot(C[0],C[1])/r;
          // Light sources: ambient sparkle, live voice band, speech ripple, thinking swirl.
          const sparkle=Math.pow(.5+.5*Math.sin(ci*.83+t*3-C[1]*.018),9)*(.14+m.brightness*.42);
          const voice=active?e*this._bands[cell.band]*(1.35-d*.4):0;
          let ripple=0;for(const rp of this._ripples){const age=t-rp.t,front=age*1.35;ripple=Math.max(ripple,rp.amp*(1-age/1.1)*Math.exp(-Math.pow((d-front)/.11,2)));}
          const swirl=thinking?Math.pow(.5+.5*Math.sin(Math.atan2(C[1],C[0])*2-t*4.2+d*7),6)*.85:0;
          const glow=muted?0:clamp(Math.max(sparkle,voice*1.15,ripple,swirl,this._press*(1-d)*.6));
          ctx.beginPath();
          for(let k=0;k<cell.idx.length;k++){
            const p=this._pp[cell.idx[k]],x=C[0]+(p[0]-C[0])*inset,y=C[1]+(p[1]-C[1])*inset;
            if(k===0)ctx.moveTo(x,y);else ctx.lineTo(x,y);
          }
          ctx.closePath();
          if(back){
            ctx.strokeStyle=rgba(pal.cell,.10+(z+.45)*.18);ctx.lineWidth=small?3:1.6;ctx.stroke();continue;
          }
          const col=mix(pal.cell,pal.hi,clamp(glow*1.4));
          ctx.fillStyle=rgba(col,muted?.1:.10+depth*.2+m.brightness*.1+glow*.32);ctx.fill();
          ctx.strokeStyle=rgba(mix([184,114,255],pal.hi,clamp(glow*1.6)),muted?.25:.22+depth*.4+m.brightness*.18+glow*.5);
          ctx.lineWidth=small?5:2.6+glow*1.4;ctx.stroke();
        }
        // Fresnel rim: brighter edge sells the glass sphere.
        const rim=ctx.createRadialGradient(0,0,230,0,0,334);
        rim.addColorStop(0,'rgba(180,130,255,0)');rim.addColorStop(1,rgba(mix([180,130,255],pal.hi,.25),muted?.08:.20+m.brightness*.12));
        ctx.fillStyle=rim;ctx.fillRect(-340,-340,680,680);
        ctx.restore();
      }
      _draw(){
        const ctx=this.ctx;if(!ctx)return;const px=this.canvas.width;if(!px)return;
        const s=this._size||320,small=s<=180,tiny=s<=108;
        ctx.setTransform(px/1000,0,0,px/1000,0,0);ctx.clearRect(0,0,1000,1000);ctx.translate(500,500);
        const t=this._clock,rot=this._rotation,reduced=this._reduce.matches,pal=this._pal;
        const st=this.state,muted=st==='muted',thinking=st==='thinking',active=st==='speaking'||st==='listening';
        const e=active?this._energy:0,beat=reduced?0:(.5+.5*Math.sin(t*1.7));
        const pulse=muted?.15:thinking?.76:active?.45+e*.55:.23+beat*.15;
        const sc=1+this._press*.03;if(sc!==1)ctx.scale(sc,sc);
        // Halo tinted toward the current mood.
        const haloCol=mix([142,50,244],pal.hi,active?.25+e*.35:.12);
        const halo=ctx.createRadialGradient(0,0,300,0,0,480);
        halo.addColorStop(0,rgba(haloCol,0));halo.addColorStop(.35,rgba(haloCol,.06+pulse*.09));halo.addColorStop(1,rgba(haloCol,0));
        ctx.fillStyle=halo;ctx.beginPath();ctx.arc(0,0,480,0,TAU);ctx.fill();
        // Glass core.
        const g=ctx.createRadialGradient(-126,-120,17,15,30,390);
        g.addColorStop(0,'#382063');g.addColorStop(.53,'#1E123A');g.addColorStop(1,'#0C0816');
        ctx.fillStyle=g;ctx.beginPath();ctx.arc(0,0,340,0,TAU);ctx.fill();
        ctx.save();ctx.clip();
        const inner=ctx.createRadialGradient(0,0,10,0,0,260);
        inner.addColorStop(0,rgba(mix([123,58,225],pal.hi,.18+e*.3),.14+pulse*.16));inner.addColorStop(.6,'rgba(103,45,200,0.06)');inner.addColorStop(1,'rgba(103,45,200,0)');
        ctx.fillStyle=inner;ctx.fillRect(-340,-340,680,680);
        ctx.restore();
        const line=(radius,width,color,a0=0,a1=TAU)=>{ctx.beginPath();ctx.arc(0,0,radius,a0,a1);ctx.lineWidth=width;ctx.strokeStyle=color;ctx.lineCap='round';ctx.stroke();};
        line(340,small?8:4,'rgba(157,98,247,0.65)');
        this._drawGrid(ctx,small,muted,reduced);
        // Specular highlight on top of the grid.
        ctx.save();ctx.beginPath();ctx.arc(0,0,338,0,TAU);ctx.clip();
        const shine=ctx.createRadialGradient(-150,-200,4,-150,-200,250);
        shine.addColorStop(0,'rgba(230,210,255,0.16)');shine.addColorStop(1,'rgba(230,210,255,0)');
        ctx.fillStyle=shine;ctx.fillRect(-340,-340,680,680);ctx.restore();
        // Rings: thicker at phone size, no ticks when small.
        const trackW=tiny?11:small?7:3.2;
        for(const r of [366,397,430])line(r,trackW,'rgba(147,104,214,'+(small?.28:.19)+')');
        if(!small){
          ctx.beginPath();
          for(let j=0;j<48;j++){const a=j*TAU/48,l=j%4===0?9:4;ctx.moveTo(Math.cos(a)*441,Math.sin(a)*441);ctx.lineTo(Math.cos(a)*(441+l),Math.sin(a)*(441+l));}
          ctx.strokeStyle='rgba(161,129,211,.24)';ctx.lineWidth=1.6;ctx.stroke();
        }
        const packet=(radius,angle,len,color,width,tail)=>{
          for(let k=0;k<6;k++){ctx.globalAlpha=(k+1)/6*.85;line(radius,width,tail,angle+len*k/6,angle+len*(k+1)/6+.02);}
          ctx.globalAlpha=1;line(radius,width,color,angle+len*.9,angle+len);
          ctx.beginPath();ctx.arc(radius*Math.cos(angle+len),radius*Math.sin(angle+len),width*.75,0,TAU);ctx.fillStyle=color;ctx.fill();
        };
        const accent=rgba(pal.hi,1),accentTail=rgba(mix(pal.hi,[60,40,90],.35),1);
        for(const off of [0,Math.PI]){
          packet(397,rot*1.7+off,1.12,muted?'#665878':'#B48AFF',small?11:5.2,'#A855F7');
          packet(430,-rot*2.2+off+.66,.55+e*.5,muted?'#777b79':accent,small?8:3,accentTail);
        }
        for(const off of [0,TAU/3,TAU*2/3])packet(366,-rot*.8+off+.3,.45,'#D3B5FF',small?7:3.5,'#8650DA');
        // Voice spikes around the inner ring.
        if(active&&e>.05&&!small){
          ctx.beginPath();
          for(let j=0;j<48;j++){
            const a=j*TAU/48,b=this._bands[Math.round(Math.abs(Math.sin(a))*(BANDS-1))],v=(.4+.6*b)*e;
            ctx.moveTo(Math.cos(a)*377,Math.sin(a)*377);ctx.lineTo(Math.cos(a)*(377+18*v),Math.sin(a)*(377+18*v));
          }
          ctx.strokeStyle=rgba(pal.hi,.25+.5*e);ctx.lineWidth=2;ctx.stroke();
        }
        // Orbiting sparks: drift outward when the voice is loud, gather while thinking.
        if(!reduced&&!muted&&!tiny){
          ctx.fillStyle=rgba(pal.hi,.7);
          const n=small?14:this._sparks.length;
          for(let i=0;i<n;i++){
            const p=this._sparks[i];p.a+=p.sp*.016*(1+e*3+(thinking?2:0));
            const rr=(thinking?p.r-60:p.r)+Math.sin(t*1.3+p.ph)*10+e*45;
            ctx.globalAlpha=.25+.55*(.5+.5*Math.sin(t*2+p.ph))*(active?.6+e:.5);
            ctx.beginPath();ctx.arc(Math.cos(p.a)*rr,Math.sin(p.a)*rr,p.sz*(small?2:1)*(1+e),0,TAU);ctx.fill();
          }
          ctx.globalAlpha=1;
        }
        // Waveform bars: glow pass then core pass, batched into one path each (no shadowBlur).
        const count=tiny?11:small?13:19,spacing=tiny?35:small?29:21.5,barW=tiny?18:small?14:10.5,half=(count-1)/2;
        const segs=[];
        for(let j=0;j<count;j++){
          const mpos=j-half,n=mpos/half,idx=Math.round(j*(BANDS-1)/(count-1)),shape=Math.exp(-Math.pow(n*1.7,2));
          let h=muted?12:thinking?16+shape*12*(.6+.4*Math.sin(t*3-j*.5)):active?15+shape*(10+e*(90+170*this._bands[idx])):17+shape*(14+beat*9);
          if(st==='listening'&&e<.015)h=17+shape*(5+3*Math.sin(t*2.2-j*.4));
          this._smooth[idx]+=(h-this._smooth[idx])*.25;
          segs.push(mpos*spacing,Math.max(10,this._smooth[idx])/2);
        }
        const barsPath=()=>{ctx.beginPath();for(let i=0;i<segs.length;i+=2){ctx.moveTo(segs[i],-segs[i+1]);ctx.lineTo(segs[i],segs[i+1]);}};
        const baseA=muted?.25:thinking?.18:active?.92:.4;
        ctx.lineCap='round';
        if(!muted){barsPath();ctx.strokeStyle=rgba(pal.bar,baseA*.22);ctx.lineWidth=barW*(small?1.9:2.4);ctx.stroke();}
        barsPath();ctx.strokeStyle=rgba(pal.bar,baseA);ctx.lineWidth=barW;ctx.stroke();
        if(!muted&&!small){barsPath();ctx.strokeStyle=rgba([255,255,255],baseA*.35);ctx.lineWidth=barW*.32;ctx.stroke();}
      }
    }
    customElements.define('litt-voice-orb',LiTTVoiceOrb);
}
