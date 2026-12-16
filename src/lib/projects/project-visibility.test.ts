import {describe,it,expect} from "vitest";
import {hideDuplicateGenericProjects,pickCleanDefaultProject} from "./project-visibility";
describe("project visibility",()=>{
 it("hides Global and duplicate generic shells, keeps real",()=>{
  const rows=[{name:"LiTT Chat"},{name:"Global LiTT"},{name:"Dog Grooming"},{name:"LiTT Chat"},{name:"Global LiTT"}];
  expect(hideDuplicateGenericProjects(rows).map(r=>r.name)).toEqual(["LiTT Chat","Dog Grooming"]);
 });
 it("clean default skips generic shells",()=>{
  expect(pickCleanDefaultProject([{name:"LiTT Chat"},{name:"Roofing"}])?.name).toBe("Roofing");
  expect(pickCleanDefaultProject([{name:"Global LiTT"}])).toBeNull();
 });
});
