// Bounded, obstacle-aware routing between explicitly chosen functional endpoints.
// No netlist autorouting or placement changes.
export function findPath(g,a,z,net,layer,w,bounds,step=.1){
 const [xmin,xmax,ymin,ymax]=bounds,nx=Math.ceil((xmax-xmin)/step)+1,ny=Math.ceil((ymax-ymin)/step)+1;
 const ox=a[0]-Math.round((a[0]-xmin)/step)*step,oy=a[1]-Math.round((a[1]-ymin)/step)*step;
 const ix=Math.round((a[0]-ox)/step),iy=Math.round((a[1]-oy)/step),start=iy*nx+ix;
 const pos=id=>[ox+(id%nx)*step,oy+Math.floor(id/nx)*step],dist=(p,q)=>Math.hypot(p[0]-q[0],p[1]-q[1]);
 const costs=new Float64Array(nx*ny).fill(Infinity),parent=new Int32Array(nx*ny).fill(-1),closed=new Uint8Array(nx*ny),free=new Int8Array(nx*ny);
 const heap=[];const push=x=>{let i=heap.length;heap.push(x);while(i){const p=(i-1)>>1;if(heap[p].f<=x.f)break;heap[i]=heap[p];i=p;}heap[i]=x;};const pop=()=>{const top=heap[0],v=heap.pop();if(heap.length){let i=0;while(i*2+1<heap.length){let j=i*2+1;if(j+1<heap.length&&heap[j+1].f<heap[j].f)j++;if(heap[j].f>=v.f)break;heap[i]=heap[j];i=j;}heap[i]=v;}return top;};
 const isFree=id=>{if(free[id])return free[id]===1;const p=pos(id);free[id]=g.clear(p,[p[0]+.00001,p[1]],net,layer,w)?1:-1;return free[id]===1;};
 costs[start]=0;push({id:start,f:dist(a,z)});let visits=0,last=-1;
 const ds=[[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
 while(heap.length&&visits<80000){const {id}=pop();if(closed[id])continue;closed[id]=1;visits++;const p=pos(id),x=id%nx,y=Math.floor(id/nx);if(dist(p,z)<step*1.6&&g.clear(p,z,net,layer,w)){last=id;break;}
  for(const [dx,dy] of ds){const xx=x+dx,yy=y+dy;if(xx<0||xx>=nx||yy<0||yy>=ny)continue;const n=yy*nx+xx;if(closed[n]||!isFree(n))continue;if(dx&&dy&&(!isFree(y*nx+xx)||!isFree(yy*nx+x)))continue;
   const next=pos(n);if(!g.clear(p,next,net,layer,w))continue;
   const pp=parent[id]<0?null:pos(parent[id]),turn=pp&&Math.abs((p[0]-pp[0])*dy-(p[1]-pp[1])*dx)>.00001?.025:0,cost=costs[id]+step*(dx&&dy?Math.SQRT2:1)+turn;
   if(cost<costs[n]){costs[n]=cost;parent[n]=id;push({id:n,f:cost+dist(next,z)});}
  }
 }
 if(last<0)return null;
 const pts=[z];for(let id=last;id>=0;id=parent[id])pts.push(pos(id));pts.reverse();
 // Coalesce only straight/45-degree runs; retain obstacle-safe bends.
 const out=[];for(const p of pts){if(out.length&&dist(p,out.at(-1))<.000001)continue;while(out.length>=2){const a=out.at(-2),b=out.at(-1);if(Math.abs((b[0]-a[0])*(p[1]-b[1])-(b[1]-a[1])*(p[0]-b[0]))>.00001)break;out.pop();}out.push(p);}
 if(out.some((p,i)=>i&&!g.clear(out[i-1],p,net,layer,w)))throw Error('Invalid path simplification');
 return {points:out,visits,length:out.slice(1).reduce((v,p,i)=>v+dist(out[i],p),0)};
}
export function commitPath(g,ref,net,layer,widthMm,points){if(points.some((p,i)=>i&&!g.clear(points[i-1],p,net,layer,widthMm)))throw Error('Planned clearance failed '+ref);g.routes.push({ref,net,layer,widthMm,points});for(let i=1;i<points.length;i++)g.copper.push({net,layer,a:points[i-1],z:points[i],w:widthMm});}
