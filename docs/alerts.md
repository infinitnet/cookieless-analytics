# Alerts

Wiki: [Alerts](https://github.com/infinitnet/cookieless-analytics/wiki/Alerts).

## What an alert rule is

An alert rule watches report figures and emails its recipients when its conditions hold. A rule is checked once a day, after the site's day has closed, over complete days only. It is meant for the cases you want to hear about without opening the admin: traffic that dropped, recording that stopped, a goal that converts worse, a Search position that slipped.

Open **Alerts** in the admin sidebar. Rules belong to one site; the page shows the rules of the selected site.

## Adding a rule

1. Open **Alerts** and choose **New alert rule**. On an empty page, pick a preset card or **Start blank**.
2. Optional: pick a preset in **Start from**. It fills in the conditions below; a preset that needs a goal or a funnel asks you to pick one.
3. Give the rule a name (1 to 80 characters, no control characters).
4. Build the conditions (see [the condition model](#the-condition-model)). **Notify when** chooses **All of these** (AND) or **Any of these** (OR).
5. Under **Advanced**, set the minimum volume of a condition, how often a rule that keeps firing notifies again, and whether a notice goes out when the rule recovers.
6. Enter 1 to 5 recipients, one plain address per line, such as `alerts@example.com`.
7. The **Preview** panel reads the figures of the last complete days as the next check would read them and says whether the rule would notify, or why not. **Send test** sends the alert email to your own account address only, at most once a minute per site.
8. **Save rule.** A rule you save is checked on the next hourly tick, so its status shows within the hour.

The row menu of a rule offers **Edit**, **Duplicate**, **Pause** or **Resume**, and **Delete** (with a confirmation). A paused rule is not checked. Editing the conditions of a rule starts its status over; editing only the name, cooldown or recipients keeps it.

## Presets

| Preset | What it checks |
|---|---|
| Traffic drop | Sessions in the last 7 days fell by more than 30% against the 7 days before |
| Traffic surge | Sessions yesterday rose by more than 100% against the same weekday a week earlier |
| Recording stopped | Sessions yesterday are below 1. Sends a notice when it recovers |
| Goal conversion drop | The conversion rate of a goal you pick fell by more than 1 percentage point in the last 7 days against the 7 days before |
| Funnel step drop-off rise | The drop-off at step 2 of a funnel you pick rose by more than 10 percentage points in the last 7 days against the 7 days before |
| Search clicks drop | Search clicks in the last 7 days fell by more than 30% against the 7 days before. Shown while Search is connected |
| Search position worse by 2 | Average Search position in the last 7 days is more than 2 positions worse than in the 7 days before. Shown while Search is connected |
| Search Satisfaction score down 5 points | The Search Satisfaction score in the last 7 days fell by more than 5 points against the 7 days before |
| Not found pages surge | Hits on not found pages yesterday rose by more than 100% against the same weekday a week earlier |
| Revenue drop | Revenue in the last 7 days fell by more than 30% against the 7 days before |

A preset is only a starting point: every field stays editable.

## The condition model

A rule is one group of conditions joined by **AND** (all must hold) or **OR** (any may hold). The group can also hold nested groups, one level deep: each nested group is a group of conditions joined by AND or OR, and holds no group itself. So a rule reads like "A and (B or C)" or "(A and B) or (C and D)". A rule has at most 6 conditions in total, counting those of its nested groups.

A condition has four parts.

**Signal.** One metric of a report, with the row to measure where the report is a list. The reports are the ones annotations can target (Overview, channels, sources, campaigns, countries, devices, browsers, entry pages, pages, goals, events, revenue, the Search reports and Search Satisfaction) plus funnel steps (sessions, conversion, drop-off) and not found pages (hits). An event offers its count and its sessions but not its rate: the event narrows the sessions its rate is a share of, so that rate is always 100%, and a rule that tests it is refused. A signal can carry up to 5 filters or one saved segment, as in the reports.

**Window.** Yesterday, or the last 7, 14 or 28 complete days, in the site time zone.

**Baseline.** What the window is compared with:

| Baseline | Compared with |
|---|---|
| No baseline | Nothing; only a test on the value is possible |
| The window before | The equal window right before it |
| A week earlier | The same days seven days earlier; for a one day window, the same weekday a week earlier |
| A year earlier | The same dates a year earlier |

A year earlier is not available for Search Satisfaction, funnel steps and not found pages, because those read detailed data only. The default is the same weekday a week earlier for a one day window and the window before otherwise.

**Test.** A quantity, an operator and a threshold. The operators are above, at least, below and at most.

| Quantity | What it tests | Offered for |
|---|---|---|
| Value | The figure of the window | Every metric |
| Percent change | The change against the baseline, in percent | Counts, durations, decimals and amounts |
| Change | The difference against the baseline in the metric's own unit | Every metric |

The unit of a threshold follows the metric. A rate (a conversion rate, a bounce rate, a CTR) takes its value in percent and its change in percentage points. The Search Satisfaction score takes points. Search position takes positions, where a higher number is worse. Durations take seconds, amounts take the currency amount, and counts take plain numbers. Rates, the Search Satisfaction score and Search position cannot be tested by percent change.

The rule sentence in the list spells the conditions out, for example "Sessions fell by more than 30% in the last 7 days compared with the 7 days before."

## Volume floors and Not enough data

A small number can swing by a large percentage without meaning anything. Each condition therefore has a volume floor, and a condition that does not meet it is unknown instead of true or false:

- A change test on a count needs at least 30 in the baseline, and a change larger than normal ups and downs: the difference must exceed twice the square root of the sum of the two counts. An amount follows the orders behind it.
- A rate or an average needs at least 100 in the base it rests on (sessions, impressions or orders) in both windows it reads. A goal's conversion rate rests on the sessions of the window.
- The Search Satisfaction score needs the minimum number of measured sessions in both windows (`satisfactionMinMeasured`).
- A test on the value of a count has no floor, so "sessions below 1" can fire on a site with no traffic.

**Minimum volume** under **Advanced** raises the floor of one condition. A window without a figure, a window that starts before the detailed data and a failed read are unknown too.

Groups use three valued logic. AND is false when any item is false, otherwise unknown when any is unknown. OR is true when any item is true, otherwise unknown when any is unknown. A rule whose result is unknown has the status **Not enough data**; it never notifies and never counts as recovered.

## Status, cooldown and recovery

A rule has one of these statuses: **OK**, **Firing since** a date, **Not enough data**, **Paused**, or **Not checked yet**.

- A rule notifies when it fires and the last status a check decided (OK or Firing) was not Firing. Not enough data keeps that last decided status: a firing rule that passes through Not enough data does not notify again when it fires the next time, and it still sends its recovery notice when it returns to OK.
- While it keeps firing, the cooldown decides: **Notify once, again only after it recovered** (the default) sends nothing more; a cooldown of 1, 3 or 7 days sends a reminder after that many days while the rule is still firing.
- When it returns to OK after it fired, a notice goes out only if **Send a notice when the rule recovers** is on.
- A check that reads the same newest day as the last one changes nothing.

## When rules are checked

The `alerts` cron task runs at minute 40 of every hour. Each run takes one site, the one with the rule that has been due longest, and checks the due rules of that site, oldest first, within the statement budget of one run (see [Limits](#limits)). A rule that does not fit waits for the next hour. A rule you delete or pause while a run checks it, or whose conditions you edit, keeps what you saved: that run stores no result and sends no notice for it. An edit that keeps the conditions (a new name, recipients, cooldown or recovery setting) does not stop the check: the run stores its result, decides on a notice with the cooldown and recovery setting it read before your edit, and sends the notice under the saved name to the saved recipients.

A rule is due once a day, from 07:00 in the site time zone. Windows end with yesterday. Search signals end with the newest final Search day instead, which lags behind yesterday; a Search condition is read again when a newer final Search day exists, and waits otherwise.

A rule is checked and shows its status even when no email provider is configured; nothing is sent until a provider is active. The Cron Trigger setup is in [install.md](install.md#cron-trigger).

## What the alert email shows

One message per recipient. When several rules notify the same recipient in one run, they are listed in the same message, never one email per rule. One run sends at most 5 messages; the other recipients get theirs on the next run. The subject is the site name and the rule name for one rule, or the site name and "3 alerts" for several (80 characters at most).

For each rule the email shows:

- The rule name, its status since a date in the site time zone and the rule as a sentence.
- One block per condition: the signal, the window and its figure; the change against the baseline; the rule's test; and for a condition that cannot be judged, the reason.
- A pill with an arrow and the word better or worse, a bar pair comparing the window with its baseline, and for a condition that fired, a column sparkline of the daily values. A metric without a daily report shows the pill and the bars only; Search position and the Search Satisfaction score show the pill and both figures without bars.
- The base line where a floor applies, for example "Based on 1,204 sessions (1,825 before); the rule needs at least 100."
- The annotations of the window under "Changes in this period", at most 5 per rule.
- Caveats at the end: the estimate note for Search Satisfaction signals and the data lag note for Search signals.
- One link to the report in the admin, and one link to the Alerts page, with a line that says why the recipient gets the email and where an administrator removes the address.

The email has no images, no remote resources and no tracking pixel. The layout is the one described in [email.md](email.md).

## Limits

| Limit | Value |
|---|---|
| Rules per site | 10 |
| Rules per install, across all sites | 100 |
| Conditions per rule | 6 |
| Group depth | 2 (the rule's group and one level of nested groups) |
| Filters per condition | 5 |
| Recipients per rule | 5 |
| Rule name | 80 characters |
| Statements per check | 36 |
| Emails per run | 5 |

One check of one site may spend 36 database, storage and KV statements. The check itself uses 8, a rule uses 2 (its record write and, after a notice, the write of its send state), and each condition uses 4 per window it reads (8 with a baseline, 4 without), plus 1 for a Search signal, 1 for a goal, 1 per window for each regex filter (it reads the values the pattern is matched against) and a few more for a funnel or a segment. A rule that cannot fit is refused when you save it, with the message "This rule needs about N queries per check; one check allows 36. Remove a condition, test some without a baseline, or use fewer regex filters." The editor shows "About N of 36 queries per check" while you build the rule, with the 8 of the check included. Preview and Send test run under the same 36; a rule whose reads run past them answers with the same code, `alert_over_budget`. In practice a rule can hold 3 conditions with a baseline or 6 without. The cost table is in [limits.md](limits.md#alerts).

## Who sees what

- Only an Admin sees the recipients of a rule. Other roles see the number of recipients, and a rule's recipients can only be paused or resumed by an Admin.
- Saving, deleting and sending a test need the manage permission.
- Alerts are available for the local site and for client sites. A connected remote site has no rules here; its rules live on that install.
- Rules, with their recipients, are not part of Export, Copy to sites, the agent API or the MCP tools.

## See also

- [Scheduled email](email.md)
- [Annotations](annotations.md)
- [Limits](limits.md)
- [Privacy](privacy.md)
