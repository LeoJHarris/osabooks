import { redraw } from "./app.js";
import type { PageName } from "./app.js";
import { aiClearKey, aiRoute, aiSetKey, aiSetModel, aiStatus } from "./ai-backend.js";
import type { AiStatus } from "./ai-backend.js";
import { note } from "./ui.js";
import { PROVIDER_NAMES, detectProvider } from "@nzosa/core";

/**
 * Where a key of your own is kept and where it goes, for saying before it is
 * pasted as well as after.
 *
 * Somebody deciding whether to paste a paid key wants to know first that it
 * is not being handed to whoever runs the site, or to the next visitor. Said
 * only once a key was set, the reassurance arrived after the decision it was
 * for. And "sent straight to Google" was wrong for every key that is not
 * Google's, so the provider is named from the key where there is one.
 */
export function keyProtection(provider = "the AI provider"): string {
  const route = aiRoute();
  if (route === "demo") {
    return (
      "Your key stays in this browser tab only, and is forgotten when the tab closes. It goes " +
      `straight from your browser to ${provider}: it is never sent to or kept on this site's ` +
      "server, and nobody else using this site can see or use it."
    );
  }
  if (route === "cloud") {
    return (
      "Your key is kept encrypted in the server's vault for these books only. The page never " +
      `sees it again; only the function that asks ${provider} can read it, and removing it ` +
      "deletes it."
    );
  }
  return (
    "Your key is kept in a file on this computer that only your user account can read, and " +
    `is sent only to ${provider}. It is never shown on the page again.`
  );
}

/**
 * Connecting a key, in one place, for every page that needs one.
 *
 * There are two pages that ask a model something now -- the coding
 * suggestions and the year-end check -- and there will not be one key each.
 * A key belongs to a set of books, not to a page, so the panel and the status
 * behind it live here and both pages show the same thing: connect it on
 * either, and the other already has it.
 *
 * What each page adds underneath is its own business, and is passed in.
 * Sharing the connection is the point; sharing the sentence about what the
 * connection is for would mean the year-end check telling somebody about
 * lines nothing recognises.
 */

let status: AiStatus | null = null;
/** Fired when the key, the model or the allowance has changed. */
export const AI_CHANGED = "nzosa:ai-changed";
/** Pages showing the panel now, so a change on one redraws the other. */
const watching = new Set<PageName>();

export function aiStatusNow(): AiStatus | null {
  return status;
}

/** Whether a key of some kind -- theirs or the site's -- can be asked. */
export function canAskAutomatically(): boolean {
  return status?.configured === true || status?.sharedKey === true;
}

/**
 * Fetch the status and redraw if it moved.
 *
 * Every page that draws the panel registers itself, so removing a key on one
 * does not leave the other offering a model it no longer has.
 */
export async function refreshAiStatus(from: PageName): Promise<void> {
  watching.add(from);
  const next = await aiStatus();
  if (next === null) return;
  const changed =
    status === null ||
    status.configured !== next.configured ||
    status.usedToday !== next.usedToday ||
    status.model !== next.model ||
    status.key !== next.key ||
    // The shared allowance moves too -- in the demo, with every visitor's ask.
    status.sharedKey !== next.sharedKey ||
    status.demoLimit !== next.demoLimit ||
    status.demoUsed !== next.demoUsed;
  status = next;
  if (changed) {
    for (const page of watching) redraw(page);
    // Said to anything else that shows which key is in use -- the button on
    // Reconcile works that out for itself, once, and went on saying "shared
    // key" after a key of somebody's own had been added.
    document.dispatchEvent(new Event(AI_CHANGED));
  }
}

/** Forget what we knew, for when a key has just been removed. */
export function forgetAiStatus(): void {
  status = null;
}

function panel(title: string): [HTMLElement, HTMLElement] {
  const box = document.createElement("div");
  box.className = "ai-panel";
  const inner = document.createElement("div");
  if (title !== "") {
    const heading = document.createElement("h3");
    heading.textContent = title;
    box.append(heading);
  }
  box.append(inner);
  return [box, inner];
}

export interface KeyPanelOptions {
  /** Which page is drawing it, so a change can redraw the right one. */
  page: PageName;
  /** The heading over it. */
  title: string;
  /**
   * What the shared key is counted in on this page -- "transactions" where it
   * is coding, "reviews" where it is not. The allowance is the same one.
   */
  countedIn?: string;
  /** Anything this page wants to say once a key is set. */
  whenSet?: () => HTMLElement[];
}

export function aiKeyPanel(options: KeyPanelOptions): HTMLElement {
  const [box, inner] = panel(options.title);
  const counted = options.countedIn ?? "transactions";

  // Something to try before bringing a key at all, where the site offers one
  // -- said plainly, because somebody about to use somebody else's key should
  // know that is what they are doing, and on whose model.
  if (status?.configured !== true && status?.sharedKey === true) {
    const left = Math.max(0, (status.demoLimit ?? 0) - (status.demoUsed ?? 0));
    inner.append(
      // The shared key first, then how to bring your own: that is the order
      // somebody meets them in, and what they can do today before what they
      // could do instead.
      note(
        "A demo AI key is provided to try this, with a limited number of suggestions: " +
          (aiRoute() === "cloud"
            ? `${left} ${counted} left on your account.`
            : `${left} ${counted} left, shared by everybody without a key of their own.`) +
          (aiRoute() === "folder"
            ? " It belongs to the OsaBooks site, so what you send goes to Google through that account."
            : ""),
      ),
    );
  }
  if (status?.configured === true) {
    inner.append(
      note(
        // Whose key it is, read from how it starts: the page never holds the
        // key itself, only its first and last few characters.
        `Set: ${status.key} (${PROVIDER_NAMES[detectProvider(status.key)]}). ` +
          (detectProvider(status.key) === "jev"
            ? "Jev codes lines on Reconcile only, and its suggestions are less accurate than " +
              "those of the main models, such as Claude Haiku or Gemini Flash. "
            : "") +
          keyProtection(PROVIDER_NAMES[detectProvider(status.key)]) +
          (aiRoute() === "demo" ? "" : " It is used by every AI feature here."),
      ),
    );

    // The models this key may actually use, as Google listed them. Hard-coding
    // one is how a working app becomes an error message months later: they are
    // retired, and the message says so to somebody who cannot act on it.
    const models = status.models ?? [];
    if (models.length > 0) {
      const label = document.createElement("label");
      label.className = "ai-model";
      label.append("Model ");
      const pick = document.createElement("select");
      for (const model of models) {
        const option = document.createElement("option");
        option.value = model.name;
        option.textContent =
          model.label === "" || model.label === model.name
            ? model.name
            : `${model.label} (${model.name})`;
        option.selected = model.name === status?.model;
        pick.append(option);
      }
      pick.addEventListener("change", () => {
        pick.disabled = true;
        void aiSetModel(pick.value).then(() => refreshAiStatus(options.page));
      });
      label.append(pick);
      inner.append(label);
      inner.append(
        note(
          `${models.length} models on this key. A fast, low-cost one is chosen to start; a ` +
            "larger one costs more but may answer better.",
        ),
      );
    }

    for (const extra of options.whenSet?.() ?? []) inner.append(extra);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove the key";
    remove.addEventListener("click", () => {
      remove.disabled = true;
      void aiClearKey().then(() => {
        status = null;
        void refreshAiStatus(options.page);
      });
    });
    const row = document.createElement("div");
    row.className = "migration-actions";
    row.append(remove);
    inner.append(row);
    const other = document.createElement("details");
    const otherSummary = document.createElement("summary");
    otherSummary.textContent = "Use a different key";
    other.append(otherSummary, note("The new key is checked first, and replaces this one only if its provider accepts it."), keyEntry(options.page, "Check it and use it instead"));
    inner.append(other);
    return box;
  }

  inner.append(
    note(
      "To use your own key, paste it below and press Check it and keep it. Keys from Google " +
        "Gemini, Anthropic Claude, OpenAI (ChatGPT) or OpenRouter work; OpenRouter also " +
        "reaches most other models. A Jev (TypeSafe AI) key also works, for coding suggestions " +
        "on Reconcile only; in testing its suggestions were noticeably less accurate than the " +
        "main models'. You pay that provider for what you use.",
    ),
    note(keyProtection()),
  );

  inner.append(keyEntry(options.page, "Check it and keep it"));
  return box;
}

/**
 * The box a key is pasted into, checked with its provider, and kept. Also
 * offered beside a key already set: one the provider later refuses (expired,
 * out of credit) could otherwise only be removed first, and nothing said so.
 */
function keyEntry(page: PageName, label: string): HTMLElement {
  const input = document.createElement("input");
  input.type = "password";
  // "off" is ignored for a password box: the browser filled a saved login
  // password in, which then failed as a key. "new-password" keeps it empty.
  input.autocomplete = "new-password";
  input.placeholder = "Paste the key here";
  input.className = "ai-key-input";

  const trouble = document.createElement("p");
  trouble.className = "cloud-said";

  const save = document.createElement("button");
  save.type = "button";
  save.className = "primary";
  save.textContent = label;
  // A refused key used to stay in the box as dots, so the next one pasted
  // went on the end of it and failed too. Typing or pasting a new one clears
  // the last refusal and makes sure the button can be pressed again.
  input.addEventListener("input", () => {
    save.disabled = false;
    if (trouble.dataset["refused"] === "yes") {
      trouble.textContent = "";
      delete trouble.dataset["refused"];
    }
  });
  save.addEventListener("click", () => {
    const key = input.value.trim();
    if (key === "") {
      input.focus();
      return;
    }
    save.disabled = true;
    delete trouble.dataset["refused"];
    trouble.textContent = "Checking the key…";
    const refused = (said: string): void => {
      save.disabled = false;
      input.value = "";
      trouble.dataset["refused"] = "yes";
      // The provider's refusal ends by sending people here; they are here.
      const plain = said.replace(/,? and paste it in on AI set-up\.$/, ".");
      trouble.textContent = `${plain} Paste a different key in the box and press ${label} again.`;
      input.focus();
    };
    aiSetKey(key)
      .then((answer) => {
        if (!answer.ok) {
          refused(answer.error);
          return;
        }
        save.disabled = false;
        // Out of this page the moment it is somewhere better.
        input.value = "";
        void refreshAiStatus(page);
      })
      .catch((error: unknown) => refused(`The key could not be checked: ${(error as Error).message ?? String(error)}.`));
  });

  const row = document.createElement("div");
  row.className = "migration-actions";
  row.append(input, save);
  const wrap = document.createElement("div");
  wrap.append(row, trouble);
  return wrap;
}
