/** Generic shells stay in owner history; they never become clean-start default. */
const GENERIC = new Set(["global litt","litt chat","untitled project","my first project"]);
export const isGenericProjectName=(n?:string|null)=>GENERIC.has((n??"").trim().toLowerCase());
/** History list is complete; visibility filtering must not hide owned projects. */
export function hideDuplicateGenericProjects<T extends {name?:string|null}>(rows:T[]):T[]{return rows;}
/** Clean start has no inherited default, even when real history exists. */
export function pickCleanDefaultProject<T extends {name?:string|null}>(_rows:T[]):T|null{return null;}
