/* 灯下欢迎页：保留双页翻动效果，不请求 API，也不修改会话存储。 */
(() => {
    'use strict';
    const body = document.body;
    const motion = document.querySelector('#motion');
    // One continuous sheet, with both hinge points fixed at the spine.
    const leaf=document.querySelector('.turning-page');
    const leafPaper=document.querySelector('#leaf-paper');
    const leafLines=document.querySelector('#leaf-lines');
    const leafEdge=document.querySelector('#leaf-edge');
    const reducedMotion=window.matchMedia('(prefers-reduced-motion: reduce)');


    function paintPageTurn(progress){
      const eased=progress*progress*progress*(progress*(progress*6-15)+10);
      const angle=Math.PI*eased, swing=Math.cos(angle), lift=Math.sin(angle);
      function point(x,y){
        const u=(x-520)/210;
        const curl=Math.sin(Math.PI*u)*lift;
        return (520+(x-520)*swing+curl*13).toFixed(3)+' '+(y-lift*u*108-curl*15).toFixed(3);
      }
      leafPaper.setAttribute('d','M'+point(520,578)+'C'+point(585,548)+' '+point(658,537)+' '+point(730,552)+'L'+point(730,662)+'C'+point(658,649)+' '+point(585,660)+' '+point(520,690)+'Z');
      leafPaper.setAttribute('fill',swing>=0?'url(#rightPaper)':'url(#leftPaper)');
      leafEdge.setAttribute('d','M'+point(520,578)+'C'+point(585,548)+' '+point(658,537)+' '+point(730,552));
      const lines=[[702,576,626,570,550,598],[702,587,626,581,550,609],[702,598,626,592,550,620],[702,609,638,604,583,621]];
      leafLines.setAttribute('d',lines.map(p=>'M'+point(p[0],p[1])+'Q'+point(p[2],p[3])+' '+point(p[4],p[5])).join(''));
    }
    const $=q=>document.querySelector(q);
    const veil=$('#night'),skip=$('#skip'),lamp=$('.lamp-control'),bulb=$('.bulb'),pull=$('.pull'),cord=$('#cord'),weight=$('#weight');
    const lights=[...document.querySelectorAll('.light')],formulas=[...document.querySelectorAll('.formula')];
    const clamp=n=>Math.min(1,Math.max(0,n));
    function ease(a,b,t){let v=clamp((t-a)/(b-a));return v*v*(3-2*v)}
    let x,y,unit,far,frame=0,stage='intro',drag=null;
    const hit=1.05, settle=.14;
    const firstTurn={start:1.54,duration:1.26}, pagePause=10;
    const turns=[firstTurn,{start:firstTurn.start+firstTurn.duration+settle+pagePause,duration:1.08}];
    const last=turns[turns.length-1], end=last.start+last.duration+settle;
    function measure(){
      const box=bulb.getBoundingClientRect(), full=veil.getBoundingClientRect();
      unit=box.width/156;
      x=box.left+box.width/2-full.left;
      y=box.top+box.height/2-full.top+unit*9;
      far=Math.hypot(Math.max(x,full.width-x),Math.max(y,full.height-y));
    }
    function chain(d,angle){
      cord.setAttribute('d','M740 255v'+(93+d));
      weight.setAttribute('transform','translate(740 '+(348+d)+')');
      pull.style.transform='rotate('+angle+'deg)';
    }
    function curtain(t){
      const s=t-hit, ignition=ease(0,.11,s), glimpse=ease(.12,.65,t);
      if(t>=3.06){veil.style.background='none';return}
      if(!glimpse){veil.style.background='#000';return}
      // A local glint reveals the handle. The outward front starts at the bulb.
      const dim=1-glimpse*.84-ignition*.16;
      const reach=unit*242+unit*250*ease(0,.65,s)+far*1.52*ease(.26,2.14,s);
      const wash=stage==="outro"?0:ignition*(1-ease(.65,1.98,s));
      const clear=Math.max(0,dim);
      const at=p=>Math.round(reach*p)+'px';
      veil.style.background='radial-gradient(circle at '+x+'px '+y+'px,rgba(0,0,0,'+clear+') '+at(.44)+
         ',rgba(255,179,66,'+(.098*wash)+') '+at(.58)+
         ',rgba(48,28,10,'+Math.max(.29,clear)+') '+at(.74)+
         ',rgba(7,4,2,'+Math.max(.8,clear)+') '+at(.93)+',black '+at(1.18)+')';
      if(s<.11){
        veil.style.background='radial-gradient(circle at '+x+'px '+y+'px,rgba(0,0,0,'+clear+') '+at(.42)+',rgba(0,0,0,'+(clear+(1-clear)*.38)+') '+at(.74)+',black '+at(1.18)+')';
      }
    }
    function render(t){
      const visible=t>2.28;
      if($('#start').inert===visible){
        $('#start').inert=!visible;
        $('.actions').inert=!visible;
      }
      const s=t-hit, a=Math.max(0,s), on=stage==="outro"?ease(1.56,2.08,t):ease(-.008,.105,s);
      const tension=ease(.46,hit,t);
      const drop=s<0?63*tension:63*Math.exp(-11*s)*Math.cos(16*s);
      chain(drop, -5*tension*Math.exp(-3.9*a)*Math.cos(13*a));
      $('#glint').style.opacity=ease(.27,.82,t)*.6*(1-on);
      bulb.style.fill=on>.04?'url(#glass)':'#29261c';
      $('#flare').style.opacity=stage==="outro"?0:on*(1-ease(.12,.95,s))*.93;
      lights.forEach(el=>el.style.opacity=on);
      formulas.forEach((el,i)=>{
        const v=stage==='outro'?on:ease(2.11+i*.15,3.06+i*.15,t);
        el.style.opacity=v;el.style.transform='translateY('+(1-v)*48+'px)';
      });
      const turn=stage==='intro' && turns.find(({start,duration})=>t>=start && t<start+duration+settle);
      if(turn){
        const elapsed=t-turn.start;
        paintPageTurn(clamp(elapsed/turn.duration));
        leaf.style.opacity=ease(0,.09,elapsed)*(1-ease(turn.duration,turn.duration+settle,elapsed));
        leaf.setAttribute('visibility','visible');
      } else leaf.setAttribute('visibility','hidden');
      $('.entrance').style.opacity=stage==="outro"?ease(1.65,2.08,t):ease(2.1,2.95,t);
      curtain(stage==='outro'?Math.min(3.06,.8+1.42*(t-.48)):t);
      skip.hidden=stage!=='intro'||t<.52||t>1.63;
      skip.style.opacity=.75*ease(.52,.86,t)*(1-ease(1.36,1.63,t));
      lamp.setAttribute('aria-pressed',s>=0?'true':'false');
    }
    let pauseTimer;
    function show(which){
      clearTimeout(pauseTimer);
      cancelAnimationFrame(frame);stage=which;
      render(stage==='off'?.46:end);
      if(stage==='off'){chain(0,0);curtain(.8);$('#glint').style.opacity=.54;skip.hidden=false;skip.style.opacity=.85;skip.textContent='点亮台灯 ↗'}
    }
    function play(from=0,reverse=false){
      if(body.classList.contains('quiet')){show(reverse?'off':'on');return}
      cancelAnimationFrame(frame);
      clearTimeout(pauseTimer);
      measure();stage=reverse?'outro':'intro';skip.textContent='跳过开场 ↗';
      let start;
      function tick(now){
        if(start==null)start=now;
        const t=from+(reverse?-2.35:1)*(now-start)/1000;
        if(t>=end||t<.48&&reverse){show(reverse?'off':'on');return}
        render(t);
        if(reverse)chain(62*ease(3.08,2.08,t)*ease(1.22,2.08,t),0);
        // The page is settled. CSS keeps the dust and formulas in motion during the pause.
        if(!reverse && t>=3.65 && t<last.start-.05){
          pauseTimer=setTimeout(()=>{frame=requestAnimationFrame(tick)},(last.start-t)*1000-20);
        } else frame=requestAnimationFrame(tick);
      }
      render(from);frame=requestAnimationFrame(tick)
    }
    function toggle(){
      if(stage==='on')play(3.08,true);
      else if(stage==='off')play(.46);
      else show('on')
    }
    function quiet(on){
      body.classList.toggle('quiet',on);motion.setAttribute('aria-pressed',String(on));
      motion.textContent=on?'开启动效':'静心模式';
      show('on');
    }
    lamp.addEventListener('pointerdown',e=>{
      if(stage==='intro'&&veil.style.background==='none')show('on');
      if(e.button!==0||!['off','on'].includes(stage))return;
      lamp.setPointerCapture(e.pointerId);drag={sy:e.clientY,id:e.pointerId};
    });
    lamp.addEventListener('pointermove',e=>{
      if(drag&&drag.id===e.pointerId)chain(63*clamp((e.clientY-drag.sy)/(63*unit)),0)
    });
    lamp.addEventListener('pointercancel',()=>{drag=null;chain(0,0)});
    lamp.addEventListener('pointerup',e=>{
      if(!drag||drag.id!==e.pointerId)return;
      const pulled=(e.clientY-drag.sy)/unit>24;
      drag=null;chain(0,0);
      if(pulled){e.preventDefault();ignoreClick=performance.now()+350;play(stage==='on'?2.08:hit,stage==='on')}
    });
    let ignoreClick=0;
    lamp.addEventListener('click',()=>{if(performance.now()>=ignoreClick)toggle()});
    lamp.addEventListener('keydown',e=>{if(e.key===' '||e.key==='Enter'){e.preventDefault();toggle()}});
    $('#replay').onclick=()=>{window.scrollTo(0,0);quiet(false);play()};
    motion.onclick=()=>quiet(!body.classList.contains('quiet'));
    skip.onclick=()=>stage==='off'?toggle():show('on');
    document.addEventListener('keydown',e=>{if((e.key==='Escape'||e.key==='Tab')&&stage!=='on')show('on')});
    reducedMotion.addEventListener?.('change',e=>quiet(e.matches));
    if(window.ResizeObserver)new ResizeObserver(()=>{measure();if(stage==='off')show('off')}).observe(body);
    veil.hidden=false;
    body.classList.add('motion-ready');
    measure();
    if(reducedMotion.matches)quiet(true);else play();
})();
