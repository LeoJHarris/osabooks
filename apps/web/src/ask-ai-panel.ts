import { detectProvider, PROVIDER_NAMES, trimConversation } from "@nzosa/core";
import { aiAsk, aiConverse, aiRoute, aiStatus } from "./ai-backend.js";
import type { AiPart, AiStatus } from "./ai-backend.js";
import { aiAllowed } from "./ai-consent.js";
import { showPage } from "./app.js";
import {
  ASK_AI_TOOLS,
  askAiSystemPrompt,
  buildBookSnapshotForQuestion,
  runAskAiTool,
} from "./ask-ai-tools.js";
import { editBill, editInvoice } from "./daily/invoices.js";
import { showOneLine } from "./daily/reconcile-page.js";
import { openSetting } from "./daily/settings-page.js";
import { markdownToHtml } from "./markdown.js";
import { openReport } from "./menu.js";

/**
 * Ask AI slide-over panel: conversational, strictly read-only Q&A over the
 * open books and OsaBooks features using the user's own AI key.
 */

const MOST_TOOL_TURNS = 6;
const MOST_TOOL_RESULT_CHARS = 18_000;
const MAX_HISTORY_TURNS = 10;

interface ChatMessage {
  role: "user" | "assistant";
  text: string;
  toolsUsed?: string[];
  error?: boolean;
  /** Show a Refresh button to re-check whether an AI key has been added. */
  needsKeyRefresh?: boolean;
}

const STARTER_QUESTIONS = [
  "What is my profit and loss for the latest year?",
  "Which invoices or bills are unpaid or overdue?",
  "Summarise my GST periods",
  "Where do I set lock dates?",
];

let panelOpen = false;
let busy = false;
let cachedStatus: AiStatus | null = null;
let messages: ChatMessage[] = [];
/** Gemini-format conversation contents for multi-turn tool calling. */
let geminiContents: { role: string; parts: unknown[] }[] = [];

function panelEl(): HTMLElement | null {
  return document.getElementById("ask-ai-panel");
}

function toggleButtonEl(): HTMLButtonElement | null {
  const el = document.getElementById("ask-ai-toggle");
  return el instanceof HTMLButtonElement ? el : null;
}

/** Open an in-app target emitted by an AI answer (`app:<kind>:<id>`). */
export function followAppLink(target: string): void {
  const match = /^app:(page|report|setting|tx|invoice|bill|account|journal):(.+)$/.exec(target);
  if (match === null) return;
  const kind = match[1]!;
  const id = match[2]!;
  switch (kind) {
    case "page":
      showPage(id, "top");
      break;
    case "report":
      openReport(id);
      break;
    case "setting":
      openSetting(id);
      break;
    case "tx":
      showPage("reconcile", "top");
      showOneLine(id);
      break;
    case "invoice":
      showPage("invoices", "top");
      editInvoice(id);
      break;
    case "bill":
      showPage("bills", "top");
      editBill(id);
      break;
    case "journal":
      openReport("manual");
      break;
    case "account":
      showPage("entities");
      setTimeout(() => {
        const row = [...document.querySelectorAll<HTMLTableRowElement>(".accounts-table tbody tr")].find(
          (r) => (r.cells[0]?.textContent ?? "").trim() === id.trim(),
        );
        if (row === undefined) return;
        row.scrollIntoView({ block: "center" });
        row.classList.add("row-found");
        setTimeout(() => row.classList.remove("row-found"), 2500);
      }, 200);
      break;
  }
}

/** Friendly human label for a tool call shown in the progress indicator. */
function toolLabel(name: string): string {
  switch (name) {
    case "get_books_summary":
      return "books summary";
    case "get_profit_and_loss":
      return "Profit & Loss";
    case "get_account_balances":
      return "account balances";
    case "search_transactions":
      return "bank transactions";
    case "search_invoices_and_bills":
      return "invoices & bills";
    case "get_gst_summary":
      return "GST summary";
    case "find_pages_and_settings":
      return "pages & settings";
    case "get_current_screen":
      return "current screen";
    default:
      return name;
  }
}

function setStatusLine(text: string): void {
  const el = document.getElementById("ask-ai-status");
  if (!el) return;
  el.textContent = text;
  el.hidden = text === "";
}

function renderMessages(): void {
  const list = document.getElementById("ask-ai-messages");
  if (!list) return;
  list.textContent = "";

  if (messages.length === 0) {
    const empty = document.createElement("div");
    empty.className = "ask-ai-empty";
    const lead = document.createElement("p");
    lead.textContent =
      "Ask a question about these books or how to do something in OsaBooks. Read-only: nothing in your books is changed.";
    empty.append(lead);

    const warning = document.createElement("p");
    warning.className = "ask-ai-warning";
    warning.textContent =
      "May share information from these books with your agent. Answers should be checked for accuracy.";
    empty.append(warning);

    const chips = document.createElement("div");
    chips.className = "ask-ai-starters";
    for (const q of STARTER_QUESTIONS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ask-ai-starter";
      btn.textContent = q;
      btn.addEventListener("click", () => {
        void submitQuestion(q);
      });
      chips.append(btn);
    }

    const aiCheckBtn = document.createElement("button");
    aiCheckBtn.type = "button";
    aiCheckBtn.className = "ask-ai-starter ask-ai-starter-mcp";
    aiCheckBtn.textContent = "Run a full AI Accounts Check on your books →";
    aiCheckBtn.addEventListener("click", () => {
      showPage("aicheck", "top");
    });
    chips.append(aiCheckBtn);

    const mcpBtn = document.createElement("button");
    mcpBtn.type = "button";
    mcpBtn.className = "ask-ai-starter ask-ai-starter-mcp";
    mcpBtn.textContent =
      "Prefer your own AI chat interface? Connect your books directly with MCP →";
    mcpBtn.addEventListener("click", () => {
      showPage("connector", "top");
    });
    chips.append(mcpBtn);

    empty.append(chips);
    list.append(empty);
    return;
  }

  for (const msg of messages) {
    const item = document.createElement("div");
    item.className = `ask-ai-msg ask-ai-msg-${msg.role}${msg.error === true ? " ask-ai-msg-error" : ""}`;
    if (msg.role === "user") {
      item.textContent = msg.text;
    } else {
      const body = document.createElement("div");
      body.className = "ask-ai-md";
      body.innerHTML = markdownToHtml(msg.text, { appLinks: true });
      item.append(body);
      if (msg.needsKeyRefresh === true) {
        const refresh = document.createElement("button");
        refresh.type = "button";
        refresh.className = "ask-ai-icon-btn ask-ai-msg-refresh";
        refresh.textContent = "Refresh";
        refresh.addEventListener("click", () => {
          void refreshAskAiStatus(refresh);
        });
        item.append(refresh);
      }
      if (msg.toolsUsed && msg.toolsUsed.length > 0) {
        const meta = document.createElement("div");
        meta.className = "ask-ai-tools-used";
        meta.textContent = `Checked: ${[...new Set(msg.toolsUsed.map(toolLabel))].join(", ")}`;
        item.append(meta);
      }
    }
    list.append(item);
  }
  list.scrollTop = list.scrollHeight;
}

async function refreshAskAiStatus(button?: HTMLButtonElement): Promise<void> {
  if (button) {
    button.disabled = true;
    button.textContent = "Checking…";
  }
  cachedStatus = await aiStatus();
  if (button) {
    button.disabled = false;
    button.textContent = "Refresh";
  }
  if (panelOpen) {
    renderGate();
    const input = document.getElementById("ask-ai-input");
    if (input instanceof HTMLTextAreaElement && !input.closest("form")?.hidden) {
      input.focus();
    }
  }
}

function renderGate(): void {
  const gate = document.getElementById("ask-ai-gate");
  const composer = document.getElementById("ask-ai-form");
  const list = document.getElementById("ask-ai-messages");
  const badge = document.getElementById("ask-ai-model-badge");
  if (!gate || !composer || !list) return;

  gate.textContent = "";
  if (badge) badge.textContent = "";

  const showGate = (heading: string, detail: string, buttonLabel?: string, showRefresh = false): void => {
    gate.hidden = false;
    composer.hidden = true;
    list.hidden = true;
    const h = document.createElement("h3");
    h.textContent = heading;
    const p = document.createElement("p");
    p.textContent = detail;
    gate.append(h, p);
    if (buttonLabel || showRefresh) {
      const actions = document.createElement("div");
      actions.className = "ask-ai-gate-actions";
      if (buttonLabel) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "primary";
        btn.textContent = buttonLabel;
        btn.addEventListener("click", () => {
          showPage("aisetup", "top");
        });
        actions.append(btn);
      }
      if (showRefresh) {
        const refreshBtn = document.createElement("button");
        refreshBtn.type = "button";
        refreshBtn.className = "ask-ai-icon-btn";
        refreshBtn.textContent = "Refresh";
        refreshBtn.title = "Check again once you have added your AI key";
        refreshBtn.addEventListener("click", () => {
          void refreshAskAiStatus(refreshBtn);
        });
        actions.append(refreshBtn);
      }
      gate.append(actions);
    }
  };

  if (!aiAllowed()) {
    showGate(
      "AI is off for these books",
      "Turn on AI in AI set-up to ask questions about your books using your own AI key. Nothing is sent until you ask.",
      "Open AI set-up",
      true,
    );
    return;
  }

  const route = aiRoute();
  if (route === "none" || route === "demo") {
    showGate(
      "Needs local or online books",
      "Ask AI uses your own AI key kept in your local OsaBooks folder or online books account.",
      "Open AI set-up",
      true,
    );
    return;
  }

  if (cachedStatus === null) {
    showGate("Checking AI key…", "Looking up the AI key for these books.");
    return;
  }

  if (!cachedStatus.configured) {
    showGate(
      "No AI key loaded",
      "Ask AI uses your own Google Gemini, Anthropic Claude, OpenAI, or OpenRouter key. Add one in AI set-up, then click Refresh.",
      "Open AI set-up",
      true,
    );
    return;
  }

  const provider = detectProvider(cachedStatus.key);
  if (provider === "jev") {
    showGate(
      "Jev keys are for coding suggestions only",
      "To ask questions about your books, add a Google Gemini, Anthropic Claude, OpenAI, or OpenRouter key in AI set-up, then click Refresh.",
      "Open AI set-up",
      true,
    );
    return;
  }

  gate.hidden = true;
  composer.hidden = false;
  list.hidden = false;
  if (badge) {
    const modelShort = cachedStatus.model.replace(/^models\//, "");
    badge.textContent = `${PROVIDER_NAMES[provider]}${modelShort !== "" ? ` · ${modelShort}` : ""}`;
  }
  renderMessages();
}

async function askWithGeminiTools(question: string): Promise<{ text: string; toolsUsed: string[]; error?: string }> {
  const toolsUsed: string[] = [];
  if (geminiContents.length === 0) {
    geminiContents.push({
      role: "user",
      // The briefing and the question as parts of their own, so a trimmed
      // conversation keeps the briefing without this question (trimConversation).
      parts: [{ text: askAiSystemPrompt() }, { text: `User question: ${question}` }],
    });
  } else {
    // Trim oldest turns if conversation grows long (server cap is 40), only
    // where the person asked something: never between a tool call and its result.
    if (geminiContents.length > 26) {
      geminiContents = trimConversation(geminiContents, 20);
    }
    geminiContents.push({ role: "user", parts: [{ text: question }] });
  }
  const turnStart = geminiContents.length - 1;

  let finalText = "";
  for (let turn = 0; turn < MOST_TOOL_TURNS; turn += 1) {
    setStatusLine(turn === 0 ? "Thinking…" : "Analysing results…");
    const response = await aiConverse(geminiContents, ASK_AI_TOOLS);
    if (response.error !== undefined) {
      geminiContents.length = turnStart;
      return { text: finalText, toolsUsed, error: response.error };
    }
    const parts = (response.parts ?? []) as AiPart[];
    const calls = parts.filter((p) => p.functionCall?.name !== undefined);
    const textChunk = parts
      .map((p) => p.text ?? "")
      .filter((t) => t !== "")
      .join("\n");
    if (textChunk !== "") finalText += (finalText === "" ? "" : "\n") + textChunk;

    geminiContents.push({ role: "model", parts: parts as unknown[] });
    if (calls.length === 0) break;

    const toolResponses: unknown[] = [];
    for (const call of calls) {
      const name = call.functionCall?.name ?? "";
      const args = call.functionCall?.args ?? {};
      toolsUsed.push(name);
      setStatusLine(`Checking ${toolLabel(name)}…`);
      const out = runAskAiTool(name, args);
      toolResponses.push({
        functionResponse: {
          name,
          response: { content: out.slice(0, MOST_TOOL_RESULT_CHARS) },
        },
      });
    }
    geminiContents.push({ role: "user", parts: toolResponses });
  }

  if (finalText.trim() === "") {
    geminiContents.length = turnStart;
    return {
      text: "",
      toolsUsed,
      error: "The model did not return an answer. Try asking a more specific question.",
    };
  }
  return { text: finalText.trim(), toolsUsed };
}

async function askWithSnapshot(question: string): Promise<{ text: string; toolsUsed: string[]; error?: string }> {
  setStatusLine("Gathering book summary and asking AI…");
  const snapshot = buildBookSnapshotForQuestion(question);
  const includedScreen = snapshot.includes('"currentScreen":');
  const prior = messages
    .filter((m) => m.error !== true)
    .slice(-(MAX_HISTORY_TURNS * 2))
    .map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${m.text}`)
    .join("\n\n");

  const prompt = [
    askAiSystemPrompt(),
    "Answer directly from the CURRENT BOOKS SNAPSHOT JSON below (tool calling is not used in this mode; do not say a tool is unavailable if the information is in the snapshot).",
    "",
    "CURRENT BOOKS SNAPSHOT (JSON):",
    snapshot,
    ...(prior !== "" ? ["", "CONVERSATION SO FAR:", prior] : []),
    "",
    `USER QUESTION: ${question}`,
  ].join("\n");

  const answer = await aiAsk(prompt);
  if (answer === null) {
    return { text: "", toolsUsed: [], error: "AI is not available for these books." };
  }
  if (answer.error !== undefined) {
    return { text: "", toolsUsed: [], error: answer.error };
  }
  const text = (answer.text ?? "").trim();
  if (text === "") {
    return { text: "", toolsUsed: [], error: "The model returned an empty answer." };
  }
  return {
    text,
    toolsUsed: includedScreen ? ["get_books_summary", "get_current_screen"] : ["get_books_summary"],
  };
}

async function submitQuestion(raw: string): Promise<void> {
  const question = raw.trim();
  if (question === "" || busy) return;

  const input = document.getElementById("ask-ai-input");
  const sendBtn = document.getElementById("ask-ai-send");
  if (input instanceof HTMLTextAreaElement) {
    input.value = "";
    input.style.height = "";
  }

  busy = true;
  if (sendBtn instanceof HTMLButtonElement) sendBtn.disabled = true;

  messages.push({ role: "user", text: question });
  renderMessages();

  try {
    if (!cachedStatus?.configured) cachedStatus = await aiStatus();
    if (!aiAllowed() || !cachedStatus?.configured) {
      messages.push({
        role: "assistant",
        text: "No AI key loaded. Add your key in [AI set-up](app:page:aisetup), then click Refresh.",
        error: true,
        needsKeyRefresh: true,
      });
      return;
    }
    const provider = detectProvider(cachedStatus.key);
    if (provider === "jev") {
      messages.push({
        role: "assistant",
        text: "No supported AI key loaded for questions. Add a Gemini, Claude, OpenAI, or OpenRouter key in [AI set-up](app:page:aisetup), then click Refresh.",
        error: true,
        needsKeyRefresh: true,
      });
      return;
    }
    const result =
      provider === "gemini"
        ? await askWithGeminiTools(question)
        : await askWithSnapshot(question);

    if (result.error !== undefined) {
      const noKey = /no key set|google gemini key only/i.test(result.error);
      if (noKey) {
        cachedStatus = null;
        messages.push({
          role: "assistant",
          text: "No AI key loaded. Add your key in [AI set-up](app:page:aisetup), then click Refresh.",
          error: true,
          needsKeyRefresh: true,
        });
      } else {
        messages.push({ role: "assistant", text: result.error, error: true });
      }
    } else {
      messages.push({ role: "assistant", text: result.text, toolsUsed: result.toolsUsed });
    }
  } catch (error) {
    messages.push({
      role: "assistant",
      text: `Could not get an answer: ${(error as Error).message}`,
      error: true,
    });
  } finally {
    busy = false;
    setStatusLine("");
    if (sendBtn instanceof HTMLButtonElement) sendBtn.disabled = false;
    renderMessages();
    if (input instanceof HTMLTextAreaElement) input.focus();
  }
}

export function resetAskAiChat(): void {
  messages = [];
  geminiContents = [];
  setStatusLine("");
  if (panelOpen) renderMessages();
}

export function setAskAiOpen(open: boolean): void {
  const panel = panelEl();
  const toggle = toggleButtonEl();
  if (!panel) return;
  panelOpen = open;
  panel.hidden = !open;
  document.body.classList.toggle("ask-ai-open", open);
  toggle?.setAttribute("aria-expanded", String(open));
  if (open) {
    renderGate();
    void aiStatus().then((status) => {
      cachedStatus = status;
      if (panelOpen) {
        renderGate();
        const input = document.getElementById("ask-ai-input");
        if (input instanceof HTMLTextAreaElement && !input.closest("form")?.hidden) {
          input.focus();
        }
      }
    });
  }
}

export function wireAskAi(): void {
  const toggle = toggleButtonEl();
  const closeBtn = document.getElementById("ask-ai-close");
  const clearBtn = document.getElementById("ask-ai-clear");
  const form = document.getElementById("ask-ai-form");
  const input = document.getElementById("ask-ai-input");
  const messagesEl = document.getElementById("ask-ai-messages");

  toggle?.addEventListener("click", () => setAskAiOpen(!panelOpen));
  closeBtn?.addEventListener("click", () => setAskAiOpen(false));
  clearBtn?.addEventListener("click", () => resetAskAiChat());

  form?.addEventListener("submit", (event) => {
    event.preventDefault();
    if (input instanceof HTMLTextAreaElement) {
      void submitQuestion(input.value);
    }
  });

  if (input instanceof HTMLTextAreaElement) {
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        void submitQuestion(input.value);
      }
    });
    input.addEventListener("input", () => {
      input.style.height = "auto";
      input.style.height = `${Math.min(120, input.scrollHeight)}px`;
    });
  }

  messagesEl?.addEventListener("click", (event) => {
    const target = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[data-app-link]") : null;
    if (target?.dataset["appLink"]) {
      followAppLink(target.dataset["appLink"]);
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && panelOpen) {
      setAskAiOpen(false);
    } else if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "k") {
      event.preventDefault();
      setAskAiOpen(!panelOpen);
    }
  });
}
