/** Larry full-love build standard (2026-12-13), demos Clint/Rademaker/High Maintenance. */
export const FULL_LOVE_PROMPT = [
"FULL-LOVE BUILD STANDARD (mandatory, thin builds rejected):",
"Sticky header (name, nav, quote CTA, working mobile menu); full-bleed real-photo hero (headline, subhead, two CTAs, trust badges from verified facts only);",
"6+ detailed service cards (photo/icon, description, included-work bullets); 4-6 real-photo gallery; how-it-works 3-4 steps; why-choose-us distinct per business;",
"service-area section; FAQ 5-6 honest answers; detailed working quote/request form (preview labeled); full footer (services, town, credit);",
"smooth scroll, reveal animations, hover states, accessible contrast, reduced-motion; distinct identity per business, never one template recolored.",
"Real relevant photos only and they must render in preview (embed/serve locally, no blocked external URLs). Never invent addresses, hours, prices, ratings, testimonials or years; unknowns stay honest placeholders/sample-labeled.",
"Done requires a rendered phone-size screenshot with images visible; tests alone do not count.",
].join(" ");
export function assessFullLoveHtml(content:string):string[]{
 const html=String(content??""); if(!/<!doctype\s+html|<html[\s>]/i.test(html)) return [];
 const l=html.toLowerCase(); const gaps:string[]=[];
 if(!/position\s*:\s*sticky/.test(l)) gaps.push("no sticky header");
 if(!/nav-toggle|aria-label=["'][^"']*menu|mobile menu/.test(l)) gaps.push("no working mobile menu");
 const imgs=(html.match(/<img[\s>]|data-litt-(?:image|bg)/gi)??[]).length;
 if(imgs<5) gaps.push(`only ${imgs} photo(s), full-love needs hero + 4-6 gallery`);
 const sections=(html.match(/<section[\s>]/gi)??[]).length;
 if(sections<8) gaps.push(`only ${sections} section(s), full-love needs 8+`);
 for(const [re,label] of [[/services/,"services"],[/gallery|our work/,"gallery"],[/how it works|our process/,"how-it-works"],[/why choose|why us/,"why-choose-us"],[/service area|areas we serve/,"service area"],[/faq|frequently asked|questions/,"FAQ"],[/<form[\s>]/,"quote/request form"],[/<footer[\s>]/,"footer"]] as const)
   if(!re.test(l)) gaps.push(`missing ${label}`);
 if(/placeholder\.svg|via\.placeholder|placehold\.co/.test(l)) gaps.push("placeholder image ships");
 if(/<img[^>]+src=["']https?:\/\//i.test(html) && !/data-litt-/.test(l)) gaps.push("external image URLs may not render in preview; embed/serve locally");
 return gaps;
}
