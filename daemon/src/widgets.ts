import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Service, State, Supervisor } from "./supervisor.ts";

/**
 * Card data for the Windows widgets: one widget per group.
 *
 * The widget provider (widgets/TuluWidgets) is a thin shell: it fetches this data and the
 * Adaptive Card template from here, and sends button presses back as API calls. So the look
 * (widgets/templates/group.json) and what's shown (this file) change without reinstalling it.
 */

export type WidgetSize = "small" | "medium" | "large";

/** How many services fit. Widgets don't scroll, so the rest become a "more" line. */
export const TOP_N: Record<WidgetSize, number> = { small: 0, medium: 3, large: 6 };

export const TEMPLATE_PATH = resolve(import.meta.dirname, "../../widgets/templates/group.json");

export function readTemplate(path = TEMPLATE_PATH): string {
  return readFileSync(path, "utf8");
}

/** Adaptive Card text colors. */
type Color = "default" | "accent" | "good" | "warning" | "attention";

const STATE: Record<State, { label: string; color: Color; dot: string; headline: string }> = {
  running: { label: "Running", color: "good", dot: "●", headline: "is running" },
  busy: { label: "Working…", color: "warning", dot: "⏳", headline: "is working" },
  starting: { label: "Starting…", color: "warning", dot: "◐", headline: "is starting…" },
  stopping: { label: "Stopping…", color: "warning", dot: "◐", headline: "is stopping…" },
  unhealthy: { label: "Not responding", color: "warning", dot: "●", headline: "isn't responding" },
  crashed: { label: "Crashed", color: "attention", dot: "✕", headline: "crashed" },
  stopped: { label: "Stopped", color: "default", dot: "○", headline: "is off" },
  unknown: { label: "Unknown", color: "default", dot: "○", headline: "isn't reachable" },
  task: { label: "Scheduled", color: "default", dot: "◇", headline: "" },
};

/** Up with nothing to do. Only for services with a `busy` check: the others can't tell idle from working. */
const IDLE = { ...STATE.running, label: "Ready" };

const lookOf = (s: Service) => (s.state === "running" && s.def.busy ? IDLE : STATE[s.state]);

const UP: State[] = ["running", "busy", "unhealthy"];

export interface ViewOpts {
  size?: WidgetSize;
  /** "serviceId:op" waiting for "do it anyway", after the daemon answered needs_confirm. */
  confirm?: string;
  /** A short message from the last button press, e.g. "Copied the token". */
  note?: string;
  noteColor?: Color;
}

export function groupView(sup: Supervisor, groupId: string, opts: ViewOpts = {}) {
  const group = sup.cfg.groups.find((g) => g.id === groupId);
  if (!group) return undefined;
  const size: WidgetSize = opts.size && opts.size in TOP_N ? opts.size : "medium";
  const w = group.widget ?? {};
  const all = [...sup.services.values()].filter((s) => s.def.group === groupId);

  const [headSvc, headKey] = (w.headline ?? "").split(".");
  const headline = headSvc ? headlineOf(sup.get(headSvc), headKey, w.headline_empty) : undefined;
  const top = size === "small" ? [] : (w.top ?? []).flatMap((f) => factOf(sup, f));
  const facts = size === "small" ? [] : (w.facts ?? []).flatMap((f) => factOf(sup, f));

  const controllable = all.filter((s) => s.def.start);
  const up = controllable.filter((s) => UP.includes(s.state)).length;
  const summary = controllable.length ? `${up} of ${controllable.length} running` : "";

  const n = TOP_N[size];
  const shown = all.slice(0, n).map(serviceRow);
  const hidden = all.length - shown.length;

  const confirm = confirmOf(sup, groupId, opts.confirm);
  // A medium widget has no room for the confirm box plus everything else.
  const tight = size === "small" || (size === "medium" && Boolean(confirm));
  const secrets = tight ? undefined : secretsOf(w.secrets ? sup.get(w.secrets) : undefined, size);

  return {
    daemonUp: true,
    // The provider polls every second while this is true, so starting/stopping shows quickly.
    settling: all.some((s) => s.state === "starting" || s.state === "stopping"),
    // Set by the provider on the last card it got when the daemon stops answering.
    hasProblem: false,
    problem: "",
    size,
    isSmall: size === "small",
    title: group.name,
    summary,
    hasNote: Boolean(w.note),
    groupNote: w.note ?? "",
    hasTop: top.length > 0,
    top,
    hasFacts: facts.length > 0,
    facts,
    hasHeadline: Boolean(headline),
    headline: headline ?? { label: "", text: "", color: "default" },
    services: shown,
    hasMore: !tight && hidden > 0,
    more: hidden > 0 ? `+${hidden} more${size === "medium" ? " (make the widget large to see them)" : ""}` : "",
    hasConfirm: Boolean(confirm),
    confirm: confirm ?? { text: "", id: "", op: "", yes: "" },
    hasSecrets: Boolean(secrets),
    secrets: secrets ?? { name: "", rows: [], hasPaste: false, showRows: false },
    hasFlash: Boolean(opts.note),
    flash: { text: opts.note ?? "", color: opts.noteColor ?? "default" },
    updated: new Date().toTimeString().slice(0, 5),
  };
}

export type GroupViewData = NonNullable<ReturnType<typeof groupView>>;

/** One label/value line; skipped while the service is down or the value is missing. */
function factOf(sup: Supervisor, ref: string) {
  const [id, key] = ref.split(".");
  const svc = id ? sup.get(id) : undefined;
  const def = svc?.def.statuses?.find((d) => d.key === key);
  const value = key ? svc?.statuses[key] : undefined;
  if (!svc || !def || !value || !UP.includes(svc.state)) return [];
  return [{ label: def.label, value: short(value, 60) }];
}

function headlineOf(svc: Service | undefined, key: string | undefined, empty?: string) {
  if (!svc) return undefined;
  const st = svc.def.statuses?.find((s) => s.key === key);
  const value = key ? svc.statuses[key] : undefined;
  if (!UP.includes(svc.state)) {
    return { label: st?.label ?? svc.def.name, text: `${svc.def.name} ${STATE[svc.state].headline}`, color: "default" as Color };
  }
  if (value === undefined) return { label: st?.label ?? svc.def.name, text: "…", color: "default" as Color };
  if (!value.trim() && empty) return { label: "", text: empty, color: "good" as Color };
  // Stands out only while there's work, so "0 running" doesn't look like a run.
  const color: Color = svc.state === "busy" ? "warning" : svc.def.busy ? "default" : "accent";
  return { label: st?.label ?? svc.def.name, text: value, color };
}

/** A service row is only about the service itself (state, errors); app data goes in headline/facts. */
function serviceRow(s: Service) {
  const st = lookOf(s);
  let detail = "";
  let detailColor: Color = "default";
  if ((s.state === "crashed" || s.state === "unhealthy") && s.lastError) {
    // Shown in full on its own wrapping line; the copy button carries the whole report.
    detail = short(s.lastError, 400);
    detailColor = "attention";
  }
  const button = buttonOf(s);
  const openUrl = UP.includes(s.state) ? s.def.open_url : undefined;
  return {
    id: s.def.id,
    name: s.def.name,
    stateLabel: st.label,
    isBusy: s.state === "busy",
    color: st.color,
    dot: st.dot,
    hasDetail: Boolean(detail),
    detail,
    detailColor,
    /** The provider fetches GET /api/services/:id/report and puts it on the clipboard. */
    hasReport: Boolean(detail),
    hasButton: Boolean(button),
    button: button ?? { title: "", op: "", tooltip: "" },
    hasOpen: Boolean(openUrl),
    openUrl: openUrl ?? "",
  };
}

function buttonOf(s: Service) {
  if (!s.def.start) return undefined;
  if (s.state === "starting" || s.state === "stopping") return undefined;
  // Symbols keep the rows narrow; the tooltip says what they do.
  if (UP.includes(s.state)) return { title: "■", op: "stop", tooltip: `Stop ${s.def.name}` };
  return { title: "▶", op: "start", tooltip: `Start ${s.def.name}` };
}

/** The tunnel's URL/token. Values never leave the daemon here: the provider fetches /secrets when a copy button is pressed. */
function secretsOf(svc: Service | undefined, size: WidgetSize) {
  if (!svc || !UP.includes(svc.state)) return undefined;
  const caps = (svc.def.capture ?? []).filter((c) => c.secret);
  const have = caps.filter((c) => svc.captured[c.key]);
  if (!have.length) return undefined;
  const paste = have.find((c) => c.key === "paste");
  const rows = have
    .filter((c) => c !== paste)
    .map((c) => ({ id: svc.def.id, key: c.key, label: c.label, display: c.key === "url" ? hostOf(svc.captured[c.key]!) : "••••••••" }));
  return {
    id: svc.def.id,
    name: svc.def.name,
    hasPaste: Boolean(paste),
    pasteLabel: paste?.label ?? "",
    // Medium only has room for the one "copy paste line" button.
    showRows: size === "large" || !paste,
    rows,
  };
}

function confirmOf(sup: Supervisor, groupId: string, pending?: string) {
  if (!pending) return undefined;
  const [id, op] = pending.split(":");
  const svc = id ? sup.get(id) : undefined;
  if (!svc || svc.def.group !== groupId || !op) return undefined;
  // Only ask while it's still busy; otherwise the plain button works again.
  if (svc.state !== "busy") return undefined;
  const verb = op === "restart" ? "Restart" : op === "stop" ? "Stop" : op;
  return { text: `${svc.def.name} is in the middle of a job. ${verb} anyway?`, id, op, yes: `${verb} anyway` };
}

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return short(url, 40);
  }
}

function short(s: string, n: number) {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}
