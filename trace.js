import { readings } from './signals.js?v=6'

// Store only observations. The cursor follows the same straight segments
// drawn through finite samples and never joins different recording windows.
function interpolate(points,u) {
  if(!points.length || u<points[0][0] || u>points.at(-1)[0])return
  let lo=0,hi=points.length-1
  while(hi-lo>1){
    const mid=(lo+hi)>>1
    if(points[mid][0]<=u)lo=mid
    else hi=mid
  }
  const [x,a]=points[lo],[z,b]=points[hi]
  return z===x?a:a+(b-a)*(u-x)/(z-x)
}

export function createTrace(card,controls) {
  const plot=card.querySelector('#plot'),pass=card.querySelector('#pass')
  const button=card.querySelector('#playback')
  const ctx=plot.getContext('2d')
  const paper=document.createElement('canvas'),ink=paper.getContext('2d')
  const colors=['#245fc8','#bd501e']
  let groups=[],windows=[],phases=[],extent=18,phase=0,last=-1,percent=-1
  let ratio,w,h,left,right,top,bottom,pointer=null
  const x=u=>left+u*(right-left)
  const y=db=>(top+bottom)/2-db/extent*(bottom-top)/2

  // Only the playhead and two dots change between animation frames.
  function redraw() {
    if(!groups.length || !plot.clientWidth || !plot.clientHeight)return
    ratio=Math.min(devicePixelRatio,3)
    w=plot.clientWidth
    h=plot.clientHeight
    const small=h<64
    left=small?24:30
    right=w-(small?13:16)
    top=small?5:7
    bottom=h-(small?13:17)
    paper.width=plot.width=Math.round(w*ratio)
    paper.height=plot.height=Math.round(h*ratio)
    ink.setTransform(ratio,0,0,ratio,0,0)
    ctx.setTransform(ratio,0,0,ratio,0,0)
    ink.font=(small?'9px':'10px')+' ui-monospace, Menlo, monospace'
    ink.textBaseline='middle'
    ink.textAlign='right'
    ink.fillStyle='#53637a'
    for(const tick of [18,0,-18]){
      ink.fillText(tick===0?'0':tick>0?'+18':'−18',left-5,y(tick))
      ink.fillStyle=tick?'#e2e7ef':'#c9d2df'
      ink.fillRect(left,Math.round(y(tick)),right-left,1)
      ink.fillStyle='#53637a'
    }
    ink.textAlign='center'
    const ticks=windows.length>1?windows.map(win=>[(win.start+win.end)/2,win.label]):
      [0,.25,.5,.75,1].map(u=>[u,100*u+'%'])
    for(const [u,label] of ticks)ink.fillText(label,x(u),h-(small?4.5:6))
    ink.lineJoin='round'
    ink.lineCap='round'
    for(const lines of groups){
      lines.forEach((line,j)=>{
        ink.beginPath()
        for(const [u,db] of line)ink.lineTo(x(u),y(db))
        ink.strokeStyle=colors[j]
        ink.lineWidth=small?1.15:1.55
        ink.globalAlpha=j ? .94 : .85
        ink.stroke()
      })
    }
    ink.globalAlpha=1
    // Make a subpixel time gap visible on a small screen as well.
    for(let i=1;i<windows.length;i++){
      const cut=x((windows[i-1].end+windows[i].start)/2)
      ink.clearRect(cut-3,0,6,bottom+2)
      ink.fillStyle='#d8dfe9'
      ink.fillRect(Math.round(cut),top,1,bottom-top)
    }
    last=-1
    draw(phase)
  }
  function draw(u) {
    if(last===u || !w)return
    last=phase=u
    ctx.clearRect(0,0,w,h)
    ctx.drawImage(paper,0,0,w,h)
    const px=x(u)
    ctx.fillStyle='#1b2b42'
    ctx.fillRect(Math.round(px*ratio)/ratio,top-3,1,bottom-top+6)
    const group=windows.findIndex(win=>win.start<=u && u<=win.end)
    if(group>=0){
      const lines=groups[group]
      for(let j=0;j<2;j++){
        const value=interpolate(lines[j],u)
        if(!Number.isFinite(value))continue
        ctx.beginPath()
        ctx.arc(px,y(value),j?2.65:3.55,0,2*Math.PI)
        ctx.fillStyle=colors[j]
        ctx.fill()
        ctx.strokeStyle='white'
        ctx.lineWidth=1
        ctx.stroke()
      }
    }
    if(percent!==Math.round(u*100)){
      percent=Math.round(u*100)
      plot.setAttribute('aria-valuenow',percent)
    }
  }
  function populate(data,tx,walking) {
    phases=data.heatmap.phases
    windows=data.heatmap.windows ?? [{start:0,end:1}]
    groups=windows.map(()=>[[],[]])
    extent=18
    for(const row of data.trajectory){
      const lines=groups[row.window_id ?? 0]
      readings(row,tx).forEach((db,j)=>{
        if(!Number.isFinite(db))return
        extent=Math.max(extent,Math.abs(db))
        lines[j].push([row.t_norm,db])
      })
    }
    pass.hidden=!walking
    redraw()
  }
  function seek(u) {
    u=Math.max(0,Math.min(1,u))
    for(let j=1;j<windows.length;j++){
      const a=windows[j-1].end,b=windows[j].start
      if(a<u && u<b)u=u-a<b-u?a:b
    }
    controls.seek(u)
  }
  function drag(e) {
    if(e.pointerId!==pointer)return
    const rect=plot.getBoundingClientRect()
    seek((e.clientX-rect.left-left)/(right-left))
  }
  plot.onpointerdown=e=>{
    if(!e.isPrimary || e.button!==0 || pointer!==null)return
    pointer=e.pointerId
    plot.setPointerCapture(pointer)
    drag(e)
  }
  plot.onpointermove=drag
  plot.onpointerup=drag
  plot.onlostpointercapture=plot.onpointercancel=()=>{pointer=null}
  plot.onkeydown=e=>{
    const prev=phases.findLast(v=>v<phase-1e-10) ?? 0
    const next=phases.find(v=>v>phase+1e-10) ?? 1
    const keys={ArrowLeft:e.shiftKey ? phase-.1 : prev,ArrowRight:e.shiftKey ? phase+.1 : next,Home:0,End:1}
    if(Object.hasOwn(keys,e.key)){
      e.preventDefault()
      seek(keys[e.key])
    }
  }
  button.onclick=()=>{
    button.textContent=controls.toggle()?'Pause':'Play'
    button.title=button.textContent+' playback'
  }
  pass.onclick=()=>{
    seek(79/159.5)
    controls.passage()
  }
  new ResizeObserver(redraw).observe(plot)
  return {populate,draw,get scrubbing(){return pointer!==null}}
}
