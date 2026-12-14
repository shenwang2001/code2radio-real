import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { createSignals, metricsFor, readings } from './signals.js'

const $ = s => document.querySelector(s)
const all = s => [...document.querySelectorAll(s)]
const canvas=$('canvas'), stage=$('main'), status=$('#status')
const divider=$('#split'), tooltip=$('#inspect'), marker=$('#point')
const pins=all('[data-pin]')
const beacon=$('#rx')
const pinCenters=[]
const scenes={s2:'s2_pq_passage',s4:'s4_qr_passage',s5:'s5_qr512'}
const cache=new Map(), loader=new GLTFLoader()
const renderer=new THREE.WebGLRenderer({canvas,alpha:true,antialias:true,powerPreference:'high-performance'})
renderer.setClearColor(0xffffff,0)
renderer.shadowMap.enabled=true
renderer.shadowMap.type=THREE.PCFShadowMap
renderer.shadowMap.autoUpdate=false
renderer.info.autoReset=false
renderer.setScissorTest(true)
const camera=new THREE.PerspectiveCamera(46,1,.04,200)
const controls=new OrbitControls(camera,canvas)
controls.enableDamping=true
controls.dampingFactor=.115
controls.rotateSpeed=.65
controls.minDistance=1
controls.maxDistance=90
controls.maxPolarAngle=Math.PI*.49
const {clamp,degToRad}=THREE.MathUtils
const vector=new THREE.Vector3()
let current, requested='s2', tx='TX_02', roof=false, showPins=true
let width=0,height=0,dpr=1,share=.5,dirty=true,selected=null,locked=false
let pendingPointer, splitPointer, tap

async function loadScene(key) {
  const path='./assets/'+scenes[key]+'/'
  const [data,model]=await Promise.all([
    fetch(path+'rf_data.json?v=2').then(r=>{
      if(!r.ok)throw Error('Signal data unavailable')
      return r.json()
    }),
    loader.loadAsync(path+'scene.glb?v=2')
  ])
  const meta=data.scene_meta
  const rig=model.scene.getObjectByName('RobotRig')
  const clip=THREE.AnimationClip.findByName(model.animations,'FullTimelineLoop')
  if(!rig || !clip || clip.duration!==data.timeline.loop_duration_s)throw Error('Incomplete scene timeline')
  const cutaway=(meta.hide_nodes ?? [meta.ceiling_group]).map(name=>model.scene.getObjectByName(name))
    .filter(node=>node && !node.getObjectById(rig.id))
  const scene=new THREE.Scene()
  const sun=new THREE.DirectionalLight(0xfff7e8,1.85)
  const bounds=meta.room_bounds ?? meta.bounds
  sun.target.position.fromArray(bounds.min).lerp(vector.fromArray(bounds.max),.5)
  sun.position.copy(sun.target.position).add(new THREE.Vector3(-9,40,10))
  sun.castShadow=true
  const extent={s2:14,s4:21,s5:7.8}[key]
  Object.assign(sun.shadow.camera,{left:-extent,right:extent,top:extent,bottom:-extent,near:15,far:85})
  sun.shadow.camera.updateProjectionMatrix()
  sun.shadow.mapSize.setScalar(2048)
  sun.shadow.bias=-.00017
  sun.shadow.normalBias=.014
  sun.shadow.radius=2
  model.scene.traverse(obj=>{
    if(!obj.isMesh)return
    obj.castShadow=!obj.material.transparent
    obj.receiveShadow=true
    if(obj.isSkinnedMesh)obj.frustumCulled=false
    if(obj.material.map)obj.material.map.anisotropy=4
  })
  scene.add(sun,sun.target,new THREE.HemisphereLight(0xf2f6ff,0xfff0df,2.32),model.scene)
  const signals=createSignals(data,key)
  scene.add(signals.map,...signals.paths)
  const mixer=new THREE.AnimationMixer(model.scene)
  mixer.timeScale=1
  const action=mixer.clipAction(clip)
  action.clampWhenFinished=false
  action.setLoop(THREE.LoopRepeat,Infinity).setEffectiveTimeScale(1).play()
  const anchors=pins.map(pin=>new THREE.Vector3().fromArray(data.txs[pin.dataset.pin].gltf))
  return {key,data,scene,mixer,rig,signals,cutaway,anchors,model:model.scene}
}

// Frame the actual visible architecture. The long axes of the two passages
// run in different directions. Turn each along the tall side of a phone.
const views={
  s2:{wide:[66,71,11.5,1.5,.7,-3],tall:[18,54,13,2,.7,-6]},
  s4:{wide:[-15,65,36,16,.7,0],tall:[-75,49,21,12,.7,0]},
  s5:{wide:[61,39,19,3.39,.1,-4.5],tall:[58,47,21,3.39,.1,-4.5]}
}
function frameView() {
  if(!current || !width || !height)return
  const tall=width/height<1.15
  const [az,el,d,...target]=views[current.key][tall?'tall':'wide']
  controls.enableDamping=false
  controls.update()
  controls.target.fromArray(target)
  camera.position.setFromSphericalCoords(d,degToRad(90-el),degToRad(az)).add(controls.target)
  controls.update()
  controls.enableDamping=true
  camera.clearViewOffset()
  camera.aspect=width/height
  camera.zoom=1
  camera.updateProjectionMatrix()
  camera.updateMatrixWorld()
  const {model,cutaway}=current
  cutaway.forEach(obj=>obj.visible=false)
  model.updateMatrixWorld(true)
  const projection=new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse)
  const transform=new THREE.Matrix4()
  const rect=new THREE.Box3()
  model.traverseVisible(obj=>{
    if(!obj.isMesh || obj.isSkinnedMesh)return
    transform.multiplyMatrices(projection,obj.matrixWorld)
    const coords=obj.geometry.attributes.position
    for(let i=0;i<coords.count;i++)rect.expandByPoint(vector.fromBufferAttribute(coords,i).applyMatrix4(transform))
  })
  cutaway.forEach(obj=>obj.visible=roof)
  const headroom=tall?Math.min(57,height*.16):current.key==='s5'?10:48
  const size=rect.getSize(new THREE.Vector3())
  const center=rect.getCenter(new THREE.Vector3())
  camera.zoom=Math.min((tall?1.86:1.82)/size.x,(1-headroom/height)*1.88/size.y)
  camera.setViewOffset(width,height,center.x*camera.zoom*width/2,-center.y*camera.zoom*height/2-headroom/2,width,height)
  frameBeads()
  dirty=true
}

function resize() {
  const w=canvas.clientWidth,h=canvas.clientHeight
  const ratio=Math.min(window.devicePixelRatio,2)
  if(!w||!h || (width===w&&height===h&&ratio===dpr))return
  width=w;height=h;dpr=ratio
  renderer.setSize(Math.round(w*ratio),Math.round(h*ratio),false)
  renderer.setViewport(0,0,canvas.width,canvas.height)
  frameView()
  setSplit(share)
}
new ResizeObserver(resize).observe(stage)

function setSplit(value) {
  share=clamp(value,0,1)
  const percent=100*share
  divider.style.left=percent+'%'
  divider.setAttribute('aria-valuenow',String(Math.round(percent)))
  divider.querySelector('.handle').style.translate=(clamp(share*width,17,width-17)-share*width)+'px 0'
  dirty=true
}
function setButtons(selector,key,active) {
  all(selector).forEach(button=>button.setAttribute('aria-pressed',button.dataset[key]===active))
}
function setTransmitter(next) {
  tx=next
  setButtons('[data-tx]','tx',tx)
  if(!current)return
  const {metrics}=current.data
  const stat=metricsFor(metrics,tx)
  $('#mae').textContent=stat.centered_mae_db.toFixed(2)+' dB'
  $('#corr').textContent='r = '+stat.pearson_r.toFixed(2)
  $('#delta').textContent=metrics.inter_tx.raw_mae_db.toFixed(2)+' dB'
  $('#packets').textContent=metrics.n_packets.toLocaleString('en-US')
  pins.forEach(pin=>pin.classList.toggle('active',pin.dataset.pin===tx))
  current.signals.populate(tx)
  frameBeads()
  clearInspection()
  dirty=true
}
function frameBeads() {
  const scale=controls.getDistance()*Math.tan(degToRad(camera.fov/2))*2/(height*camera.zoom)
  current.signals.size(scale*(width/height<1.15?2.55:2.25))
}
function reset() {
  clearInspection()
  frameView()
  // The recorded route doubles back within the entrance end of the passage.
  const acrossRoute=current?.key==='s2' && width/height>=1.15
  setSplit(acrossRoute ? project(vector.set(2.6,.3,-3.9)).x/width : .5)
}
async function switchScene(key) {
  requested=key
  setButtons('[data-scene]','scene',key)
  clearInspection()
  stage.setAttribute('aria-busy','true')
  status.textContent='Loading '+$('[data-scene="'+key+'"]').textContent.split(' · ')[1]+'…'
  status.hidden=false
  try {
    if(!cache.has(key))cache.set(key,loadScene(key))
    const result=await cache.get(key)
    if(requested!==key)return
    $('.readings').hidden=false
    resize()
    current=result
    setTransmitter(tx)
    reset()
    $('#pins').hidden=!showPins
    stage.setAttribute('aria-busy','false')
    stage.dataset.active=key
    status.hidden=true
    lastTime=0
  } catch(error) {
    cache.delete(key)
    if(requested!==key)return
    status.textContent='Scene unavailable. '
    const retry=document.createElement('button')
    retry.textContent='Try again'
    retry.onclick=()=>switchScene(key)
    status.append(retry)
    console.error(error)
  }
}

all('[data-scene]').forEach(button=>button.onclick=()=>switchScene(button.dataset.scene))
all('[data-tx]').forEach(button=>button.onclick=()=>setTransmitter(button.dataset.tx))
$('#reset').onclick=reset
$('#in').onclick=()=>controls.dollyIn(.82)
$('#out').onclick=()=>controls.dollyOut(.82)
$('#roof').onclick=event=>{
  roof=!roof
  current?.cutaway.forEach(obj=>obj.visible=roof)
  event.currentTarget.setAttribute('aria-pressed',roof)
  clearInspection()
}
$('#toggle-pins').onclick=event=>{
  showPins=!showPins
  $('#pins').hidden=!showPins
  event.currentTarget.setAttribute('aria-pressed',showPins)
  dirty=true
}
divider.onpointerdown=e=>{
  if(e.button!==0 || !e.isPrimary)return
  e.preventDefault()
  clearInspection()
  splitPointer=e.pointerId
  tap=e.target===divider?[e.clientX,e.clientY]:null
  divider.setPointerCapture(splitPointer)
}
divider.onpointermove=e=>{
  if(e.pointerId!==splitPointer)return
  if(tap&&Math.hypot(e.clientX-tap[0],e.clientY-tap[1])<5)return
  tap=null
  pendingPointer=e.clientX
}
function flushDivider() {
  if(pendingPointer==null)return
  setSplit((pendingPointer-canvas.getBoundingClientRect().left)/width)
  pendingPointer=null
}
divider.onpointerup=e=>{if(tap&&e.pointerId===splitPointer)inspect(e,true)}
divider.onlostpointercapture=()=>{flushDivider();splitPointer=null;tap=null}
divider.ondblclick=()=>setSplit(.5)
divider.onkeydown=e=>{
  const step=e.shiftKey ? .1 : .01
  const key={ArrowLeft:share-step,ArrowRight:share+step,Home:0,End:1}
  if(Object.hasOwn(key,e.key)){e.preventDefault();setSplit(key[e.key])}
}
divider.addEventListener('wheel',e=>{
  e.preventDefault()
  canvas.dispatchEvent(new WheelEvent('wheel',e))
},{passive:false})
canvas.onkeydown=e=>{
  const action={ArrowLeft:()=>controls.rotateLeft(.1),ArrowRight:()=>controls.rotateLeft(-.1),
    ArrowUp:()=>controls.rotateUp(.1),ArrowDown:()=>controls.rotateUp(-.1),
    '+':()=>controls.dollyIn(.82),'-':()=>controls.dollyOut(.82),Home:reset}
  if(Object.hasOwn(action,e.key)){e.preventDefault();action[e.key]()}
}
controls.addEventListener('change',()=>{dirty=true})

function clearInspection() {
  selected=null
  locked=false
  marker.hidden=true
  tooltip.hidden=true
}
function project(position) {
  vector.copy(position).project(camera)
  vector.x=(vector.x+1)*width/2
  vector.y=(1-vector.y)*height/2
  return vector
}
// Project the shared receiver once per frame. Keep a legible ring on small screens.
function positionReceiver(rig) {
  rig.getWorldPosition(vector)
  const distance=camera.position.distanceTo(vector)
  const {x,y,z}=project(vector)
  beacon.hidden=z>1||z< -1||x<0||x>width||y<0||y>height
  if(beacon.hidden)return
  const pixelsPerMetre=height*camera.projectionMatrix.elements[5]/(2*distance)
  const diameter=clamp(Math.round(.72*pixelsPerMetre)+6,22,64)
  const labelY=y-diameter/2-2
  const nearHandle=Math.abs(x-clamp(share*width,17,width-17))<29 && Math.abs(labelY-height/2)<25
  const nearPin=showPins && pinCenters.some(([a,b])=>Math.abs(x-a)<40 && Math.abs(labelY-b)<21)
  beacon.classList.toggle('compact',nearHandle||nearPin||labelY<10)
  beacon.style.width=diameter+'px'
  beacon.style.transform='translate('+x+'px,'+y+'px)'
}
// Keep short leaders clear of the handle, comparison captions and each other.
const pinOffsets={
  s2:{wide:[[0,-43],[-36,-29]],tall:[[-37,-31],[40,-20]]},
  s4:{wide:[[0,41],[0,-43]],tall:[[39,23],[-42,-10]]},
  s5:{wide:[[0,-43],[0,-43]],tall:[[-29,-33],[-30,-32]]}
}
function positionPins() {
  pinCenters.length=0
  const narrow=width<=640
  const offsets=pinOffsets[current.key][width/height<1.15?'tall':'wide']
  current.anchors.forEach((p,i)=>{
    const {x,y,z}=project(p),pin=pins[i]
    pin.hidden=z>1||z< -1||x<0||x>width||y<0||y>height
    if(pin.hidden)return
    const options=[offsets[i],[0,-43],[-38,-28],[38,-28],[-46,0],[46,0],[0,43],[-38,28],[38,28]]
    const [dx,dy]=options.find(([dx,dy])=>{
      const left=x+dx,top=y+dy
      return left>29&&left<width-29&&top>14&&top<height-14 &&
        !(top<71 && Math.min(left,width-left)<(narrow?178:315)) &&
        !(Math.abs(left-share*width)<45 && Math.abs(top-height/2)<32) &&
        pinCenters.every(([a,b])=>Math.abs(left-a)>56 || Math.abs(top-b)>27)
    }) ?? [clamp(x,29,width-29)-x,clamp(y+38,14,height-14)-y]
    pinCenters.push([x+dx,y+dy])
    pin.style.transform='translate('+x+'px,'+y+'px)'
    pin.style.setProperty('--stem',Math.hypot(dx,dy)+'px')
    pin.style.setProperty('--angle',Math.atan2(dx,-dy)+'rad')
    pin.firstElementChild.style.transform='translate(-50%,-50%) translate('+dx+'px,'+dy+'px)'
  })
}
function reposition() {
  if(showPins)positionPins()
  if(selected==null)return
  const p=project(selected)
  const off=p.z>1||p.z< -1||p.x<0||p.x>width||p.y<0||p.y>height
  tooltip.hidden=marker.hidden=off
  if(off)return
  marker.style.left=p.x+'px'
  marker.style.top=p.y+'px'
  const tw=tooltip.offsetWidth,th=tooltip.offsetHeight
  tooltip.style.left=clamp(p.x-tw/2,8,width-tw-8)+'px'
  tooltip.style.top=clamp(p.y>th+22?p.y-th-16:p.y+16,5,height-th-5)+'px'
}
const raycaster=new THREE.Raycaster()
const cursor=new THREE.Vector2()
function inspect(e,pin) {
  if(!current || roof || stage.getAttribute('aria-busy')==='true')return
  const rect=canvas.getBoundingClientRect()
  const x=e.clientX-rect.left,y=e.clientY-rect.top
  cursor.set(x/width*2-1,1-y/height*2)
  raycaster.setFromCamera(cursor,camera)
  const path=current.signals.paths[x<share*width?0:1]
  const hit=raycaster.intersectObject(path,false)[0]
  let index=hit?.instanceId
  const matrix=new THREE.Matrix4()
  if(index==null) {
    // Allow a finger-width target even at the overview zoom.
    let nearest=e.pointerType==='touch'?15:5
    for(let i=0;i<path.count;i++) {
      path.getMatrixAt(i,matrix)
      const pos=project(vector.setFromMatrixPosition(matrix))
      const dist=Math.hypot(pos.x-x,pos.y-y)
      if(pos.z<=1&&pos.z>=-1&&dist<nearest){nearest=dist;index=i}
    }
  }
  if(index==null){clearInspection();return}
  path.getMatrixAt(index,matrix)
  const record=current.data.trajectory[path.userData.indices[index]]
  const [measured,simulated]=readings(record,tx)
  const error=Number.isFinite(measured)&&Number.isFinite(simulated)?Math.abs(measured-simulated):null
  selected=new THREE.Vector3().setFromMatrixPosition(matrix)
  locked=pin
  tooltip.querySelector('small').textContent='Point '+(record.pose_index ?? record.waypoint_id)+' · '+tx
  tooltip.querySelectorAll('b').forEach((el,i)=>{
    const val=[measured,simulated,error][i]
    el.textContent=Number.isFinite(val)?val.toFixed(2)+' dB':'—'
  })
  reposition()
}
canvas.addEventListener('pointerdown',e=>{
  tap=e.isPrimary&&e.button===0?[e.clientX,e.clientY]:null
  clearInspection()
})
canvas.addEventListener('pointermove',e=>{
  if(tap&&Math.hypot(e.clientX-tap[0],e.clientY-tap[1])>5)tap=null
  if(!e.buttons&&e.pointerType==='mouse'&&!locked)inspect(e,false)
})
canvas.addEventListener('pointerup',e=>{if(tap)inspect(e,true);tap=null})
canvas.addEventListener('pointercancel',()=>{tap=null})
canvas.addEventListener('pointerleave',()=>{if(!locked)clearInspection()})
window.addEventListener('keydown',e=>{if(e.key==='Escape')clearInspection()})

let lastTime=0
document.addEventListener('visibilitychange',()=>{lastTime=0})
function draw(now) {
  if(!current || !current.signals.paths[0].instanceColor || document.hidden)return
  const dt=lastTime?(now-lastTime)/1000:0
  lastTime=now
  flushDivider()
  controls.update()
  camera.updateMatrixWorld()
  const {scene,signals,mixer}=current
  mixer.update(dt)
  if(dirty){reposition();dirty=false}
  positionReceiver(current.rig)
  const cut=Math.round(canvas.width*share)
  renderer.info.reset()
  // One camera, one skeletal pose and one shadow pass for the whole frame.
  renderer.shadowMap.needsUpdate=true
  for(let side=0;side<2;side++){
    const x=side?cut:0,w=side?canvas.width-cut:cut
    if(!w)continue
    signals.paths[0].visible=!side
    signals.paths[1].visible=signals.map.visible=!!side
    renderer.setScissor(x,0,w,canvas.height)
    renderer.render(scene,camera)
  }
}
resize()
renderer.setAnimationLoop(draw)
switchScene('s2')
