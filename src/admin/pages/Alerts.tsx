/**
 * Alerts page (`/alerts`): the site's alert rules as rows (the rule as a sentence, status, last check, last notice,
 * recipient count) with Edit, Duplicate, Pause or Resume and Delete in a row menu; the editor of one rule; an empty
 * state that offers the presets. Rules of a connected remote site live on that site.
 */
import { Badge, Button } from "@cloudflare/kumo";
import { useEffect, useState } from "react";
import { ALERT_NAME_MAX, ALERT_PRESETS, type AlertPresetId, type AlertsListAnswer, type AlertView, MAX_ALERTS_PER_SITE } from "../../alerts/schema.js";
import { call, errorText, type FunnelItem, listConfig, listFunnels, listSegments, type SegmentItem, useSearchStatus } from "../api.js";
import { AlertEditor, blankDraft, type Draft, draftOf, inputOf, presetDraft } from "../components/AlertEditor.js";
import { isRemote, Shell, type View } from "../components/Header.js";
import { Empty, KebabMenu, Loading, Notice, ROW_MAIN, rowLink } from "../components/ui.js";
import { RemoteNotice } from "./Config.js";

export const ALERTS_TEXT = {
	intro: "An alert rule checks a metric once a day after the site's day has closed and emails the recipients when the rule starts to fire.",
	emptyTitle: "No alert rules yet.",
	emptyHint: "A rule watches one or more metrics, such as sessions or Search clicks, against a threshold or an earlier period. Start from one of these, or from a blank rule.",
	add: "New alert rule",
	blank: "Start blank",
	full: (n: number) => `This site has ${n} rules, the most it can have. Delete one to add another.`,
	saved: "Rule saved.",
	deleted: (name: string) => `Deleted ${name}.`,
	paused: (name: string) => `Paused ${name}. It is not checked until you resume it.`,
	resumed: (name: string) => `Resumed ${name}. It is checked again within the hour.`,
	confirm: (name: string) => `Delete the rule ${name}? Its status goes with it; this cannot be undone.`,
	hiddenPause: "Only an Admin can pause or resume this rule here: its recipients are visible to Admins only.",
	noProvider: "No email provider is configured. Rules are still checked and show their status here, but nothing is sent until a provider is active.",
} as const;

/** Body field `site` of the alert routes: left out for the local site. */
const siteBody = (view: View) => (view.site.local ? {} : { site: view.site.id });

/** `2026-06-30 07:40` in the site timezone. */
export function stamp(ts: number | undefined, tz: string): string {
	if (ts === undefined) return "-";
	const p = Object.fromEntries(
		new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
			.formatToParts(new Date(ts * 1000))
			.map((x) => [x.type, x.value]),
	);
	return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** The status word of a rule; the badge carries it as text, never by color alone. */
export function statusOf(v: Pick<AlertView, "enabled" | "state">, tz: string): { label: string; variant: "success" | "warning" | "secondary" | "info" } {
	if (!v.enabled) return { label: "Paused", variant: "secondary" };
	const s = v.state;
	if (!s) return { label: "Not checked yet", variant: "info" };
	if (s.status === "firing") return { label: `Firing since ${stamp(s.since, tz).slice(0, 10)}`, variant: "warning" };
	if (s.status === "no_data") return { label: "Not enough data", variant: "secondary" };
	return { label: "OK", variant: "success" };
}

/** A copy of a rule as a new draft: the name marks it as a copy and nothing is saved until Save. */
export function duplicateDraft(v: AlertView): Draft {
	const d = draftOf(v);
	const { id: _id, ...rest } = d;
	return { ...rest, name: `${v.name} (copy)`.slice(0, ALERT_NAME_MAX) };
}

/** Goal names by id, funnels and segments of the site, for the editor; each stays empty when its list is refused. */
function useLists(on: boolean): { goals: ReadonlyMap<string, string>; funnels: FunnelItem[]; segments: SegmentItem[] } {
	const [goals, setGoals] = useState<ReadonlyMap<string, string>>(new Map());
	const [funnels, setFunnels] = useState<FunnelItem[]>([]);
	const [segments, setSegments] = useState<SegmentItem[]>([]);
	useEffect(() => {
		if (!on) return;
		let live = true;
		listConfig<{ name: string }>("goals").then(
			(r) => live && setGoals(new Map(r.items.map((i) => [i.id, i.data.name]))),
			() => undefined,
		);
		listFunnels().then(
			(r) => live && setFunnels(r.items),
			() => undefined,
		);
		listSegments().then(
			(r) => live && setSegments(r.items),
			() => undefined,
		);
		return () => {
			live = false;
		};
	}, [on]);
	return { goals, funnels, segments };
}

function StatusBadge({ v, tz }: { v: AlertView; tz: string }) {
	const s = statusOf(v, tz);
	return (
		<Badge variant={s.variant} className="ca-alert-status">
			{s.label}
		</Badge>
	);
}

/** The presets as cards; the whole card is the button. */
function PresetCards({ searchOn, onPick }: { searchOn: boolean; onPick(id: AlertPresetId | null): void }) {
	return (
		<ul className="ca-cards" aria-label="Start from a preset">
			{ALERT_PRESETS.filter((p) => searchOn || !p.search).map((p) => (
				<li key={p.id} className="ca-card-link">
					<strong>{p.label}</strong>
					<Button size="sm" className="ca-stretch" aria-label={`Start from ${p.label}`} onClick={() => onPick(p.id)}>
						Use preset
					</Button>
				</li>
			))}
			<li className="ca-card-link">
				<strong>Blank rule</strong>
				<Button size="sm" variant="primary" className="ca-stretch" onClick={() => onPick(null)}>
					{ALERTS_TEXT.blank}
				</Button>
			</li>
		</ul>
	);
}

function Body({ view }: { view: View }) {
	const { site, state, tz } = view;
	const body = siteBody(view);
	const [list, setList] = useState<AlertsListAnswer | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [n, setN] = useState(0);
	const reload = () => setN((x) => x + 1);
	const [edit, setEdit] = useState<Draft | null>(null);
	const [armed, setArmed] = useState<AlertView | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [msg, setMsg] = useState<string | null>(null);
	const searchOn = (useSearchStatus(site).status?.usable.length ?? 0) > 0;
	const lists = useLists(true);
	useEffect(() => {
		let live = true;
		call<AlertsListAnswer>("alerts/list", body).then(
			(r) => live && (setList(r), setLoadError(null)),
			(e: unknown) => live && setLoadError(errorText(e)),
		);
		return () => {
			live = false;
		};
	}, [n]);
	const items = list?.items ?? [];
	const limit = list?.limit ?? MAX_ALERTS_PER_SITE;
	const full = items.length >= limit;
	const open = (d: Draft) => {
		setMsg(null);
		setError(null);
		setArmed(null);
		setEdit(d);
	};
	const togglePause = async (v: AlertView) => {
		setError(null);
		setMsg(null);
		try {
			await call("alerts/save", { ...body, rule: { ...inputOf(draftOf(v)), enabled: !v.enabled } });
			setMsg(v.enabled ? ALERTS_TEXT.paused(v.name) : ALERTS_TEXT.resumed(v.name));
			reload();
		} catch (e) {
			setError(errorText(e));
		}
	};
	const remove = async (v: AlertView) => {
		setError(null);
		setMsg(null);
		try {
			await call("alerts/delete", { ...body, id: v.id });
			setArmed(null);
			setMsg(ALERTS_TEXT.deleted(v.name));
			if (edit?.id === v.id) setEdit(null);
			reload();
		} catch (e) {
			setError(errorText(e));
		}
	};
	const pick = (id: AlertPresetId | null) => open(id ? presetDraft(id) : blankDraft());
	return (
		<>
			<p className="ca-small">{ALERTS_TEXT.intro}</p>
			{list && !list.provider && <Notice tone="warning">{ALERTS_TEXT.noProvider}</Notice>}
			{error && <Notice tone="error">{error}</Notice>}
			{msg && <Notice tone="success">{msg}</Notice>}
			{armed && (
				<Notice
					tone="warning"
					label="Confirm"
					action={
						<>
							<Button size="sm" variant="secondary-destructive" onClick={() => void remove(armed)}>
								Confirm delete
							</Button>
							<Button size="sm" onClick={() => setArmed(null)}>
								Cancel
							</Button>
						</>
					}
				>
					{ALERTS_TEXT.confirm(armed.name)}
				</Notice>
			)}
			{list && items.length > 0 && (
				<div className="ca-actions">
					<Button size="sm" variant="primary" disabled={full || edit !== null} onClick={() => open(blankDraft())}>
						{ALERTS_TEXT.add}
					</Button>
					<span className="ca-small">
						{items.length} of {limit} rules
					</span>
				</div>
			)}
			{full && <Notice tone="info">{ALERTS_TEXT.full(limit)}</Notice>}
			{edit && (
				<AlertEditor
					key={edit.id ?? `new-${edit.preset}-${edit.name}`}
					draft={edit}
					site={body}
					searchOn={searchOn}
					provider={list?.provider ?? true}
					source={{ site: site.id, from: state.from, to: state.to }}
					onCancel={() => setEdit(null)}
					onSaved={() => {
						setEdit(null);
						setMsg(ALERTS_TEXT.saved);
						reload();
					}}
					{...lists}
				/>
			)}
			{loadError ? (
				<Notice tone="error">{loadError}</Notice>
			) : !list ? (
				<Loading />
			) : items.length === 0 ? (
				!edit && (
					<section className="ca-panel ca-stack" aria-label="Get started with alerts">
						<Empty hint={ALERTS_TEXT.emptyHint}>{ALERTS_TEXT.emptyTitle}</Empty>
						<PresetCards searchOn={searchOn} onPick={pick} />
					</section>
				)
			) : (
				<section className="ca-panel" aria-label="Alert rules">
					<h3>Alert rules</h3>
					<div className="ca-table-scroll">
						<table className="ca-alerts-table">
							<thead>
								<tr>
									<th>Name</th>
									<th>Rule</th>
									<th>Status</th>
									<th>Last checked</th>
									<th>Last notified</th>
									<th className="ca-num">Recipients</th>
									<th>
										<span className="ca-sr">Actions</span>
									</th>
								</tr>
							</thead>
							<tbody>
								{items.map((v) => {
									const pausable = !!v.recipients;
									return (
										<tr key={v.id} {...rowLink(() => open(draftOf(v)))} data-open={edit?.id === v.id ? "true" : undefined}>
											<td>
												<button type="button" {...ROW_MAIN} className="ca-linkbtn ca-rowlink-main" onClick={() => open(draftOf(v))}>
													{v.name}
												</button>
											</td>
											<td className="ca-alert-sentence">{v.sentence}</td>
											<td>
												<StatusBadge v={v} tz={tz} />
												{v.state?.error && <span className="ca-cell-note"> Last check failed: {v.state.error}</span>}
											</td>
											<td>{stamp(v.state?.checked, tz)}</td>
											<td>{stamp(v.state?.notified, tz)}</td>
											<td className="ca-num">{v.recipientCount}</td>
											<td>
												<KebabMenu
													label={`Actions for ${v.name}`}
													items={[
														{ label: "Edit", onSelect: () => open(draftOf(v)) },
														...(full ? [] : [{ label: "Duplicate", onSelect: () => open(duplicateDraft(v)) }]),
														...(pausable ? [{ label: v.enabled ? "Pause" : "Resume", onSelect: () => void togglePause(v) }] : []),
														{ label: "Delete", onSelect: () => (setMsg(null), setArmed(v)) },
													]}
												/>
											</td>
										</tr>
									);
								})}
							</tbody>
						</table>
					</div>
					{items.some((v) => !v.recipients) && <p className="ca-small">{ALERTS_TEXT.hiddenPause}</p>}
				</section>
			)}
		</>
	);
}

export default function Alerts() {
	return (
		<Shell title="Alerts" controls="site" docs="Alerts">
			{(v) =>
				isRemote(v.site) ? (
					<RemoteNotice site={v.site} path="/alerts" />
				) : (
					<div className="ca-stack ca-alerts">
						<Body view={v} />
					</div>
				)
			}
		</Shell>
	);
}
