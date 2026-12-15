import * as THREE from 'three'

// Turbo sampled at uniform intervals. Interpolate in display space for both layers.
const stops = [
  '30123b','392a73','4040a2','4456c7','466be3','4680f6','4294ff','37a8fa',
  '28bceb','1ccdd8','18ddc2','1fe9af','32f298','4ef97d','6dfe62','8bff4b',
  'a4fc3c','b9f635','cdec34','dfdf37','eecf3a','f8be39','fdac34','fe962b',
  'fb7e21','f46617','eb500e','df3f08','d02f05','be2102','a91601','920b01','7a0403'
]
document.querySelector('#legend i').style.background =
  'linear-gradient(to right,#' + stops.join(',#') + ')'
const colors = stops.map(s => parseInt(s,16))
const palette = Array.from({length:1025}, (_,i)=>{
  const a = Math.min(31,i>>5)
  const t = i/32-a
  return [16,8,0].map(shift => Math.round(
    ((colors[a]>>shift)&255)*(1-t) + ((colors[a+1]>>shift)&255)*t
  ))
})
function color(db) {
  return palette[Math.round(THREE.MathUtils.clamp((db+18)/36,0,1)*1024)]
}
export const metricsFor = (metrics,tx) => (metrics.tx ?? metrics)[tx]
export const readings = (point,tx) => {
  const id = tx.toLowerCase().replace('_','')
  return [point['meas_'+id+'_centered_db'],point['sim_'+id+'_centered_db']]
}

// The array origin names the center of the first cell. Keep the original row
// direction and UV origin all the way from that cell to the texture.
function mapGeometry(grid) {
  const col = new THREE.Vector3().fromArray(grid.column_step ?? grid.col_step)
  const row = new THREE.Vector3().fromArray(grid.row_step)
  const corner = new THREE.Vector3().fromArray(grid.first_center ?? grid.origin)
    .addScaledVector(col,-.5).addScaledVector(row,-.5)
  col.multiplyScalar(grid.width)
  row.multiplyScalar(grid.height)
  const geometry = new THREE.BufferGeometry().setFromPoints([
    corner,corner.clone().add(col),corner.clone().add(col).add(row),corner.clone().add(row)
  ])
  geometry.setAttribute('uv',new THREE.Float32BufferAttribute([0,0,1,0,1,1,0,1],2))
  geometry.setIndex([0,1,2,0,2,3])
  return geometry
}

function coverage(grid,tx,mean) {
  const {width:w,height:h,valid_mask:mask} = grid
  const id=tx.toLowerCase().replace('_','')
  const field=grid[id+'_dbm']
  const zero=new Set(grid[id+'_zero_indices'])
  const valid=field.map((v,i)=>Number.isFinite(v) && (!mask || mask[i]) &&
    !zero.has(i) && v !== grid.no_path_dbm)
  // Bilinear sampling of the signal inside the mask. Renormalize at an edge
  // so empty cells never darken the last column of a corridor.
  const n=4, width=w*n, height=h*n
  const pixels=new Uint8Array(width*height*4)
  for(let y=0;y<height;y++){
    const v=THREE.MathUtils.clamp((y+.5)/n-.5,0,h-1)
    const y0=Math.floor(v), y1=Math.min(y0+1,h-1), fy=v-y0
    for(let x=0;x<width;x++){
      if(!valid[Math.floor(y/n)*w+Math.floor(x/n)]) continue
      const u=THREE.MathUtils.clamp((x+.5)/n-.5,0,w-1)
      const x0=Math.floor(u),x1=Math.min(x0+1,w-1),fx=u-x0
      const a=y0*w+x0,b=y0*w+x1,c=y1*w+x0,d=y1*w+x1
      const wa=valid[a]?(1-fx)*(1-fy):0,wb=valid[b]?fx*(1-fy):0
      const wc=valid[c]?(1-fx)*fy:0,wd=valid[d]?fx*fy:0
      const power=(field[a]*wa+field[b]*wb+field[c]*wc+field[d]*wd)/(wa+wb+wc+wd)
      const rgb=color(power-mean)
      const index=(y*width+x)*4
      pixels[index]=rgb[0]; pixels[index+1]=rgb[1]; pixels[index+2]=rgb[2]; pixels[index+3]=255
    }
  }
  const texture=new THREE.DataTexture(pixels,width,height)
  texture.colorSpace=THREE.SRGBColorSpace
  texture.magFilter=THREE.LinearFilter
  texture.minFilter=THREE.LinearMipMapLinearFilter
  texture.generateMipmaps=true
  texture.anisotropy=4
  texture.needsUpdate=true
  return texture
}

// One instanced quad per measured interval. Its end caps and edges use pixel
// coverage, keeping a centimetre-scale stroke continuous at overview zoom.
function createTrail(side,viewport,head,capacity) {
  const geometry=new THREE.InstancedBufferGeometry().copy(new THREE.PlaneGeometry(1,2))
  for(const name of ['startPos','endPos','startTint','endTint','sampleIndex']){
    const size=name==='sampleIndex'?1:3
    geometry.setAttribute(name,new THREE.InstancedBufferAttribute(new Float32Array(capacity*size),size))
  }
  const material=new THREE.ShaderMaterial({
    transparent:true,depthWrite:false,side:THREE.DoubleSide,forceSinglePass:true,
    uniforms:{
      viewport:{value:viewport},head:{value:head},reached:{value:0},
      radius:{value:side ? .012 : .016},minPixels:{value:side ? .38 : .64},
      opacity:{value:side ? .48 : .97}
    },
    vertexShader:`
      uniform vec3 viewport,head;
      uniform float reached,radius,minPixels;
      attribute vec3 startPos,endPos,startTint,endTint;
      attribute float sampleIndex;
      varying vec3 tint;
      varying vec2 offset;
      varying float span,halfWidth;
      void main(){
        bool growing=sampleIndex+1.==reached;
        mat4 mvp=projectionMatrix*modelViewMatrix;
        vec4 a=mvp*vec4(startPos,1.);
        vec4 b=mvp*vec4(growing?head:endPos,1.);
        vec2 delta=(b.xy/b.w-a.xy/a.w)*viewport.xy*.5;
        span=length(delta);
        vec2 axis=delta/max(span,.0001);
        halfWidth=max(radius*viewport.y*projectionMatrix[1][1]/max(a.w+b.w,.001),minPixels*viewport.z);
        float pad=halfWidth+.65;
        float t=position.x+.5;
        vec2 cap=vec2(2.*position.x,position.y)*pad;
        offset=vec2(t*span,0.)+cap;
        vec4 point=mix(a,b,t);
        point.xy+=(axis*cap.x+vec2(-axis.y,axis.x)*cap.y)*2.*point.w/viewport.xy;
        gl_Position=point;
        tint=mix(startTint,growing?startTint:endTint,t);
      }`,
    fragmentShader:`
      uniform float opacity;
      varying vec3 tint;
      varying vec2 offset;
      varying float span,halfWidth;
      void main(){
        float edge=length(vec2(max(0.,max(-offset.x,offset.x-span)),offset.y))-halfWidth;
        float alpha=1.-smoothstep(-.65,.65,edge);
        gl_FragColor=vec4(tint,opacity*alpha);
        #include <colorspace_fragment>
      }`
  })
  const trail=new THREE.Mesh(geometry,material)
  trail.frustumCulled=false // The vertex shader places each quad in world space.
  return trail
}

// The two passages store timestamps in seconds. S2 starts at recording time
// zero, S4 starts at the first packet, and S5 provides stitched window phases.
export function createSignals(data,key,viewport) {
  const rows=data.trajectory
  const origin=key==='s4'?rows[0].t_s:0
  const phases=rows.map(p=>p.t_norm ?? (p.t_s-origin)/data.timeline.real_duration_s)
  const floor=data.scene_meta.floor_y
  const points=rows.map(p=>new THREE.Vector3().fromArray(p.position ?? p.pos).setY(floor+.041))
  const head=new THREE.Vector3(0,floor+.04,0)
  const textures=new Map()
  const map=new THREE.Mesh(mapGeometry(data.heatmap),new THREE.MeshBasicMaterial({
    transparent:true, opacity:.84, alphaTest:.38, depthWrite:false
  }))
  map.position.y=floor+.015-map.geometry.attributes.position.getY(0)
  map.renderOrder=-1
  const paths=[0,1].map(side=>{
    const disc=new THREE.CircleGeometry(side ? .018 : .023,24).rotateX(-Math.PI/2)
    const material=new THREE.MeshBasicMaterial({
      transparent:true,opacity:side ? .55 : 1,depthFunc:THREE.LessDepth
    })
    const path=new THREE.InstancedMesh(disc,material,points.length)
    path.renderOrder=1
    return path
  })
  const trails=[0,1].map(side=>createTrail(side,viewport,head,points.length))
  const matrix=new THREE.Matrix4()
  const tint=new THREE.Color()
  let lastPhase=0
  function populate(tx) {
    if(!textures.has(tx)) {
      const stat=metricsFor(data.metrics,tx)
      textures.set(tx,coverage(data.heatmap,tx,stat.simulated_mean_db ?? stat.sim_mean))
    }
    map.material.map=textures.get(tx)
    for(const [side,path] of paths.entries()) {
      const indices=[]
      rows.forEach((row,i)=>{
        const db=readings(row,tx)[side]
        if(!Number.isFinite(db))return
        const [r,g,b]=color(db)
        tint.setRGB(r/255,g/255,b/255,THREE.SRGBColorSpace)
        path.setColorAt(indices.length,tint)
        path.setMatrixAt(indices.length,matrix.makeTranslation(points[i]))
        indices.push(i)
      })
      path.count=indices.length
      path.computeBoundingSphere()
      path.instanceMatrix.needsUpdate=path.instanceColor.needsUpdate=true
      path.count=0
      // Never join separate recording windows or span a missing measurement.
      const through=new Uint32Array(indices.length+1)
      const geometry=trails[side].geometry
      const {startPos,endPos,startTint,endTint,sampleIndex}=geometry.attributes
      let count=0
      for(let j=0;j<indices.length;j++){
        const i=indices[j]
        if(indices[j+1]===i+1 && rows[i].window_id===rows[i+1].window_id){
          const a=points[i],b=points[i+1]
          startPos.setXYZ(count,a.x,head.y,a.z)
          endPos.setXYZ(count,b.x,head.y,b.z)
          // A quiet white reference line leaves the full simulation field legible.
          if(side){
            startTint.setXYZ(count,1,1,1)
            endTint.setXYZ(count,1,1,1)
          }else{
            startTint.copyAt(count,path.instanceColor,j)
            endTint.copyAt(count,path.instanceColor,j+1)
          }
          sampleIndex.setX(count++,j)
        }
        through[j+1]=count
      }
      path.userData={indices,through}
      for(const attr of [startPos,endPos,startTint,endTint,sampleIndex])attr.needsUpdate=true
      geometry.instanceCount=0
    }
  }
  function advance(phase,receiver) {
    const wrapped=phase<lastPhase
    lastPhase=phase
    head.x=receiver.x
    head.z=receiver.z
    for(let side=0;side<2;side++){
      const path=paths[side],trail=trails[side]
      const {indices,through}=path.userData
      let n=wrapped?0:path.count
      while(n<indices.length && phases[indices[n]]<=phase)n++
      path.count=n
      trail.geometry.instanceCount=through[n]
      trail.material.uniforms.reached.value=n
    }
    return wrapped
  }
  return {paths,trails,map,points,populate,advance}
}
