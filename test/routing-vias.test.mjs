import test from 'node:test';
import assert from 'node:assert/strict';
import {uniqueNewVias} from '../scripts/routing-vias.mjs';
const v=(net,x)=>({net,x:x/.0254,y:0,holeDiameter:.3/.0254,diameter:.6/.0254});
test('routing reuses same-net vias across existing and new routes',()=>{assert.equal(uniqueNewVias([v('A',1)],[v('A',1),v('B',3),v('B',3)]).length,1);});
test('routing rejects coincident different-net and close same-net holes',()=>{assert.throws(()=>uniqueNewVias([v('A',1)],[v('B',1)]),/Conflicting/);assert.throws(()=>uniqueNewVias([v('A',1)],[v('A',1.5)]),/clearance/);assert.equal(uniqueNewVias([v('A',1)],[v('A',1.61)]).length,1);});
