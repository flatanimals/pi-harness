import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { analyzeBashCommand, patchApplyBlocked, pathReferencedInCommand } from "./bash-analyzer.js";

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

    it.each([
      "ls 2>/dev/null",
      "git status 2>&1",
      "echo hi >&2",
      "ls node_modules 2>&1 | head -2",
      "cat a.txt &>/dev/null",
      "grep -c '>' file.txt",
      "find . -name x 2>/dev/null | wc -l",
    ])("does not treat %j as a write", (cmd) => {
      const result = analyzeBashCommand(cmd);
      expect(result.isMutating).toBe(false);
      expect(result.isReadOnly).toBe(true);
    });

    it("still flags a real write next to an fd redirect", () => {
      const result = analyzeBashCommand("ls > out.txt 2>&1");
      expect(result.isMutating).toBe(true);
      expect(result.referencedPaths).toEqual(["out.txt"]);
    });

    it("combines a mutating command with its redirect target", () => {
      const result = analyzeBashCommand("rm a.txt 2> err.log");
      expect(result.referencedPaths).toEqual(expect.arrayContaining(["a.txt", "err.log"]));
    });

    it("ignores > inside heredoc bodies", () => {
      const result = analyzeBashCommand("cat <<'EOF'\na > b\nEOF");
      expect(result.isReadOnly).toBe(true);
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
      ["(cd src && rm a.ts)", "src/a.ts"],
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

  describe("wrappers run the command they wrap", () => {
    it.each([
      "sudo rm -rf /tmp/x",
      "env rm -rf src",
      "env -i FOO=1 rm a.txt",
      "command rm a.txt",
      "nohup rm a.txt",
      "nice -n 10 rm a.txt",
      "timeout 5 rm a.txt",
      "timeout -s KILL 5 rm a.txt",
      "xargs rm < list",
      "find . -name '*.tmp' | xargs -0 -n 1 rm",
      "/bin/rm a.txt",
      "sh -c 'rm a.txt'",
      "bash -lc \"touch b.txt\"",
      "eval rm a.txt",
    ])("flags %j as mutating", (cmd) => {
      expect(analyzeBashCommand(cmd).isMutating).toBe(true);
    });

    it.each([
      "env",
      "env FOO=1 ls",
      "sudo ls /root",
      "command -v node",
      "xargs",
      "ls | xargs echo",
      "xargs -n 1 grep foo",
      "sh -c 'ls && git status'",
      "timeout 5 cat a.txt",
    ])("keeps %j read-only", (cmd) => {
      const result = analyzeBashCommand(cmd);
      expect(result.isMutating).toBe(false);
      expect(result.isReadOnly).toBe(true);
    });

    it("reports paths from the wrapped command", () => {
      expect(analyzeBashCommand("sudo rm -rf build").referencedPaths).toContain("build");
    });

    it("does not treat a shell running a script file as read-only", () => {
      expect(analyzeBashCommand("bash deploy.sh").isReadOnly).toBe(false);
    });

    it.each([
      "npx -c 'rm -rf src'",
      "npx --call 'touch pwned'",
      "env -S 'rm -rf src'",
      "env -iS 'rm -rf src'",
      "env -0S 'git commit -m x'",
      "env --split-string='git commit -m x'",
      "npm exec -- rm -rf src",
      "pnpm dlx rm -rf src",
      "yarn dlx touch pwned",
    ])("does not classify inline or unwrapped runner command %j as read-only", (cmd) => {
      const result = analyzeBashCommand(cmd);
      expect(result.isReadOnly).toBe(false);
      expect(result.isMutating).toBe(true);
    });

    it("treats clustered env -iC as opaque, matching standalone -C", () => {
      expect(analyzeBashCommand("env -C /tmp ls").isReadOnly).toBe(false);
      expect(analyzeBashCommand("env -iC /tmp ls").isReadOnly).toBe(false);
      expect(analyzeBashCommand("env -iC/tmp ls").isReadOnly).toBe(false);
    });
  });

  describe("git subcommands", () => {
    it.each([
      "git branch -D main",
      "git branch --delete feature",
      "git branch new-feature",
      "git branch -m old new",
      "git tag v1.0",
      "git tag -d v1.0",
      "git remote add origin url",
      "git remote remove origin",
      "git config user.name Someone",
      "git config --unset user.name",
      "git config set user.name x",
      "git stash",
      "git stash pop",
      "git fetch",
      "git push --force",
      "git reflog expire --all",
      "git -C sub add .",
      "git -c core.pager=cat commit -m x",
      "git worktree add ../wt",
    ])("flags %j as mutating", (cmd) => {
      expect(analyzeBashCommand(cmd).isMutating).toBe(true);
    });

    it.each([
      "git",
      "git --version",
      "git branch",
      "git branch -a",
      "git branch -vv",
      "git branch --list 'feat/*'",
      "git branch --contains abc123",
      "git branch --show-current",
      "git tag",
      "git tag -l 'v*'",
      "git remote",
      "git remote -v",
      "git remote get-url origin",
      "git config user.name",
      "git config --get user.name",
      "git config --list",
      "git config get user.name",
      "git stash list",
      "git stash show -p",
      "git worktree list",
      "git reflog",
      "git grep foo",
      "git blame src/a.ts",
      "git -C sub status",
      "git --no-pager log -5",
    ])("keeps %j read-only", (cmd) => {
      expect(analyzeBashCommand(cmd).isReadOnly).toBe(true);
    });

    it("reports paths for git checkout", () => {
      expect(analyzeBashCommand("git checkout -- src/a.ts").referencedPaths).toContain("src/a.ts");
    });
  });

  describe("argument-dependent tools", () => {
    it.each([
      ["find . -delete", "."],
      ["find build -name '*.o' -delete", "build"],
      ["find . -name '*.tmp' -exec rm {} \\;", undefined],
      ["find . -execdir mv {} {}.bak +", undefined],
      ["find . -fprint out.txt", undefined],
      ["curl -o out.bin http://x", "out.bin"],
      ["curl --output=out.bin http://x", "out.bin"],
      ["curl -O http://x/file.tgz", undefined],
      ["curl -fsSLo out.sh http://x", "out.sh"],
      ["curl -fsSLO http://x/a.sh", undefined],
      ["wget http://x/file", undefined],
      ["wget -O out.html http://x", "out.html"],
      ["awk '{ system(\"rm \" $1) }' list", undefined],
      ["awk '{ print $1 > \"out.txt\" }' in.txt", undefined],
      ["awk '{ print | \"sh\" }' in.txt", undefined],
      ["gawk -i inplace '{print}' f.txt", "f.txt"],
      ["awk -f prog.awk in.txt", undefined],
      ["sed -i 's/a/b/' f.txt", "f.txt"],
      ["sed -Ei 's/a/b/' f.txt", "f.txt"],
      ["sed -i.bak 's/a/b/' f.txt", "f.txt"],
      ["sed -n 'w out.txt' in.txt", undefined],
      ["sed 's/a/b/w out.txt' in.txt", undefined],
      ["sort -o sorted.txt in.txt", "sorted.txt"],
      ["uniq in.txt out.txt", "out.txt"],
      ["yq -i '.a = 1' f.yaml", "f.yaml"],
      ["npm audit fix", undefined],
    ])("flags %j as mutating", (cmd, path) => {
      const result = analyzeBashCommand(cmd);
      expect(result.isMutating).toBe(true);
      if (path) expect(result.referencedPaths).toContain(path);
    });

    it.each([
      "find . -name '*.ts'",
      "find . -type f -exec grep -l foo {} +",
      "find . -print0",
      "curl http://x",
      "curl -fsSL http://x",
      "curl -o /dev/null -w '%{http_code}' http://x",
      "curl -o - http://x",
      "wget --spider http://x",
      "wget -qO- http://x",
      "wget -O - http://x",
      "awk '{ print $1 }' f.txt",
      "awk -F: '$3 > 1000 { print $1 }' /etc/passwd",
      "sed 's/a/b/' f.txt",
      "sed -n '1,5p' f.txt",
      "sed -e 's/a/b/' -e 's/c/d/' f.txt",
      "sort -u f.txt",
      "uniq -c f.txt",
      "yq '.a' f.yaml",
      "npm audit",
    ])("keeps %j read-only", (cmd) => {
      expect(analyzeBashCommand(cmd).isReadOnly).toBe(true);
    });
  });

  describe("unknown commands", () => {
    it.each([
      "my-custom-script --arg",
      "python gen.py",
      "node -e \"require('fs').writeFileSync('a','b')\"",
      "perl -pi -e s/a/b/ f.txt",
      "ruby -e 'File.write(\"x\", 1)'",
      "./scripts/deploy.sh",
      "source ./env.sh",
    ])("treats %j as mutating (unsure means ask)", (cmd) => {
      const result = analyzeBashCommand(cmd);
      expect(result.isMutating).toBe(true);
      expect(result.isReadOnly).toBe(false);
      expect(result.reason).toContain("unrecognized command");
    });

    it("reports path-like arguments of unknown commands", () => {
      expect(analyzeBashCommand("perl -pi -e s/a/b/ f.txt").referencedPaths).toContain("f.txt");
    });

    it.each([
      "for f in *.ts; do cat $f; done",
      "if test -f a.txt; then cat a.txt; fi",
      "export FOO=bar && echo $FOO",
      "set -euo pipefail; ls",
      "case $x in a) ls ;; esac",
    ])("keeps shell control flow around read-only commands read-only: %j", (cmd) => {
      expect(analyzeBashCommand(cmd).isReadOnly).toBe(true);
    });

    it.each([
      "for f in *.ts; do rm $f; done",
      "if true; then touch a.txt; fi",
      "case $x in a) rm a.txt ;; esac",
      "case $x in a) ls ;; b) rm b.txt ;; esac",
      "while read l; do rm $l; done < list",
    ])("still sees mutating commands inside control flow: %j", (cmd) => {
      expect(analyzeBashCommand(cmd).isMutating).toBe(true);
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
    expect(pathReferencedInCommand("dd if=/dev/zero of=.env", ".env")).toBe(true);
    expect(pathReferencedInCommand('dd if=/dev/zero of=".env"', ".env")).toBe(true);
  });

  it.each([
    ["rm -rf .git", ".git/"],
    ["mv a.txt .env", ".env"],
    ["cp x node_modules/foo/index.js", "node_modules/"],
    ["sh -c 'rm .env'", ".env"],
    ["ls && rm -rf .git/hooks", ".git/"],
    ["cd .git && rm config", ".git/"],
    ["cd .git; cd hooks; rm pre-commit", ".git/"],
    ["pushd node_modules && rm -rf lodash", "node_modules/"],
    ["echo x >> .env", ".env"],
    ["rm .pi/harness.json", ".pi/harness.json"],
    ["echo '{}' > harness.json", "harness.json"],
    ["sed -i 's/a/b/' .pi/harness.json", ".pi/harness.json"],
  ])("blocks %j for %j", (cmd, prot) => {
    expect(pathReferencedInCommand(cmd, prot)).toBe(true);
  });

  it.each([
    ["git add .gitignore", ".git/"],
    ["git commit -m \"fix .github ci\"", ".git/"],
    ["git commit -m \"remove .env handling\"", ".env"],
    ["touch .gitignore", ".git/"],
    ["rm .env.local.bak.txt", ".env"],
    ["npm install --save-dev env-cmd", ".env"],
    ["ls node_modules 2>&1", "node_modules/"],
    ["cd src && rm config", ".git/"],
    ["cd .git && cd .. && rm config", ".git/"],
  ])("does not block %j for %j", (cmd, prot) => {
    expect(pathReferencedInCommand(cmd, prot)).toBe(false);
  });

  it("extracts patch --output and --directory into protected-path matching", () => {
    expect(pathReferencedInCommand("patch --output=.env < safe.patch", ".env")).toBe(true);
    expect(pathReferencedInCommand("patch -o .pi/harness.json < safe.patch", ".pi/harness.json")).toBe(true);
    expect(pathReferencedInCommand("git apply --directory=.git change.patch", ".git/")).toBe(true);
  });
});

describe("patchApplyBlocked", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "patch-apply-"));
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "safe.patch"),
      ["--- a/src/a.ts", "+++ b/src/a.ts", "@@ -1 +1 @@", "-a", "+b", ""].join("\n")
    );
    writeFileSync(
      join(root, "evil.patch"),
      ["--- a/.env", "+++ b/.env", "@@ -0,0 +1 @@", "+SECRET=1", ""].join("\n")
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("unwraps nested wrappers before inspecting git apply", () => {
    expect(patchApplyBlocked("env command git apply evil.patch", [".env"], root)).toBe(true);
  });

  it("fails closed when patch strip level is not 1", () => {
    expect(patchApplyBlocked("patch -p0 < safe.patch", [".env"], root)).toBe(true);
    expect(patchApplyBlocked("patch -p2 < safe.patch", [".env"], root)).toBe(true);
    expect(patchApplyBlocked("git apply -p2 safe.patch", [".env"], root)).toBe(true);
  });

  it("fails closed for patch --strip=N and --strip N the same as -pN", () => {
    expect(patchApplyBlocked("patch --strip=2 < safe.patch", [".env"], root)).toBe(
      patchApplyBlocked("patch -p2 < safe.patch", [".env"], root)
    );
    expect(patchApplyBlocked("patch --strip 2 < safe.patch", [".env"], root)).toBe(
      patchApplyBlocked("patch -p2 < safe.patch", [".env"], root)
    );
    expect(patchApplyBlocked("patch --strip=2 < safe.patch", [".env"], root)).toBe(true);
    expect(patchApplyBlocked("patch --strip 2 < safe.patch", [".env"], root)).toBe(true);
  });

  it("fails closed when directory or output overrides cannot be proven safe", () => {
    expect(patchApplyBlocked("patch -d $DIR < safe.patch", [".env"], root)).toBe(true);
    expect(patchApplyBlocked("git apply --directory=.git safe.patch", [".git/"], root)).toBe(true);
    expect(patchApplyBlocked("patch --output=.env < safe.patch", [".env"], root)).toBe(true);
  });

  it("allows a proven-safe patch with default strip", () => {
    expect(patchApplyBlocked("git apply safe.patch", [".env"], root)).toBe(false);
  });
});
