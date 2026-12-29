# Scheduled email

Wiki: [Dashboards and Sharing](https://github.com/infinitnet/cookieless-analytics/wiki/Dashboards-and-Sharing).

Any dashboard can be sent by email on a schedule, and the Weekly digest is a template plus one click. The plugin sends email only through the site's own email provider and only when a schedule or an alert rule exists. Alert emails use the same design and the same provider; see [alerts.md](alerts.md).

## Requirements

Email is sent through the host's email pipeline (`ctx.email`, capability `email:send`). It exists only when an email provider plugin is installed, active and selected. Without one, the Schedule email dialog shows the host's text: "No email provider is configured. Install and activate an email provider plugin, then select it in Settings > Email." Schedules can still be saved; nothing is sent until a provider is active, and the schedule stays as it is.

## Setting up a schedule

Open a dashboard, choose **Schedule email**, and set:

| Field | Values |
|---|---|
| Frequency | Weekly or monthly |
| Weekday or day of the month | Monday to Sunday; 1 to 28 (so every month has the day) |
| Hour | 00:00 to 23:00 in the site timezone |
| Recipients | 1 to 5 plain addresses such as `reports@example.com`, one per line |
| Range | One of the date presets (never a custom range) |
| Compare | On or off for this schedule: with the previous period, or the dashboard's own comparison when it has one. The comparison of the header and the one a browser remembers never change it |
| Subject | Optional, up to 80 characters; the default is the dashboard name and the range |

A recipient must be a plain address (no display name, no comma, semicolon or line break, at most 254 characters); a subject with a control character is refused. **Send test** sends the dashboard to your own address only (the address of your account; it takes no address from the form), at most once a minute per dashboard; a token without a user cannot send a test.

**Use and schedule email** on the Weekly digest card of New dashboard creates a dashboard from the Weekly digest template for the selected site (visitors, sessions, pageviews, bounce rate, channels, top pages, top sources and countries) and opens this dialog with weekly, Monday, 08:00 and the comparison set; add the recipients and save. Each site has its own digest; there is no cross-site digest.

## Who sees the recipients

Recipients are stored in the dashboard record, next to the schedule. Only an Admin sees them: for other roles the dashboard list and the dashboard itself show the number of recipients only. Only the Schedule email dialog (`dashboards/email/save`, which needs the manage permission) writes the schedule. Saving the dashboard in the editor, importing a template, copying to sites and saving through the agent API never change it, and Export, Copy to sites, the agent API and the MCP tools never return it: recipients are not portable.

## What is sent

One message per recipient, with that recipient as the only `To` address (never `Cc`). The HTML is built from tables with inline styles, because mail clients remove SVG and the mail API carries no attachments:

- A header with the site name, the dashboard name, the range, the comparison and the time the email was generated.
- The comparison follows the rules of the reports: when the range includes today, the earlier period ends at the time the email is sent, and Search figures cover as many days as the source has delivered. When no comparison is possible, number and line tiles show their figures without a change and one line that says why ([filters.md](filters.md#notices-and-their-meaning)).
- A change under 1 percent, or under 0.5 points for a rate or score, is gray and carries no word.
- Number tiles sit two to a row. Each shows the label, the value with its currency code for amounts, a delta pill with the change against the comparison (arrow, label and the word better or worse, tinted green, red or gray), and a pair of horizontal bars, this period over the previous one, each labeled with its figure. Position and the Search Satisfaction score, which are not counts, rates or amounts, have a pill and no bars.
- Line and area tiles: one block per metric with the latest value, the previous one and the change, and a column sparkline (at most 14 columns; a longer daily series is grouped by week). With several metrics each block starts with the metric's name.
- Bars, donut and table tiles: a table of at most the tile's row count, with the name, at most three figure columns, and a thin share bar behind the first figure of counts and amounts. It shows the figures of the range, without changes.
- Impact tiles show the value after the annotation, the value before, the pill and the line \"After <day>: ..., before: ...\".
- Revenue tiles show the currency code with every amount and the \"Amounts in USD.\" line; a revenue tile of a site without revenue is left out.
- Site search tiles keep the floor of two sessions and say how many terms are hidden.
- The fixed caveat texts as footnotes (the per-day visitors note, and the definitions of bounce rate and session duration when a tile shows them), one button that links to the dashboard in the admin, and a footer line that says why the recipient gets the email and where an administrator removes the address (Dashboards, Schedule email).

Every figure is printed as text next to its bar, pill or sparkline, so the indicators repeat what the words say. Everything essential is inline: the light design renders in a client that ignores style blocks. A small progressive style block (under 2 KB) adds a dark color scheme in clients that support `prefers-color-scheme` or the Outlook.com dark markers, and stacks the two column grid into one column and hides the share bars on screens under 480 pixels wide. A client that drops the block shows the light, two column design.

No images, no SVG, no remote resources, no tracking pixel and no share link. Every name, path, source, event name and search term is escaped. The plain text part carries the same figures, with sparklines as block characters and every table column listed.

The HTML stays under 100,000 bytes. When it would not, the email gives up detail in this order: first the bar pairs, sparklines and share bars, then table rows beyond the first five, then every tile body, leaving the tile titles with the line \"Not included in this email: too large for an email.\"

## When it is sent

The `mail` cron task runs at minutes 15, 35 and 45 of every hour, takes the one dashboard that is due longest, moves its next due time to the next period before sending (so a crash can lose one email but never send one twice), runs the dashboard and sends. If a send fails, the error is shown in the dialog and only the failed addresses are retried, on each of the next two runs; after that the schedule waits for the next period. The cost of one run is described in [limits.md](limits.md#scheduled-email).

## Privacy

The privacy receipt says: "If you schedule an email or an alert, the recipients you enter are kept with the dashboard or the alert rule." No visitor data is in the dashboard record; the email shows the same aggregated numbers as the admin pages.

## Alert emails

An alert rule ([alerts.md](alerts.md)) sends one message per recipient, listing every rule of the site that notified that recipient in the same run, at most 5 messages per run (the other recipients get theirs on the next run). It is built like the dashboard email: tables with inline styles, delta pills, bar pairs, column sparklines, the optional dark color scheme, no image, no SVG, no remote resource and no tracking pixel, and a plain text part with the same figures. Each rule shows its status with its date in the site time zone, one block per condition, the base line where a volume floor applies, the annotations of the window and one link to the report in the admin. The footer holds the caveats, one link to the Alerts page and a line that says why the recipient gets the email and where an administrator removes the address (Alerts). The subject is the site name and the rule name for one rule, or the site name and the number of alerts for several, at most 80 characters. The HTML stays under 100,000 bytes and gives up the bar pairs and sparklines first, then the condition blocks.
