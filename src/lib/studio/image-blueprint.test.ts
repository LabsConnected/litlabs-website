import {describe,it,expect} from "vitest"; import {validateImageBlueprint} from "./image-blueprint";
const slot={projectId:"p1",slotId:"hero-1",page:"home",section:"hero",purpose:"first impression",aspectRatio:"16:9",focalPoint:"right third",sourceQuery:"dog grooming",source:"real-photo"};
describe("project-scoped image blueprint",()=>{it("accepts complete own-project slot",()=>expect(validateImageBlueprint("p1",[slot])).toEqual([]));it("rejects inherited foreign slot",()=>expect(validateImageBlueprint("p2",[slot])).toContain("hero-1: foreign project"));});
