import css from "./style.css";

export interface Texts {
  button: string;
  title: string;
  topic: string;
  message: string;
  email: string;
  emailHint: string;
  details: string;
  preview: string;
  page: string;
  pageTitle: string;
  width: string;
  language: string;
  version: string;
  privacy: string;
  send: string;
  sending: string;
  retry: string;
  cancel: string;
  close: string;
  sent: string;
  more: string;
  failed: string;
  limited: string;
}

export interface Options {
  /** Where the server package is mounted, such as /api/feedback. */
  endpoint: string;
  app: string;
  lang?: "en" | "de";
  /** Kind to label, in the order shown. The first is the default. */
  kinds?: Record<string, string>;
  texts?: Partial<Texts>;
  /** The floating button. Without it, open() or a data-feedback element opens the form. */
  button?: boolean;
  /** The app's version or build, sent with every entry. */
  version?: string;
}

export interface Open {
  kind?: string;
  /** Label to text. Shown in the form and always sent. */
  context?: Record<string, string>;
  /** Label to text. Shown with a checkbox, sent only if ticked. */
  details?: Record<string, string>;
}

const EN: Texts & { kinds: Record<string, string> } = {
  button: "Feedback",
  title: "Send feedback",
  topic: "Topic",
  message: "Message",
  email: "Email",
  emailHint: "(only if you want an answer)",
  details: "Also send",
  preview: "What will be sent",
  page: "Page",
  pageTitle: "Page title",
  width: "Window width",
  language: "Language",
  version: "Version",
  privacy: "Only this is stored. Your IP address is used to limit abuse and is not saved.",
  send: "Send",
  sending: "Sending…",
  retry: "Try again",
  cancel: "Cancel",
  close: "Close",
  sent: "Thanks, your feedback was sent.",
  more: "Send more",
  failed: "Not sent. Your text is still here.",
  limited: "Not sent: too many messages. Try again later. Your text is still here.",
  kinds: { general: "General", problem: "Something doesn’t work", idea: "Idea" },
};

const DE: typeof EN = {
  button: "Feedback",
  title: "Feedback senden",
  topic: "Thema",
  message: "Nachricht",
  email: "E-Mail",
  emailHint: "(nur für eine Antwort)",
  details: "Auch senden",
  preview: "Das wird gesendet",
  page: "Seite",
  pageTitle: "Seitentitel",
  width: "Fensterbreite",
  language: "Sprache",
  version: "Version",
  privacy: "Nur das wird gespeichert. Die IP-Adresse dient dem Schutz vor Missbrauch und wird nicht gespeichert.",
  send: "Senden",
  sending: "Wird gesendet …",
  retry: "Erneut versuchen",
  cancel: "Abbrechen",
  close: "Schließen",
  sent: "Danke, das Feedback wurde gesendet.",
  more: "Noch etwas senden",
  failed: "Nicht gesendet. Der Text bleibt hier.",
  limited: "Nicht gesendet: zu viele Nachrichten. Bitte später erneut versuchen. Der Text bleibt hier.",
  kinds: { general: "Allgemein", problem: "Etwas funktioniert nicht", idea: "Idee" },
};

const SEND_MS = 15_000;
// Pauses before each repeat. A longer Retry-After than the last one ends the attempts.
const PAUSES_MS = [1_000, 2_000, 4_000];
const REPEAT = new Set([0, 429, 502, 503, 504]);
const PREFIX = "data-feedback-";

type Attrs = Record<string, string | boolean | ((event: Event) => void)>;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (typeof value === "function") element.addEventListener(name, value);
    else if (value === true) element.setAttribute(name, "");
    else if (value !== false) element.setAttribute(name, value);
  }
  element.append(...children);
  return element;
}

let options: Options | undefined;
let texts = EN;
let root: ShadowRoot | undefined;
let host: HTMLElement | undefined;
let dialog: HTMLDialogElement | undefined;
// Kept until sent, so closing the form by mistake loses nothing.
let draft = { message: "", email: "" };
// One ID per entry, kept while the same entry is repeated, so the server stores it once.
let attempt = { body: "", id: "" };

function uuid(): string {
  // crypto.randomUUID needs HTTPS; this works on any page.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Send until the server confirms or the repeats run out. Return the last status, 0 for no answer. */
async function deliver(endpoint: string, body: string): Promise<number> {
  for (let tries = 0; ; tries++) {
    let status = 0;
    let wait = 0;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(SEND_MS),
        body,
      });
      status = response.status;
      wait = Number(response.headers.get("Retry-After")) * 1000 || 0;
    } catch {
      status = 0;
    }
    const pause = PAUSES_MS[tries];
    if (!REPEAT.has(status) || pause === undefined || wait > PAUSES_MS[PAUSES_MS.length - 1]) return status;
    await new Promise((resolve) => setTimeout(resolve, Math.max(pause, wait)));
  }
}

export function init(settings: Options): void {
  if (!options) document.addEventListener("click", clicked);
  options = settings;
  const lang = settings.lang ?? (document.documentElement.lang.startsWith("de") ? "de" : "en");
  texts = { ...(lang === "de" ? DE : EN), ...settings.texts };
  host?.remove();
  host = h("div", { "data-feedback-kit": true });
  root = host.attachShadow({ mode: "open" });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(css);
  root.adoptedStyleSheets = [sheet];
  if (settings.button !== false) {
    root.append(h("button", { type: "button", class: "fab", part: "button", click: () => open() }, texts.button));
  }
  dialog = h("dialog", { "aria-labelledby": "title" });
  root.append(dialog);
  document.body.append(host);
}

function clicked(event: MouseEvent): void {
  const target = event.target instanceof Element ? event.target.closest("[data-feedback]") : null;
  if (!target || !options) return;
  event.preventDefault();
  const context: Record<string, string> = {};
  for (const { name, value } of target.attributes) {
    if (name.startsWith(PREFIX)) context[name.slice(PREFIX.length)] = value;
  }
  open({ kind: target.getAttribute("data-feedback") || undefined, context });
}

export function open(about: Open = {}): void {
  if (!options || !dialog) throw new Error("feedback-kit: call init() first");
  const settings = options;
  const box = dialog;
  const kinds = Object.entries(settings.kinds ?? texts.kinds);
  let kind = kinds.some(([value]) => value === about.kind) ? about.kind! : kinds[0][0];
  const context = about.context ?? {};
  const details = Object.entries(about.details ?? {});
  const ticked = new Set<string>();
  const page = location.pathname;
  // Cut by code points, so an emoji is never split in half.
  const title = Array.from(document.title.trim()).slice(0, 200).join("");
  // Sent with every entry under fixed keys, shown with the form's labels.
  const automatic = (
    [
      ["title", texts.pageTitle, title],
      ["width", texts.width, `${innerWidth} px`],
      ["language", texts.language, navigator.language],
      ["version", texts.version, settings.version ?? ""],
    ] satisfies [string, string, string][]
  ).filter(([, , value]) => value);

  const message = h("textarea", { name: "message", required: true, maxlength: "4000", rows: "5" });
  message.value = draft.message;
  const email = h("input", { name: "email", type: "email", maxlength: "254", autocomplete: "email" });
  email.value = draft.email;
  const preview = h("dl");
  const error = h("p", { class: "error", role: "alert" });
  const send = h("button", { type: "submit", class: "primary" }, texts.send);

  const update = (): void => {
    draft = { message: message.value, email: email.value };
    const rows: [string, string][] = [
      [texts.topic, kinds.find(([value]) => value === kind)![1]],
      [texts.message, message.value.trim() || "—"],
      [texts.page, page],
      ...automatic.map(([, label, value]): [string, string] => [label, value]),
      ...Object.entries(context),
      ...(email.value.trim() ? [[texts.email, email.value.trim()] as [string, string]] : []),
      ...details.filter(([label]) => ticked.has(label)),
    ];
    preview.replaceChildren(...rows.flatMap(([name, value]) => [h("dt", {}, name), h("dd", {}, value)]));
  };

  const radios = kinds.map(([value, label]) =>
    h(
      "label",
      { class: "choice" },
      h("input", {
        type: "radio",
        name: "kind",
        value,
        checked: value === kind,
        change: () => {
          kind = value;
          update();
        },
      }),
      label,
    ),
  );
  const boxes = details.map(([label, value]) =>
    h(
      "label",
      { class: "choice" },
      h("input", {
        type: "checkbox",
        change: (event: Event) => {
          if ((event.target as HTMLInputElement).checked) ticked.add(label);
          else ticked.delete(label);
          update();
        },
      }),
      `${label}: ${value}`,
    ),
  );

  const close = (): void => box.close();
  const heading = h("h2", { tabindex: "-1" }, texts.sent);
  const done = h(
    "div",
    { class: "done", hidden: true },
    heading,
    h(
      "div",
      { class: "actions" },
      h("button", { type: "button", click: () => open(about) }, texts.more),
      h("button", { type: "button", class: "primary", click: close }, texts.close),
    ),
  );

  const submit = async (event: Event): Promise<void> => {
    event.preventDefault();
    if (send.disabled) return;
    if (!message.value.trim()) {
      message.value = "";
      form.reportValidity();
      return;
    }
    send.disabled = true;
    send.textContent = texts.sending;
    error.textContent = "";
    const entry = {
      app: settings.app,
      kind,
      message: message.value.trim(),
      page,
      context: {
        ...Object.fromEntries(automatic.map(([key, , value]) => [key, value])),
        ...context,
        ...Object.fromEntries(details.filter(([label]) => ticked.has(label))),
      },
      email: email.value.trim(),
    };
    const body = JSON.stringify(entry);
    // Changed text is a new entry. The same text again is the same entry, even if it was stored.
    if (body !== attempt.body) attempt = { body, id: uuid() };
    const status = await deliver(settings.endpoint, JSON.stringify({ id: attempt.id, ...entry }));
    send.disabled = false;
    send.textContent = status === 201 ? texts.send : texts.retry;
    if (status === 201) {
      draft = { message: "", email: "" };
      attempt = { body: "", id: "" };
      form.hidden = true;
      done.hidden = false;
      heading.focus();
    } else {
      error.textContent = status === 429 ? texts.limited : texts.failed;
    }
  };

  const form = h(
    "form",
    { submit },
    h(
      "div",
      { class: "head" },
      h("h2", { id: "title" }, texts.title),
      h("button", { type: "button", class: "x", "aria-label": texts.close, click: close }, "×"),
    ),
    h("fieldset", {}, h("legend", {}, texts.topic), ...radios),
    h("label", { class: "field" }, h("span", {}, texts.message), message),
    h("label", { class: "field" }, h("span", {}, texts.email, " ", h("small", {}, texts.emailHint)), email),
    ...(boxes.length ? [h("fieldset", {}, h("legend", {}, texts.details), ...boxes)] : []),
    h("section", { class: "preview", "aria-labelledby": "preview" }, h("h3", { id: "preview" }, texts.preview), preview, h("p", {}, texts.privacy)),
    error,
    h(
      "div",
      { class: "actions" },
      h("button", { type: "button", click: close }, texts.cancel),
      send,
    ),
  );
  message.addEventListener("input", update);
  email.addEventListener("input", update);
  update();
  box.replaceChildren(form, done);
  if (!box.open) box.showModal();
  message.focus();
}
