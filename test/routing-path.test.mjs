import test from 'node:test';
import assert from 'node:assert/strict';
import {findPath} from '../scripts/routing-path.mjs';
const closedRect=(a,z,r)=>{const steps=80;for(let i=0;i<=steps;i++){const x=a[0]+(z[0]-a[0])*i/steps,y=a[1]+(z[1]-a[1])*i/steps;if(x>=r[0]&&x<=r[1]&&y>=r[2]&&y<=r[3])return false;}return true;};
test('bounded path solver navigates staggered obstacles without crossing either wall',()=>{const rectangles=[[2,2.8,0,3],[4,4.8,2,5]],g={clear:(a,z)=>rectangles.every(r=>closedRect(a,z,r))},a=[1,1],z=[6,4],p=findPath(g,a,z,'S',16,.2032,[0,7,0,5],.1);assert.ok(p);assert.deepEqual(p.points[0],a);assert.deepEqual(p.points.at(-1),z);assert.ok(p.points.every((q,i)=>!i||g.clear(p.points[i-1],q)));});
test('bounded path solver refuses to cross a completely blocked corridor',()=>{const g={clear:(a,z)=>closedRect(a,z,[2,3,-1,6])};assert.equal(findPath(g,[1,2],[4,2],'S',16,.2032,[0,5,0,5],.1),null);});
