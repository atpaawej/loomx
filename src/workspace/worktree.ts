import { statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

export interface GitCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface WorktreeInfo {
  worktreePath: string;
  branchName: string;
  repoRoot: string;
  baseBranch: string;
}

export interface MergeBackResult {
  ok: boolean;
  conflicted: boolean;
  message: string;
}

export interface RemoveWorktreeOptions {
  deleteBranch?: boolean;
  branchName?: string;
}

export interface WorktreeManagerOptions {
  defaultBaseDir?: string;
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function sanitizeSegment(value: string, fallback: string): string {
  const sanitized = value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return sanitized || fallback;
}

function formatGitFailure(args: string[], result: GitCommandResult): string {
  const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
  return `git ${args.join(" ")} failed: ${detail}`;
}

/**
 * Manages opt-in git worktrees, diff inspection, `--no-ff` merge-back with
 * conflict abort safety, and worktree cleanup.
 */
export class WorktreeManager {
  private readonly defaultBaseDir: string;

  constructor(options: WorktreeManagerOptions = {}) {
    this.defaultBaseDir =
      options.defaultBaseDir ?? join(homedir(), ".local", "share", "loomx", "worktrees");
  }

  /**
   * Returns `true` when `cwd` is an existing directory inside a git work tree.
   */
  async isGitRepo(cwd: string): Promise<boolean> {
    if (!isExistingDirectory(cwd)) {
      return false;
    }
    try {
      const result = await this.runGit(["rev-parse", "--is-inside-work-tree"], cwd);
      return result.exitCode === 0 && result.stdout.trim() === "true";
    } catch {
      return false;
    }
  }

  /**
   * Resolves the git repository top-level directory for `cwd`, or `null` if not a git repo.
   */
  async getRepoRoot(cwd: string): Promise<string | null> {
    if (!isExistingDirectory(cwd)) {
      return null;
    }
    const result = await this.runGit(["rev-parse", "--show-toplevel"], cwd);
    if (result.exitCode !== 0) {
      return null;
    }
    const topLevel = result.stdout.trim();
    return topLevel || null;
  }

  /**
   * Returns the current branch name (or commit SHA if detached) for a git directory.
   */
  async getCurrentBranch(cwd: string): Promise<string> {
    const branch = (await this.runGitOrThrow(["rev-parse", "--abbrev-ref", "HEAD"], cwd)).trim();
    if (branch !== "HEAD") {
      return branch;
    }
    return (await this.runGitOrThrow(["rev-parse", "HEAD"], cwd)).trim();
  }

  /**
   * Creates an isolated git worktree on branch `loomx/<sessionId>`.
   */
  async createWorktree(
    repoRoot: string,
    sessionId: string,
    worktreeBaseDir?: string,
  ): Promise<WorktreeInfo> {
    const trimmedSessionId = sessionId.trim();
    if (!trimmedSessionId) {
      throw new Error("sessionId must be a non-empty string.");
    }

    if (!(await this.isGitRepo(repoRoot))) {
      throw new Error(`'${repoRoot}' is not a git repository.`);
    }

    const canonicalRoot = (await this.getRepoRoot(repoRoot)) ?? resolve(repoRoot);
    const baseBranch = await this.getCurrentBranch(canonicalRoot);
    const branchName = `loomx/${trimmedSessionId}`;
    const baseDir = worktreeBaseDir ?? this.defaultBaseDir;
    const dirName = `${sanitizeSegment(basename(canonicalRoot), "repo")}-${sanitizeSegment(trimmedSessionId, "session")}`;
    const worktreePath = join(baseDir, dirName);

    await mkdir(baseDir, { recursive: true });
    await this.runGitOrThrow(["worktree", "add", "-b", branchName, worktreePath], canonicalRoot);

    return {
      worktreePath,
      branchName,
      repoRoot: canonicalRoot,
      baseBranch,
    };
  }

  /**
   * Returns the unified diff of tracked and untracked uncommitted changes in `worktreePath`.
   */
  async getDiff(worktreePath: string): Promise<string> {
    if (!(await this.isGitRepo(worktreePath))) {
      throw new Error(`'${worktreePath}' is not a git worktree.`);
    }

    const hasHead = (await this.runGit(["rev-parse", "--verify", "HEAD"], worktreePath)).exitCode === 0;
    const trackedArgs = hasHead ? ["diff", "HEAD"] : ["diff"];
    const trackedDiff = await this.runGitOrThrow(trackedArgs, worktreePath);

    const untrackedRaw = await this.runGitOrThrow(
      ["ls-files", "--others", "--exclude-standard", "-z"],
      worktreePath,
    );
    const untrackedFiles = untrackedRaw.split("\0").filter((file) => file.length > 0);

    const chunks: string[] = [];
    if (trackedDiff.trim().length > 0) {
      chunks.push(trackedDiff.trimEnd());
    }

    for (const file of untrackedFiles) {
      const args = ["diff", "--no-index", "--", "/dev/null", file];
      const result = await this.runGit(args, worktreePath);
      // `git diff --no-index` exits with 1 whenever the file differs from /dev/null.
      if (result.exitCode > 1) {
        throw new Error(formatGitFailure(args, result));
      }
      if (result.stdout.trim().length > 0) {
        chunks.push(result.stdout.trimEnd());
      }
    }

    return chunks.length > 0 ? `${chunks.join("\n")}\n` : "";
  }

  /**
   * Optionally commits dirty changes in `worktreePath`, then merges `branchName`
   * into `targetBranch` with `--no-ff`. Aborts cleanly on conflict and preserves `worktreePath`.
   */
  async mergeBack(
    repoRoot: string,
    worktreePath: string,
    branchName: string,
    targetBranch: string,
    autoCommitMessage?: string,
  ): Promise<MergeBackResult> {
    if (!(await this.isGitRepo(repoRoot))) {
      return {
        ok: false,
        conflicted: false,
        message: `'${repoRoot}' is not a git repository.`,
      };
    }

    if (isExistingDirectory(worktreePath)) {
      const statusRes = await this.runGit(["status", "--porcelain"], worktreePath);
      if (statusRes.exitCode !== 0) {
        return {
          ok: false,
          conflicted: false,
          message: formatGitFailure(["status", "--porcelain"], statusRes),
        };
      }

      if (statusRes.stdout.trim().length > 0) {
        const commitMsg = autoCommitMessage?.trim();
        if (!commitMsg) {
          return {
            ok: false,
            conflicted: false,
            message:
              "Worktree has uncommitted changes; provide autoCommitMessage or commit changes before merging.",
          };
        }

        const addRes = await this.runGit(["add", "-A"], worktreePath);
        if (addRes.exitCode !== 0) {
          return {
            ok: false,
            conflicted: false,
            message: formatGitFailure(["add", "-A"], addRes),
          };
        }

        const commitRes = await this.runGit(["commit", "-m", commitMsg], worktreePath);
        if (commitRes.exitCode !== 0) {
          return {
            ok: false,
            conflicted: false,
            message: formatGitFailure(["commit", "-m", commitMsg], commitRes),
          };
        }
      }
    }

    const headBranchRes = await this.runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoRoot);
    if (headBranchRes.exitCode !== 0) {
      return {
        ok: false,
        conflicted: false,
        message: formatGitFailure(["rev-parse", "--abbrev-ref", "HEAD"], headBranchRes),
      };
    }

    if (headBranchRes.stdout.trim() !== targetBranch) {
      const checkoutRes = await this.runGit(["checkout", targetBranch], repoRoot);
      if (checkoutRes.exitCode !== 0) {
        return {
          ok: false,
          conflicted: false,
          message: formatGitFailure(["checkout", targetBranch], checkoutRes),
        };
      }
    }

    const mergeRes = await this.runGit(["merge", "--no-ff", "--no-edit", branchName], repoRoot);
    if (mergeRes.exitCode === 0) {
      return {
        ok: true,
        conflicted: false,
        message: `Merged '${branchName}' into '${targetBranch}'.`,
      };
    }

    const mergeHeadRes = await this.runGit(["rev-parse", "-q", "--verify", "MERGE_HEAD"], repoRoot);
    const hasMergeHead = mergeHeadRes.exitCode === 0;
    const unmergedRes = await this.runGit(["diff", "--name-only", "--diff-filter=U"], repoRoot);
    const conflictedFiles =
      unmergedRes.exitCode === 0
        ? unmergedRes.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
        : [];

    const isConflict =
      hasMergeHead ||
      conflictedFiles.length > 0 ||
      mergeRes.stdout.includes("CONFLICT") ||
      mergeRes.stderr.includes("CONFLICT");

    if (isConflict) {
      if (hasMergeHead) {
        const abortRes = await this.runGit(["merge", "--abort"], repoRoot);
        if (abortRes.exitCode !== 0) {
          return {
            ok: false,
            conflicted: true,
            message: `Merge conflict merging '${branchName}' into '${targetBranch}', and 'git merge --abort' failed: ${abortRes.stderr.trim() || abortRes.stdout.trim()}`,
          };
        }
      }

      const filesDetail =
        conflictedFiles.length > 0 ? ` Conflicted files: ${conflictedFiles.join(", ")}.` : "";
      return {
        ok: false,
        conflicted: true,
        message: `Merge conflict while merging '${branchName}' into '${targetBranch}'. Aborted merge so '${repoRoot}' stays clean; resolve manually in '${worktreePath}'.${filesDetail}`,
      };
    }

    return {
      ok: false,
      conflicted: false,
      message: formatGitFailure(["merge", "--no-ff", "--no-edit", branchName], mergeRes),
    };
  }

  /**
   * Removes a registered git worktree (or prunes metadata if already deleted from disk).
   */
  async removeWorktree(
    repoRoot: string,
    worktreePath: string,
    options: RemoveWorktreeOptions = {},
  ): Promise<void> {
    if (!(await this.isGitRepo(repoRoot))) {
      throw new Error(`'${repoRoot}' is not a git repository.`);
    }

    if (isExistingDirectory(worktreePath)) {
      await this.runGitOrThrow(["worktree", "remove", "--force", worktreePath], repoRoot);
    } else {
      await this.runGitOrThrow(["worktree", "prune"], repoRoot);
    }

    if (options.deleteBranch && options.branchName) {
      await this.runGitOrThrow(["branch", "-D", options.branchName], repoRoot);
    }
  }

  private async runGit(args: string[], cwd: string): Promise<GitCommandResult> {
    const proc = Bun.spawn(["git", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exitCode, stdout, stderr };
  }

  private async runGitOrThrow(args: string[], cwd: string): Promise<string> {
    const result = await this.runGit(args, cwd);
    if (result.exitCode !== 0) {
      throw new Error(formatGitFailure(args, result));
    }
    return result.stdout;
  }
}
