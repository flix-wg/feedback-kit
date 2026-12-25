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
  privacy: string;
  send: string;
  sending: string;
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
  privacy: "Only this is stored. Your IP address is used to limit abuse and is not saved.",
  send: "Send",
  sending: "Sending…",
  cancel: "Cancel",
  close: "Close",
  sent: "Thanks, your feedback was sent.",
  more: "Send more",
  failed: "Not sent. Your text is still here, so you can try again.",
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
  privacy: "Nur das wird gespeichert. Die IP-Adresse dient dem Schutz vor Missbrauch und wird nicht gespeichert.",
  send: "Senden",
  sending: "Wird gesendet …",
  cancel: "Abbrechen",
  close: "Schließen",
  sent: "Danke, das Feedback wurde gesendet.",
  more: "Noch etwas senden",
  failed: "Nicht gesendet. Der Text bleibt hier für einen neuen Versuch.",
  limited: "Nicht gesendet: zu viele Nachrichten. Bitte später erneut versuchen. Der Text bleibt hier.",
  kinds: { general: "Allgemein", problem: "Etwas funktioniert nicht", idea: "Idee" },
};

const SEND_MS = 15_000;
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
    let status = 0;
    try {
      const response = await fetch(settings.endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "omit",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(SEND_MS),
        body: JSON.stringify({
          app: settings.app,
          kind,
          message: message.value.trim(),
          page,
          context: { ...context, ...Object.fromEntries(details.filter(([label]) => ticked.has(label))) },
          email: email.value.trim(),
        }),
      });
      status = response.status;
    } catch {
      status = 0;
    }
    send.disabled = false;
    send.textContent = texts.send;
    if (status === 201) {
      draft = { message: "", email: "" };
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
