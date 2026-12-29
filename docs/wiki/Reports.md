# Reports

The report pages show your traffic for a date range: how many people came, what they read, where they came from, who they are and what they did. They share one header, one chart component and one table component, so they all work the same way.

## How to use it

1. Open the plugin in the admin and start on **Overview**.
2. Pick a range in the header (for example Last 30 days). Cards and charts compare it with the previous period; check **Changes in tables** to see the changes in the tables too.
3. Click metric cards to choose the lines on the chart.
4. Click any value in a table (a page, a channel, a country) to add it as a filter. The whole page, and every other page, then shows only matching sessions.
5. Move to Pages, Sources, Audience or Behavior. The range, comparison, filters and site come with you.
6. Use the panel menu of a table to export it or to pick columns.

## The header

Every report page has the same header controls:

| Control | What it does |
|---|---|
| Site | Choose the site. Shown only when client or connected sites exist. See [Multi-Site and Sites View](Multi-Site-and-Sites-View). |
| Range | Presets Today, Yesterday, Last 7 days, Last 30 days (default), Last 90 days, Last 12 months, Month to date, Year to date, or two custom days. Every preset ends today in the site time zone. |
| Comparison | Previous period (default), same period last year, another segment, or no comparison. See [Comparison](#comparison). |
| Changes in tables | Shows the changes in the tables too. Off by default, and shown while a comparison is on. |
| Segment | Apply a saved segment, or save the current filters as a segment ("Save as segment"). |
| Filters | The filter bar. See [Filters and Segments](Filters-and-Segments). |

On a narrow screen the header collapses to one summary line (site, range, comparison, segment, number of filters) that opens the controls.

### The view carries over

The range, comparison, filters and site carry over between admin pages for the browser session. Filter Overview to "Organic Search", open Sources, and Sources shows organic search too. Closing the browser tab resets the view to the default range, with the comparison you chose last in this browser.

Every view is also a link: the range, filters, comparison, segment and site are in the query string, so you can copy the address and send it to a colleague. Tabs are in the URL too, so the browser's Back button returns to the previous tab.

## Comparison

A comparison shows how each figure changed: an arrow, the change, the word better or worse, the difference and the earlier value, for example "+12.0% better, +231, from 1,925".

- **Cards and charts** compare with the previous period from the start: the same number of days just before the range. The chart draws the earlier period as dashed lines.
- **Tables** compare when you check **Changes in tables** in the header, or **Show changes** in the menu of any table. Both are the same switch, for every table, the best and worst pages of Search Satisfaction and the All sites table. It is off at first because tables cause most of the extra database reads.
- **Your choice is remembered** in this browser: the comparison (previous period, last year or none) and the tables switch. A new visit opens with them. A comparison with a segment and choices on an open dashboard are not remembered.
- **A link keeps its own comparison.** A link with a range and no comparison opens without one, whatever this browser remembers.
- **Exports follow the tables**: with the switch on, a CSV or JSON export carries the earlier value and the change of every figure, with it off only the figures of the range.

### Which days are compared

The line above the cards and the header name the days really used, for example "vs previous period (6 May to 2 Jun, until 12:00)".

- **Today is not over.** When the range includes today, the comparison ends at the same time of day. At noon, "Today" is compared with yesterday until 12:00, and "Last 7 days" ends its earlier period at 12:00 too. Sessions count by their start; page views, events and orders by their own time, also in funnels, journeys and exit pages. A session that runs past that time keeps its full duration, its bounce and its Search Satisfaction figures. The chart still draws whole days, so its point for today (or this hour or week) shows the earlier value without a change.
- **The earlier period must be complete.** When it starts on or before the first stored day, no change is shown and the line says "Data starts on 6 Feb 2026, so there is no complete earlier period to compare with."
- **Search data arrives late.** Search figures are compared over as many days as Google or Bing has delivered for the range, so missing days do not read as a fall.
- **The earlier period can be out of reach** for a report, for example before the detailed data that Search Satisfaction needs, or too many visits for one read. The report then shows its figures without a change and says why.
- **Daily figures have no times.** Error pages, collections and days kept only as daily summaries cannot be cut at a time. The last earlier day then counts whole, the change shows muted, and the page says that it reads too low.

### How to read a change

| Figure | Change |
|---|---|
| Counts, averages, durations and money | Percent, then the difference |
| Rates, such as bounce rate | Percentage points ("+1.2 pp") |
| Search Satisfaction score | Points |
| Search position | Positions ("0.4 better") |
| Earlier value 0 | "New", never a percent |

- **Color**: green is better and red is worse. For bounce rate, exit rate, position, refunds and drop-off, a fall is better.
- **No color for tiny changes**: under 1 percent, or under 0.5 points for a rate or score, a change shows its arrow and figure without a color or a word.
- **Small numbers are muted**: a count with an earlier value under 30 shows the plain difference in gray. A rate, average or amount that rests on fewer than 100 earlier sessions (impressions for Search) shows gray on cards and no mark for rates, averages and positions in tables.

### Changes in tables

- Each figure is followed by its change. Hover over it, tap it, or reach it with the keyboard to see the difference and the earlier value; Escape closes the note.
- A table narrower than 640 pixels, such as an Overview panel or any table on a phone, marks only its first column of figures.
- A row that had no figures in the earlier period carries "New" beside its name. The earlier list is read up to 1,000 rows; when it was cut, a line under the table says that a row without a change is new or ranked lower then.
- Donuts, bars, single orders and the Active now badge show no change.

## The pages

### Overview

![Overview with metric cards, chart and panels, compared with the previous period and with Changes in tables on](images/overview.png)

- **Metric cards**: Visitors, Sessions, Pageviews, Views per session, Bounce rate and Avg. session duration, each with the change against the comparison. A click on a card turns its line on the chart on or off.
- **Info markers**: the small "i" on a card or panel opens the definition of its number.
- **Active now**: a live badge in the page head with the sessions that had a page view or event within the realtime window (`realtimeWindowMinutes`, default 5), with its definition behind the info marker. It follows the filters on every range.
- **Revenue strip**: revenue, orders, average order value and revenue per visitor, shown only when the site has recorded orders. See [Revenue and Refunds](Revenue-and-Refunds).
- **Panels**: Channels, Top pages, Sources, Countries, Devices (with a donut) and Goals, top 8 each. Click a value to filter. The panel menu lists more columns, off until you switch them on: Bounce rate, Avg. session duration, Pageviews, Views per session and Engaged rate on the session panels; Avg. active time, Avg. visible time, Exit rate and Median scroll on Top pages; Completions on Goals. Each panel keeps its own choice in this browser.
- **Annotations**: markers on the chart. The Annotations button hides them. See [Annotations and Impact](Annotations-and-Impact).

![Overview with the info marker of a metric card open](images/overview-info.png)

![Overview on a 390 pixel wide screen](images/overview-390.png)

**First run.** Before the site has recorded any visit, the Overview shows a first run panel instead of empty charts, with the steps to get the page script running and a way to check that it works.

![First run panel](images/first-run.png)

With "All sites" selected in the site select, the Overview shows the All sites table instead. See [Multi-Site and Sites View](Multi-Site-and-Sites-View).

### Pages

![Pages report](images/pages.png)

A trend chart with cards for pageviews and visitors per day, above the tabs **Pages**, **Entry pages**, **Exit pages**, **Not found** and **Changes** (pages rising and declining by page views). The Pages table shows pageviews, visitors, **Avg. active time** (time with interaction, so an open but untouched page counts 0 s), **Avg. visible time** (time the page was in view, from detailed data only), and exit rate; **Median scroll (%)** is off until you switch it on in the panel menu; see [Definitions](Definitions#active-time-and-duration). A page row opens its Search queries when a Search source is connected and mapped. The Pages table has a column picker in the panel menu: Search columns (impressions, clicks, CTR, position) and Revenue columns are hidden unless a source is connected or orders exist, and one click adds them.

### Sources

![Sources report](images/sources.png)

A trend chart with cards for visitors and sessions, above the tabs **Channels**, **Sources**, **Campaigns** (switch between the UTM fields Campaign, Source, Medium, Term and Content) and **AI assistants** (visits referred by AI assistants). How channels are assigned: [How Visits Are Counted](How-Visits-Are-Counted).

### Audience

![Audience report](images/audience.png)

A trend chart with cards for visitors and sessions, above the tabs **Countries** (with a Regions table, filled only when `captureRegion` is on), **Devices**, **Browsers**, **OS** and **Languages**.

### Behavior

Tabs **Events**, **Goals**, **Revenue**, **Funnels**, **Journeys**, **Site search**, **Outbound**, **Downloads**, **Forms** and **Scroll**. See [Goals and Funnels](Goals-and-Funnels), [Events](Events), [Revenue and Refunds](Revenue-and-Refunds) and [Content and Site Search](Content-and-Site-Search).

Search Satisfaction, Links and Search have their own pages: [Search Satisfaction](Search-Satisfaction), [Links Report](Links-Report), [Search Integrations](Search-Integrations).

## The chart

Overview, Pages, Sources, Audience, Search Satisfaction, Search, Revenue and Links use metric cards that toggle the lines of one chart.

- Up to 4 metrics at once.
- At most 2 scales (for example a count on the left and a percentage on the right). A click that would need a third scale is refused with a hint: "These metrics use two scales already. Turn one off first."
- With a comparison, 1 or 2 metrics each get a dashed line for the earlier period. With 3 or 4 the chart draws no dashed lines, and the cards still show every change.
- At most 2 metrics on a small screen.
- One metric always stays on.
- Shift click or Alt click on a card shows that metric alone.
- Your choice of metrics is remembered in this browser.

**Keyboard on the chart.** Focus the chart, then use Left and Right to move one point, Page Up and Page Down to move 7, Home and End for the first and last point, and Escape to clear. The values of the point are read out to screen readers.

**Show as table.** Under every chart, "Show as table" opens the values as a table with a Date column and one column per line (and per comparison line).

## Tables

- Click a value to add it as an `is` filter. "(not set)" values cannot be clicked.
- Sort by a column header; long tables are paged.
- A table with more than one page of rows has a search box above it that keeps the rows whose text columns contain what you type, in any case; when the report has more rows than it loaded, the search covers the rows shown, so narrow the range or add a filter to search the rest. A new range, filter or report clears it.
- **Panel menu** (the button at the top right of a panel): Export CSV, Export JSON, and the column picker, which lists every column the table has data for. Optional columns start off: the session breakdowns (Channels, Sources, Campaigns and the Audience tabs) offer Pageviews, Views per session and Engaged rate, Entry pages offers Views per session and Engaged rate, AI assistants offer Bounce rate, Avg. session duration and Pageviews, Search Satisfaction offers Avg. active time and Measured share, and the Revenue panels offer Visitors and Sessions. Your column choice is remembered per table in this browser; hiding every column but the name shows the default set again.
  The menu also holds **Show changes**, the same switch as Changes in tables.
- The export runs the same report with the header range, segment and filters, and holds the changes when the table shows them.
- A long column name wraps when the table is short of room. A table with more columns than fit scrolls sideways, and its first column stays in view.

## Settings

| Key | Default | What it does |
|---|---|---|
| `siteTimezone` | UTC | Time zone of days, hours and range presets. |
| `realtimeWindowMinutes` | 5 | Window of the Active now badge. |
| `captureRegion` | false | Fills the Regions table on Audience. |
| `rawRetentionDays` | 760 | Days of detailed data; older ranges use daily summaries. |

## Limits

- A range is at most 1,000 days.
- Up to 4 metrics on a chart, 2 scales, dashed comparison lines for up to 2 metrics.
- A table's comparison reads the first 1,000 rows of the earlier period.
- Overview panels show the top 8 rows.
- An export is capped at 10,000 rows.

## Gotchas

- Visitors over several days are the sum of daily visitors. See [How Visits Are Counted](How-Visits-Are-Counted).
- Ranges before the detailed data window, or very long ranges, are answered from daily summaries. Some filters then do not apply; the chip is struck through and the reason is named. See [Filters and Segments](Filters-and-Segments).
- Hourly charts over summary data show days instead.
- Today and yesterday are always computed live, so figures for them can change as visits arrive.
- Revenue columns appear only when the site has orders; amounts of different currencies are never added together.

## Related

- [Filters and Segments](Filters-and-Segments)
- [How Visits Are Counted](How-Visits-Are-Counted)
- [Dashboards and Sharing](Dashboards-and-Sharing)
- [Annotations and Impact](Annotations-and-Impact)
- [Alerts](Alerts)
- [Multi-Site and Sites View](Multi-Site-and-Sites-View)
- [Data Page](Data-Page)
