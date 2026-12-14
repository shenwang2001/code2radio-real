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

// A fine white rim and a small highlight keep beads readable over their own colors.
const beadMaterial=new THREE.ShaderMaterial({
  vertexShader:`
    varying vec3 n;
    varying vec3 tint;
    void main(){
      n=normalMatrix*normal;
      tint=instanceColor;
      gl_Position=projectionMatrix*modelViewMatrix*instanceMatrix*vec4(position,1.);
    }`,
  fragmentShader:`
    varying vec3 n;
    varying vec3 tint;
    void main(){
      vec3 viewNormal=normalize(n);
      float rim=1.-smoothstep(.24,.49,viewNormal.z);
      float light=pow(max(dot(viewNormal,normalize(vec3(-.32,.51,.81))),0.),24.);
      vec3 rgb=tint*(.64+.36*max(viewNormal.z,0.))+.5*light;
      gl_FragColor=vec4(mix(rgb,vec3(1.),rim*.95),1.);
      #include <colorspace_fragment>
    }`
})
const sphere=new THREE.SphereGeometry(1,16,12)

export function createSignals(data,key) {
  const points=data.trajectory.map(p=>new THREE.Vector3().fromArray(p.position ?? p.pos))
  const textures=new Map()
  const map=new THREE.Mesh(mapGeometry(data.heatmap),new THREE.MeshBasicMaterial({
    transparent:true, opacity:.84, alphaTest:.38, depthWrite:false
  }))
  map.renderOrder=-1
  const paths=[0,1].map(()=>new THREE.InstancedMesh(sphere,beadMaterial,points.length))
  const matrix=new THREE.Matrix4()
  const tint=new THREE.Color()
  const radius={s2:.062,s4:.091,s5:.082}[key]
  function populate(tx) {
    if(!textures.has(tx)) {
      const stat=metricsFor(data.metrics,tx)
      textures.set(tx,coverage(data.heatmap,tx,stat.simulated_mean_db ?? stat.sim_mean))
    }
    map.material.map=textures.get(tx)
    for(const [side,path] of paths.entries()) {
      path.count=0
      path.userData.indices=[]
      points.forEach((position,i)=>{
        const db=readings(data.trajectory[i],tx)[side]
        if(!Number.isFinite(db))return
        const [r,g,b]=color(db)
        tint.setRGB(r/255,g/255,b/255,THREE.SRGBColorSpace)
        path.setColorAt(path.count,tint)
        path.userData.indices.push(i)
        path.count++
      })
      path.instanceColor.needsUpdate=true
    }
    size(0)
  }
  function size(minRadius) {
    const r=Math.max(minRadius,radius)
    matrix.makeScale(r,r,r)
    for(const path of paths){
      path.userData.indices.forEach((i,j)=>{
        const pos=points[i]
        matrix.setPosition(pos.x,pos.y+Math.max(.15,r*1.45),pos.z)
        path.setMatrixAt(j,matrix)
      })
      path.instanceMatrix.needsUpdate=true
      path.computeBoundingSphere()
    }
  }
  return {paths,map,points,populate,size}
}
