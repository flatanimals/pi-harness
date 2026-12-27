import { describe, it, expect } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKILLS_DIR = join(REPO_ROOT, "skills");
const PROMPTS_DIR = join(REPO_ROOT, "prompts");

function parseFrontmatter(content: string): Record<string, string> | null {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match?.[1]) return null;

  const fields: Record<string, string> = {};
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) return null;
    const key = line.slice(0, colon).trim();
    if (!key) return null;
    let value = line.slice(colon + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    fields[key] = value;
  }
  return fields;
}

describe("skill frontmatter", () => {
  const skillDirs = readdirSync(SKILLS_DIR).filter((name) =>
    statSync(join(SKILLS_DIR, name)).isDirectory()
  );

  it("discovers at least one skill directory", () => {
    expect(skillDirs.length).toBeGreaterThan(0);
  });

  for (const dirName of skillDirs) {
    describe(dirName, () => {
      const skillPath = join(SKILLS_DIR, dirName, "SKILL.md");

      it("has a non-empty SKILL.md", () => {
        expect(existsSync(skillPath)).toBe(true);
        const content = readFileSync(skillPath, "utf-8");
        expect(content.trim().length).toBeGreaterThan(0);
      });

      it("parses YAML frontmatter with matching name and a description", () => {
        const content = readFileSync(skillPath, "utf-8");
        const fields = parseFrontmatter(content);
        expect(fields).not.toBeNull();
        expect(fields?.name).toBe(dirName);
        expect(fields?.description?.trim().length).toBeGreaterThan(0);
      });
    });
  }
});

describe("prompt frontmatter", () => {
  const promptFiles = readdirSync(PROMPTS_DIR).filter((name) => name.endsWith(".md"));

  it("discovers at least one prompt file", () => {
    expect(promptFiles.length).toBeGreaterThan(0);
  });

  for (const fileName of promptFiles) {
    it(`${fileName} has valid frontmatter with a non-empty description`, () => {
      const content = readFileSync(join(PROMPTS_DIR, fileName), "utf-8");
      expect(content.trim().length).toBeGreaterThan(0);
      const fields = parseFrontmatter(content);
      expect(fields).not.toBeNull();
      expect(fields?.description?.trim().length).toBeGreaterThan(0);
    });
  }
});
