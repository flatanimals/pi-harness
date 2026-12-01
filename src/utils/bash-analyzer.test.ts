import { describe, it, expect } from "vitest";
import { analyzeBashCommand, pathReferencedInCommand } from "./bash-analyzer.js";

describe("analyzeBashCommand", () => {
  describe("read-only commands", () => {
    it("identifies ls as read-only", () => {
      const result = analyzeBashCommand("ls -la");
      expect(result.isReadOnly).toBe(true);
      expect(result.isMutating).toBe(false);
    });

    it("identifies cat as read-only", () => {
      const result = analyzeBashCommand("cat file.txt");
      expect(result.isReadOnly).toBe(true);
    });

    it("identifies grep as read-only", () => {
      const result = analyzeBashCommand("grep -r 'pattern' src/");
      expect(result.isReadOnly).toBe(true);
    });

    it("identifies git status as read-only", () => {
      const result = analyzeBashCommand("git status");
      expect(result.isReadOnly).toBe(true);
    });

    it("identifies git diff as read-only", () => {
      const result = analyzeBashCommand("git diff HEAD~1");
      expect(result.isReadOnly).toBe(true);
    });

    it("identifies git log as read-only", () => {
      const result = analyzeBashCommand("git log --oneline -10");
      expect(result.isReadOnly).toBe(true);
    });

    it("identifies npm list as read-only", () => {
      const result = analyzeBashCommand("npm list");
      expect(result.isReadOnly).toBe(true);
    });
  });

  describe("mutating commands", () => {
    it("identifies rm as mutating", () => {
      const result = analyzeBashCommand("rm -rf node_modules");
      expect(result.isMutating).toBe(true);
      expect(result.isReadOnly).toBe(false);
      expect(result.referencedPaths).toContain("node_modules");
    });

    it("identifies mv as mutating", () => {
      const result = analyzeBashCommand("mv old.txt new.txt");
      expect(result.isMutating).toBe(true);
    });

    it("identifies cp as mutating", () => {
      const result = analyzeBashCommand("cp src/file.ts dst/file.ts");
      expect(result.isMutating).toBe(true);
    });

    it("identifies touch as mutating", () => {
      const result = analyzeBashCommand("touch newfile.txt");
      expect(result.isMutating).toBe(true);
    });

    it("identifies git add as mutating", () => {
      const result = analyzeBashCommand("git add .");
      expect(result.isMutating).toBe(true);
    });

    it("identifies git commit as mutating", () => {
      const result = analyzeBashCommand("git commit -m 'message'");
      expect(result.isMutating).toBe(true);
    });

    it("identifies git checkout as mutating", () => {
      const result = analyzeBashCommand("git checkout -- file.txt");
      expect(result.isMutating).toBe(true);
    });

    it("identifies npm install as mutating", () => {
      const result = analyzeBashCommand("npm install lodash");
      expect(result.isMutating).toBe(true);
    });
  });

  describe("redirects", () => {
    it("identifies output redirect as mutating", () => {
      const result = analyzeBashCommand("echo 'test' > file.txt");
      expect(result.isMutating).toBe(true);
      expect(result.referencedPaths).toContain("file.txt");
    });

    it("identifies append redirect as mutating", () => {
      const result = analyzeBashCommand("echo 'test' >> file.txt");
      expect(result.isMutating).toBe(true);
    });

    it("identifies stderr redirect as mutating", () => {
      const result = analyzeBashCommand("command 2> error.log");
      expect(result.isMutating).toBe(true);
      expect(result.referencedPaths).toContain("error.log");
    });
  });

  describe("sed in-place", () => {
    it("identifies sed -i as mutating", () => {
      const result = analyzeBashCommand("sed -i 's/old/new/g' file.txt");
      expect(result.isMutating).toBe(true);
      expect(result.reason).toContain("sed");
    });

    it("identifies sed --in-place as mutating", () => {
      const result = analyzeBashCommand("sed --in-place 's/old/new/g' file.txt");
      expect(result.isMutating).toBe(true);
    });

    it("does not flag sed without -i as mutating", () => {
      const result = analyzeBashCommand("sed 's/old/new/g' file.txt");
      expect(result.isMutating).toBe(false);
    });
  });

  describe("path extraction", () => {
    it("extracts paths with slashes", () => {
      const result = analyzeBashCommand("rm src/file.ts");
      expect(result.referencedPaths).toContain("src/file.ts");
    });

    it("extracts paths with extensions", () => {
      const result = analyzeBashCommand("touch newfile.json");
      expect(result.referencedPaths).toContain("newfile.json");
    });

    it("does not extract flags as paths", () => {
      const result = analyzeBashCommand("rm -rf --force dir/");
      expect(result.referencedPaths).not.toContain("-rf");
      expect(result.referencedPaths).not.toContain("--force");
    });
  });

  describe("chained and compound commands", () => {
    it.each([
      ["ls && rm -rf src", "src"],
      ["cat x; git push --force", undefined],
      ["git status || rm file.txt", "file.txt"],
      ["ls | xargs echo; touch new.txt", "new.txt"],
      ["ls\nrm old.txt", "old.txt"],
      ["ls & rm bg.txt", "bg.txt"],
      ["(cd src && rm a.ts)", "a.ts"],
      ["{ ls; rm b.ts; }", "b.ts"],
      ["for f in *.ts; do rm $f; done", undefined],
      ["echo $(rm -rf build)", "build"],
      ["echo `touch y.txt`", "y.txt"],
      ["FOO=1 rm z.txt", "z.txt"],
    ])("flags %j as mutating", (cmd, path) => {
      const result = analyzeBashCommand(cmd);
      expect(result.isMutating).toBe(true);
      expect(result.isReadOnly).toBe(false);
      if (path) expect(result.referencedPaths).toContain(path);
    });

    it("treats a chain of read-only commands as read-only", () => {
      const result = analyzeBashCommand("git status && git diff | grep foo; ls -la");
      expect(result.isReadOnly).toBe(true);
      expect(result.isMutating).toBe(false);
    });

    it("only reports paths from the mutating parts", () => {
      const result = analyzeBashCommand("cat secret.txt && rm other.txt");
      expect(result.referencedPaths).toEqual(["other.txt"]);
    });

    it("ignores separators inside quotes", () => {
      const result = analyzeBashCommand(`grep "a; rm -rf b" file.txt`);
      expect(result.isReadOnly).toBe(true);
    });

    it("ignores heredoc bodies", () => {
      const result = analyzeBashCommand("cat <<EOF\nrm -rf /\nEOF");
      expect(result.isReadOnly).toBe(true);
    });

    it("treats an empty command as read-only", () => {
      expect(analyzeBashCommand("   ").isReadOnly).toBe(true);
    });
  });

  describe("unknown commands", () => {
    it("marks unknown commands as not mutating (conservative)", () => {
      const result = analyzeBashCommand("my-custom-script --arg");
      expect(result.isMutating).toBe(false);
      expect(result.isReadOnly).toBe(false);
    });
  });
});

describe("pathReferencedInCommand", () => {
  it("detects protected path in rm command", () => {
    expect(pathReferencedInCommand("rm -rf .env", ".env")).toBe(true);
  });

  it("detects protected directory in rm command", () => {
    expect(pathReferencedInCommand("rm -rf .git/config", ".git/")).toBe(true);
  });

  it("detects protected path in redirect", () => {
    expect(pathReferencedInCommand("echo 'test' > .env", ".env")).toBe(true);
  });

  it("does not flag read-only commands", () => {
    expect(pathReferencedInCommand("cat .env", ".env")).toBe(false);
  });

  it("does not flag unrelated paths", () => {
    expect(pathReferencedInCommand("rm src/file.ts", ".env")).toBe(false);
  });

  it("matches node_modules in nested path", () => {
    expect(pathReferencedInCommand("rm -rf node_modules/lodash", "node_modules/")).toBe(true);
  });

  it("matches git checkout targeting file", () => {
    expect(pathReferencedInCommand("git checkout -- .env", ".env")).toBe(true);
  });
});
