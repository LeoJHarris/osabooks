/**
 * Scan Receipt workflow: upload a receipt photo (JPEG/PNG/WebP) or PDF,
 * read it with the user's own AI key after explicit consent, check whether it
 * already matches a bank line, ask a plain-English deductibility question for
 * food/drink, and save a **Draft** bill with the receipt attached (P5 / P11:
 * nothing posts to the ledger until the user reviews and approves it).
 */
import {
  attachmentDigest,
  attachmentProblem,
  canonicalCodeFor,
  detectProvider,
  documentOwner,
  documentsFromRows,
  entertainmentChoicesFor,
  findReceiptBankMatches,
  knownCodes,
  localToday,
  newAttachmentId,
  parseAmount,
  parseReceiptExtraction,
  PROVIDER_NAMES,
  receiptExtractionPrompt,
  splitAccountLabel,
  type Attachment,
  type EntertainmentTreatment,
  type ScannedReceipt,
} from "@nzosa/core";
import { aiReadDocument, aiRoute, aiStatus } from "../ai-backend.js";
import { aiAllowed } from "../ai-consent.js";
import { redraw } from "../app.js";
import { billEntities, controlAccountFor, record } from "../books.js";
import { numberingFor } from "../book-settings.js";
import { booksCountry, booksCurrency, booksMoney } from "../country.js";
import { putFile } from "../files.js";
import { RefusedChange } from "../lock.js";
import { state } from "../state.js";
import { save, savePart } from "../store.js";
import { noteBriefly, tellOnPage } from "../ui.js";
import { editBill } from "./invoices.js";
import { showOneLine } from "./reconcile-page.js";

/** Open the Scan Receipt modal dialog. */
export function openScanReceipt(): void {
  const country = booksCountry();
  const codes = knownCodes(state.rules, state.ledger.overrides ?? {}, state.chart);
  const keepers = billEntities();

  const box = document.createElement("dialog");
  box.className = "ask-on-page payment-file-view scan-receipt";
  box.style.maxWidth = "40rem";

  const heading = document.createElement("h3");
  heading.textContent = "Scan receipt";
  const intro = document.createElement("p");
  intro.className = "payment-file-said";
  intro.textContent =
    "Choose a receipt photo or PDF. We check whether it already matches a bank line, ask about food or drink rules if needed, and save a draft bill with the file attached for you to review.";
  box.append(heading, intro);

  // File picker + preview
  const fileRow = document.createElement("div");
  fileRow.style.display = "flex";
  fileRow.style.flexDirection = "column";
  fileRow.style.gap = "0.5rem";
  fileRow.style.marginBottom = "0.75rem";

  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = "image/jpeg,image/png,image/webp,.pdf,application/pdf";

  const preview = document.createElement("img");
  preview.alt = "Receipt preview";
  preview.hidden = true;
  preview.style.maxHeight = "12rem";
  preview.style.objectFit = "contain";
  preview.style.borderRadius = "6px";
  preview.style.border = "1px solid var(--border, #ddd)";

  let previewUrl: string | null = null;
  let chosenFile: File | null = null;

  fileRow.append(fileInput, preview);
  box.append(fileRow);

  // AI consent + read button (shown when own key is configured on desktop/folder)
  const aiWrap = document.createElement("div");
  aiWrap.style.marginBottom = "0.85rem";
  const aiHint = document.createElement("p");
  aiHint.className = "field-hint";
  aiHint.textContent = "Checking AI key…";
  aiWrap.append(aiHint);
  box.append(aiWrap);

  // Results / editable form area
  const resultWrap = document.createElement("div");
  resultWrap.hidden = true;
  resultWrap.style.display = "flex";
  resultWrap.style.flexDirection = "column";
  resultWrap.style.gap = "0.65rem";
  box.append(resultWrap);

  const matchBox = document.createElement("div");
  const entBox = document.createElement("div");
  const formGrid = document.createElement("div");
  formGrid.style.display = "grid";
  formGrid.style.gridTemplateColumns = "1fr 1fr";
  formGrid.style.gap = "0.5rem";

  const makeField = (labelText: string, input: HTMLInputElement | HTMLSelectElement): HTMLLabelElement => {
    const lbl = document.createElement("label");
    lbl.className = "contact-field";
    const span = document.createElement("span");
    span.textContent = labelText;
    lbl.append(span, input);
    return lbl;
  };

  const supplierIn = document.createElement("input");
  supplierIn.type = "text";
  const dateIn = document.createElement("input");
  dateIn.type = "date";
  dateIn.value = localToday();
  const totalIn = document.createElement("input");
  totalIn.type = "text";
  totalIn.inputMode = "decimal";
  const descIn = document.createElement("input");
  descIn.type = "text";

  const accountIn = document.createElement("input");
  accountIn.type = "text";
  const dlId = `scan-receipt-accounts-${Date.now()}`;
  accountIn.setAttribute("list", dlId);
  const dl = document.createElement("datalist");
  dl.id = dlId;
  for (const c of codes) {
    const opt = document.createElement("option");
    opt.value = c;
    dl.append(opt);
  }
  box.append(dl);

  const taxSel = document.createElement("select");
  for (const [val, label] of [
    ["15% GST on Expenses", "GST on Expenses"],
    ["Zero Rated Expenses", "Zero rated"],
    ["GST Exempt", "Exempt"],
    ["No GST", "No GST"],
  ] as const) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = label;
    taxSel.append(opt);
  }

  const entitySel = document.createElement("select");
  if (keepers.length > 1) {
    const pick = document.createElement("option");
    pick.value = "";
    pick.textContent = "Choose entity";
    entitySel.append(pick);
    for (const e of keepers) {
      const opt = document.createElement("option");
      opt.value = e.id;
      opt.textContent = e.name;
      if (state.entityFilter === e.id) opt.selected = true;
      entitySel.append(opt);
    }
  }

  formGrid.append(
    makeField("Supplier", supplierIn),
    makeField("Date", dateIn),
    makeField(`Total (${booksCurrency()})`, totalIn),
    makeField("Account", accountIn),
    makeField("Description", descIn),
    makeField("Tax treatment", taxSel),
  );
  if (keepers.length > 1) formGrid.append(makeField("Entity", entitySel));

  resultWrap.append(matchBox, entBox, formGrid);

  // Dialog footer actions
  const actions = document.createElement("div");
  actions.className = "ask-on-page-actions";
  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.textContent = "Cancel";
  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "primary";
  saveBtn.textContent = "Save draft bill & review";
  saveBtn.disabled = true;
  actions.append(closeBtn, saveBtn);
  box.append(actions);

  let selectedEntertainment: EntertainmentTreatment = "full-100";

  const populateFromReceipt = (r: ScannedReceipt): void => {
    resultWrap.hidden = false;
    saveBtn.disabled = false;
    supplierIn.value = r.supplier;
    if (r.date) dateIn.value = r.date;
    totalIn.value = (r.totalCents / 100).toFixed(2);
    descIn.value = r.description || r.supplier;
    if (r.suggestedAccountCode) {
      const canon = canonicalCodeFor(r.suggestedAccountCode, codes);
      accountIn.value = canon ?? r.suggestedAccountCode;
    }

    // Bank match check
    matchBox.textContent = "";
    const matches = findReceiptBankMatches(r, state.ledger.transactions);
    if (matches.length > 0) {
      const top = matches[0]!;
      const noteEl = document.createElement("div");
      noteEl.className = "needs-attention";
      noteEl.style.padding = "0.5rem 0.75rem";
      const txt = document.createElement("span");
      txt.textContent = `Matches a bank line already in your books: ${top.transaction.date} · ${top.transaction.otherParty || top.transaction.particulars} · ${booksMoney(Math.abs(top.transaction.amount))}. `;
      const jump = document.createElement("button");
      jump.type = "button";
      jump.className = "link-button";
      jump.textContent = "Open on Reconcile →";
      jump.addEventListener("click", () => {
        finish();
        showOneLine(top.transaction.id);
      });
      noteEl.append(txt, jump);
      matchBox.append(noteEl);
    } else {
      const noteEl = document.createElement("p");
      noteEl.className = "field-hint";
      noteEl.style.margin = "0";
      noteEl.textContent =
        "No matching bank line found yet. If you paid personally (personal card or cash), save this draft bill and record the payment as paid outside the bank (Shareholder Current Account / Owner Funds).";
      matchBox.append(noteEl);
    }

    // Entertainment prompt for food & drink
    entBox.textContent = "";
    if (r.isFoodOrDrink) {
      const choices = entertainmentChoicesFor(country.id);
      const wrap = document.createElement("fieldset");
      wrap.style.border = "1px solid var(--border, #ddd)";
      wrap.style.borderRadius = "6px";
      wrap.style.padding = "0.5rem 0.75rem";
      const legend = document.createElement("legend");
      legend.textContent = "This looks like food or drink — how should it be treated?";
      wrap.append(legend);
      for (const ch of choices) {
        const lbl = document.createElement("label");
        lbl.style.display = "block";
        lbl.style.marginBottom = "0.35rem";
        const radio = document.createElement("input");
        radio.type = "radio";
        radio.name = "scan-ent-choice";
        radio.value = ch.id;
        radio.checked = ch.id === selectedEntertainment;
        radio.addEventListener("change", () => {
          selectedEntertainment = ch.id;
          taxSel.value = ch.taxType;
          if (ch.id === "half-50" && !descIn.value.includes("50%")) {
            descIn.value = `${descIn.value} (50% entertainment)`.trim();
          } else if (ch.id === "private-0" && !descIn.value.toLowerCase().includes("private")) {
            descIn.value = `${descIn.value} (private)`.trim();
          }
        });
        lbl.append(radio, ` ${ch.label}`);
        wrap.append(lbl);
      }
      entBox.append(wrap);
    }
  };

  fileInput.addEventListener("change", () => {
    chosenFile = fileInput.files?.[0] ?? null;
    if (previewUrl) {
      URL.revokeObjectURL(previewUrl);
      previewUrl = null;
    }
    if (chosenFile && chosenFile.type.startsWith("image/")) {
      previewUrl = URL.createObjectURL(chosenFile);
      preview.src = previewUrl;
      preview.hidden = false;
    } else {
      preview.hidden = true;
    }
    if (chosenFile) {
      resultWrap.hidden = false;
      saveBtn.disabled = false;
    }
  });

  // Set up AI reader controls based on user's own key
  void (async () => {
    aiWrap.textContent = "";
    if (!aiAllowed()) {
      const msg = document.createElement("p");
      msg.className = "field-hint";
      msg.style.margin = "0";
      msg.textContent =
        "AI is turned off for these books (turn it on in AI set-up to read receipts with AI). You can still attach the receipt and fill in the details below.";
      aiWrap.append(msg);
      return;
    }
    const status = aiRoute() === "folder" ? await aiStatus() : null;
    const canRead =
      status !== null &&
      status.configured &&
      status.sharedKey !== true &&
      detectProvider(status.key) !== "jev";

    if (!canRead) {
      const msg = document.createElement("p");
      msg.className = "field-hint";
      msg.style.margin = "0";
      msg.textContent =
        "No personal AI vision key is configured for these books (AI page → add a Claude, Gemini, or OpenAI key). You can still attach the receipt and fill in the details below.";
      aiWrap.append(msg);
      return;
    }

    const provider = PROVIDER_NAMES[detectProvider(status.key)];
    const agreeLbl = document.createElement("label");
    agreeLbl.style.display = "block";
    agreeLbl.style.marginBottom = "0.4rem";
    const agree = document.createElement("input");
    agree.type = "checkbox";
    agreeLbl.append(agree, ` Send this receipt to ${provider} under my own key to read the details.`);

    const readBtn = document.createElement("button");
    readBtn.type = "button";
    readBtn.className = "primary";
    readBtn.textContent = "Read receipt with AI";
    readBtn.disabled = true;

    const statusSpan = document.createElement("span");
    statusSpan.className = "field-hint";
    statusSpan.style.marginLeft = "0.5rem";

    const syncRead = (): void => {
      readBtn.disabled = !agree.checked || chosenFile === null;
    };
    agree.addEventListener("change", syncRead);
    fileInput.addEventListener("change", syncRead);

    readBtn.addEventListener("click", () => {
      if (!chosenFile || !agree.checked || !aiAllowed()) return;
      readBtn.disabled = true;
      statusSpan.textContent = `Reading with ${provider}…`;
      void (async () => {
        const prompt = receiptExtractionPrompt(state.chart, country.id);
        const answer = await aiReadDocument(prompt, chosenFile!);
        readBtn.disabled = false;
        if (answer === null || answer.error) {
          statusSpan.textContent = answer?.error ?? "Could not read this receipt.";
          return;
        }
        const parsed = parseReceiptExtraction(answer.text ?? "", booksCurrency(), country.dayFirst);
        if (parsed === null) {
          statusSpan.textContent = "Could not extract a total from that image — fill in the fields below.";
          return;
        }
        statusSpan.textContent = "Read — check the details below before saving.";
        populateFromReceipt(parsed);
      })();
    });

    aiWrap.append(agreeLbl, readBtn, statusSpan);
  })();

  const finish = (): void => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    box.close();
    box.remove();
  };

  closeBtn.addEventListener("click", finish);
  box.addEventListener("cancel", (e) => {
    e.preventDefault();
    finish();
  });

  saveBtn.addEventListener("click", () => {
    if (saveBtn.disabled) return;
    void (async () => {
      saveBtn.disabled = true;
      try {
        const supplier = supplierIn.value.trim();
        const date = dateIn.value.trim();
        const gross = parseAmount(totalIn.value.trim(), booksCurrency()) ?? 0;
        const acctRaw = accountIn.value.trim();
        const label = codes.includes(acctRaw) ? acctRaw : canonicalCodeFor(acctRaw, codes);

        if (!supplier || !/^\d{4}-\d{2}-\d{2}$/.test(date) || gross <= 0 || label === null) {
          await tellOnPage("Enter a supplier, date, amount above zero, and an account from your chart.");
          return;
        }

        const ownerId =
          keepers.length === 1
            ? keepers[0]!.id
            : keepers.length > 1
              ? entitySel.value || undefined
              : undefined;
        if (keepers.length > 0) {
          if (ownerId === undefined) {
            await tellOnPage("Choose which entity this receipt belongs to.");
            return;
          }
          if (controlAccountFor(ownerId, "purchase") === undefined) {
            await tellOnPage("That entity has no Accounts Payable account for bills yet. Add one on the Bills page first.");
            return;
          }
        }

        const existing = state.ledger.invoices ?? [];
        const made = documentsFromRows(
          [
            {
              date,
              contact: supplier,
              reference: "",
              description: descIn.value.trim() || supplier,
              accountCode: splitAccountLabel(label).code || label,
              taxType: taxSel.value,
              gross,
              due: date,
            },
          ],
          "purchase",
          existing,
          {
            taxed: (t) => t === "15% GST on Expenses",
            currency: booksCurrency(),
            status: "Draft",
            ...(ownerId !== undefined ? { entityId: ownerId } : {}),
            ...(numberingFor("purchase") !== undefined ? { numbering: numberingFor("purchase")! } : {}),
          },
        );
        const doc = made[0];
        if (!doc) return;

        const nextInvoices = [...existing, doc];
        state.ledger = { ...state.ledger, invoices: nextInvoices };
        state.persistent = await savePart(state.ledger, "invoices");
        await record("invoiceBatch", `Scanned receipt draft bill ${doc.number} (${supplier})`, null, [doc]);

        // Attach the receipt file automatically if valid
        if (chosenFile && attachmentProblem({ name: chosenFile.name, size: chosenFile.size }) === null) {
          try {
            const id = newAttachmentId();
            const sha256 = attachmentDigest(await chosenFile.arrayBuffer());
            if (await putFile(id, chosenFile)) {
              const attachment: Attachment = {
                id,
                name: chosenFile.name,
                type: chosenFile.type || "application/octet-stream",
                size: chosenFile.size,
                added: new Date().toISOString(),
                sha256,
                owner: documentOwner("purchase", doc.number),
              };
              const prevAtt = state.ledger.attachments ?? [];
              const nextAtt = [...prevAtt, attachment];
              state.ledger = { ...state.ledger, attachments: nextAtt };
              state.persistent = await save(state.ledger);
            }
          } catch (err) {
            // A refused save (lock date, read-only) is said by the lock guard,
            // which puts the books back; swallowing it here hid it (P6).
            if (err instanceof RefusedChange) throw err;
            console.error("attach scanned receipt:", err);
            noteBriefly("The bill was saved, but the receipt could not be attached. Attach it from the bill.");
          }
        }

        finish();
        redraw("bills");
        noteBriefly(`Saved draft bill ${doc.number} — review and approve when ready.`);
        editBill(doc.number);
      } finally {
        saveBtn.disabled = false;
      }
    })();
  });

  document.body.append(box);
  box.showModal();
}
