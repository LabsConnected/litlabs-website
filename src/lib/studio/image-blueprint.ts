export interface ImageBlueprintSlot { projectId:string; slotId:string; page:string; section:string; purpose:string; aspectRatio:string; focalPoint:string; sourceQuery:string; source:string; assetId?:string; renderedCheck?:string }
export function validateImageBlueprint(projectId:string, slots:ImageBlueprintSlot[]): string[] {
 const errors:string[]=[]; const seen=new Set<string>();
 for(const s of slots){ if(s.projectId!==projectId)errors.push(`${s.slotId}: foreign project`); if(seen.has(s.slotId))errors.push(`${s.slotId}: duplicate slot`); seen.add(s.slotId);
  for(const k of ["page","section","purpose","aspectRatio","focalPoint","sourceQuery","source"] as const) if(!s[k]?.trim())errors.push(`${s.slotId}: missing ${k}`); }
 return errors;
}
