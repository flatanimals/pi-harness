import { describe, it, expect } from "vitest";
import {
  splitCommands,
  tokenize,
  extractSubstitutions,
  stripHeredocBodies,
  stripShellKeywords,
  stripEnvAssignments,
  parseRedirects,
  unwrapCommand,
  commandName,
  SUBST_PLACEHOLDER,
} from "./shell.js";

describe("splitCommands", () => {
  it("returns a single simple command unchanged", () => {
    expect(splitCommands("ls -la")).toEqual(["ls -la"]);
  });

  it("splits on ; && || | & and newlines", () => {
    expect(splitCommands("a; b && c || d | e & f\ng")).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
  });

  it("splits on |& (pipe stderr)", () => {
    expect(splitCommands("make |& tee log")).toEqual(["make", "tee log"]);
  });

  it("does not split inside quotes", () => {
    expect(splitCommands(`echo "a; b && c" 'd | e'`)).toEqual([`echo "a; b && c" 'd | e'`]);
  });

  it("does not split on escaped separators", () => {
    expect(splitCommands("find . -exec rm {} \\;")).toEqual(["find . -exec rm {} \\;"]);
  });

  it("keeps fd redirections intact", () => {
    expect(splitCommands("npm test 2>&1")).toEqual(["npm test 2>&1"]);
    expect(splitCommands("echo hi >&2")).toEqual(["echo hi >&2"]);
    expect(splitCommands("cmd &> out.log")).toEqual(["cmd &> out.log"]);
    expect(splitCommands("cmd >| out.log")).toEqual(["cmd >| out.log"]);
  });

  it("joins backslash-newline continuations", () => {
    expect(splitCommands("rm \\\n  file.txt")).toEqual(["rm    file.txt"]);
  });

  it("drops empty segments", () => {
    expect(splitCommands(" ; ;; a ;")).toEqual(["a"]);
  });
});

describe("tokenize", () => {
  it("splits on whitespace and removes quotes", () => {
    expect(tokenize(`git commit -m "fix: a b" 'c d'`)).toEqual(["git", "commit", "-m", "fix: a b", "c d"]);
  });

  it("handles escapes outside single quotes", () => {
    expect(tokenize("rm my\\ file.txt")).toEqual(["rm", "my file.txt"]);
  });

  it("keeps empty quoted strings as tokens", () => {
    expect(tokenize(`echo ""`)).toEqual(["echo", ""]);
  });
});

describe("extractSubstitutions", () => {
  it("extracts $(...) and backticks", () => {
    const { outer, inner } = extractSubstitutions("echo $(rm -rf x) `touch y`");
    expect(inner).toEqual(["rm -rf x", "touch y"]);
    expect(outer).toBe(`echo ${SUBST_PLACEHOLDER} ${SUBST_PLACEHOLDER}`);
  });

  it("extracts substitutions inside double quotes", () => {
    expect(extractSubstitutions(`echo "$(rm x)"`).inner).toEqual(["rm x"]);
  });

  it("ignores substitutions inside single quotes", () => {
    expect(extractSubstitutions(`echo '$(rm x)'`).inner).toEqual([]);
  });

  it("handles nested parentheses", () => {
    expect(extractSubstitutions("echo $(cat $(ls))").inner).toEqual(["cat $(ls)"]);
  });

  it("extracts process substitution", () => {
    expect(extractSubstitutions("diff <(ls a) <(ls b)").inner).toEqual(["ls a", "ls b"]);
  });

  it("leaves arithmetic expansion alone", () => {
    const { outer, inner } = extractSubstitutions("echo $((1 + 2))");
    expect(inner).toEqual([]);
    expect(outer).toBe("echo $((1 + 2))");
  });
});

describe("stripHeredocBodies", () => {
  it("removes the body and terminator", () => {
    const cmd = "cat > f.txt <<EOF\nline > 1\nrm -rf /\nEOF\nls";
    expect(stripHeredocBodies(cmd)).toBe("cat > f.txt <<EOF\nls");
  });

  it("supports quoted delimiters and <<- tab stripping", () => {
    expect(stripHeredocBodies("cat <<'END'\nbody\nEND")).toBe("cat <<'END'");
    expect(stripHeredocBodies("cat <<-END\n\tbody\n\tEND\nls")).toBe("cat <<-END\nls");
  });

  it("does not treat here-strings as heredocs", () => {
    expect(stripHeredocBodies("grep x <<< 'abc'\nls")).toBe("grep x <<< 'abc'\nls");
  });

  it("ignores << inside quotes", () => {
    expect(stripHeredocBodies(`echo "<<EOF"\nls`)).toBe(`echo "<<EOF"\nls`);
  });
});

describe("stripShellKeywords / stripEnvAssignments", () => {
  it("strips grouping and control keywords", () => {
    expect(stripShellKeywords(["(", "cd", "x"])).toEqual(["cd", "x"]);
    expect(stripShellKeywords(["(cd", "x"])).toEqual(["cd", "x"]);
    expect(stripShellKeywords(["rm", "y)"])).toEqual(["rm", "y"]);
    expect(stripShellKeywords(["do", "rm", "$f"])).toEqual(["rm", "$f"]);
    expect(stripShellKeywords(["{", "ls", "}"])).toEqual(["ls"]);
  });

  it("strips leading env assignments only", () => {
    expect(stripEnvAssignments(["A=1", "B=2", "rm", "C=3"])).toEqual(["rm", "C=3"]);
  });
});

describe("parseRedirects", () => {
  it.each([
    ["echo hi > out.txt", ["out.txt"], "echo hi"],
    ["echo hi >> out.txt", ["out.txt"], "echo hi"],
    ["echo hi>out.txt", ["out.txt"], "echo hi"],
    ["cmd 2> err.log", ["err.log"], "cmd"],
    ["cmd &> all.log", ["all.log"], "cmd"],
    ["cmd &>> all.log", ["all.log"], "cmd"],
    ["cmd >| out.txt", ["out.txt"], "cmd"],
    ["cmd >&out.txt", ["out.txt"], "cmd"],
    ["cmd <> rw.txt", ["rw.txt"], "cmd"],
    ['echo hi > "my file.txt"', ["my file.txt"], "echo hi"],
    ["cmd > a.txt 2> b.txt", ["a.txt", "b.txt"], "cmd"],
  ])("reports writes for %j", (segment, writes, command) => {
    const result = parseRedirects(segment);
    expect(result.writes).toEqual(writes);
    expect(result.command).toBe(command);
  });

  it.each([
    "ls 2>/dev/null",
    "npm test 2>&1",
    "echo hi >&2",
    "echo hi 1>&2",
    "cmd >&-",
    "cmd &>/dev/null",
    "cmd > /dev/stderr",
    "cmd > /dev/fd/3",
    "sort < in.txt",
    "cat <<EOF",
    "grep x <<< 'abc'",
    "echo 'a > b'",
    'echo "a >> b"',
    "echo a \\> b",
  ])("reports no writes for %j", (segment) => {
    expect(parseRedirects(segment).writes).toEqual([]);
  });

  it("strips input redirects from the command text", () => {
    expect(parseRedirects("xargs rm < list.txt").command).toBe("xargs rm");
  });
});

describe("unwrapCommand / commandName", () => {
  it.each([
    ["sudo", ["-u", "root", "git", "push"], ["git", "push"]],
    ["env", ["-i", "A=1", "git", "commit"], ["git", "commit"]],
    ["env", ["-i0", "A=1", "git", "commit"], ["git", "commit"]],
    ["nice", ["-n", "5", "git", "push"], ["git", "push"]],
    ["timeout", ["-s", "KILL", "10", "git", "push"], ["git", "push"]],
    ["xargs", ["-n", "1", "git", "add"], ["git", "add"]],
    ["command", ["git", "status"], ["git", "status"]],
  ])("%s %j runs %j", (name, args, inner) => {
    expect(unwrapCommand(name, args)).toEqual({ kind: "tokens", tokens: inner });
  });

  it("returns the script for sh -c and eval", () => {
    expect(unwrapCommand("bash", ["-lc", "git push"])).toEqual({ kind: "script", script: "git push" });
    expect(unwrapCommand("eval", ["git", "push"])).toEqual({ kind: "script", script: "git push" });
  });

  it("is opaque for a shell running a script file", () => {
    expect(unwrapCommand("sh", ["deploy.sh"])).toEqual({ kind: "opaque" });
  });

  it("returns null for non-wrappers", () => {
    expect(unwrapCommand("git", ["push"])).toBeNull();
  });

  it.each([
    ["npx", ["npm", "publish"], ["npm", "publish"]],
    ["npx", ["-y", "npm", "publish"], ["npm", "publish"]],
    ["npx", ["--yes", "gh", "pr", "merge", "1"], ["gh", "pr", "merge", "1"]],
    ["pnpx", ["npm", "publish"], ["npm", "publish"]],
    ["bunx", ["npm", "publish"], ["npm", "publish"]],
    ["npx", ["-p", "pkg", "npm", "publish"], ["npm", "publish"]],
  ])("%s %j runs %j", (name, args, inner) => {
    expect(unwrapCommand(name, args)).toEqual({ kind: "tokens", tokens: inner });
  });

  it("strips directories from command names", () => {
    expect(commandName("/usr/bin/git")).toBe("git");
  });

  it("returns the inline script for package-runner --call / -c", () => {
    expect(unwrapCommand("npx", ["-c", "rm -rf /"])).toEqual({ kind: "script", script: "rm -rf /" });
    expect(unwrapCommand("npx", ["--call", "git apply evil.patch"])).toEqual({
      kind: "script",
      script: "git apply evil.patch",
    });
    expect(unwrapCommand("bunx", ["--call=touch pwned"])).toEqual({ kind: "script", script: "touch pwned" });
  });

  it("does not drop env -S / --split-string scripts", () => {
    expect(unwrapCommand("env", ["-S", "git commit -m x"])).toEqual({
      kind: "script",
      script: "git commit -m x",
    });
    expect(unwrapCommand("env", ["--split-string=rm -rf src"])).toEqual({
      kind: "script",
      script: "rm -rf src",
    });
  });

  it("treats env -C / --chdir as opaque", () => {
    expect(unwrapCommand("env", ["-C", "/tmp", "git", "commit"])).toEqual({ kind: "opaque" });
    expect(unwrapCommand("env", ["--chdir=/other", "git", "add", "."])).toEqual({ kind: "opaque" });
  });

  it("handles clustered env -iS / -0S the same as standalone -S", () => {
    const standalone = unwrapCommand("env", ["-S", "git commit -m x"]);
    expect(unwrapCommand("env", ["-iS", "git commit -m x"])).toEqual(standalone);
    expect(unwrapCommand("env", ["-0S", "rm -rf src"])).toEqual(
      unwrapCommand("env", ["-S", "rm -rf src"])
    );
    expect(unwrapCommand("env", ["-iSgit commit -m x"])).toEqual(
      unwrapCommand("env", ["-Sgit commit -m x"])
    );
    expect(unwrapCommand("env", ["-iS"])).toEqual(unwrapCommand("env", ["-S"]));
  });

  it("handles clustered env -iC the same as standalone -C", () => {
    const standalone = unwrapCommand("env", ["-C", "/tmp", "git", "commit"]);
    expect(unwrapCommand("env", ["-iC", "/tmp", "git", "commit"])).toEqual(standalone);
    expect(unwrapCommand("env", ["-iC/tmp", "git", "commit"])).toEqual(
      unwrapCommand("env", ["-C/tmp", "git", "commit"])
    );
    expect(unwrapCommand("env", ["-0C", "/other", "git", "add", "."])).toEqual({ kind: "opaque" });
  });

  it.each([
    ["npm", ["exec", "--", "npm", "publish"], ["npm", "publish"]],
    ["pnpm", ["dlx", "npm", "publish"], ["npm", "publish"]],
    ["yarn", ["dlx", "npm", "publish"], ["npm", "publish"]],
    ["npm", ["exec", "-y", "gh", "pr", "merge", "1"], ["gh", "pr", "merge", "1"]],
  ])("%s %j runs %j", (name, args, inner) => {
    expect(unwrapCommand(name, args)).toEqual({ kind: "tokens", tokens: inner });
  });
});
