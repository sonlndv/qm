import { vi } from "./locale-vi.ts";

export type Locale = "en" | "vi";
export type Catalog = { phrases: Record<string, string>; patterns: Record<string, string> };

export const LOCALES: ReadonlyArray<{ value: Locale; label: string }> = [
  { value: "en", label: "English" },
  { value: "vi", label: "Tiếng Việt" },
];

const LOCALE_KEY = "locale";
const CATALOGS: Record<Exclude<Locale, "en">, Catalog> = { vi };
const ATTRIBUTES = ["title", "aria-label", "placeholder", "alt", "data-sheen"];
const UNTRANSLATED = [
  "qm-markdown, .markdown-content, pre, code, [contenteditable], .cm-editor",
  ".bot-note-text, .bot-row-title, .bot-row-description, .bot-head-name, .bot-head-description:not(button)",
  ".bot-head-description:not(.empty) > span, .bot-manage h1.bot-inline-title, .bot-manage div.bot-inline-desc",
  ".bot-inline-instructions.is-readonly, .bot-status-subject, .bot-chat-row .list-row-title, .bot-pick-name, .bot-pick-meta",
].join(", ");

type Pattern = { parts: string[]; target: string };

export function storedLocale(): Locale {
  try {
    const stored = localStorage.getItem(LOCALE_KEY);
    if (stored === "en" || stored === "vi") return stored;
  } catch {
    void 0;
  }
  return navigator.languages.some((tag) => tag.toLowerCase().startsWith("vi")) ? "vi" : "en";
}

export function setLocale(locale: Locale): void {
  try {
    localStorage.setItem(LOCALE_KEY, locale);
  } catch {
    void 0;
  }
  location.reload();
}

function patternParts(source: string): string[] {
  const parts: string[] = [];
  let rest = source;
  for (let i = 0; ; i++) {
    const at = rest.indexOf(`{${i}}`);
    if (at < 0) return [...parts, rest];
    parts.push(rest.slice(0, at));
    rest = rest.slice(at + `{${i}}`.length);
  }
}

function captures(parts: string[], text: string): string[] | null {
  const [head, ...tail] = parts;
  if (head === undefined || !tail.length || !text.startsWith(head)) return null;
  const found: string[] = [];
  let at = head.length;
  for (const [i, part] of tail.entries()) {
    const last = i === tail.length - 1;
    if (last && !text.endsWith(part)) return null;
    const end = last ? text.length - part.length : text.indexOf(part, at + 1);
    if (end <= at) return null;
    found.push(text.slice(at, end));
    at = end + part.length;
  }
  return found;
}

export function translator(catalog: Catalog): (text: string) => string | null {
  const phrases = new Map(Object.entries(catalog.phrases));
  const patterns: Pattern[] = Object.entries(catalog.patterns).map(([source, target]) => ({
    parts: patternParts(source),
    target,
  }));
  const lookup = (key: string): string | undefined => {
    const exact = phrases.get(key);
    if (exact !== undefined) return exact;
    for (const { parts, target } of patterns) {
      const values = captures(parts, key);
      if (values) return values.reduce((out, value, i) => out.replace(`{${i}}`, () => value), target);
    }
    return undefined;
  };
  return (text) => {
    const key = text.split(/\s+/).filter(Boolean).join(" ");
    const found = key ? lookup(key) : undefined;
    if (found === undefined) return null;
    return text.slice(0, text.length - text.trimStart().length) + found + text.slice(text.trimEnd().length);
  };
}

function localize(translate: (text: string) => string | null): void {
  const textNode = (node: Text): void => {
    if (node.parentElement?.closest(`${UNTRANSLATED}, textarea`)) return;
    const next = translate(node.data);
    if (next !== null && next !== node.data) node.data = next;
  };
  const attributes = (el: Element): void => {
    for (const name of ATTRIBUTES) {
      const value = el.getAttribute(name);
      const next = value ? translate(value) : null;
      if (next !== null && next !== value) el.setAttribute(name, next);
    }
  };
  const tree = (root: Node): void => {
    if (root instanceof Text) return textNode(root);
    if (!(root instanceof Element)) return;
    if (root.closest(UNTRANSLATED)) return;
    attributes(root);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode: (node) =>
        node instanceof Element && node.matches(UNTRANSLATED) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node instanceof Text) textNode(node);
      else attributes(node as Element);
    }
  };
  tree(document.documentElement);
  new MutationObserver((records) => {
    for (const record of records) {
      if (record.type === "characterData") tree(record.target);
      else if (record.type === "attributes") {
        if (!(record.target as Element).closest(UNTRANSLATED)) attributes(record.target as Element);
      } else record.addedNodes.forEach(tree);
    }
  }).observe(document.documentElement, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ATTRIBUTES,
  });
}

const locale = storedLocale();
if (locale !== "en") {
  document.documentElement.lang = locale;
  localize(translator(CATALOGS[locale]));
}
