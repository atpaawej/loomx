import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeManager } from "../../src/workspace/worktree";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runGit(args: string[], cwd: string): Promise<string> {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${exitCode}): ${stderr.trim() || stdout.trim()}`);
  }
  return stdout.trim();
}

async function initTempRepo(): Promise<{ repoRoot: string; baseBranch: string }> {
  const repoRoot = createTempDir("loom-wt-repo-");
  await runGit(["init", "-b", "main"], repoRoot);
  await runGit(["config", "user.name", "Loom Test"], repoRoot);
  await runGit(["config", "user.email", "loom-test@example.com"], repoRoot);
  writeFileSync(join(repoRoot, "README.md"), "# Loom\nline 1\n", "utf8");
  await runGit(["add", "README.md"], repoRoot);
  await runGit(["commit", "-m", "initial commit"], repoRoot);
  return { repoRoot, baseBranch: "main" };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("WorktreeManager", () => {
  test("isGitRepo identifies git repositories vs plain directories", async () => {
    const manager = new WorktreeManager();
    const { repoRoot } = await initTempRepo();
    const subDir = join(repoRoot, "nested");
    mkdirSync(subDir, { recursive: true });
    const nonGitDir = createTempDir("loom-non-git-");

    expect(await manager.isGitRepo(repoRoot)).toBe(true);
    expect(await manager.isGitRepo(subDir)).toBe(true);
    expect(await manager.isGitRepo(nonGitDir)).toBe(false);
    expect(await manager.isGitRepo(join(nonGitDir, "missing"))).toBe(false);
  });

  test("createWorktree creates an isolated directory and branch loomx/<sessionId>", async () => {
    const manager = new WorktreeManager();
    const { repoRoot } = await initTempRepo();
    const baseDir = createTempDir("loom-wt-base-");

    const created = await manager.createWorktree(repoRoot, "sess-1", baseDir);

    expect(created.branchName).toBe("loomx/sess-1");
    expect(created.worktreePath.startsWith(baseDir)).toBe(true);
    expect(existsSync(created.worktreePath)).toBe(true);
    expect(readFileSync(join(created.worktreePath, "README.md"), "utf8")).toBe("# Loom\nline 1\n");

    const wtBranch = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], created.worktreePath);
    const rootBranch = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], repoRoot);
    expect(wtBranch).toBe("loomx/sess-1");
    expect(rootBranch).toBe("main");
  });

  test("getDiff returns unified diff of modified and untracked changes in the worktree", async () => {
    const manager = new WorktreeManager();
    const { repoRoot } = await initTempRepo();
    const baseDir = createTempDir("loom-wt-base-");
    const created = await manager.createWorktree(repoRoot, "sess-diff", baseDir);

    expect(await manager.getDiff(created.worktreePath)).toBe("");

    writeFileSync(join(created.worktreePath, "README.md"), "# Loom\nline 1 updated\n", "utf8");
    writeFileSync(join(created.worktreePath, "notes.txt"), "new file line\n", "utf8");

    const diff = await manager.getDiff(created.worktreePath);
    expect(diff).toContain("README.md");
    expect(diff).toContain("-line 1");
    expect(diff).toContain("+line 1 updated");
    expect(diff).toContain("notes.txt");
    expect(diff).toContain("+new file line");
    // Original repoRoot remains untouched
    expect(readFileSync(join(repoRoot, "README.md"), "utf8")).toBe("# Loom\nline 1\n");
  });

  test("mergeBack commits changes when autoCommitMessage is provided and merges --no-ff into targetBranch", async () => {
    const manager = new WorktreeManager();
    const { repoRoot, baseBranch } = await initTempRepo();
    const baseDir = createTempDir("loom-wt-base-");
    const created = await manager.createWorktree(repoRoot, "sess-merge", baseDir);

    writeFileSync(join(created.worktreePath, "feature.ts"), "export const x = 42;\n", "utf8");

    const result = await manager.mergeBack(
      repoRoot,
      created.worktreePath,
      created.branchName,
      baseBranch,
      "feat: add feature x",
    );

    expect(result.ok).toBe(true);
    expect(result.conflicted).toBe(false);
    expect(readFileSync(join(repoRoot, "feature.ts"), "utf8")).toBe("export const x = 42;\n");

    // Verify --no-ff produced a 2-parent merge commit on targetBranch
    const parentsLine = await runGit(["rev-list", "--parents", "-n", "1", "HEAD"], repoRoot);
    const hashes = parentsLine.split(/\s+/).filter(Boolean);
    expect(hashes.length).toBe(3); // commit + 2 parents

    // Verify auto-commit message was recorded on the branch commit
    const branchCommitMsg = await runGit(["log", "-1", "--pretty=%s", created.branchName], repoRoot);
    expect(branchCommitMsg).toBe("feat: add feature x");
  });

  test("mergeBack fails cleanly without autoCommitMessage if worktree has uncommitted changes", async () => {
    const manager = new WorktreeManager();
    const { repoRoot, baseBranch } = await initTempRepo();
    const baseDir = createTempDir("loom-wt-base-");
    const created = await manager.createWorktree(repoRoot, "sess-dirty", baseDir);

    writeFileSync(join(created.worktreePath, "README.md"), "dirty edit\n", "utf8");

    const result = await manager.mergeBack(
      repoRoot,
      created.worktreePath,
      created.branchName,
      baseBranch,
    );

    expect(result.ok).toBe(false);
    expect(result.conflicted).toBe(false);
    expect(result.message.length).toBeGreaterThan(0);
    expect(readFileSync(join(repoRoot, "README.md"), "utf8")).toBe("# Loom\nline 1\n");
  });

  test("mergeBack aborts on conflict, leaves repoRoot clean, and preserves worktreePath", async () => {
    const manager = new WorktreeManager();
    const { repoRoot, baseBranch } = await initTempRepo();
    const baseDir = createTempDir("loom-wt-base-");
    const created = await manager.createWorktree(repoRoot, "sess-conflict", baseDir);

    // Edit same line in worktree
    writeFileSync(join(created.worktreePath, "README.md"), "# Loom\nworktree change\n", "utf8");

    // Conflicting edit directly on main in repoRoot
    writeFileSync(join(repoRoot, "README.md"), "# Loom\nmain change\n", "utf8");
    await runGit(["add", "README.md"], repoRoot);
    await runGit(["commit", "-m", "main conflicting edit"], repoRoot);

    const result = await manager.mergeBack(
      repoRoot,
      created.worktreePath,
      created.branchName,
      baseBranch,
      "feat: conflicting worktree edit",
    );

    expect(result.ok).toBe(false);
    expect(result.conflicted).toBe(true);
    expect(result.message.toLowerCase()).toContain("conflict");
    expect(result.message).toContain(created.worktreePath);

    // repoRoot must be completely clean (merge aborted, no MERGE_HEAD, no conflict markers)
    const status = await runGit(["status", "--porcelain"], repoRoot);
    expect(status).toBe("");
    expect(readFileSync(join(repoRoot, "README.md"), "utf8")).toBe("# Loom\nmain change\n");

    let mergeHeadExists = true;
    try {
      await runGit(["rev-parse", "-q", "--verify", "MERGE_HEAD"], repoRoot);
    } catch {
      mergeHeadExists = false;
    }
    expect(mergeHeadExists).toBe(false);

    // worktreePath must be preserved with its committed work intact
    expect(existsSync(created.worktreePath)).toBe(true);
    expect(readFileSync(join(created.worktreePath, "README.md"), "utf8")).toBe(
      "# Loom\nworktree change\n",
    );
  });

  test("removeWorktree removes the worktree directory and deregisters it from git", async () => {
    const manager = new WorktreeManager();
    const { repoRoot } = await initTempRepo();
    const baseDir = createTempDir("loom-wt-base-");
    const created = await manager.createWorktree(repoRoot, "sess-remove", baseDir);

    expect(existsSync(created.worktreePath)).toBe(true);
    await manager.removeWorktree(repoRoot, created.worktreePath);

    expect(existsSync(created.worktreePath)).toBe(false);
    const listOutput = await runGit(["worktree", "list", "--porcelain"], repoRoot);
    expect(listOutput).not.toContain(created.worktreePath);
  });
});
