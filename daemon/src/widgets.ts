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
  busy: { label: "Busy", color: "accent", dot: "●", headline: "is busy" },
  starting: { label: "Starting…", color: "warning", dot: "◐", headline: "is starting…" },
  stopping: { label: "Stopping…", color: "warning", dot: "◐", headline: "is stopping…" },
  unhealthy: { label: "Not responding", color: "warning", dot: "●", headline: "isn't responding" },
  crashed: { label: "Crashed", color: "attention", dot: "✕", headline: "crashed" },
  stopped: { label: "Stopped", color: "default", dot: "○", headline: "is off" },
  unknown: { label: "Unknown", color: "default", dot: "○", headline: "isn't reachable" },
  task: { label: "Scheduled", color: "default", dot: "◇", headline: "" },
};

const UP: State[] = ["running", "busy", "unhealthy"];

export interface ViewOpts {
  size?: WidgetSize;
  /** "serviceId:op" (or "serviceId:action:actionId") waiting for "do it anyway", after the daemon answered needs_confirm. */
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
    confirm: confirm ?? { text: "", id: "", op: "", action: "", verb: "svc", yes: "" },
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
  return { label: st?.label ?? svc.def.name, text: value, color: "accent" as Color };
}

/** A service row is only about the service itself (state, errors); app data goes in headline/facts. */
function serviceRow(s: Service) {
  const st = STATE[s.state];
  let detail = "";
  let detailColor: Color = "default";
  if ((s.state === "crashed" || s.state === "unhealthy") && s.lastError) {
    // Shown in full on its own wrapping line; the copy button carries the whole report.
    detail = short(s.lastError, 400);
    detailColor = "attention";
  }
  const button = buttonOf(s);
  const rowActions = rowActionsOf(s);
  const openUrl = UP.includes(s.state) ? s.def.open_url : undefined;
  return {
    id: s.def.id,
    name: s.def.name,
    stateLabel: st.label,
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
    hasActions: rowActions.length > 0,
    actions: rowActions,
  };
}

/** Actions with an `icon` get a button on the row while the service is up, e.g. ComfyUI's "Unload models". */
function rowActionsOf(s: Service) {
  if (!UP.includes(s.state)) return [];
  return (s.def.actions ?? [])
    .filter((a) => a.icon)
    .map((a) => ({ id: s.def.id, action: a.id, title: a.icon!, tooltip: a.label }));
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
  const [id, op, actionId] = pending.split(":");
  const svc = id ? sup.get(id) : undefined;
  if (!svc || svc.def.group !== groupId || !op) return undefined;
  // "id:action:actionId", for actions marked `confirm`.
  if (op === "action") {
    const a = svc.def.actions?.find((x) => x.id === actionId);
    if (!a || !UP.includes(svc.state)) return undefined;
    return { text: `${a.label} on ${svc.def.name}?`, id, op, action: a.id, verb: "action", yes: a.label };
  }
  // Only ask while it's still busy; otherwise the plain button works again.
  if (svc.state !== "busy") return undefined;
  const verb = op === "restart" ? "Restart" : op === "stop" ? "Stop" : op;
  return { text: `${svc.def.name} is in the middle of a job. ${verb} anyway?`, id, op, action: "", verb: "svc", yes: `${verb} anyway` };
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
