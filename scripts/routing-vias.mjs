/** Raw EDA coordinates and sizes are mil. Deduplicate without weakening drill spacing. */
export function uniqueNewVias(existing, proposed) {
  const result=[], accepted=[...existing];
  for(const v of proposed){
    const coincident=accepted.find(p=>Math.hypot(p.x-v.x,p.y-v.y)*.0254<.001);
    if(coincident){
      if(coincident.net!==v.net||Math.abs(coincident.holeDiameter-v.holeDiameter)*.0254>.001||Math.abs(coincident.diameter-v.diameter)*.0254>.001)throw Error('Conflicting vias at one position');
      continue;
    }
    if(accepted.some(p=>Math.hypot(p.x-v.x,p.y-v.y)*.0254<(p.holeDiameter+v.holeDiameter)*.0254/2+.3-.001))throw Error('Via drill clearance below 0.3 mm');
    accepted.push(v);result.push(v);
  }
  return result;
}
