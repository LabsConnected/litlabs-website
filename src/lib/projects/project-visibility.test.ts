import {describe,it,expect} from "vitest";
import {hideDuplicateGenericProjects,pickCleanDefaultProject} from "./project-visibility";
describe("clean-start project visibility",()=>{
 it("keeps complete owner history accessible",()=>{const rows=[{name:"LiTT Chat"},{name:"Global LiTT"},{name:"Dog Grooming"},{name:"LiTT Chat"}];expect(hideDuplicateGenericProjects(rows)).toEqual(rows);});
 it("never auto-opens generic or real history",()=>{expect(pickCleanDefaultProject([{name:"LiTT Chat"},{name:"Roofing"}])).toBeNull();});
});
