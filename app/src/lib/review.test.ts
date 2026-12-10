import { describe, expect, it } from "vitest";
import type { Change, ReviewScope } from "../api";
import {
  REVIEW_MARKS_FILE,
  detectTemplates,
  matchPattern,
  needsReview,
  reviewChanges,
  togglePattern,
  toggleTemplate,
} from "./review";

const c = (rel: string, area: Change["area"]): Change => ({ rel, orig: null, code: "M", area });
const scope = (mode: ReviewScope["mode"], patterns: string[], templates: string[] = []): ReviewScope => ({
  mode,
  patterns,
  templates,
});

describe("patterns", () => {
  it("matches folders with everything below, not name prefixes", () => {
    expect(matchPattern("src/", "src/a/b.ts")).toBe(true);
    expect(matchPattern("src/", "srcx/a.ts")).toBe(false);
    expect(matchPattern("/app/gen/", "app/gen/x.json")).toBe(true);
  });

  it("matches names without slash at any depth, also as folder names", () => {
    expect(matchPattern("*.csproj", "src/Api/Api.csproj")).toBe(true);
    expect(matchPattern("*.Tests", "tests/Api.Tests/UserTests.cs")).toBe(true);
    expect(matchPattern("*.Tests", "src/Api/Tests.cs")).toBe(false);
    expect(matchPattern("tsconfig*.json", "web/tsconfig.app.json")).toBe(true);
  });

  it("anchors patterns with a slash and supports **", () => {
    expect(matchPattern("src/*.ts", "src/a.ts")).toBe(true);
    expect(matchPattern("src/*.ts", "src/x/a.ts")).toBe(false);
    expect(matchPattern("src/**/*.ts", "src/x/y/a.ts")).toBe(true);
    expect(matchPattern("src/**/*.ts", "src/a.ts")).toBe(true);
  });
});

describe("review scope", () => {
  it("treats no patterns as everything", () => {
    expect(needsReview(scope("include", []), "a/b.ts")).toBe(true);
    expect(needsReview(scope("exclude", []), "a/b.ts")).toBe(true);
  });

  it("uses template patterns: .NET reviews project files and tests, not other code", () => {
    const s = scope("include", [], ["dotnet"]);
    expect(needsReview(s, "App.slnx")).toBe(true);
    expect(needsReview(s, "src/Api/Api.csproj")).toBe(true);
    expect(needsReview(s, "tests/Api.Tests/UserServiceTests.cs")).toBe(true);
    expect(needsReview(s, "src/Api/UserService.cs")).toBe(false);
  });

  it("combines templates and own patterns", () => {
    const s = scope("include", ["src/Domain/"], ["dotnet", "angular"]);
    expect(needsReview(s, "web/angular.json")).toBe(true);
    expect(needsReview(s, "web/src/app/user.component.spec.ts")).toBe(true);
    expect(needsReview(s, "web/src/app/user.component.ts")).toBe(false);
    expect(needsReview(s, "src/Domain/User.cs")).toBe(true);
  });

  it("excludes in exclude mode", () => {
    const s = scope("exclude", ["docs/", "*.generated.cs"]);
    expect(needsReview(s, "docs/x.md")).toBe(false);
    expect(needsReview(s, "src/Model.generated.cs")).toBe(false);
    expect(needsReview(s, "src/Model.cs")).toBe(true);
  });

  it("lists each file once, preferring the working tree view", () => {
    const list = reviewChanges(
      [c("b.ts", "staged"), c("b.ts", "unstaged"), c("docs/r.md", "untracked"), c("a.ts", "staged")],
      scope("exclude", ["docs/"]),
    );
    expect(list.map((x) => `${x.rel}:${x.area}`)).toEqual(["a.ts:staged", "b.ts:unstaged"]);
  });

  it("toggles patterns and templates", () => {
    const s = togglePattern(scope("include", ["b/"]), "a/");
    expect(s.patterns).toEqual(["a/", "b/"]);
    expect(togglePattern(s, "b/").patterns).toEqual(["a/"]);
    expect(toggleTemplate(toggleTemplate(s, "rust"), "rust").templates).toEqual([]);
  });

  it("detects templates from marker files", () => {
    expect(detectTemplates(["App.slnx", "web/angular.json", "web/package.json", "README.md"]).sort()).toEqual(
      ["angular", "dotnet", "node"].sort(),
    );
  });
});

describe("review marks file", () => {
  it("never needs a review itself", () => {
    const list = reviewChanges(
      [c(REVIEW_MARKS_FILE, "untracked"), c(".shellharbor/project.json", "unstaged")],
      undefined,
    );
    expect(list.map((x) => x.rel)).toEqual([".shellharbor/project.json"]);
  });
});
