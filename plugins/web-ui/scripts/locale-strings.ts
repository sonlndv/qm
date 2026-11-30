import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { format, resolveConfig } from "prettier";
import ts from "typescript";
import type { Catalog } from "../src/locale.ts";
import { vi } from "../src/locale-vi.ts";

const SRC = join(import.meta.dirname, "..", "src");
const CATALOG = join(SRC, "locale-vi.ts");
const ATTRIBUTES = ["title", "aria-label", "placeholder", "alt"];
const CODE_CHARACTERS = ["/", "_", "=", "<", ">", "{", "}", "\\", "#", "@", "|", "`"];
const HARNESS_TERMS = [
  "agent",
  "bot",
  "persona",
  "skill",
  "prompt",
  "tool",
  "cron",
  "loop",
  "swarm",
  "memory",
  "webhook",
  "monitor",
];

const collapse = (text: string): string => text.split(/\s+/).join(" ").trim();

const uiText = (text: string): boolean => {
  const first = text.charCodeAt(0);
  return (
    text.length > 1 &&
    text.length <= 240 &&
    first >= 65 &&
    first <= 90 &&
    /[a-z]/.test(text) &&
    !CODE_CHARACTERS.some((c) => text.includes(c))
  );
};

function templateStrings(chunks: string[], phrases: Set<string>): void {
  let inTag = false;
  let text = "";
  const flush = (): void => {
    const value = collapse(text);
    if (/[A-Za-z]/.test(value) && !value.includes("\u0000")) phrases.add(value);
    text = "";
  };
  const source = chunks.join("\u0000");
  for (let i = 0; i < source.length; i++) {
    const c = source[i]!;
    if (!inTag && c === "<") {
      flush();
      inTag = true;
      const tagEnd = source.indexOf(">", i);
      const tag = source.slice(i, tagEnd < 0 ? undefined : tagEnd);
      for (const name of ATTRIBUTES) {
        const start = tag.indexOf(` ${name}="`);
        if (start < 0) continue;
        const valueStart = start + name.length + 3;
        const value = collapse(tag.slice(valueStart, tag.indexOf('"', valueStart)));
        if (value && !value.includes("\u0000") && /[A-Za-z]/.test(value)) phrases.add(value);
      }
    } else if (inTag && c === ">") inTag = false;
    else if (!inTag && c === "\u0000") flush();
    else if (!inTag) text += c;
  }
  flush();
}

function collect(file: string, phrases: Set<string>, patterns: Set<string>): void {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (ts.isTaggedTemplateExpression(node) && ["html", "svg"].includes(node.tag.getText())) {
      const template = node.template;
      templateStrings(
        ts.isNoSubstitutionTemplateLiteral(template)
          ? [template.text]
          : [template.head.text, ...template.templateSpans.map((span) => span.literal.text)],
        phrases,
      );
      if (ts.isTemplateExpression(template)) template.templateSpans.forEach((span) => visit(span.expression));
      return;
    }
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const value = collapse(node.text);
      if (uiText(value)) phrases.add(value);
    } else if (ts.isTemplateExpression(node) && !ts.isTaggedTemplateExpression(node.parent)) {
      const key = collapse(
        node.templateSpans.reduce((out, span, i) => `${out}{${i}}${span.literal.text}`, node.head.text),
      );
      const literal = key.replace(/\{\d+\}/g, "");
      if (uiText(key.startsWith("{") ? literal.trim() || key : key) && /[a-z]{2}/.test(literal)) patterns.add(key);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return files(path);
    return entry.name.endsWith(".ts") && !entry.name.startsWith("locale") ? [path] : [];
  });
}

const phrases = new Set<string>();
const patterns = new Set<string>();
for (const file of files(SRC)) collect(file, phrases, patterns);

async function merge(sources: string[]): Promise<void> {
  const next: Catalog = { phrases: { ...vi.phrases }, patterns: { ...vi.patterns } };
  const problems: string[] = [];
  for (const file of sources) {
    const incoming = JSON.parse(readFileSync(file, "utf8")) as Partial<Catalog>;
    for (const kind of ["phrases", "patterns"] as const) {
      for (const [source, target] of Object.entries(incoming[kind] ?? {})) {
        const value = target.normalize("NFC").trim();
        const lost = [...source.matchAll(/\{\d+\}/g)].map(([p]) => p).filter((p) => !value.includes(p));
        if (!value) problems.push(`${file}: empty translation for ${JSON.stringify(source)}`);
        else if (lost.length) problems.push(`${file}: ${JSON.stringify(value)} drops ${lost.join(", ")}`);
        else next[kind][source] = value;
        if (!(kind === "phrases" ? phrases : patterns).has(source))
          console.error(`note: ${JSON.stringify(source)} is not in the web UI source`);
      }
    }
  }
  const untranslatedTerms = (source: string, value: string): string[] =>
    HARNESS_TERMS.filter(
      (term) => new RegExp(`\\b${term}s?\\b`, "i").test(source) && !value.toLowerCase().includes(term),
    );
  const renamed = Object.fromEntries(
    (["phrases", "patterns"] as const).map((kind) => [
      kind,
      Object.fromEntries(
        Object.entries(next[kind]).filter(([source, value]) => untranslatedTerms(source, value).length),
      ),
    ]),
  );
  const renamedCount = Object.keys(renamed.phrases).length + Object.keys(renamed.patterns).length;
  if (renamedCount) {
    console.log(JSON.stringify(renamed, null, 2));
    problems.push(
      `${renamedCount} translations rename a harness term (${HARNESS_TERMS.join(", ")}); keep it in English`,
    );
  }
  if (problems.length) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  const sorted = (entries: Record<string, string>): Record<string, string> =>
    Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)));
  const catalog = { phrases: sorted(next.phrases), patterns: sorted(next.patterns) };
  const source = `import type { Catalog } from "./locale.ts";\n\nexport const vi: Catalog = ${JSON.stringify(catalog)};\n`;
  writeFileSync(CATALOG, await format(source, { ...(await resolveConfig(CATALOG)), filepath: CATALOG }));
  console.error(
    `wrote ${Object.keys(catalog.phrases).length} phrases and ${Object.keys(catalog.patterns).length} patterns`,
  );
}

const mergeAt = process.argv.indexOf("--merge");
if (mergeAt >= 0) await merge(process.argv.slice(mergeAt + 1));
else {
  const missing = {
    phrases: [...phrases].filter((p) => !Object.hasOwn(vi.phrases, p)).sort(),
    patterns: [...patterns].filter((p) => !Object.hasOwn(vi.patterns, p)).sort(),
  };
  console.log(JSON.stringify(missing, null, 2));
  console.error(
    `${missing.phrases.length} of ${phrases.size} phrases and ${missing.patterns.length} of ${patterns.size} patterns have no Vietnamese yet`,
  );
}
