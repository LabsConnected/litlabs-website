/** Hide system/duplicate chat shells from normal Studio lists. Rows stay in DB. */
const GENERIC = new Set(["global litt","litt chat","untitled project","my first project"]);
export const isGenericProjectName=(n?:string|null)=>GENERIC.has((n??"").trim().toLowerCase());
/** Keep real projects; for generic names keep only newest one (input newest-first). */
export function hideDuplicateGenericProjects<T extends {name?:string|null}>(rows:T[]):T[]{
  const seen=new Set<string>(); return rows.filter(row=>{
    const key=(row.name??"").trim().toLowerCase();
    if(key==="global litt") return false;
    if(!GENERIC.has(key)) return true;
    if(seen.has(key)) return false; seen.add(key); return true;
  });
}
/** Clean default: newest real project, never an old generic shell. */
export function pickCleanDefaultProject<T extends {name?:string|null}>(rows:T[]):T|null{
  return rows.find(row=>!isGenericProjectName(row.name)) ?? null;
}
