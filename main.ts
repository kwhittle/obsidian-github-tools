import {
  App,
  FileSystemAdapter,
  ItemView,
  MarkdownView,
  Modal,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  SettingDefinitionItem,
  TFile,
  WorkspaceLeaf,
  requestUrl,
  setIcon,
} from "obsidian";
import { Decoration, DecorationSet, EditorView } from "@codemirror/view";
import { StateEffect, StateField } from "@codemirror/state";
import { exec } from "child_process";
import * as path from "path";
import { promisify } from "util";

const execAsync = promisify(exec);

const VIEW_TYPE = "github-repo-sidebar";

// ── Settings ────────────────────────────────────────────────────────────────

interface Settings {
  repoPath: string;
  githubToken: string;
  repoOwner: string;
  repoName: string;
  githubUsername: string;
  enableStalenessCheck: boolean;
  enablePRDashboard: boolean;
  enablePRActivityAlerts: boolean;
  enableReviewRequests: boolean;
  showStatusBar: boolean;
  autoOpenSidebar: boolean;
  showDraftPRs: boolean;
  pollIntervalMinutes: number;
  trackBranch: string;
  seenPRActivity: Record<number, string>;
}

const DEFAULT_SETTINGS: Settings = {
  repoPath: "",
  githubToken: "",
  repoOwner: "",
  repoName: "",
  githubUsername: "",
  enableStalenessCheck: true,
  enablePRDashboard: true,
  enablePRActivityAlerts: true,
  enableReviewRequests: true,
  showStatusBar: true,
  autoOpenSidebar: true,
  showDraftPRs: true,
  pollIntervalMinutes: 15,
  trackBranch: "",
  seenPRActivity: {},
};

// ── Git service ──────────────────────────────────────────────────────────────

interface ChangedFile {
  status: string;
  path: string;
}

interface ConflictFile {
  status: string;
  path: string;
  oursDeleted: boolean;
  theirsDeleted: boolean;
}

type MergeState = "merge" | "cherry-pick" | null;

interface StashEntry {
  index: number;
  branch: string;
  message: string;
}

interface GitStatus {
  branch: string;
  localBranches: string[];
  remoteBranches: string[];
  hasUncommittedChanges: boolean;
  changedFiles: ChangedFile[];
  commitsBehind: number;
  comparingTo: string;
  incomingFiles: string[];
  conflicts: ConflictFile[];
  mergeState: MergeState;
  stashes: StashEntry[];
}

// ── GitHub API types ─────────────────────────────────────────────────────────

interface GitHubUser {
  login: string;
}

interface GitHubPRItem {
  number: number;
  title: string;
  html_url: string;
  user: GitHubUser;
  updated_at: string;
  draft: boolean;
  requested_reviewers: GitHubUser[];
}

interface GitHubNewPR {
  html_url: string;
}

interface GitHubApiError {
  message?: string;
}

// ── Electron types ───────────────────────────────────────────────────────────

interface ElectronOpenDialogResult {
  canceled: boolean;
  filePaths: string[];
}

interface ElectronDialog {
  showOpenDialog(options: { properties: string[] }): Promise<ElectronOpenDialogResult>;
}

interface ElectronModule {
  remote?: { dialog: ElectronDialog };
}

// ── Error helper ─────────────────────────────────────────────────────────────

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ── Git helpers ──────────────────────────────────────────────────────────────

// Obsidian spawns git without a TTY, so it can never fall back to an interactive
// credential prompt. If a GitHub token is configured, inject it as a Basic-auth
// header scoped to github.com so network operations don't depend on the OS having
// its own working git credential setup (credential helper, SSH agent, etc).
function gitAuthConfigArg(authToken?: string): string {
  if (!authToken) return "";
  const basic = Buffer.from(`x-access-token:${authToken}`, "utf8").toString("base64");
  return `-c http.https://github.com/.extraheader="AUTHORIZATION: basic ${basic}" `;
}

function friendlyGitAuthError(raw: string): string | null {
  if (/could not read Username|could not read Password|terminal prompts disabled/i.test(raw)) {
    return "Git couldn't authenticate to GitHub (no credentials available to this process). Add a GitHub personal access token in this plugin's settings, or set up a git credential helper / SSH key for this repo on your system.";
  }
  if (/Authentication failed|403 Forbidden|401 Unauthorized/i.test(raw)) {
    return "GitHub rejected the credentials. Check that the personal access token in plugin settings is still valid and has the right scopes.";
  }
  if (/Permission denied \(publickey\)/i.test(raw)) {
    return "SSH authentication failed (no usable SSH key for this repo). Configure an SSH key, or switch the remote to HTTPS and add a GitHub personal access token in plugin settings.";
  }
  return null;
}

async function gitExec(repoPath: string, args: string, authToken?: string): Promise<string> {
  try {
    const auth = gitAuthConfigArg(authToken);
    const { stdout } = await execAsync(`git -C "${repoPath}" ${auth}${args}`);
    return stdout.trimEnd();
  } catch (e: unknown) {
    const raw = errorMessage(e);
    const friendly = friendlyGitAuthError(raw);
    throw friendly ? new Error(friendly) : e;
  }
}

function parseChangedFiles(porcelain: string): ChangedFile[] {
  if (!porcelain) return [];
  return porcelain
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => ({
      status: l.substring(0, 2).trim() || "?",
      path: l.substring(3),
    }));
}

const UNMERGED_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

function extractConflicts(changedFiles: ChangedFile[]): ConflictFile[] {
  return changedFiles
    .filter((f) => UNMERGED_CODES.has(f.status))
    .map((f) => ({
      status: f.status,
      path: f.path,
      oursDeleted: f.status === "DD" || f.status === "DU",
      theirsDeleted: f.status === "DD" || f.status === "UD",
    }));
}

function displayPath(f: ChangedFile): string {
  const idx = f.path.indexOf(" -> ");
  return idx === -1 ? f.path : f.path.slice(idx + 4);
}

function resolveVaultRelativePath(app: App, repoPath: string, filePath: string): string | null {
  const adapter = app.vault.adapter;
  if (!(adapter instanceof FileSystemAdapter)) return null;
  const rel = path.relative(adapter.getBasePath(), path.resolve(repoPath, filePath));
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

interface DiffHunk {
  start: number;
  count: number;
}

function parseAddedHunks(diffText: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  const re = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(diffText)) !== null) {
    const start = parseInt(m[1], 10);
    const count = m[2] !== undefined ? parseInt(m[2], 10) : 1;
    if (count > 0) hunks.push({ start, count });
  }
  return hunks;
}

async function getChangedLineHunks(repoPath: string, filePath: string, status: string): Promise<DiffHunk[] | "all"> {
  if (status.includes("?")) return "all";
  const quoted = `'${filePath.replace(/'/g, "'\\''")}'`;
  try {
    const diff = await gitExec(repoPath, `diff --unified=0 HEAD -- ${quoted}`);
    return parseAddedHunks(diff);
  } catch {
    return [];
  }
}

async function detectMergeState(repoPath: string): Promise<MergeState> {
  try {
    await gitExec(repoPath, "rev-parse -q --verify MERGE_HEAD");
    return "merge";
  } catch { /* not merging */ }
  try {
    await gitExec(repoPath, "rev-parse -q --verify CHERRY_PICK_HEAD");
    return "cherry-pick";
  } catch { /* not cherry-picking */ }
  return null;
}

async function getStashes(repoPath: string): Promise<StashEntry[]> {
  let raw: string;
  try {
    raw = await gitExec(repoPath, "stash list");
  } catch {
    return [];
  }
  if (!raw) return [];
  return raw.split("\n").map((line, i) => {
    const m = line.match(/^stash@\{(\d+)\}:\s*(?:On|WIP on)\s+([^:]+):\s*(.*)$/);
    return {
      index: m ? parseInt(m[1], 10) : i,
      branch: m ? m[2].trim() : "",
      message: m ? m[3].trim() : line,
    };
  });
}

function parseGitHubRemote(url: string): { owner: string; repo: string } | null {
  const ssh = url.match(/git@github\.com:([^/]+)\/(.+?)(?:\.git)?$/);
  if (ssh) return { owner: ssh[1], repo: ssh[2] };
  const https = url.match(/https?:\/\/github\.com\/([^/]+)\/(.+?)(?:\.git)?$/);
  if (https) return { owner: https[1], repo: https[2] };
  return null;
}

async function detectRepoIdentity(repoPath: string): Promise<{ owner: string; repo: string } | null> {
  const url = await gitExec(repoPath, "remote get-url origin");
  return parseGitHubRemote(url);
}

async function fetchGitStatus(repoPath: string, trackBranch: string, authToken?: string): Promise<GitStatus> {
  try { await gitExec(repoPath, "fetch origin --prune", authToken); } catch { /* non-fatal */ }

  const branch = await gitExec(repoPath, "branch --show-current");
  const comparingTo = trackBranch || branch;

  const [porcelain, branchesRaw, remoteBranchesRaw] = await Promise.all([
    gitExec(repoPath, "status --porcelain"),
    gitExec(repoPath, "branch"),
    gitExec(repoPath, "branch -r"),
  ]);

  const changedFiles = parseChangedFiles(porcelain);
  const localBranches = branchesRaw
    .split("\n")
    .map((b) => b.replace(/^\*\s*/, "").trim())
    .filter(Boolean);

  const remoteBranches = remoteBranchesRaw
    .split("\n")
    .map((b) => b.trim())
    .filter((b) => b && !b.includes("HEAD ->"))
    .map((b) => b.replace(/^origin\//, ""))
    .filter((b) => !localBranches.includes(b));

  let commitsBehind = 0;
  let incomingFiles: string[] = [];
  try {
    const [behindStr, incomingRaw] = await Promise.all([
      gitExec(repoPath, `rev-list --count HEAD..origin/${comparingTo}`),
      gitExec(repoPath, `diff --name-only HEAD..origin/${comparingTo}`),
    ]);
    commitsBehind = parseInt(behindStr, 10) || 0;
    incomingFiles = incomingRaw.split("\n").map((f) => f.trim()).filter(Boolean);
  } catch { /* non-fatal */ }

  const [mergeState, stashes] = await Promise.all([
    detectMergeState(repoPath),
    getStashes(repoPath),
  ]);

  return {
    branch,
    localBranches,
    remoteBranches,
    hasUncommittedChanges: changedFiles.length > 0,
    changedFiles,
    commitsBehind,
    comparingTo,
    incomingFiles,
    conflicts: extractConflicts(changedFiles),
    mergeState,
    stashes,
  };
}

async function runGitPull(repoPath: string, authToken?: string): Promise<void> {
  await gitExec(repoPath, "pull", authToken);
}

async function runGitStash(repoPath: string): Promise<boolean> {
  const out = await gitExec(repoPath, "stash push -u -m 'obsidian-github-tools: auto-stash'");
  return !out.includes("No local changes to save");
}

async function runGitStashPop(repoPath: string): Promise<void> {
  await gitExec(repoPath, "stash pop");
}

async function runGitCheckout(repoPath: string, branch: string): Promise<void> {
  await gitExec(repoPath, `checkout "${branch}"`);
}

async function getConflictFiles(repoPath: string): Promise<ConflictFile[]> {
  const porcelain = await gitExec(repoPath, "status --porcelain");
  return extractConflicts(parseChangedFiles(porcelain));
}

async function resolveConflictFile(repoPath: string, conflict: ConflictFile, keep: "ours" | "theirs"): Promise<void> {
  const quoted = `'${conflict.path.replace(/'/g, "'\\''")}'`;
  const deleted = keep === "ours" ? conflict.oursDeleted : conflict.theirsDeleted;
  if (deleted) {
    await gitExec(repoPath, `rm -f -- ${quoted}`);
  } else {
    await gitExec(repoPath, `checkout --${keep} -- ${quoted}`);
    await gitExec(repoPath, `add -- ${quoted}`);
  }
}

async function abortMergeState(repoPath: string, state: "merge" | "cherry-pick"): Promise<void> {
  await gitExec(repoPath, state === "merge" ? "merge --abort" : "cherry-pick --abort");
}

async function applyStash(repoPath: string, index: number): Promise<void> {
  await gitExec(repoPath, `stash apply stash@{${index}}`);
}

async function dropStash(repoPath: string, index: number): Promise<void> {
  await gitExec(repoPath, `stash drop stash@{${index}}`);
}

async function getStashStat(repoPath: string, index: number): Promise<string> {
  return gitExec(repoPath, `stash show stash@{${index}} --stat`);
}

function isBlockedByLocalChanges(message: string): boolean {
  return /would be overwritten by (checkout|merge)|Please commit your changes or stash them|Please move or remove them/i.test(
    message
  );
}

// Runs a git operation (checkout/pull) directly first — git carries forward local changes that
// don't conflict with the target, at no risk. Only falls back to stash if the operation is
// actually blocked by local changes. Bails immediately, without touching the stash, if the repo
// already has an unresolved conflict, since `git stash` refuses to run against a broken index.
async function runWithStashFallback(
  repoPath: string,
  op: () => Promise<void>,
  successMessage: (stashed: boolean) => string,
  failurePrefix: string
): Promise<boolean> {
  const conflicts = await getConflictFiles(repoPath);
  if (conflicts.length > 0) {
    const rest = conflicts.length > 1 ? ` (+${conflicts.length - 1} more)` : "";
    new Notice(
      `${failurePrefix}: unresolved conflict in ${conflicts[0].path}${rest} — resolve it in the sidebar first.`,
      10000
    );
    return false;
  }

  try {
    await op();
    new Notice(successMessage(false));
    return true;
  } catch (e: unknown) {
    if (!isBlockedByLocalChanges(errorMessage(e))) {
      new Notice(`${failurePrefix}: ${errorMessage(e)}`, 8000);
      return false;
    }
  }

  let stashed: boolean;
  try {
    stashed = await runGitStash(repoPath);
  } catch (e: unknown) {
    new Notice(`${failurePrefix}: failed to stash local changes — ${errorMessage(e)}`, 8000);
    return false;
  }
  if (!stashed) {
    new Notice(`${failurePrefix}: local changes are blocking this.`, 8000);
    return false;
  }

  try {
    await op();
  } catch (e: unknown) {
    try { await runGitStashPop(repoPath); } catch { /* best-effort */ }
    new Notice(`${failurePrefix}: ${errorMessage(e)}`, 8000);
    return false;
  }

  try {
    await runGitStashPop(repoPath);
    new Notice(successMessage(true));
  } catch {
    new Notice(
      `${successMessage(true)} Re-applying local changes conflicted — they're safe in the stash; ` +
        "resolve conflicts and run `git stash pop` manually.",
      12000
    );
  }
  return true;
}

async function runGitCreateBranch(repoPath: string, name: string, from: string | null): Promise<void> {
  const args = from ? `checkout -b "${name}" "${from}"` : `checkout -b "${name}"`;
  await gitExec(repoPath, args);
}

function detectDefaultBranch(branches: string[]): string {
  return branches.find((b) => b === "main")
    ?? branches.find((b) => b === "master")
    ?? branches[0]
    ?? "main";
}

async function runGitAdd(repoPath: string, files: string[]): Promise<void> {
  const quoted = files.map((f) => `'${f.replace(/'/g, "'\\''")}'`).join(" ");
  await gitExec(repoPath, `add -- ${quoted}`);
}

async function runGitCommit(repoPath: string, message: string): Promise<void> {
  const escaped = message.replace(/'/g, "'\\''");
  await gitExec(repoPath, `commit -m '${escaped}'`);
}

async function runGitPush(repoPath: string, branch: string, setUpstream: boolean, authToken?: string): Promise<void> {
  await gitExec(repoPath, setUpstream ? `push -u origin "${branch}"` : `push`, authToken);
}

async function isBranchPushed(repoPath: string, branch: string): Promise<boolean> {
  try {
    await gitExec(repoPath, `rev-parse --verify "origin/${branch}"`);
    return true;
  } catch {
    return false;
  }
}

function branchToPRTitle(branch: string): string {
  return branch
    .replace(/^(feature|fix|chore|docs|test|refactor|style|perf)\//i, "")
    .replace(/[-_/]/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

// ── GitHub service ───────────────────────────────────────────────────────────

interface PullRequest {
  number: number;
  title: string;
  url: string;
  author: string;
  updatedAt: string;
  draft: boolean;
  requestedReviewers: string[];
}

async function ghFetch<T>(url: string, token: string): Promise<T> {
  const res = await requestUrl({
    url,
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github.v3+json",
    },
  });
  return res.json as T;
}

async function detectGitHubUsername(token: string): Promise<string> {
  const data = await ghFetch<GitHubUser>("https://api.github.com/user", token);
  return data.login;
}

async function fetchOpenPRs(owner: string, repo: string, token: string): Promise<PullRequest[]> {
  const data = await ghFetch<GitHubPRItem[]>(
    `https://api.github.com/repos/${owner}/${repo}/pulls?state=open&per_page=50`,
    token
  );
  return data.map((pr) => ({
    number: pr.number,
    title: pr.title,
    url: pr.html_url,
    author: pr.user.login,
    updatedAt: pr.updated_at,
    draft: pr.draft ?? false,
    requestedReviewers: (pr.requested_reviewers ?? []).map((r) => r.login),
  }));
}

async function createGitHubPR(
  owner: string, repo: string, token: string,
  head: string, base: string, title: string, body: string
): Promise<string> {
  const res = await requestUrl({
    url: `https://api.github.com/repos/${owner}/${repo}/pulls`,
    method: "POST",
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github.v3+json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ title, body, head, base }),
    throw: false,
  });
  if (res.status < 200 || res.status >= 300) {
    const err = res.json as GitHubApiError;
    throw new Error(err.message ?? `GitHub API error: ${res.status}`);
  }
  const data = res.json as GitHubNewPR;
  return data.html_url;
}

// ── Electron folder picker ───────────────────────────────────────────────────

async function showFolderPicker(): Promise<string | null> {
  try {
    const requireFn = (window as Window & { require?: (m: string) => ElectronModule }).require;
    if (!requireFn) return null;
    const electron = requireFn("electron");
    const dialog = electron.remote?.dialog;
    if (!dialog) return null;
    const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
    if (!result.canceled && result.filePaths.length > 0) return result.filePaths[0];
  } catch (e) {
    console.error("Folder picker unavailable:", e);
  }
  return null;
}

// ── Sidebar view ─────────────────────────────────────────────────────────────

// ── File explorer git-status badges ──────────────────────────────────────────
// `fileItems` is an undocumented, internal Obsidian API (not in the public
// typings) that maps vault-relative paths to the file explorer's tree nodes.

interface FileExplorerItem {
  el?: HTMLElement;
  selfEl?: HTMLElement;
  titleEl?: HTMLElement;
}

interface FileExplorerView {
  fileItems: Record<string, FileExplorerItem>;
}

// ── Diff-highlight editor extension ──────────────────────────────────────────

const setDiffHighlights = StateEffect.define<{ from: number; to: number }[]>();
const clearDiffHighlights = StateEffect.define<null>();
const diffHighlightLine = Decoration.line({ attributes: { class: "gwt-diff-highlight-line" } });

const diffHighlightField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(deco, tr) {
    deco = tr.docChanged ? Decoration.none : deco.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(setDiffHighlights)) {
        deco = Decoration.set(effect.value.map((r) => diffHighlightLine.range(r.from)), true);
      } else if (effect.is(clearDiffHighlights)) {
        deco = Decoration.none;
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

async function applyDiffHighlight(cm: EditorView, repoPath: string, filePath: string, status: string): Promise<void> {
  const hunks = await getChangedLineHunks(repoPath, filePath, status);
  const totalLines = cm.state.doc.lines;
  const lineNumbers = new Set<number>();
  if (hunks === "all") {
    for (let ln = 1; ln <= totalLines; ln++) lineNumbers.add(ln);
  } else {
    for (const h of hunks) {
      for (let ln = h.start; ln < h.start + h.count; ln++) {
        if (ln >= 1 && ln <= totalLines) lineNumbers.add(ln);
      }
    }
  }
  if (lineNumbers.size === 0) return;

  const ranges = Array.from(lineNumbers)
    .sort((a, b) => a - b)
    .map((ln) => {
      const pos = cm.state.doc.line(ln).from;
      return { from: pos, to: pos };
    });

  cm.dispatch({ effects: setDiffHighlights.of(ranges) });
  window.setTimeout(() => {
    try {
      cm.dispatch({ effects: clearDiffHighlights.of(null) });
    } catch {
      /* editor was closed before the highlight timed out */
    }
  }, 5000);
}

function getMarkdownEditorView(view: MarkdownView | null): EditorView | undefined {
  return view ? (view.editor as unknown as { cm?: EditorView }).cm : undefined;
}

class GitHubRepoView extends ItemView {
  plugin: GitHubWikiPlugin;
  gitStatus: GitStatus | null = null;
  prs: PullRequest[] = [];
  private loading = false;
  private errorMsg: string | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: GitHubWikiPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string { return VIEW_TYPE; }
  getDisplayText(): string { return "GitHub Repo"; }
  getIcon(): string { return "github"; }

  async onOpen(): Promise<void> {
    await this.refresh();
  }

  async refresh(): Promise<void> {
    this.loading = true;
    this.errorMsg = null;
    this.render();

    try {
      const s = this.plugin.settings;

      if (s.enableStalenessCheck && s.repoPath) {
        this.gitStatus = await fetchGitStatus(s.repoPath, s.trackBranch, s.githubToken);
      } else {
        this.gitStatus = null;
      }

      if (s.enablePRDashboard && s.githubToken && s.repoOwner && s.repoName) {
        this.prs = await fetchOpenPRs(s.repoOwner, s.repoName, s.githubToken);
        if (s.enablePRActivityAlerts) this.plugin.initSeenActivity(this.prs);
      } else {
        this.prs = [];
      }
    } catch (e: unknown) {
      this.errorMsg = errorMessage(e);
    } finally {
      this.loading = false;
      this.render();
      this.plugin.updateStatusBar(this.gitStatus, this.prs);
      this.plugin.updateRibbonIcon(this.gitStatus?.commitsBehind ?? 0);
      this.plugin.updateFileExplorerBadges(this.gitStatus);
    }
  }

  render(): void {
    const root = this.containerEl.children[1] as HTMLElement;
    root.empty();
    root.addClass("gwt-sidebar");

    const header = root.createDiv("gwt-header");
    header.createEl("h4", { text: "GitHub Repo" });
    const refreshBtn = header.createEl("button", { cls: "gwt-btn-icon", text: "↻" });
    refreshBtn.setAttribute("aria-label", "Refresh");
    refreshBtn.addEventListener("click", () => { void this.refresh(); });

    if (this.loading) {
      root.createDiv("gwt-muted").setText("Loading…");
      return;
    }

    if (this.errorMsg) {
      root.createDiv("gwt-error").setText(this.errorMsg);
    }

    const s = this.plugin.settings;
    if (s.enableStalenessCheck) this.renderGitStatus(root);
    if (s.enablePRDashboard) this.renderPRs(root);
  }

  private renderGitStatus(root: HTMLElement): void {
    if (!this.gitStatus) {
      if (!this.plugin.settings.repoPath) {
        root.createDiv("gwt-muted").setText("Set repo path in settings.");
      }
      return;
    }

    const {
      branch, localBranches, remoteBranches, hasUncommittedChanges, changedFiles,
      commitsBehind, comparingTo, conflicts, mergeState, stashes,
    } = this.gitStatus;
    const repoPath = this.plugin.settings.repoPath;

    const section = root.createDiv("gwt-section");
    section.createEl("h5", { text: "Local Repo" });

    if (conflicts.length > 0 || mergeState) {
      this.renderConflictBanner(section, repoPath, conflicts, mergeState);
    }

    const actionBar = section.createDiv("gwt-action-bar");
    const actions: Array<{ icon: string; label: string; handler: () => void }> = [
      { icon: "rotate-cw",        label: "Fetch",      handler: () => { void this.handleFetch(); } },
      { icon: "download",         label: "Pull",       handler: () => { void this.handlePull(); } },
      { icon: "upload",           label: "Push",       handler: () => { void this.handlePush(); } },
      { icon: "git-pull-request", label: "Create PR",  handler: () => { void this.handleCreatePR(); } },
    ];
    for (const a of actions) {
      const btn = actionBar.createEl("button", { cls: "gwt-action-btn" });
      setIcon(btn, a.icon);
      btn.setAttribute("aria-label", a.label);
      btn.createSpan({ cls: "gwt-action-label", text: a.label });
      btn.addEventListener("click", a.handler);
    }

    this.renderBranchPicker(section, branch, localBranches, remoteBranches);

    const newBranchRow = section.createDiv("gwt-new-branch-row");
    const newBtn = newBranchRow.createEl("button", { cls: "gwt-btn gwt-btn-sm", text: "+ New branch" });
    newBtn.addEventListener("click", () => {
      new NewBranchModal(this.app, branch, null, localBranches, async (name, from) => {
        await this.handleCreateBranch(name, from);
      }).open();
    });
    const fromBtn = newBranchRow.createEl("button", { cls: "gwt-btn gwt-btn-sm", text: "+ New branch from…" });
    fromBtn.addEventListener("click", () => {
      const defaultSource = detectDefaultBranch(localBranches);
      new NewBranchModal(this.app, branch, defaultSource, localBranches, async (name, from) => {
        await this.handleCreateBranch(name, from);
      }).open();
    });

    if (hasUncommittedChanges) {
      const details = section.createEl("details", { cls: "gwt-files-details" });
      const summary = details.createEl("summary", { cls: "gwt-files-summary gwt-warning" });
      summary.createSpan({ text: `⚠ ${changedFiles.length} uncommitted change${changedFiles.length !== 1 ? "s" : ""}` });
      const commitBtn = summary.createEl("button", { cls: "gwt-btn gwt-btn-sm gwt-commit-inline-btn", text: "Commit…" });
      commitBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.handleCommit(changedFiles);
      });

      const list = details.createDiv("gwt-files-list");
      changedFiles.forEach((f) => {
        const row = list.createDiv("gwt-file-row");
        row.createSpan({ cls: `gwt-file-status gwt-status-${f.status.replace("?", "untracked")}`, text: f.status });
        const pathEl = row.createSpan({ cls: "gwt-file-path gwt-file-path-clickable", text: f.path });
        pathEl.setAttribute("aria-label", "Open in Obsidian");
        pathEl.addEventListener("click", () => { void this.openChangedFile(f); });
      });
    }

    if (commitsBehind > 0) {
      const behindRow = section.createDiv("gwt-behind-row");
      behindRow.createSpan({
        cls: "gwt-behind-label",
        text: `⬇ ${commitsBehind} commit${commitsBehind !== 1 ? "s" : ""} behind origin/${comparingTo}`,
      });
      const pullBtn = behindRow.createEl("button", { cls: "gwt-btn gwt-btn-pull", text: "Pull" });
      pullBtn.addEventListener("click", () => { void this.handlePull(); });
    } else {
      section.createDiv("gwt-row gwt-ok").setText(`✓ Up to date with origin/${comparingTo}`);
    }

    if (stashes.length > 0) {
      const stashRow = section.createDiv("gwt-stash-row");
      stashRow.createSpan({
        cls: "gwt-muted",
        text: `${stashes.length} stash${stashes.length !== 1 ? "es" : ""} in this repo`,
      });
      const viewBtn = stashRow.createEl("button", { cls: "gwt-btn gwt-btn-sm", text: "View…" });
      viewBtn.addEventListener("click", () => {
        new StashModal(this.app, repoPath, stashes, async () => { await this.refresh(); }).open();
      });
    }
  }

  private renderConflictBanner(
    container: HTMLElement,
    repoPath: string,
    conflicts: ConflictFile[],
    mergeState: MergeState
  ): void {
    const banner = container.createDiv("gwt-conflict-banner");
    banner.createSpan({ cls: "gwt-conflict-icon", text: "⚠" });
    const textEl = banner.createDiv("gwt-conflict-text");
    if (mergeState) {
      textEl.setText(
        `${mergeState === "merge" ? "Merge" : "Cherry-pick"} in progress with ${conflicts.length} unresolved ` +
          `conflict${conflicts.length !== 1 ? "s" : ""}.`
      );
    } else {
      textEl.setText(
        `${conflicts.length} unresolved conflict${conflicts.length !== 1 ? "s" : ""} — ` +
          "branch switches and pulls will fail until this is resolved."
      );
    }
    const btn = banner.createEl("button", { cls: "gwt-btn gwt-btn-sm gwt-conflict-resolve-btn", text: "Resolve…" });
    btn.addEventListener("click", () => {
      new ConflictModal(this.app, repoPath, conflicts, mergeState, async () => { await this.refresh(); }).open();
    });
  }

  private renderBranchPicker(
    container: HTMLElement,
    branch: string,
    localBranches: string[],
    remoteBranches: string[]
  ): void {
    type BranchItem = { name: string; isRemote: boolean };

    const wrapper = container.createDiv("gwt-branch-picker");

    const btn = wrapper.createEl("button", { cls: "gwt-branch-btn" });
    setIcon(btn.createSpan({ cls: "gwt-branch-btn-icon" }), "git-branch");
    btn.createSpan({ cls: "gwt-branch-btn-name", text: branch });
    const chevron = btn.createSpan({ cls: "gwt-branch-btn-chevron" });
    setIcon(chevron, "chevron-down");

    const dropdown = wrapper.createDiv("gwt-branch-dropdown gwt-hidden");

    const filterInput = dropdown.createEl("input", {
      cls: "gwt-branch-filter",
      type: "text",
    });
    filterInput.setAttribute("placeholder", "Filter branches…");
    filterInput.setAttribute("spellcheck", "false");

    const listEl = dropdown.createDiv("gwt-branch-list");

    let isOpen = false;
    let highlightedIndex = -1;
    let visibleItems: BranchItem[] = [];
    let outsideClickHandler: ((e: MouseEvent) => void) | null = null;

    const renderList = (filter: string) => {
      listEl.empty();
      highlightedIndex = -1;
      const q = filter.toLowerCase();
      const matchLocal = localBranches.filter((b) => b.toLowerCase().includes(q));
      const matchRemote = remoteBranches.filter((b) => b.toLowerCase().includes(q));
      visibleItems = [
        ...matchLocal.map((b) => ({ name: b, isRemote: false })),
        ...matchRemote.map((b) => ({ name: b, isRemote: true })),
      ];

      if (matchLocal.length > 0) {
        listEl.createDiv({ cls: "gwt-branch-group-label", text: "LOCAL" });
        matchLocal.forEach((b) => {
          const item = listEl.createDiv({
            cls: "gwt-branch-item" + (b === branch ? " gwt-branch-current" : ""),
          });
          setIcon(item.createSpan({ cls: "gwt-branch-item-icon" }), "git-branch");
          item.createSpan({ cls: "gwt-branch-item-name", text: b });
          if (b === branch) item.createSpan({ cls: "gwt-branch-item-check", text: "✓" });
          item.addEventListener("click", () => {
            closeDropdown();
            void this.handleBranchSwitch(b, false, branch);
          });
        });
      }

      if (matchRemote.length > 0) {
        listEl.createDiv({ cls: "gwt-branch-group-label", text: "REMOTE" });
        matchRemote.forEach((b) => {
          const item = listEl.createDiv({ cls: "gwt-branch-item gwt-branch-remote-item" });
          setIcon(item.createSpan({ cls: "gwt-branch-item-icon" }), "cloud");
          item.createSpan({ cls: "gwt-branch-item-name", text: b });
          item.createSpan({ cls: "gwt-branch-item-badge", text: "remote" });
          item.addEventListener("click", () => {
            closeDropdown();
            void this.handleBranchSwitch(b, true, branch);
          });
        });
      }

      if (visibleItems.length === 0) {
        listEl.createDiv({ cls: "gwt-branch-no-results", text: "No matching branches" });
      }
    };

    const setHighlight = (idx: number) => {
      const items = listEl.querySelectorAll<HTMLElement>(".gwt-branch-item");
      items.forEach((el, i) => el.classList.toggle("gwt-branch-highlighted", i === idx));
      if (idx >= 0 && idx < items.length) items[idx].scrollIntoView({ block: "nearest" });
      highlightedIndex = idx;
    };

    const openDropdown = () => {
      isOpen = true;
      dropdown.removeClass("gwt-hidden");
      btn.addClass("gwt-branch-btn-open");
      filterInput.value = "";
      renderList("");
      window.setTimeout(() => filterInput.focus(), 20);
      outsideClickHandler = (e: MouseEvent) => {
        if (!wrapper.contains(e.target as Node)) closeDropdown();
      };
      window.setTimeout(() => {
        activeDocument.addEventListener("click", outsideClickHandler!, { capture: true });
      }, 0);
    };

    const closeDropdown = () => {
      isOpen = false;
      dropdown.addClass("gwt-hidden");
      btn.removeClass("gwt-branch-btn-open");
      if (outsideClickHandler) {
        activeDocument.removeEventListener("click", outsideClickHandler, { capture: true });
        outsideClickHandler = null;
      }
    };

    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (isOpen) {
        closeDropdown();
      } else {
        openDropdown();
      }
    });

    filterInput.addEventListener("input", () => renderList(filterInput.value));

    filterInput.addEventListener("keydown", (e) => {
      const items = listEl.querySelectorAll<HTMLElement>(".gwt-branch-item");
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setHighlight(Math.min(highlightedIndex + 1, items.length - 1));
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setHighlight(Math.max(highlightedIndex - 1, 0));
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (highlightedIndex >= 0 && highlightedIndex < visibleItems.length) {
          const item = visibleItems[highlightedIndex];
          closeDropdown();
          void this.handleBranchSwitch(item.name, item.isRemote, branch);
        }
      } else if (e.key === "Escape") {
        closeDropdown();
      }
    });
  }

  private async handleBranchSwitch(
    newBranch: string,
    isRemote: boolean,
    prevBranch: string
  ): Promise<void> {
    if (newBranch === prevBranch) return;
    const { repoPath } = this.plugin.settings;

    const ok = await runWithStashFallback(
      repoPath,
      async () => {
        if (isRemote) {
          await gitExec(repoPath, `checkout --track "origin/${newBranch}"`);
        } else {
          await runGitCheckout(repoPath, newBranch);
        }
      },
      (stashed) => (stashed ? `Switched to ${newBranch} and re-applied local changes.` : `Switched to branch: ${newBranch}`),
      "Could not switch branch"
    );
    if (ok) await this.refresh();
  }

  private async handleCreateBranch(name: string, from: string | null): Promise<void> {
    try {
      await runGitCreateBranch(this.plugin.settings.repoPath, name, from);
      new Notice(`Created and switched to branch: ${name}`);
      await this.refresh();
    } catch (e: unknown) {
      new Notice(`Failed to create branch: ${errorMessage(e)}`, 8000);
    }
  }

  private async handleFetch(): Promise<void> {
    try {
      const { repoPath, githubToken } = this.plugin.settings;
      await gitExec(repoPath, "fetch origin", githubToken);
      new Notice("Fetched.");
      await this.refresh();
    } catch (e: unknown) {
      new Notice(`Fetch failed: ${errorMessage(e)}`, 6000);
    }
  }

  private async handlePush(): Promise<void> {
    const { repoPath, githubToken } = this.plugin.settings;
    const branch = this.gitStatus?.branch;
    if (!branch) return;
    try {
      const pushed = await isBranchPushed(repoPath, branch);
      await runGitPush(repoPath, branch, !pushed, githubToken);
      new Notice("Pushed.");
      await this.refresh();
    } catch (e: unknown) {
      new Notice(`Push failed: ${errorMessage(e)}`, 8000);
    }
  }

  private async openChangedFile(f: ChangedFile): Promise<void> {
    const repoPath = this.plugin.settings.repoPath;
    const filePath = displayPath(f);
    const vaultPath = resolveVaultRelativePath(this.app, repoPath, filePath);
    if (!vaultPath) {
      new Notice("Repo isn't inside this vault — can't open the file in Obsidian.");
      return;
    }

    const file = this.app.vault.getAbstractFileByPath(vaultPath);
    if (!(file instanceof TFile)) {
      new Notice(`Couldn't find "${vaultPath}" in the vault.`);
      return;
    }

    const leaf = this.app.workspace.getLeaf(false);
    await leaf.openFile(file);

    const view = leaf.view instanceof MarkdownView ? leaf.view : null;
    const cm = getMarkdownEditorView(view);
    if (!cm) return;

    await applyDiffHighlight(cm, repoPath, filePath, f.status);
  }

  private handleCommit(changedFiles: ChangedFile[]): void {
    const { repoPath, githubToken } = this.plugin.settings;
    const branch = this.gitStatus?.branch ?? "";
    new CommitModal(this.app, changedFiles, async (files, message, push) => {
      try {
        await runGitAdd(repoPath, files);
        await runGitCommit(repoPath, message);
        if (push) {
          const pushed = await isBranchPushed(repoPath, branch);
          await runGitPush(repoPath, branch, !pushed, githubToken);
          new Notice("Committed and pushed.");
        } else {
          new Notice("Committed.");
        }
        await this.refresh();
      } catch (e: unknown) {
        new Notice(`Commit failed: ${errorMessage(e)}`, 8000);
      }
    }).open();
  }

  private async handleCreatePR(): Promise<void> {
    const { repoPath, repoOwner, repoName, githubToken } = this.plugin.settings;
    const branch = this.gitStatus?.branch;
    const localBranches = this.gitStatus?.localBranches ?? [];

    if (!branch || !repoOwner || !repoName || !githubToken) {
      new Notice("Configure GitHub settings to create a PR.", 5000);
      return;
    }

    if (this.gitStatus?.hasUncommittedChanges) {
      new CommitModal(this.app, this.gitStatus.changedFiles, async (files, message, push) => {
        try {
          await runGitAdd(repoPath, files);
          await runGitCommit(repoPath, message);
          if (push) {
            const pushed = await isBranchPushed(repoPath, branch);
            await runGitPush(repoPath, branch, !pushed, githubToken);
          }
          await this.refresh();
          await this.proceedWithPR(branch, localBranches);
        } catch (e: unknown) {
          new Notice(`Commit failed: ${errorMessage(e)}`, 8000);
        }
      }).open();
      return;
    }

    await this.proceedWithPR(branch, localBranches);
  }

  private async proceedWithPR(branch: string, localBranches: string[]): Promise<void> {
    const { repoPath, repoOwner, repoName, githubToken } = this.plugin.settings;

    const pushed = await isBranchPushed(repoPath, branch);
    if (!pushed) {
      try {
        new Notice("Branch not yet on remote. Pushing…");
        await runGitPush(repoPath, branch, true, githubToken);
        new Notice("Pushed.");
      } catch (e: unknown) {
        new Notice(`Push failed: ${errorMessage(e)}`, 8000);
        return;
      }
    }

    new CreatePRModal(this.app, branch, localBranches, async (title, body, base) => {
      try {
        const url = await createGitHubPR(repoOwner, repoName, githubToken, branch, base, title, body);
        window.open(url, "_blank");
        new Notice("PR created.");
        await this.refresh();
      } catch (e: unknown) {
        new Notice(`Failed to create PR: ${errorMessage(e)}`, 8000);
      }
    }).open();
  }

  private renderPRs(root: HTMLElement): void {
    const s = this.plugin.settings;
    if (!s.githubToken || !s.repoOwner || !s.repoName) {
      root.createDiv("gwt-muted").setText("Add a GitHub token in settings to see PRs.");
      return;
    }

    const visible = s.showDraftPRs ? this.prs : this.prs.filter((pr) => !pr.draft);
    const myPRs = visible.filter((pr) => pr.author === s.githubUsername);
    const reviewRequests = s.enableReviewRequests
      ? visible.filter(
          (pr) =>
            pr.author !== s.githubUsername &&
            pr.requestedReviewers.includes(s.githubUsername)
        )
      : [];
    const otherPRs = visible.filter(
      (pr) =>
        pr.author !== s.githubUsername &&
        !pr.requestedReviewers.includes(s.githubUsername)
    );

    this.renderPRSection(root, `My PRs (${myPRs.length})`, myPRs, "No open PRs");
    if (s.enableReviewRequests) {
      this.renderPRSection(root, `Awaiting My Review (${reviewRequests.length})`, reviewRequests, "None");
    }
    this.renderPRSectionCollapsible(root, `All Open PRs (${otherPRs.length})`, otherPRs, "No other open PRs");
  }

  private renderPRSection(root: HTMLElement, title: string, prs: PullRequest[], emptyText: string): void {
    const section = root.createDiv("gwt-section");
    section.createEl("h5", { text: title });
    if (prs.length === 0) {
      section.createDiv("gwt-empty").setText(emptyText);
    } else {
      prs.forEach((pr) => this.renderPR(section, pr));
    }
  }

  private renderPRSectionCollapsible(root: HTMLElement, title: string, prs: PullRequest[], emptyText: string): void {
    const details = root.createEl("details", { cls: "gwt-section gwt-pr-collapsible" });
    const summary = details.createEl("summary", { cls: "gwt-pr-collapsible-summary" });
    summary.createEl("h5", { text: title });
    if (prs.length === 0) {
      details.createDiv("gwt-empty").setText(emptyText);
    } else {
      prs.forEach((pr) => this.renderPR(details, pr));
    }
  }

  private renderPR(container: HTMLElement, pr: PullRequest): void {
    const s = this.plugin.settings;
    const hasNew = s.enablePRActivityAlerts && this.plugin.hasNewActivity(pr);
    const row = container.createDiv(hasNew ? "gwt-pr gwt-pr-new" : "gwt-pr");

    const link = row.createEl("a", {
      cls: "gwt-pr-link",
      href: pr.url,
      text: `#${pr.number} ${pr.title}`,
    });
    link.addEventListener("click", (e) => {
      e.preventDefault();
      window.open(pr.url, "_blank");
      if (s.enablePRActivityAlerts) {
        this.plugin.markSeen(pr);
        row.removeClass("gwt-pr-new");
        row.querySelector(".gwt-new-badge")?.remove();
      }
    });

    const meta = row.createDiv("gwt-pr-meta");
    meta.createSpan({ text: `@${pr.author}` });
    if (pr.draft) meta.createSpan({ cls: "gwt-draft", text: " · Draft" });
    if (hasNew) meta.createSpan({ cls: "gwt-new-badge", text: " · New activity" });
  }

  private async handlePull(): Promise<void> {
    if (!this.gitStatus) return;
    const { repoPath, githubToken } = this.plugin.settings;

    const ok = await runWithStashFallback(
      repoPath,
      () => runGitPull(repoPath, githubToken),
      (stashed) => (stashed ? "Pulled and re-applied local changes." : "Pull successful."),
      "Pull failed"
    );
    if (ok) await this.refresh();
  }
}

// ── Plugin ───────────────────────────────────────────────────────────────────

export default class GitHubWikiPlugin extends Plugin {
  settings: Settings;
  private pollTimer: number | null = null;
  private fetchTimer: number | null = null;
  private statusBarItem: HTMLElement | null = null;
  private ribbonIcon: HTMLElement | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();

    this.registerView(VIEW_TYPE, (leaf) => new GitHubRepoView(leaf, this));
    this.registerEditorExtension(diffHighlightField);
    this.registerEvent(this.app.workspace.on("file-open", (file) => { void this.handleFileOpen(file); }));

    this.ribbonIcon = this.addRibbonIcon("github", "GitHub Repo", () => { void this.activateView(); });

    this.addSettingTab(new GitHubRepoSettingTab(this.app, this));

    if (this.settings.showStatusBar) {
      this.statusBarItem = this.addStatusBarItem();
      this.statusBarItem.addClass("gwt-status-bar");
      this.statusBarItem.setText("GH ···");
      this.statusBarItem.addEventListener("click", () => { void this.activateView(); });
    }

    this.app.workspace.onLayoutReady(() => {
      void (async () => {
        await this.detectAndCacheIdentity();
        if (this.settings.autoOpenSidebar) await this.activateView();
        this.startPolling();
      })();
    });
  }

  onunload(): void {
    this.stopPolling();
    this.updateFileExplorerBadges(null);
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData() as Partial<Settings>);
    if (!this.settings.seenPRActivity) this.settings.seenPRActivity = {};
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  async detectAndCacheIdentity(): Promise<void> {
    let changed = false;

    if (this.settings.repoPath && (!this.settings.repoOwner || !this.settings.repoName)) {
      try {
        const identity = await detectRepoIdentity(this.settings.repoPath);
        if (identity) {
          this.settings.repoOwner = identity.owner;
          this.settings.repoName = identity.repo;
          changed = true;
        }
      } catch { /* non-fatal */ }
    }

    if (this.settings.githubToken && !this.settings.githubUsername) {
      try {
        this.settings.githubUsername = await detectGitHubUsername(this.settings.githubToken);
        changed = true;
      } catch { /* non-fatal */ }
    }

    if (changed) await this.saveSettings();
  }

  async activateView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getRightLeaf(false) ?? workspace.getLeaf(false);
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    await workspace.revealLeaf(leaf);
  }

  updateRibbonIcon(commitsBehind: number): void {
    if (!this.ribbonIcon) return;
    if (commitsBehind > 0) {
      this.ribbonIcon.addClass("gwt-ribbon-alert");
      this.ribbonIcon.setAttribute("aria-label", `GitHub Repo — ${commitsBehind} commit${commitsBehind !== 1 ? "s" : ""} behind`);
    } else {
      this.ribbonIcon.removeClass("gwt-ribbon-alert");
      this.ribbonIcon.setAttribute("aria-label", "GitHub Repo");
    }
  }

  updateStatusBar(gitStatus: GitStatus | null, prs: PullRequest[]): void {
    if (!this.statusBarItem) return;

    const parts: string[] = [];

    if (this.settings.enableStalenessCheck && gitStatus) {
      parts.push(gitStatus.commitsBehind > 0 ? `⬇${gitStatus.commitsBehind}` : "✓");
      if (gitStatus.hasUncommittedChanges) parts.push(`~${gitStatus.changedFiles.length}`);
    }

    if (this.settings.enablePRDashboard) {
      const myPRs = prs.filter((pr) => pr.author === this.settings.githubUsername).length;
      const reviewReqs = prs.filter(
        (pr) =>
          pr.author !== this.settings.githubUsername &&
          pr.requestedReviewers.includes(this.settings.githubUsername)
      ).length;
      const unread = prs.filter((pr) => this.hasNewActivity(pr)).length;
      if (myPRs > 0) parts.push(`PR:${myPRs}`);
      if (reviewReqs > 0) parts.push(`Rev:${reviewReqs}`);
      if (unread > 0) parts.push(`New:${unread}`);
    }

    this.statusBarItem.setText(parts.length > 0 ? `GH ${parts.join(" · ")}` : "GH ✓");
  }

  private getCachedGitStatus(): GitStatus | null {
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    return leaf ? (leaf.view as GitHubRepoView).gitStatus : null;
  }

  private async handleFileOpen(file: TFile | null): Promise<void> {
    if (!file) return;
    const s = this.settings;
    if (!s.enableStalenessCheck || !s.repoPath) return;

    const gitStatus = this.getCachedGitStatus();
    if (!gitStatus || gitStatus.changedFiles.length === 0) return;

    const changed = gitStatus.changedFiles.find(
      (f) => resolveVaultRelativePath(this.app, s.repoPath, displayPath(f)) === file.path
    );
    if (!changed) return;

    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view || view.file !== file) return;
    const cm = getMarkdownEditorView(view);
    if (!cm) return;

    await applyDiffHighlight(cm, s.repoPath, displayPath(changed), changed.status);
  }

  updateFileExplorerBadges(gitStatus: GitStatus | null): void {
    const explorerLeaf = this.app.workspace.getLeavesOfType("file-explorer")[0];
    const explorer = explorerLeaf ? (explorerLeaf.view as unknown as FileExplorerView) : undefined;
    if (!explorer?.fileItems) return;

    for (const item of Object.values(explorer.fileItems)) {
      const target = item.selfEl ?? item.titleEl ?? item.el;
      target?.querySelector(":scope > .gwt-git-dot")?.remove();
    }

    if (!gitStatus || gitStatus.changedFiles.length === 0) return;

    const markedPaths = new Set<string>();
    for (const f of gitStatus.changedFiles) {
      const vaultPath = resolveVaultRelativePath(this.app, this.settings.repoPath, displayPath(f));
      if (!vaultPath) continue;
      markedPaths.add(vaultPath);
      const parts = vaultPath.split("/");
      for (let i = 1; i < parts.length; i++) markedPaths.add(parts.slice(0, i).join("/"));
    }

    for (const p of markedPaths) {
      const target = explorer.fileItems[p];
      const el = target?.selfEl ?? target?.titleEl ?? target?.el;
      el?.createSpan({ cls: "gwt-git-dot" });
    }
  }

  restartPolling(): void {
    this.stopPolling();
    this.startPolling();
  }

  private startPolling(): void {
    const intervalMs = (this.settings.pollIntervalMinutes || 15) * 60 * 1000;
    this.pollTimer = window.setInterval(() => { void this.refreshView(); }, intervalMs);
    this.fetchTimer = window.setInterval(() => { void this.silentFetchView(); }, 30_000);
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.fetchTimer !== null) {
      window.clearInterval(this.fetchTimer);
      this.fetchTimer = null;
    }
  }

  private async refreshView(): Promise<void> {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      await (leaf.view as GitHubRepoView).refresh();
    }
  }

  private async silentFetchView(): Promise<void> {
    const s = this.settings;
    if (!s.enableStalenessCheck || !s.repoPath) return;
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      const view = leaf.view as GitHubRepoView;
      try {
        view.gitStatus = await fetchGitStatus(s.repoPath, s.trackBranch, s.githubToken);
        view.render();
        this.updateStatusBar(view.gitStatus, view.prs);
        this.updateRibbonIcon(view.gitStatus?.commitsBehind ?? 0);
        this.updateFileExplorerBadges(view.gitStatus);
      } catch { /* non-fatal background fetch */ }
    }
  }

  initSeenActivity(prs: PullRequest[]): void {
    let changed = false;
    for (const pr of prs) {
      if (pr.author !== this.settings.githubUsername) continue;
      if (!(pr.number in this.settings.seenPRActivity)) {
        this.settings.seenPRActivity[pr.number] = pr.updatedAt;
        changed = true;
      }
    }
    if (changed) void this.saveSettings();
  }

  hasNewActivity(pr: PullRequest): boolean {
    if (pr.author !== this.settings.githubUsername) return false;
    const lastSeen = this.settings.seenPRActivity[pr.number];
    if (!lastSeen) return false;
    return pr.updatedAt > lastSeen;
  }

  markSeen(pr: PullRequest): void {
    this.settings.seenPRActivity[pr.number] = pr.updatedAt;
    void this.saveSettings();
  }
}

// ── Conflict resolution modal ─────────────────────────────────────────────────

class ConflictModal extends Modal {
  private conflicts: ConflictFile[];

  constructor(
    app: App,
    private repoPath: string,
    conflicts: ConflictFile[],
    private mergeState: MergeState,
    private onResolved: () => Promise<void>
  ) {
    super(app);
    this.conflicts = conflicts;
  }

  onOpen(): void {
    this.render();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("gwt-modal");
    contentEl.createEl("h3", { text: "Resolve conflicts" });

    if (this.mergeState) {
      const abortRow = contentEl.createDiv("gwt-modal-hint");
      abortRow.setText(
        `A ${this.mergeState} is in progress. Aborting returns the repo to how it was before the ${this.mergeState} started.`
      );
      const abortBtn = contentEl.createEl("button", {
        cls: "mod-warning",
        text: `Abort ${this.mergeState}`,
      });
      abortBtn.addEventListener("click", () => { void this.abort(); });
    }

    const list = contentEl.createDiv("gwt-conflict-list");
    if (this.conflicts.length === 0) {
      list.createDiv("gwt-muted").setText("No unresolved file conflicts.");
    }
    for (const c of this.conflicts) {
      const row = list.createDiv("gwt-conflict-row");
      row.createDiv({ cls: "gwt-conflict-row-path", text: c.path });
      row.createDiv({ cls: "gwt-muted", text: `status: ${c.status}` });

      const btnRow = row.createDiv("gwt-modal-btns");
      const mineBtn = btnRow.createEl("button", {
        cls: "gwt-btn gwt-btn-sm",
        text: c.oursDeleted ? "Keep deleted (mine)" : "Keep mine",
      });
      mineBtn.addEventListener("click", () => { void this.resolve(c, "ours"); });

      const theirsBtn = btnRow.createEl("button", {
        cls: "gwt-btn gwt-btn-sm",
        text: c.theirsDeleted ? "Keep deleted (theirs)" : "Keep theirs",
      });
      theirsBtn.addEventListener("click", () => { void this.resolve(c, "theirs"); });
    }

    const closeBtn = contentEl.createEl("button", { text: "Done" });
    closeBtn.addEventListener("click", () => this.close());
  }

  private async resolve(c: ConflictFile, keep: "ours" | "theirs"): Promise<void> {
    try {
      await resolveConflictFile(this.repoPath, c, keep);
      new Notice(`Resolved ${c.path} (kept ${keep}).`);
      this.conflicts = this.conflicts.filter((x) => x.path !== c.path);
      await this.onResolved();
      if (this.conflicts.length === 0 && !this.mergeState) {
        this.close();
      } else {
        this.render();
      }
    } catch (e: unknown) {
      new Notice(`Failed to resolve ${c.path}: ${errorMessage(e)}`, 8000);
    }
  }

  private async abort(): Promise<void> {
    if (!this.mergeState) return;
    try {
      await abortMergeState(this.repoPath, this.mergeState);
      new Notice(`${this.mergeState} aborted.`);
      this.close();
      await this.onResolved();
    } catch (e: unknown) {
      new Notice(`Failed to abort ${this.mergeState}: ${errorMessage(e)}`, 8000);
    }
  }

  onClose(): void { this.contentEl.empty(); }
}

// ── Stash modal ───────────────────────────────────────────────────────────────

class StashModal extends Modal {
  constructor(
    app: App,
    private repoPath: string,
    private stashes: StashEntry[],
    private onChanged: () => Promise<void>
  ) {
    super(app);
  }

  onOpen(): void {
    this.render();
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("gwt-modal");
    contentEl.createEl("h3", { text: "Stashes in this repo" });

    if (this.stashes.length === 0) {
      contentEl.createDiv("gwt-muted").setText("No stashes.");
      return;
    }

    const list = contentEl.createDiv("gwt-stash-list");
    for (const s of this.stashes) {
      const row = list.createDiv("gwt-stash-entry");
      row.createDiv({ cls: "gwt-stash-entry-header", text: `stash@{${s.index}} — on ${s.branch}` });
      row.createDiv({ cls: "gwt-stash-entry-msg", text: s.message });

      const statEl = row.createDiv({ cls: "gwt-muted gwt-stash-entry-stat", text: "Loading…" });
      void this.loadStat(statEl, s);

      const btnRow = row.createDiv("gwt-modal-btns");
      const applyBtn = btnRow.createEl("button", { cls: "gwt-btn gwt-btn-sm", text: "Apply" });
      applyBtn.addEventListener("click", () => { void this.apply(s); });
      const dropBtn = btnRow.createEl("button", { cls: "gwt-btn gwt-btn-sm mod-warning", text: "Drop" });
      dropBtn.addEventListener("click", () => { void this.drop(s); });
    }
  }

  private async loadStat(statEl: HTMLElement, s: StashEntry): Promise<void> {
    try {
      const stat = await getStashStat(this.repoPath, s.index);
      statEl.setText(stat || "(no file changes)");
    } catch {
      statEl.setText("(unable to load diff)");
    }
  }

  private async apply(s: StashEntry): Promise<void> {
    try {
      await applyStash(this.repoPath, s.index);
      new Notice(`Applied stash@{${s.index}}. Check the sidebar for any conflicts it introduced.`);
      this.close();
      await this.onChanged();
    } catch (e: unknown) {
      new Notice(`Failed to apply stash@{${s.index}}: ${errorMessage(e)}`, 8000);
    }
  }

  private async drop(s: StashEntry): Promise<void> {
    const confirmed = activeWindow.confirm(`Drop stash@{${s.index}} ("${s.message}")? This cannot be easily undone.`);
    if (!confirmed) return;
    try {
      await dropStash(this.repoPath, s.index);
      new Notice(`Dropped stash@{${s.index}}.`);
      this.close();
      await this.onChanged();
    } catch (e: unknown) {
      new Notice(`Failed to drop stash@{${s.index}}: ${errorMessage(e)}`, 8000);
    }
  }

  onClose(): void { this.contentEl.empty(); }
}

// ── Commit modal ─────────────────────────────────────────────────────────────

class CommitModal extends Modal {
  private changedFiles: ChangedFile[];
  private onSubmit: (files: string[], message: string, push: boolean) => Promise<void>;

  constructor(
    app: App,
    changedFiles: ChangedFile[],
    onSubmit: (files: string[], message: string, push: boolean) => Promise<void>
  ) {
    super(app);
    this.changedFiles = changedFiles;
    this.onSubmit = onSubmit;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("gwt-modal");

    contentEl.createEl("h3", { text: "Commit changes" });

    contentEl.createEl("label", { cls: "gwt-modal-label", text: "Stage files" });
    const selectRow = contentEl.createDiv("gwt-modal-select-all");
    const selectAll = selectRow.createEl("a", { text: "Select all" });
    const deselectAll = selectRow.createEl("a", { text: "Deselect all" });

    const fileList = contentEl.createDiv("gwt-modal-file-list");
    const checkboxes: HTMLInputElement[] = [];

    this.changedFiles.forEach((f) => {
      const item = fileList.createDiv("gwt-modal-file-item");
      const cb = item.createEl("input", { type: "checkbox" });
      cb.checked = true;
      checkboxes.push(cb);
      item.createSpan({ cls: `gwt-file-status gwt-status-${f.status.replace("?", "untracked")}`, text: f.status });
      item.createSpan({ cls: "gwt-file-path", text: f.path });
      item.addEventListener("click", (e) => { if (e.target !== cb) cb.checked = !cb.checked; });
    });

    selectAll.addEventListener("click", () => checkboxes.forEach((cb) => (cb.checked = true)));
    deselectAll.addEventListener("click", () => checkboxes.forEach((cb) => (cb.checked = false)));

    contentEl.createEl("label", { cls: "gwt-modal-label", text: "Commit message" });
    const textarea = contentEl.createEl("textarea", { cls: "gwt-modal-textarea" });
    textarea.rows = 3;
    textarea.placeholder = "feat: describe your changes";

    const btnRow = contentEl.createDiv("gwt-modal-btns");
    const commitBtn = btnRow.createEl("button", { cls: "mod-cta", text: "Commit" });
    const commitPushBtn = btnRow.createEl("button", { text: "Commit & Push" });
    const cancelBtn = btnRow.createEl("button", { text: "Cancel" });

    const submit = async (push: boolean) => {
      const selected = this.changedFiles
        .filter((_, i) => checkboxes[i].checked)
        .map((f) => f.path);
      const message = textarea.value.trim();
      if (selected.length === 0) { new Notice("Select at least one file."); return; }
      if (!message) { textarea.focus(); new Notice("Enter a commit message."); return; }
      commitBtn.disabled = true;
      commitPushBtn.disabled = true;
      this.close();
      await this.onSubmit(selected, message, push);
    };

    commitBtn.addEventListener("click", () => { void submit(false); });
    commitPushBtn.addEventListener("click", () => { void submit(true); });
    cancelBtn.addEventListener("click", () => this.close());

    window.setTimeout(() => textarea.focus(), 50);
  }

  onClose(): void { this.contentEl.empty(); }
}

// ── Create PR modal ───────────────────────────────────────────────────────────

class CreatePRModal extends Modal {
  private currentBranch: string;
  private availableBranches: string[];
  private onSubmit: (title: string, body: string, base: string) => Promise<void>;

  constructor(
    app: App,
    currentBranch: string,
    availableBranches: string[],
    onSubmit: (title: string, body: string, base: string) => Promise<void>
  ) {
    super(app);
    this.currentBranch = currentBranch;
    this.availableBranches = availableBranches;
    this.onSubmit = onSubmit;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("gwt-modal");

    contentEl.createEl("h3", { text: "Create pull request" });

    const baseRow = contentEl.createDiv("gwt-modal-row");
    baseRow.createEl("label", { cls: "gwt-modal-label", text: "Base branch" });
    const baseSelect = baseRow.createEl("select", { cls: "gwt-modal-select" });
    const defaultBase = detectDefaultBranch(
      this.availableBranches.filter((b) => b !== this.currentBranch)
    );
    this.availableBranches
      .filter((b) => b !== this.currentBranch)
      .forEach((b) => {
        const opt = baseSelect.createEl("option", { text: b, value: b });
        if (b === defaultBase) opt.selected = true;
      });

    const hint = contentEl.createEl("p", { cls: "gwt-modal-from-hint" });
    const updateHint = () => {
      hint.setText(`${this.currentBranch}  →  ${baseSelect.value}`);
    };
    updateHint();
    baseSelect.addEventListener("change", updateHint);

    const titleRow = contentEl.createDiv("gwt-modal-row");
    titleRow.createEl("label", { cls: "gwt-modal-label", text: "Title" });
    const titleInput = titleRow.createEl("input", { cls: "gwt-modal-input", type: "text" });
    titleInput.value = branchToPRTitle(this.currentBranch);

    const bodyRow = contentEl.createDiv("gwt-modal-row");
    bodyRow.createEl("label", { cls: "gwt-modal-label", text: "Description (optional)" });
    const bodyTextarea = bodyRow.createEl("textarea", { cls: "gwt-modal-textarea" });
    bodyTextarea.rows = 4;
    bodyTextarea.placeholder = "Describe your changes…";

    const btnRow = contentEl.createDiv("gwt-modal-btns");
    const createBtn = btnRow.createEl("button", { cls: "mod-cta", text: "Create PR" });
    const cancelBtn = btnRow.createEl("button", { text: "Cancel" });

    const submit = async () => {
      const title = titleInput.value.trim();
      if (!title) { titleInput.focus(); return; }
      createBtn.disabled = true;
      createBtn.setText("Creating…");
      this.close();
      await this.onSubmit(title, bodyTextarea.value.trim(), baseSelect.value);
    };

    createBtn.addEventListener("click", () => { void submit(); });
    cancelBtn.addEventListener("click", () => this.close());
    titleInput.addEventListener("keydown", (e) => { if (e.key === "Enter") void submit(); });

    window.setTimeout(() => titleInput.focus(), 50);
  }

  onClose(): void { this.contentEl.empty(); }
}

// ── New branch modal ─────────────────────────────────────────────────────────

function sanitizeBranchName(raw: string): string {
  let s = raw;
  // Replace whitespace and common separators with dashes
  s = s.replace(/[\s]+/g, "-");
  // Remove characters git forbids: ~ ^ : ? * [ \
  s = s.replace(/[~^:?*[\\]+/g, "");
  // Remove DEL (0x7f) and ASCII control characters (0x00-0x1f)
  s = s.split("").filter(c => { const code = c.charCodeAt(0); return code > 0x1f && code !== 0x7f; }).join("");
  // @{ is forbidden as a sequence
  s = s.replace(/@\{/g, "");
  // Lone @ as the whole name is forbidden — handled below
  // Collapse consecutive dots and slashes
  s = s.replace(/\.{2,}/g, ".");
  s = s.replace(/\/{2,}/g, "/");
  // No component may start with a dot
  s = s.replace(/(^|\/)\.+/g, "$1");
  // No component may end with .lock
  s = s.replace(/\.lock($|\/)/g, "$1");
  // Strip leading/trailing dashes, dots, slashes
  s = s.replace(/^[-./]+/, "").replace(/[-./]+$/, "");
  return s;
}

class NewBranchModal extends Modal {
  private currentBranch: string;
  private sourceBranch: string | null;
  private availableBranches: string[];
  private onSubmit: (name: string, from: string | null) => Promise<void>;

  constructor(
    app: App,
    currentBranch: string,
    sourceBranch: string | null,
    availableBranches: string[],
    onSubmit: (name: string, from: string | null) => Promise<void>
  ) {
    super(app);
    this.currentBranch = currentBranch;
    this.sourceBranch = sourceBranch;
    this.availableBranches = availableBranches;
    this.onSubmit = onSubmit;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("gwt-modal");

    const fromPicker = this.sourceBranch !== null;

    contentEl.createEl("h3", {
      text: fromPicker ? "Create new branch from…" : "Create new branch",
    });

    if (fromPicker) {
      const row = contentEl.createDiv("gwt-modal-row");
      row.createEl("label", { cls: "gwt-modal-label", text: "Source branch" });
      const select = row.createEl("select", { cls: "gwt-modal-select" });
      this.availableBranches.forEach((b) => {
        const opt = select.createEl("option", { text: b, value: b });
        if (b === this.sourceBranch) opt.selected = true;
      });
      select.addEventListener("change", () => { this.sourceBranch = select.value; });
    } else {
      contentEl.createEl("p", {
        cls: "gwt-modal-hint",
        text: `From: ${this.currentBranch}`,
      });
    }

    const nameRow = contentEl.createDiv("gwt-modal-row");
    nameRow.createEl("label", { cls: "gwt-modal-label", text: "Branch name" });
    const input = nameRow.createEl("input", { cls: "gwt-modal-input", type: "text" });
    input.placeholder = "feature/my-branch";
    const sanitizedHint = nameRow.createEl("p", { cls: "gwt-branch-sanitized-hint gwt-hidden" });

    const updateHint = () => {
      const raw = input.value;
      const sanitized = sanitizeBranchName(raw);
      if (raw && sanitized !== raw) {
        sanitizedHint.setText(`Will be created as: ${sanitized}`);
        sanitizedHint.removeClass("gwt-hidden");
      } else {
        sanitizedHint.addClass("gwt-hidden");
      }
    };
    input.addEventListener("input", updateHint);

    const btnRow = contentEl.createDiv("gwt-modal-btns");
    const createBtn = btnRow.createEl("button", { cls: "mod-cta", text: "Create branch" });
    const cancelBtn = btnRow.createEl("button", { text: "Cancel" });

    const submit = async () => {
      const sanitized = sanitizeBranchName(input.value.trim());
      if (!sanitized) { input.focus(); return; }
      createBtn.disabled = true;
      createBtn.setText("Creating…");
      this.close();
      await this.onSubmit(sanitized, this.sourceBranch);
    };

    createBtn.addEventListener("click", () => { void submit(); });
    cancelBtn.addEventListener("click", () => this.close());
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") void submit();
      if (e.key === "Escape") this.close();
    });

    window.setTimeout(() => input.focus(), 50);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

// ── Settings tab ─────────────────────────────────────────────────────────────

class GitHubRepoSettingTab extends PluginSettingTab {
  plugin: GitHubWikiPlugin;
  private detectedRepoEl: HTMLElement | null = null;
  private detectedUserEl: HTMLElement | null = null;

  constructor(app: App, plugin: GitHubWikiPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName("Connection").setHeading();

    new Setting(containerEl)
      .setName("Local repo path")
      .setDesc("Absolute path to your local clone of the repo")
      .addText((t) =>
        t
          .setPlaceholder("/Users/you/my-repo")
          .setValue(this.plugin.settings.repoPath)
          .onChange(async (v) => {
            this.plugin.settings.repoPath = v;
            this.plugin.settings.repoOwner = "";
            this.plugin.settings.repoName = "";
            await this.plugin.saveSettings();
            await this.plugin.detectAndCacheIdentity();
            this.updateDetectedInfo();
          })
      )
      .addButton((btn) =>
        btn.setButtonText("Browse…").onClick(async () => {
          const folder = await showFolderPicker();
          if (!folder) return;
          this.plugin.settings.repoPath = folder;
          this.plugin.settings.repoOwner = "";
          this.plugin.settings.repoName = "";
          await this.plugin.saveSettings();
          await this.plugin.detectAndCacheIdentity();
          this.updateDetectedInfo();
        })
      );

    new Setting(containerEl)
      .setName("GitHub personal access token")
      .setDesc("Classic PAT with repo scope")
      .addText((t) => {
        t
          .setPlaceholder("ghp_…")
          .setValue(this.plugin.settings.githubToken)
          .onChange(async (v) => {
            this.plugin.settings.githubToken = v;
            this.plugin.settings.githubUsername = "";
            await this.plugin.saveSettings();
            await this.plugin.detectAndCacheIdentity();
            this.updateDetectedInfo();
          });
        t.inputEl.type = "password";
      });

    const s = this.plugin.settings;
    this.detectedRepoEl = containerEl.createEl("p", {
      cls: "setting-item-description",
      text: s.repoOwner && s.repoName ? `Detected repo: ${s.repoOwner}/${s.repoName}` : "",
    });
    this.detectedUserEl = containerEl.createEl("p", {
      cls: "setting-item-description",
      text: s.githubUsername ? `Detected GitHub user: @${s.githubUsername}` : "",
    });

    new Setting(containerEl).setName("Features").setHeading();

    new Setting(containerEl)
      .setName("Staleness check")
      .setDesc("Check if your local repo is behind the remote and offer to pull")
      .addToggle((t) => t.setValue(s.enableStalenessCheck).onChange(async (v) => { this.plugin.settings.enableStalenessCheck = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("PR dashboard")
      .setDesc("Show open pull requests in the sidebar")
      .addToggle((t) => t.setValue(s.enablePRDashboard).onChange(async (v) => { this.plugin.settings.enablePRDashboard = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("PR activity alerts")
      .setDesc("Highlight your PRs that have new comments or reviews since you last opened them")
      .addToggle((t) => t.setValue(s.enablePRActivityAlerts).onChange(async (v) => { this.plugin.settings.enablePRActivityAlerts = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("Review requests")
      .setDesc("Show a section for PRs where you are a requested reviewer")
      .addToggle((t) => t.setValue(s.enableReviewRequests).onChange(async (v) => { this.plugin.settings.enableReviewRequests = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl).setName("Display").setHeading();

    new Setting(containerEl)
      .setName("Status bar item")
      .setDesc("Show a compact summary in the Obsidian status bar (restart plugin to apply)")
      .addToggle((t) => t.setValue(s.showStatusBar).onChange(async (v) => { this.plugin.settings.showStatusBar = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("Auto-open sidebar on startup")
      .setDesc("Open the GitHub Repo panel automatically when Obsidian launches")
      .addToggle((t) => t.setValue(s.autoOpenSidebar).onChange(async (v) => { this.plugin.settings.autoOpenSidebar = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl)
      .setName("Show draft PRs")
      .setDesc("Include draft pull requests in the PR list")
      .addToggle((t) => t.setValue(s.showDraftPRs).onChange(async (v) => { this.plugin.settings.showDraftPRs = v; await this.plugin.saveSettings(); }));

    new Setting(containerEl).setName("Advanced").setHeading();

    new Setting(containerEl)
      .setName("Poll interval (minutes)")
      .setDesc("How often to check for updates (default: 15)")
      .addText((t) =>
        t
          .setPlaceholder("15")
          .setValue(String(s.pollIntervalMinutes))
          .onChange(async (v) => {
            const n = parseInt(v, 10);
            if (!isNaN(n) && n > 0) {
              this.plugin.settings.pollIntervalMinutes = n;
              await this.plugin.saveSettings();
              this.plugin.restartPolling();
            }
          })
      );

    new Setting(containerEl)
      .setName("Track branch")
      .setDesc("Remote branch to compare against (e.g. main). Leave empty to use your current branch.")
      .addText((t) =>
        t
          .setPlaceholder("main")
          .setValue(s.trackBranch)
          .onChange(async (v) => {
            this.plugin.settings.trackBranch = v.trim();
            await this.plugin.saveSettings();
          })
      );
  }

  getSettingDefinitions(): SettingDefinitionItem[] {
    const s = this.plugin.settings;
    return [
      {
        type: "group",
        heading: "Connection",
        items: [
          {
            name: "Local repo path",
            desc: "Absolute path to your local clone of the repo",
            render: (setting: Setting) => {
              setting
                .addText((t) =>
                  t
                    .setPlaceholder("/Users/you/my-repo")
                    .setValue(s.repoPath)
                    .onChange(async (v) => {
                      this.plugin.settings.repoPath = v;
                      this.plugin.settings.repoOwner = "";
                      this.plugin.settings.repoName = "";
                      await this.plugin.saveSettings();
                      await this.plugin.detectAndCacheIdentity();
                      this.updateDetectedInfo();
                    })
                )
                .addButton((btn) =>
                  btn.setButtonText("Browse…").onClick(async () => {
                    const folder = await showFolderPicker();
                    if (!folder) return;
                    this.plugin.settings.repoPath = folder;
                    this.plugin.settings.repoOwner = "";
                    this.plugin.settings.repoName = "";
                    await this.plugin.saveSettings();
                    await this.plugin.detectAndCacheIdentity();
                    this.updateDetectedInfo();
                  })
                );
            },
          },
          {
            name: "GitHub personal access token",
            desc: "Classic PAT with repo scope",
            render: (setting: Setting) => {
              setting.addText((t) => {
                t.setPlaceholder("ghp_…")
                  .setValue(s.githubToken)
                  .onChange(async (v) => {
                    this.plugin.settings.githubToken = v;
                    this.plugin.settings.githubUsername = "";
                    await this.plugin.saveSettings();
                    await this.plugin.detectAndCacheIdentity();
                    this.updateDetectedInfo();
                  });
                t.inputEl.type = "password";
              });
            },
          },
          {
            name: "",
            render: (setting: Setting) => {
              setting.settingEl.empty();
              this.detectedRepoEl = setting.settingEl.createEl("p", {
                cls: "setting-item-description",
                text: s.repoOwner && s.repoName ? `Detected repo: ${s.repoOwner}/${s.repoName}` : "",
              });
            },
          },
          {
            name: "",
            render: (setting: Setting) => {
              setting.settingEl.empty();
              this.detectedUserEl = setting.settingEl.createEl("p", {
                cls: "setting-item-description",
                text: s.githubUsername ? `Detected GitHub user: @${s.githubUsername}` : "",
              });
            },
          },
        ],
      },
      {
        type: "group",
        heading: "Features",
        items: [
          {
            name: "Staleness check",
            desc: "Check if your local repo is behind the remote and offer to pull",
            control: { type: "toggle", key: "enableStalenessCheck" },
          },
          {
            name: "PR dashboard",
            desc: "Show open pull requests in the sidebar",
            control: { type: "toggle", key: "enablePRDashboard" },
          },
          {
            name: "PR activity alerts",
            desc: "Highlight your PRs that have new comments or reviews since you last opened them",
            control: { type: "toggle", key: "enablePRActivityAlerts" },
          },
          {
            name: "Review requests",
            desc: "Show a section for PRs where you are a requested reviewer",
            control: { type: "toggle", key: "enableReviewRequests" },
          },
        ],
      },
      {
        type: "group",
        heading: "Display",
        items: [
          {
            name: "Status bar item",
            desc: "Show a compact summary in the Obsidian status bar (restart plugin to apply)",
            control: { type: "toggle", key: "showStatusBar" },
          },
          {
            name: "Auto-open sidebar on startup",
            desc: "Open the GitHub Repo panel automatically when Obsidian launches",
            control: { type: "toggle", key: "autoOpenSidebar" },
          },
          {
            name: "Show draft PRs",
            desc: "Include draft pull requests in the PR list",
            control: { type: "toggle", key: "showDraftPRs" },
          },
        ],
      },
      {
        type: "group",
        heading: "Advanced",
        items: [
          {
            name: "Poll interval (minutes)",
            desc: "How often to check for updates (default: 15)",
            control: {
              type: "number",
              key: "pollIntervalMinutes",
              placeholder: "15",
              min: 1,
              step: 1,
              validate: (v: number) =>
                Number.isInteger(v) && v > 0 ? undefined : "Enter a whole number greater than 0",
            },
          },
          {
            name: "Track branch",
            desc: "Remote branch to compare against (e.g. main). Leave empty to use your current branch.",
            control: { type: "text", key: "trackBranch", placeholder: "main" },
          },
        ],
      },
    ];
  }

  // Bypasses PluginSettingTab's inherited setControlValue (Obsidian 1.13.0+) rather than
  // calling through to it, so this plugin's declared minAppVersion can stay below 1.13.0.
  async setControlValue(key: string, value: unknown): Promise<void> {
    const v = key === "trackBranch" && typeof value === "string" ? value.trim() : value;
    (this.plugin.settings as unknown as Record<string, unknown>)[key] = v;
    await this.plugin.saveSettings();
    if (key === "pollIntervalMinutes") this.plugin.restartPolling();
  }

  private updateDetectedInfo(): void {
    const s = this.plugin.settings;
    if (this.detectedRepoEl) {
      this.detectedRepoEl.setText(
        s.repoOwner && s.repoName ? `Detected repo: ${s.repoOwner}/${s.repoName}` : ""
      );
    }
    if (this.detectedUserEl) {
      this.detectedUserEl.setText(
        s.githubUsername ? `Detected GitHub user: @${s.githubUsername}` : ""
      );
    }
  }
}
