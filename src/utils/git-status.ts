/**
 * Parse `git status --porcelain=v1 -z` output into file paths.
 *
 * With -z, paths are NUL-terminated and never quoted. A rename or copy entry
 * ("R  new\0old\0") is followed by an extra NUL field holding the original
 * path, which is skipped; the new path is reported.
 */
export function parsePorcelainZ(stdout: string): string[] {
  const fields = stdout.split("\0");
  const files: string[] = [];

  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]!;
    if (entry.length < 4) continue;

    const status = entry.slice(0, 2);
    files.push(entry.slice(3));

    if (status.includes("R") || status.includes("C")) {
      i++; // skip the original path
    }
  }

  return files;
}

export const GIT_STATUS_ARGS = ["status", "--porcelain=v1", "-z", "-uall"];
