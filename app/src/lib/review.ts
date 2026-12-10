// Which changed files fall into a project's review scope.
//
// Pattern rules (a small, predictable subset of .gitignore):
// * `dir/`            folder (relative to the project root) with everything below it
// * `name` / `*.ext`  no slash: matches the file name or any parent folder name, at any depth
// * `a/*/b.json`      with a slash: matched against the whole path; `*` stays within one
//                     folder, `**` spans folders; a leading `/` is optional
// * `?`               one character, not a slash

import type { Change, ReviewScope } from "../api";
import { t } from "../i18n";

export interface ReviewTemplate {
  id: string;
  label: string;
  /** What must be reviewed; all other code of the project is not. */
  patterns: string[];
  /** Files whose presence suggests the template. */
  detect: string[];
}

export const TEMPLATES: ReviewTemplate[] = [
  {
    id: "dotnet",
    label: ".NET",
    patterns: [
      "*.sln",
      "*.slnx",
      "*.csproj",
      "*.fsproj",
      "*.vbproj",
      "*.props",
      "*.targets",
      "global.json",
      "nuget.config",
      "NuGet.Config",
      "*.runsettings",
      "*.Tests",
      "*.Test",
      "*Tests",
      "*.IntegrationTests",
      "tests",
      "test",
    ],
    detect: ["*.sln", "*.slnx", "*.csproj"],
  },
  {
    id: "angular",
    label: "Angular",
    patterns: [
      "angular.json",
      "package.json",
      "tsconfig*.json",
      "*.spec.ts",
      "karma.conf.js",
      "jest.config.*",
      "playwright.config.*",
      "cypress.config.*",
      "e2e",
      "cypress",
      "eslint.config.*",
      ".eslintrc*",
      "proxy.conf.*",
    ],
    detect: ["angular.json"],
  },
  {
    id: "node",
    label: "Node / TypeScript",
    patterns: [
      "package.json",
      "tsconfig*.json",
      "*.test.*",
      "*.spec.*",
      "__tests__",
      "vite.config.*",
      "vitest.config.*",
      "jest.config.*",
      "eslint.config.*",
      ".eslintrc*",
      ".npmrc",
      ".nvmrc",
    ],
    detect: ["package.json"],
  },
  {
    id: "rust",
    label: "Rust",
    patterns: [
      "Cargo.toml",
      "rust-toolchain",
      "rust-toolchain.toml",
      "build.rs",
      "tests",
      "benches",
      "deny.toml",
      "clippy.toml",
      "rustfmt.toml",
    ],
    detect: ["Cargo.toml"],
  },
  {
    id: "python",
    label: "Python",
    patterns: [
      "pyproject.toml",
      "setup.py",
      "setup.cfg",
      "requirements*.txt",
      "tox.ini",
      "noxfile.py",
      "conftest.py",
      "test_*.py",
      "*_test.py",
      "tests",
    ],
    detect: ["pyproject.toml", "setup.py", "requirements.txt"],
  },
  {
    id: "infra",
    get label() {
      return t("review.template.infra");
    },
    patterns: [
      ".github/",
      ".gitlab-ci.yml",
      "azure-pipelines.yml",
      "Dockerfile*",
      "docker-compose*.yml",
      "compose*.yml",
      "*.tf",
      "*.bicep",
      "helm/",
      "k8s/",
    ],
    detect: [".github/", "Dockerfile", "docker-compose.yml"],
  },
];

const cache = new Map<string, RegExp>();

function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        // `**/` matches zero or more folders, a trailing `**` everything.
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function regex(glob: string): RegExp {
  let r = cache.get(glob);
  if (!r) {
    r = globToRegExp(glob);
    cache.set(glob, r);
  }
  return r;
}

export function matchPattern(pattern: string, rel: string): boolean {
  const p = pattern.trim();
  if (!p) return false;
  if (p.endsWith("/")) {
    const dir = p.replace(/^\/+/, "").replace(/\/+$/, "");
    if (/[*?]/.test(dir))
      return rel
        .split("/")
        .some((_, i, parts) => regex(dir).test(parts.slice(0, i + 1).join("/")) && i < parts.length - 1);
    return rel.startsWith(dir + "/");
  }
  if (p.includes("/")) return regex(p.replace(/^\/+/, "")).test(rel);
  // No slash: file name or any parent folder name.
  return rel.split("/").some((part) => regex(p).test(part));
}

/** Template patterns plus the project's own ones. */
export function effectivePatterns(scope: ReviewScope | undefined): string[] {
  if (!scope) return [];
  const fromTemplates = TEMPLATES.filter((t) => scope.templates.includes(t.id)).flatMap((t) => t.patterns);
  return [...new Set([...fromTemplates, ...scope.patterns])];
}

/** No patterns at all means "everything" in both modes. */
export function needsReview(scope: ReviewScope | undefined, rel: string): boolean {
  const patterns = effectivePatterns(scope);
  if (!scope || patterns.length === 0) return true;
  const hit = patterns.some((p) => matchPattern(p, rel));
  return scope.mode === "include" ? hit : !hit;
}

/** One entry per file; prefers the view that shows the most (working tree over index). */
/** Review marks of a worktree (see `repo_settings.rs`); marking files changes it, so it never needs a review itself. */
export const REVIEW_MARKS_FILE = ".shellharbor/reviews.json";

export function reviewChanges(changes: Change[], scope: ReviewScope | undefined): Change[] {
  const rank: Record<Change["area"], number> = { conflict: 0, base: 1, unstaged: 2, untracked: 3, staged: 4 };
  const byRel = new Map<string, Change>();
  for (const c of changes) {
    if (c.rel === REVIEW_MARKS_FILE || !needsReview(scope, c.rel)) continue;
    const prev = byRel.get(c.rel);
    if (!prev || rank[c.area] < rank[prev.area]) byRel.set(c.rel, c);
  }
  return [...byRel.values()].sort((a, b) => a.rel.localeCompare(b.rel));
}

export function togglePattern(scope: ReviewScope, pattern: string): ReviewScope {
  const has = scope.patterns.includes(pattern);
  return {
    ...scope,
    patterns: has ? scope.patterns.filter((f) => f !== pattern) : [...scope.patterns, pattern].sort(),
  };
}

export function toggleTemplate(scope: ReviewScope, id: string): ReviewScope {
  const has = scope.templates.includes(id);
  return { ...scope, templates: has ? scope.templates.filter((t) => t !== id) : [...scope.templates, id] };
}

/** Templates whose marker files exist in the project (paths relative to the root). */
export function detectTemplates(files: string[]): string[] {
  return TEMPLATES.filter((t) => t.detect.some((d) => files.some((f) => matchPattern(d, f)))).map((t) => t.id);
}
