/** One authoritative DB per environment (2026-12-16 audit). No secrets. */
export const SUPABASE_PROJECTS={
 production:{name:"supabase-sky-candle",ref:"rokbfvuoqildggnhappy",role:"www authoritative"},
 staging:{name:"litlabs-preview",ref:"txsalzljvglbrnldikco",role:"staging/preview only"},
} as const;
export function supabaseRefFromUrl(url?:string|null):string|null{
 try{const h=new URL(url??"").hostname; const m=h.match(/^([a-z0-9]+)\.supabase\.co$/); return m?m[1]:null;}catch{return null;}
}
/** Alert string when production www points at staging/unknown DB; null when correct/non-prod. */
export function supabaseAuthorityAlert(url:string|undefined,nodeEnv:string|undefined,envName?:string):string|null{
 if(nodeEnv!=="production" || envName==="staging" || envName==="preview") return null;
 const ref=supabaseRefFromUrl(url);
 if(ref===SUPABASE_PROJECTS.production.ref) return null;
 return `Supabase authority mismatch: production www must use ${SUPABASE_PROJECTS.production.name} (${SUPABASE_PROJECTS.production.ref}), got ${ref??"unparseable URL"}. Spend-cap/billing guard: check before deploy.`;
}
