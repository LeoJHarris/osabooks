/**
 * Public Feedback, Bug Reports, Roadmap & Changelog portal (/feedback/).
 *
 * Publicly readable via Supabase anon RPCs; posting, upvoting, and commenting
 * require an OsaBooks account (Supabase Auth, shared with the main app).
 * Site admins (site_admin_ok()) get status triage, GitHub Issue sync, and
 * moderation controls.
 */
import {
  currentSession,
  freshToken,
  rpc,
  sessionFromUrl,
  signIn,
  signInWithGoogle,
  signOut,
  signUp,
  takeAuthError,
  wireCloudIdleTimeout,
} from "../cloud.js";
import { CLOUD, cloudConfigured } from "../cloud-config.js";
import {
  buildGithubIssueUrl,
  formatShortDate,
  KIND_LABELS,
  STATUS_LABELS,
  type FeedbackKind,
  type FeedbackStatus,
} from "./github-sync.js";

const GITHUB_REPO = "hidicker/osabooks";

interface FeedbackPost {
  id: string;
  kind: FeedbackKind;
  status: FeedbackStatus;
  title: string;
  body: string;
  author_name: string;
  app_context: string;
  github_issue_number: number | null;
  github_issue_url: string;
  hidden: boolean;
  vote_count: number;
  comment_count: number;
  voted_by_me: boolean;
  is_mine: boolean;
  shipped_at: string | null;
  created_at: string;
  updated_at: string;
}

interface FeedbackComment {
  id: string;
  author_name: string;
  body: string;
  is_official: boolean;
  is_mine: boolean;
  hidden: boolean;
  created_at: string;
}

type TabKey = "feedback" | "roadmap" | "changelog" | "mine";

let activeTab: TabKey = "feedback";
let filterKind = "";
let searchQuery = "";
let sortBy: "votes" | "newest" = "votes";
let isAdmin = false;
let posts: FeedbackPost[] = [];
let openPostId: string | null = null;
let pendingAfterAuth: (() => void) | null = null;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showBanner(message: string, ok = false): void {
  const banner = document.getElementById("fb-banner");
  if (!banner) return;
  if (!message) {
    banner.hidden = true;
    banner.textContent = "";
    return;
  }
  banner.className = ok ? "fb-banner ok" : "fb-banner";
  banner.textContent = message;
  banner.hidden = false;
}

/**
 * Call a Supabase RPC as either the signed-in user (via cloud.ts rpc()) or
 * anonymously (using the public publishable key) for public read views.
 */
async function callPublicOrAuthedRpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  if (!cloudConfigured()) {
    throw new Error("Cloud feedback board is not configured in this build.");
  }
  const session = currentSession();
  if (session !== null) {
    const res = await rpc<T>(name, args);
    if (res !== null) return res;
  }
  const headers: Record<string, string> = {
    apikey: CLOUD.publishableKey,
    "content-type": "application/json",
  };
  if (session !== null) {
    headers["authorization"] = `Bearer ${session.accessToken}`;
  }
  const response = await fetch(`${CLOUD.url}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers,
    body: JSON.stringify(args),
  });
  if (!response.ok) {
    let msg = `Request failed (${response.status})`;
    try {
      const err = (await response.json()) as { message?: string; hint?: string };
      if (err.message) msg = err.message;
    } catch {
      // ignore non-JSON error
    }
    throw new Error(msg);
  }
  return (await response.json()) as T;
}

async function callAuthedRpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const token = await freshToken();
  if (token === null) throw new Error("Sign in first.");
  const response = await fetch(`${CLOUD.url}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: CLOUD.publishableKey,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(args),
  });
  if (!response.ok) {
    let msg = `Request failed (${response.status})`;
    try {
      const err = (await response.json()) as { message?: string };
      if (err.message) msg = err.message;
    } catch {
      // ignore
    }
    throw new Error(msg);
  }
  return (await response.json()) as T;
}

function updateHeaderAuth(): void {
  const session = currentSession();
  const pill = document.getElementById("fb-user-pill");
  const signInBtn = document.getElementById("fb-signin-btn");
  const signOutBtn = document.getElementById("fb-signout-btn");
  const mineTab = document.getElementById("fb-tab-mine");

  if (session !== null) {
    if (pill) {
      const localPart = session.email.split("@")[0] ?? session.email;
      pill.textContent = isAdmin ? `${localPart} · Admin` : localPart;
      pill.hidden = false;
    }
    if (signInBtn) signInBtn.hidden = true;
    if (signOutBtn) signOutBtn.hidden = false;
    if (mineTab) mineTab.hidden = false;
  } else {
    if (pill) pill.hidden = true;
    if (signInBtn) signInBtn.hidden = false;
    if (signOutBtn) signOutBtn.hidden = true;
    if (mineTab) mineTab.hidden = true;
    if (activeTab === "mine") activeTab = "feedback";
  }
}

async function refreshAdminStatus(): Promise<void> {
  if (currentSession() === null) {
    isAdmin = false;
    return;
  }
  try {
    isAdmin = (await callAuthedRpc<boolean>("feedback_is_admin", {})) === true;
  } catch {
    isAdmin = false;
  }
}

async function loadPosts(): Promise<void> {
  try {
    const data = await callPublicOrAuthedRpc<FeedbackPost[]>("feedback_list", {
      p_kind: null,
      p_status: null,
      p_search: null,
    });
    posts = Array.isArray(data) ? data : [];
    showBanner("");
  } catch (err) {
    posts = [];
    const msg = err instanceof Error ? err.message : String(err);
    showBanner(
      /could not find the function|does not exist/i.test(msg)
        ? "The feedback tables are being set up on the server. Please check back shortly."
        : `Could not load feedback: ${msg}`,
    );
  }
  renderStats();
  renderMain();
}

function renderStats(): void {
  const wrap = document.getElementById("fb-stats");
  if (!wrap) return;
  wrap.textContent = "";
  const visible = posts.filter((p) => !p.hidden);
  const items: [number, string][] = [
    [visible.filter((p) => p.status !== "shipped" && p.status !== "declined").length, "Open"],
    [visible.filter((p) => p.status === "planned" || p.status === "in_progress").length, "On roadmap"],
    [visible.filter((p) => p.status === "shipped").length, "Shipped"],
  ];
  for (const [count, label] of items) {
    const box = el("div", "fb-stat");
    box.append(el("strong", "", String(count)), el("span", "", label));
    wrap.append(box);
  }
}

function filteredPosts(): FeedbackPost[] {
  const q = searchQuery.trim().toLowerCase();
  const list = posts.filter((p) => {
    if (activeTab === "mine" && !p.is_mine) return false;
    if (filterKind && p.kind !== filterKind) return false;
    if (q && !p.title.toLowerCase().includes(q) && !p.body.toLowerCase().includes(q)) return false;
    return true;
  });
  return list.sort((a, b) => {
    if (sortBy === "newest") return b.created_at.localeCompare(a.created_at);
    return b.vote_count - a.vote_count || b.created_at.localeCompare(a.created_at);
  });
}

function createVoteButton(post: FeedbackPost): HTMLButtonElement {
  const btn = el("button", `fb-vote${post.voted_by_me ? " voted" : ""}`);
  btn.type = "button";
  btn.setAttribute("aria-pressed", String(post.voted_by_me));
  btn.setAttribute("aria-label", `${post.voted_by_me ? "Remove upvote" : "Upvote"} (${post.vote_count})`);
  btn.append(el("span", "fb-vote-arrow", "▲"), el("span", "fb-vote-count", String(post.vote_count)));
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    void handleToggleVote(post);
  });
  return btn;
}

function renderPostCard(post: FeedbackPost): HTMLElement {
  const card = el("article", `fb-card${post.hidden ? " is-hidden" : ""}`);
  card.append(createVoteButton(post));

  const body = el("div", "fb-card-body");
  const titleBtn = el("button", "fb-card-title", post.title);
  titleBtn.type = "button";
  titleBtn.addEventListener("click", () => void openDetailModal(post.id));
  body.append(titleBtn);

  if (post.body) {
    body.append(el("p", "fb-card-excerpt", post.body));
  }

  const meta = el("div", "fb-meta");
  meta.append(el("span", `fb-badge kind-${post.kind}`, KIND_LABELS[post.kind] ?? post.kind));
  meta.append(el("span", `fb-badge status-${post.status}`, STATUS_LABELS[post.status] ?? post.status));
  if (post.hidden) meta.append(el("span", "fb-badge", "Hidden"));
  if (post.github_issue_number !== null) {
    const gh = el("a", "fb-gh-link", `GitHub #${post.github_issue_number}`);
    gh.href = post.github_issue_url || `https://github.com/${GITHUB_REPO}/issues/${post.github_issue_number}`;
    gh.target = "_blank";
    gh.rel = "noopener";
    gh.addEventListener("click", (e) => e.stopPropagation());
    meta.append(gh);
  }
  meta.append(el("span", "", `${post.comment_count} comment${post.comment_count === 1 ? "" : "s"}`));
  meta.append(el("span", "", `· ${post.author_name || "OsaBooks user"} · ${formatShortDate(post.created_at)}`));
  body.append(meta);
  card.append(body);
  return card;
}

function renderRoadmap(container: HTMLElement): void {
  const board = el("div", "fb-roadmap");
  const cols: [FeedbackStatus, string][] = [
    ["planned", "Planned"],
    ["in_progress", "In progress"],
    ["shipped", "Shipped"],
  ];
  for (const [status, heading] of cols) {
    const col = el("div", "fb-col");
    const items = posts
      .filter((p) => !p.hidden && p.status === status)
      .sort((a, b) => b.vote_count - a.vote_count || b.created_at.localeCompare(a.created_at));
    const head = el("div", "fb-col-head");
    head.append(el("h2", "", heading), el("span", "fb-badge", String(items.length)));
    col.append(head);

    const list = el("div", "fb-col-list");
    if (items.length === 0) {
      list.append(el("p", "fb-empty", "Nothing here yet."));
    } else {
      for (const post of items) {
        const mini = el("div", "fb-mini-card");
        mini.append(el("div", "fb-mini-title", post.title));
        const meta = el("div", "fb-mini-meta");
        meta.append(
          el("span", `fb-badge kind-${post.kind}`, KIND_LABELS[post.kind]),
          el("span", "", `▲ ${post.vote_count}`),
        );
        mini.append(meta);
        mini.addEventListener("click", () => void openDetailModal(post.id));
        list.append(mini);
      }
    }
    col.append(list);
    board.append(col);
  }
  container.append(board);
}

function renderChangelog(container: HTMLElement): void {
  const shipped = posts
    .filter((p) => !p.hidden && p.status === "shipped")
    .sort((a, b) => (b.shipped_at ?? b.updated_at).localeCompare(a.shipped_at ?? a.updated_at));
  if (shipped.length === 0) {
    container.append(el("p", "fb-empty", "Shipped items will appear here as they go live."));
    return;
  }
  for (const post of shipped) {
    const item = el("article", "fb-changelog-item");
    item.append(el("div", "fb-changelog-date", `Shipped ${formatShortDate(post.shipped_at ?? post.updated_at)}`));
    item.append(el("h3", "", post.title));
    if (post.body) item.append(el("p", "", post.body));
    const meta = el("div", "fb-meta");
    meta.append(el("span", `fb-badge kind-${post.kind}`, KIND_LABELS[post.kind]));
    if (post.github_issue_number !== null) {
      const gh = el("a", "fb-gh-link", `GitHub #${post.github_issue_number}`);
      gh.href = post.github_issue_url || `https://github.com/${GITHUB_REPO}/issues/${post.github_issue_number}`;
      gh.target = "_blank";
      gh.rel = "noopener";
      meta.append(gh);
    }
    const open = el("button", "fb-btn small", "View discussion");
    open.type = "button";
    open.addEventListener("click", () => void openDetailModal(post.id));
    meta.append(open);
    item.append(meta);
    container.append(item);
  }
}

function renderMain(): void {
  const container = document.getElementById("fb-content");
  const controls = document.getElementById("fb-controls");
  if (!container) return;
  container.textContent = "";

  if (controls) {
    controls.hidden = activeTab === "roadmap" || activeTab === "changelog";
  }

  if (activeTab === "roadmap") {
    renderRoadmap(container);
    return;
  }
  if (activeTab === "changelog") {
    renderChangelog(container);
    return;
  }

  const list = filteredPosts();
  if (list.length === 0) {
    container.append(
      el(
        "p",
        "fb-empty",
        activeTab === "mine"
          ? "You haven't posted any feedback yet. Click + New post to share an idea or report a bug."
          : "No matching posts yet. Be the first to share an idea or report a bug!",
      ),
    );
    return;
  }

  const stack = el("div", "fb-list");
  for (const post of list) stack.append(renderPostCard(post));
  container.append(stack);
}

function closeModal(): void {
  const backdrop = document.getElementById("fb-modal-backdrop");
  const modal = document.getElementById("fb-modal");
  if (backdrop) backdrop.hidden = true;
  if (modal) modal.textContent = "";
  openPostId = null;
}

function openModal(titleText: string): HTMLElement {
  const backdrop = document.getElementById("fb-modal-backdrop")!;
  const modal = document.getElementById("fb-modal")!;
  modal.textContent = "";
  const head = el("div", "fb-modal-head");
  const h2 = el("h2", "", titleText);
  h2.id = "fb-modal-title";
  const closeBtn = el("button", "fb-close", "×");
  closeBtn.type = "button";
  closeBtn.setAttribute("aria-label", "Close");
  closeBtn.addEventListener("click", closeModal);
  head.append(h2, closeBtn);
  modal.append(head);
  backdrop.hidden = false;
  return modal;
}

function requireAuth(action: () => void): void {
  if (currentSession() !== null) {
    action();
    return;
  }
  pendingAfterAuth = action;
  openAuthModal();
}

function openAuthModal(): void {
  const modal = openModal("Sign in with your OsaBooks account");
  let mode: "signin" | "signup" = "signin";

  const intro = el(
    "p",
    "fb-subtitle",
    "Anyone can browse feedback and the roadmap. Sign in with your OsaBooks account to vote, comment, or submit requests — no GitHub account needed.",
  );
  intro.style.marginBottom = "14px";
  modal.append(intro);

  const googleBtn = el("button", "fb-btn fb-google-btn", "Continue with Google");
  googleBtn.type = "button";
  googleBtn.addEventListener("click", () => {
    googleBtn.disabled = true;
    errBox.hidden = true;
    errBox.className = "fb-banner";
    void signInWithGoogle().then(() => {
      const problem = takeAuthError();
      if (problem !== null) {
        errBox.textContent = problem;
        errBox.hidden = false;
        googleBtn.disabled = false;
      }
    });
  });
  modal.append(googleBtn, el("div", "fb-auth-divider", "or with email"));

  const errBox = el("div", "fb-banner");
  errBox.hidden = true;
  modal.append(errBox);

  const form = document.createElement("form");
  const emailField = el("div", "fb-field");
  const emailInput = document.createElement("input");
  emailInput.type = "email";
  emailInput.required = true;
  emailInput.autocomplete = "email";
  emailInput.placeholder = "you@example.com";
  emailField.append(el("label", "", "Email"), emailInput);

  const passField = el("div", "fb-field");
  const passInput = document.createElement("input");
  passInput.type = "password";
  passInput.required = true;
  passInput.minLength = 8;
  passInput.autocomplete = "current-password";
  passInput.placeholder = "Password";
  passField.append(el("label", "", "Password"), passInput);

  const actions = el("div", "fb-modal-actions");
  const toggleBtn = el("button", "fb-btn", "Create account instead");
  toggleBtn.type = "button";
  const submitBtn = el("button", "fb-btn primary", "Sign in");
  submitBtn.type = "submit";
  actions.append(toggleBtn, submitBtn);

  toggleBtn.addEventListener("click", () => {
    mode = mode === "signin" ? "signup" : "signin";
    submitBtn.textContent = mode === "signin" ? "Sign in" : "Create account";
    toggleBtn.textContent = mode === "signin" ? "Create account instead" : "Sign in instead";
    passInput.autocomplete = mode === "signin" ? "current-password" : "new-password";
    errBox.hidden = true;
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errBox.className = "fb-banner";
    errBox.hidden = true;
    submitBtn.disabled = true;
    try {
      if (mode === "signin") {
        const res = await signIn(emailInput.value.trim(), passInput.value);
        if (!res.ok) {
          errBox.textContent = res.why;
          errBox.hidden = false;
          return;
        }
      } else {
        const res = await signUp(emailInput.value.trim(), passInput.value);
        if (!res.ok) {
          errBox.textContent = res.why;
          errBox.hidden = false;
          return;
        }
        if (res.confirm) {
          errBox.className = "fb-banner ok";
          errBox.textContent = "Check your email to confirm your account, then sign in.";
          errBox.hidden = false;
          return;
        }
      }
      await refreshAdminStatus();
      updateHeaderAuth();
      await loadPosts();
      const next = pendingAfterAuth;
      pendingAfterAuth = null;
      closeModal();
      if (next) next();
    } finally {
      submitBtn.disabled = false;
    }
  });

  form.append(emailField, passField, actions);
  modal.append(form);
  emailInput.focus();
}

function openNewPostModal(presetKind?: FeedbackKind, presetContext?: string): void {
  const modal = openModal("Submit feedback or report a bug");
  const errBox = el("div", "fb-banner");
  errBox.hidden = true;
  modal.append(errBox);

  const form = document.createElement("form");

  const kindField = el("div", "fb-field");
  const kindSelect = document.createElement("select");
  for (const [val, label] of Object.entries(KIND_LABELS)) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = label;
    if (presetKind === val) opt.selected = true;
    kindSelect.append(opt);
  }
  kindField.append(el("label", "", "Type"), kindSelect);

  const titleField = el("div", "fb-field");
  const titleInput = document.createElement("input");
  titleInput.type = "text";
  titleInput.required = true;
  titleInput.minLength = 4;
  titleInput.maxLength = 140;
  titleInput.placeholder = "Short, clear summary (e.g. Support ANZ multi-account CSV)";
  titleField.append(el("label", "", "Title"), titleInput);

  const bodyField = el("div", "fb-field");
  const bodyInput = document.createElement("textarea");
  bodyInput.maxLength = 5000;
  bodyInput.placeholder =
    "Describe the feature or steps to reproduce the bug. Do not include IRD numbers, passwords, or private bank details.";
  bodyField.append(
    el("label", "", "Details"),
    bodyInput,
    el("small", "", "Posts are publicly visible — please avoid personal or confidential account details."),
  );

  const nameField = el("div", "fb-field");
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.maxLength = 60;
  const defaultName = (currentSession()?.email.split("@")[0] ?? "").slice(0, 40);
  nameInput.value = defaultName;
  nameInput.placeholder = "Display name (optional)";
  nameField.append(el("label", "", "Display name"), nameInput);

  const actions = el("div", "fb-modal-actions");
  const cancelBtn = el("button", "fb-btn", "Cancel");
  cancelBtn.type = "button";
  cancelBtn.addEventListener("click", closeModal);
  const submitBtn = el("button", "fb-btn primary", "Post");
  submitBtn.type = "submit";
  actions.append(cancelBtn, submitBtn);

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errBox.className = "fb-banner";
    errBox.hidden = true;
    submitBtn.disabled = true;
    try {
      const newId = await callAuthedRpc<string>("feedback_create_post", {
        p_kind: kindSelect.value,
        p_title: titleInput.value.trim(),
        p_body: bodyInput.value.trim(),
        p_author_name: nameInput.value.trim(),
        p_app_context: presetContext ?? "",
      });
      closeModal();
      await loadPosts();
      showBanner("Thanks — your post is live on the board.", true);
      if (newId) void openDetailModal(newId);
    } catch (err) {
      errBox.textContent = err instanceof Error ? err.message : String(err);
      errBox.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });

  form.append(kindField, titleField, bodyField, nameField, actions);
  modal.append(form);
  titleInput.focus();
}

async function handleToggleVote(post: FeedbackPost): Promise<void> {
  if (currentSession() === null) {
    requireAuth(() => void handleToggleVote(post));
    return;
  }
  try {
    const res = await callAuthedRpc<{ voted: boolean; vote_count: number }>("feedback_toggle_vote", {
      p_post: post.id,
    });
    post.voted_by_me = res.voted;
    post.vote_count = Number(res.vote_count);
    renderMain();
    if (openPostId === post.id) void openDetailModal(post.id);
  } catch (err) {
    showBanner(err instanceof Error ? err.message : String(err));
  }
}

async function openDetailModal(postId: string): Promise<void> {
  const post = posts.find((p) => p.id === postId);
  if (!post) return;
  openPostId = postId;

  const modal = openModal(post.title);

  const topRow = el("div", "fb-meta");
  topRow.style.marginBottom = "10px";
  topRow.append(
    createVoteButton(post),
    el("span", `fb-badge kind-${post.kind}`, KIND_LABELS[post.kind]),
    el("span", `fb-badge status-${post.status}`, STATUS_LABELS[post.status]),
  );
  if (post.github_issue_number !== null) {
    const gh = el("a", "fb-gh-link", `GitHub #${post.github_issue_number}`);
    gh.href = post.github_issue_url || `https://github.com/${GITHUB_REPO}/issues/${post.github_issue_number}`;
    gh.target = "_blank";
    gh.rel = "noopener";
    topRow.append(gh);
  }
  topRow.append(el("span", "", `Posted by ${post.author_name || "OsaBooks user"} on ${formatShortDate(post.created_at)}`));
  modal.append(topRow);

  if (post.body) {
    modal.append(el("div", "fb-detail-body", post.body));
  }
  if (post.app_context) {
    modal.append(el("div", "fb-meta", `Context: ${post.app_context}`));
  }

  if (isAdmin) {
    modal.append(buildAdminBar(post));
  }

  const commentsWrap = el("section", "fb-comments");
  commentsWrap.append(el("h3", "", "Discussion"));
  const commentsList = el("div");
  commentsList.append(el("p", "fb-meta", "Loading comments…"));
  commentsWrap.append(commentsList);

  const replyForm = document.createElement("form");
  replyForm.style.marginTop = "12px";
  const replyField = el("div", "fb-field");
  const replyInput = document.createElement("textarea");
  replyInput.rows = 3;
  replyInput.maxLength = 3000;
  replyInput.placeholder =
    currentSession() !== null
      ? "Add a comment or extra detail…"
      : "Sign in with your OsaBooks account to join the discussion…";
  replyField.append(replyInput);
  const replyActions = el("div", "fb-modal-actions");
  const replyBtn = el("button", "fb-btn primary small", currentSession() !== null ? "Post comment" : "Sign in to comment");
  replyBtn.type = "submit";
  replyActions.append(replyBtn);
  replyForm.append(replyField, replyActions);

  replyForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (currentSession() === null) {
      requireAuth(() => void openDetailModal(post.id));
      return;
    }
    const text = replyInput.value.trim();
    if (!text) return;
    replyBtn.disabled = true;
    try {
      await callAuthedRpc("feedback_add_comment", {
        p_post: post.id,
        p_body: text,
        p_author_name: (currentSession()?.email.split("@")[0] ?? "").slice(0, 40),
      });
      replyInput.value = "";
      await loadPosts();
      void openDetailModal(post.id);
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err));
    } finally {
      replyBtn.disabled = false;
    }
  });

  commentsWrap.append(replyForm);
  modal.append(commentsWrap);

  try {
    const comments = await callPublicOrAuthedRpc<FeedbackComment[]>("feedback_comments_for", { p_post: post.id });
    commentsList.textContent = "";
    if (!Array.isArray(comments) || comments.length === 0) {
      commentsList.append(el("p", "fb-meta", "No comments yet."));
    } else {
      for (const c of comments) {
        const box = el("div", `fb-comment${c.is_official ? " official" : ""}`);
        const head = el("div", "fb-comment-head");
        head.append(el("strong", "", c.author_name || "OsaBooks user"));
        if (c.is_official) head.append(el("span", "fb-badge official", "OsaBooks team"));
        head.append(el("span", "", formatShortDate(c.created_at)));
        box.append(head, el("p", "fb-comment-body", c.body));
        commentsList.append(box);
      }
    }
  } catch (err) {
    commentsList.textContent = "";
    commentsList.append(el("p", "fb-meta", err instanceof Error ? err.message : "Could not load comments."));
  }
}

function buildAdminBar(post: FeedbackPost): HTMLElement {
  const bar = el("div", "fb-admin-bar");
  bar.append(el("strong", "", "Admin"));

  const statusSel = document.createElement("select");
  statusSel.setAttribute("aria-label", "Change status");
  for (const [val, label] of Object.entries(STATUS_LABELS)) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = label;
    if (post.status === val) opt.selected = true;
    statusSel.append(opt);
  }
  statusSel.addEventListener("change", async () => {
    try {
      await callAuthedRpc("feedback_admin_update", { p_post: post.id, p_status: statusSel.value });
      await loadPosts();
      void openDetailModal(post.id);
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err));
    }
  });
  bar.append(statusSel);

  const ghBtn = el("button", "fb-btn small", post.github_issue_number ? "Open GitHub Issue" : "Send to GitHub");
  ghBtn.type = "button";
  ghBtn.addEventListener("click", async () => {
    if (post.github_issue_number) {
      window.open(
        post.github_issue_url || `https://github.com/${GITHUB_REPO}/issues/${post.github_issue_number}`,
        "_blank",
        "noopener",
      );
      return;
    }
    ghBtn.disabled = true;
    try {
      const token = await freshToken();
      if (token !== null) {
        const res = await fetch(`${CLOUD.url}/functions/v1/feedback-github`, {
          method: "POST",
          headers: {
            apikey: CLOUD.publishableKey,
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ postId: post.id }),
        });
        if (res.ok) {
          await loadPosts();
          showBanner("Created and linked GitHub Issue.", true);
          void openDetailModal(post.id);
          return;
        }
        if (res.status !== 503 && res.status !== 404) {
          showBanner(`GitHub sync failed (${res.status}). Opening manual GitHub form instead.`);
        }
      }
      // Fallback: open pre-filled GitHub Issue creation form in a new tab
      window.open(buildGithubIssueUrl(GITHUB_REPO, post), "_blank", "noopener");
    } finally {
      ghBtn.disabled = false;
    }
  });
  bar.append(ghBtn);

  const issueInput = document.createElement("input");
  issueInput.type = "number";
  issueInput.min = "1";
  issueInput.style.width = "96px";
  issueInput.placeholder = "Issue #";
  if (post.github_issue_number !== null) issueInput.value = String(post.github_issue_number);
  const linkBtn = el("button", "fb-btn small", "Link #");
  linkBtn.type = "button";
  linkBtn.addEventListener("click", async () => {
    const num = Number(issueInput.value);
    if (!Number.isInteger(num) || num < 1) return;
    try {
      await callAuthedRpc("feedback_admin_update", {
        p_post: post.id,
        p_github_issue_number: num,
        p_github_issue_url: `https://github.com/${GITHUB_REPO}/issues/${num}`,
      });
      await loadPosts();
      void openDetailModal(post.id);
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err));
    }
  });
  bar.append(issueInput, linkBtn);

  const hideBtn = el("button", "fb-btn small", post.hidden ? "Restore" : "Hide");
  hideBtn.type = "button";
  hideBtn.addEventListener("click", async () => {
    try {
      await callAuthedRpc("feedback_admin_update", { p_post: post.id, p_hidden: !post.hidden });
      await loadPosts();
      closeModal();
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err));
    }
  });
  bar.append(hideBtn);

  return bar;
}

function wireEvents(): void {
  document.querySelectorAll<HTMLButtonElement>(".fb-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      activeTab = (tab.dataset["tab"] as TabKey) ?? "feedback";
      document.querySelectorAll<HTMLButtonElement>(".fb-tab").forEach((t) => {
        const on = t === tab;
        t.classList.toggle("active", on);
        t.setAttribute("aria-selected", String(on));
      });
      renderMain();
    });
  });

  document.querySelectorAll<HTMLButtonElement>(".fb-pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      filterKind = pill.dataset["kind"] ?? "";
      document.querySelectorAll<HTMLButtonElement>(".fb-pill").forEach((p) => p.classList.toggle("active", p === pill));
      renderMain();
    });
  });

  const searchInput = document.getElementById("fb-search") as HTMLInputElement | null;
  searchInput?.addEventListener("input", () => {
    searchQuery = searchInput.value;
    renderMain();
  });

  const sortSelect = document.getElementById("fb-sort") as HTMLSelectElement | null;
  sortSelect?.addEventListener("change", () => {
    sortBy = sortSelect.value === "newest" ? "newest" : "votes";
    renderMain();
  });

  document.getElementById("fb-signin-btn")?.addEventListener("click", () => openAuthModal());
  document.getElementById("fb-signout-btn")?.addEventListener("click", async () => {
    await signOut();
    isAdmin = false;
    updateHeaderAuth();
    await loadPosts();
  });
  document.getElementById("fb-new-btn")?.addEventListener("click", () => {
    requireAuth(() => openNewPostModal());
  });

  const backdrop = document.getElementById("fb-modal-backdrop");
  backdrop?.addEventListener("click", (e) => {
    if (e.target === backdrop) closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && backdrop && !backdrop.hidden) closeModal();
  });
}

async function boot(): Promise<void> {
  wireEvents();
  await sessionFromUrl();
  wireCloudIdleTimeout(() => {
    isAdmin = false;
    updateHeaderAuth();
    void loadPosts();
  });
  await refreshAdminStatus();
  updateHeaderAuth();
  await loadPosts();

  // Support deep links from inside OsaBooks: /feedback/?new=1&kind=bug&ctx=osabooks.app
  const params = new URLSearchParams(location.search);
  if (params.get("new") === "1") {
    const rawKind = params.get("kind");
    const kind: FeedbackKind | undefined =
      rawKind === "bug" || rawKind === "feature" || rawKind === "improvement" ? rawKind : undefined;
    const ctx = params.get("ctx") ?? "";
    requireAuth(() => openNewPostModal(kind, ctx));
  }
}

void boot();
