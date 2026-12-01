import "./computer-screen.css";
import { html, LitElement, nothing, type PropertyValues } from "lit";
import { Check, Expand, Globe, Hand, LockKeyhole, Monitor, RefreshCw, Shrink, X } from "lucide";
import type RFB from "@novnc/novnc";
import { webFetch, withBase, type CoreSession, type TurnOptions } from "./core-bridge";
import { icon } from "./icons";
import type { Me } from "./shell-state";
import { errMessage } from "../../chassis/src/errors";

const sources = {
  browser: {
    title: "Browser",
    detail: "Websites in Chromium",
    glyph: Globe,
    empty: "No browser is paired with this chat.",
  },
  desktop: {
    title: "Private desktop",
    detail: "Apps and files in Linux",
    glyph: Monitor,
    empty: "No private desktop is running.",
  },
};
type Kind = keyof typeof sources;
const kinds = Object.keys(sources) as Kind[];
interface Target {
  id: string;
  label: string;
  previewUrl: string;
  controlUrl: string;
}
interface Source {
  kind: Kind;
  targets: Target[];
  error?: string;
}

function localUrl(path: string): URL {
  if (!path.startsWith("/") || new URL(path, location.origin).origin !== location.origin)
    throw new Error("Invalid screen address.");
  return new URL(withBase(path), location.origin);
}

async function discover(kind: Kind, id: string, signal: AbortSignal): Promise<Source> {
  try {
    const response = await webFetch(withBase(`/api/sessions/${encodeURIComponent(id)}/computer/${kind}`), {
      signal,
      cache: "no-store",
      redirect: "error",
    });
    if (response.status === 404 || (response.ok && response.headers.get("content-type")?.startsWith("text/html")))
      return { kind, targets: [], error: "Unavailable in this chat." };
    if (!response.ok) throw new Error(`Could not load screens (HTTP ${response.status}).`);
    const { targets } = (await response.json()) as { targets: Target[] };
    if (!Array.isArray(targets)) throw new Error("Invalid screen list.");
    return { kind, targets };
  } catch (error) {
    return { kind, targets: [], error: errMessage(error, "Could not load screens.") };
  }
}

export function computerScreenButton(
  session: CoreSession | undefined | null,
  me: Me | null,
  open: (opener: HTMLElement) => void,
) {
  if (
    !me ||
    me.impersonatedBy ||
    !session?.id ||
    session.type !== "dm" ||
    session.scopeId !== me.personalScope ||
    !session.threadRef.startsWith("web:")
  )
    return nothing;
  return html`<button
    type="button"
    class="session-tool computer-screen-trigger"
    aria-label="Screen"
    @click=${(event: Event) => open(event.currentTarget as HTMLElement)}
  >
    ${icon(Monitor, 16)}<span>Screen</span>
  </button>`;
}

export class ComputerScreen extends LitElement {
  static properties = { sessionId: {}, expanded: { type: Boolean, reflect: true } };
  declare sessionId: string;
  declare onClose: () => void;
  private expanded = false;
  private available: Source[] = [];
  private kind: Kind = "browser";
  private target?: Target;
  private mode: "preview" | "connecting" | "control" = "preview";
  private image = "";
  private error = "";
  private discovery?: AbortController;
  private display?: AbortController;
  private timer?: number;
  private client?: RFB;
  private observer?: IntersectionObserver;
  private inView = true;

  protected createRenderRoot() {
    return this;
  }

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener("visibilitychange", this.visibility);
    if (typeof IntersectionObserver !== "undefined") {
      this.observer = new IntersectionObserver(([entry]) => {
        if (entry && this.inView !== entry.isIntersecting) {
          this.inView = entry.isIntersecting;
          this.visibility();
        }
      });
      this.observer.observe(this);
    }
    if (this.hasUpdated) void this.load();
  }

  protected updated(changes: PropertyValues) {
    if (changes.has("sessionId")) void this.load();
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    this.discovery?.abort();
    this.observer?.disconnect();
    document.removeEventListener("visibilitychange", this.visibility);
    this.stopDisplay();
  }

  private visibility = () => {
    if (document.hidden || !this.inView) this.stopDisplay();
    else this.preview();
  };

  private async load() {
    this.discovery?.abort();
    this.stopDisplay();
    this.available = [];
    this.target = undefined;
    this.requestUpdate();
    const { signal } = (this.discovery = new AbortController());
    const rows = await Promise.all(kinds.map((kind) => discover(kind, this.sessionId, signal)));
    if (signal.aborted) return;
    this.available = rows;
    this.select(
      rows.find((row) => row.kind === this.kind && row.targets.length) ??
        rows.find((row) => row.targets.length) ??
        rows[0]!,
    );
  }

  private select(source: Source, id?: string) {
    this.kind = source.kind;
    this.target = id ? source.targets.find((target) => target.id === id) : source.targets[0];
    this.preview();
  }

  briefing(): TurnOptions["surfaceBriefing"] {
    if (!this.target || !(this.image || this.mode === "control")) return undefined;
    return {
      name: "Screen",
      state: JSON.stringify({ kind: this.kind, id: this.target.id }),
      instructions:
        this.kind === "browser"
          ? "For website work requested in this turn, use this conversation's paired local Browser Use session."
          : "For desktop work requested in this turn, use the private Linux desktop app identified in the state.",
    };
  }

  private replaceImage(next: string) {
    if (this.image) URL.revokeObjectURL(this.image);
    this.image = next;
  }

  private stopDisplay() {
    this.display?.abort();
    window.clearTimeout(this.timer);
    const client = this.client;
    this.client = undefined;
    client?.disconnect();
    this.replaceImage("");
    this.error = "";
    this.mode = "preview";
    this.requestUpdate();
  }

  private preview(message = "") {
    this.stopDisplay();
    this.error = message;
    if (!this.target || !this.isConnected || document.hidden || !this.inView) return;
    const { signal } = (this.display = new AbortController());
    const path = this.target.previewUrl;
    const refresh = async () => {
      try {
        const response = await webFetch(localUrl(path), { signal, cache: "no-store", redirect: "error" });
        if (
          !response.ok ||
          !["image/jpeg", "image/png"].includes(response.headers.get("content-type")?.split(";")[0] ?? "")
        )
          throw new Error(`Could not read the screen (HTTP ${response.status}).`);
        const blob = await response.blob();
        if (signal.aborted) return;
        this.replaceImage(URL.createObjectURL(blob));
        this.timer = window.setTimeout(() => void refresh(), 1500);
      } catch (error) {
        if (signal.aborted) return;
        this.replaceImage("");
        this.error = errMessage(error, "Could not read the screen.");
      }
      this.requestUpdate();
    };
    void refresh();
  }

  private async takeControl() {
    if (!this.target || !this.image || this.mode !== "preview") return;
    const path = this.target.controlUrl;
    this.stopDisplay();
    this.mode = "connecting";
    const { signal } = (this.display = new AbortController());
    try {
      const [{ default: Client }] = await Promise.all([import("@novnc/novnc"), this.updateComplete]);
      if (signal.aborted) return;
      const url = localUrl(path);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const client = (this.client = new Client(this.querySelector<HTMLElement>(".computer-display")!, url.href, {
        wsProtocols: ["binary"],
      }));
      client.scaleViewport = true;
      client.addEventListener("connect", () => {
        if (signal.aborted) return;
        this.mode = "control";
        this.requestUpdate();
        client.focus();
      });
      client.addEventListener("disconnect", () => {
        if (!signal.aborted) this.preview("The control connection closed. You can try again.");
      });
    } catch (error) {
      if (!signal.aborted) this.preview(errMessage(error, "Could not take control."));
    }
  }

  private placeholder(source: Source | undefined) {
    if (this.mode === "connecting") return "Connecting…";
    if (!source) return "Finding screens…";
    if (!this.target) return source.error ?? sources[this.kind].empty;
    return this.error || "Waiting for the screen…";
  }

  render() {
    const source = this.available.find((row) => row.kind === this.kind);
    const hasFrame = Boolean(this.image);
    const status = {
      preview: hasFrame ? "Live preview · View only" : "No live preview",
      connecting: "Requesting control",
      control: "You have control",
    }[this.mode];
    const action = { preview: "Take control", connecting: "Cancel", control: "Release control" }[this.mode];
    return html`<header class="computer-heading">
        <span>${icon(Monitor, 18)} Screen</span
        ><button type="button" class="icon-btn" aria-label="Close screen" @click=${this.onClose}>${icon(X, 17)}</button>
      </header>
      <div class="computer-content">
        <div class="computer-caption">
          <h2>${this.target?.label ?? sources[this.kind].title}</h2>
          <span>${icon(LockKeyhole, 12)} Private</span>
        </div>
        <div class="computer-frame">
          <div
            class="computer-display"
            ?hidden=${this.mode === "preview"}
            @keydown=${(e: KeyboardEvent) => e.stopPropagation()}
          ></div>
          ${hasFrame ? html`<img src=${this.image} alt=${`${sources[this.kind].title} preview`} />` : nothing}
          ${
            this.mode === "control" || hasFrame
              ? html`<button
                  type="button"
                  class="computer-expand"
                  aria-label=${this.expanded ? "Restore panel" : "Expand screen"}
                  @click=${() => {
                  this.expanded = !this.expanded;
                }}
                >
                  ${icon(this.expanded ? Shrink : Expand, 15)}
                </button>`
              : nothing
          }
          ${
            this.mode === "connecting" || (this.mode === "preview" && !hasFrame)
              ? html`<div class="computer-placeholder" role="status">
                  ${icon(sources[this.kind].glyph, 24)}<span>${this.placeholder(source)}</span>
                </div>`
              : nothing
          }
        </div>
        <div class="computer-status" role="status">
          <span class=${this.mode === "control" || hasFrame ? "computer-status-dot live" : "computer-status-dot"}></span
          >${status}
        </div>
        <button
          type="button"
          class="computer-control"
          ?disabled=${this.mode === "preview" && !hasFrame}
          @click=${() => (this.mode === "preview" ? void this.takeControl() : this.preview())}
        >
          ${icon(Hand, 17)} ${action}
        </button>
        ${this.error && hasFrame ? html`<p role="status" class="computer-note">${this.error}</p>` : nothing}
        <div class="computer-source-heading">
          <h3>Works on</h3>
          <button
            type="button"
            class="icon-btn"
            aria-label="Refresh screens"
            ?disabled=${this.mode !== "preview" || !source}
            @click=${() => void this.load()}
          >
            ${icon(RefreshCw, 15)}
          </button>
        </div>
        <p class="computer-note">Choose the screen QM uses while this panel is open.</p>
        <div class="computer-choices">
          ${kinds.map(
            (kind) =>
              html`<button
                type="button"
                class="computer-choice"
                aria-pressed=${this.kind === kind ? "true" : "false"}
                ?disabled=${!source}
                @click=${() => {
              if (this.kind !== kind) this.select(this.available.find((row) => row.kind === kind)!);
            }}
              >
                <span>${icon(sources[kind].glyph, 18)}${this.kind === kind ? icon(Check, 14) : nothing}</span
                ><strong>${sources[kind].title}</strong><small>${sources[kind].detail}</small>
              </button>`,
          )}
        </div>
        ${
          source && source.targets.length > 1
            ? html`<label class="computer-picker"
                >Desktop<select @change=${(e: Event) => this.select(source, (e.target as HTMLSelectElement).value)}>
                  ${source.targets.map((target) => html`<option value=${target.id} ?selected=${target.id === this.target?.id}>${target.label}</option>`)}
                </select></label
              >`
            : nothing
        }
      </div>`;
  }
}

if (!customElements.get("qm-computer-screen")) customElements.define("qm-computer-screen", ComputerScreen);
