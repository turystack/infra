import {
	DISCORD_COLORS,
	type DiscordNotice,
	readParameterSource,
} from './discord.js'

/**
 * `#budget`: what the account spends, once a day, and AWS Budgets' warnings
 * the moment they come. One Lambda of the shared stack, called by a schedule
 * and by the topic AWS Budgets publishes to.
 */

/** The SSM key of the address of `#budget`: `/<project>/DISCORD_WEBHOOK_BUDGET`. */
export const BUDGET_WEBHOOK_PARAMETER = 'DISCORD_WEBHOOK_BUDGET'

/** What the report is told by the declaration. */
export type BudgetSettings = {
	anomaly?: {
		minimumUsd: number
		percentAboveAverage: number
	}
	monthlyLimitUsd: number
	project: string
	topServices: number
}

/** One cost of one day, as Cost Explorer groups it. */
export type DailyCost = {
	day: string
	service: string
	/** The charge type: `Usage`, `Tax`, `Credit`… */
	type: string
	usd: number
}

/** The days a report asks for: `[start, end)`, and the last one that is closed. */
export type BudgetPeriod = {
	closed: string
	end: string
	start: string
}

/**
 * Cost Explorer refreshes a day for up to 24 hours after it ends, so the
 * last closed day is the one before yesterday (UTC). The report reads its
 * month and the seven days that end in it.
 */
export function budgetPeriod(now: number): BudgetPeriod {
	const day = (time: number) => new Date(time).toISOString().slice(0, 10)
	const closed = Date.parse(day(now)) - 2 * 86_400_000
	const month = Date.parse(`${day(closed).slice(0, 7)}-01`)

	return {
		closed: day(closed),
		end: day(closed + 86_400_000),
		start: day(Math.min(month, closed - 6 * 86_400_000)),
	}
}

/** What a service, or the account, cost and will cost. */
export type BudgetLine = {
	average: number
	day: number
	month: number
	projection: number
	service: string
}

/**
 * The account's month by service. The projection is what the month has cost
 * plus the average of the last seven closed days for each day left; a
 * charge that comes once — a tax, a fee, a domain — is in the month and not
 * in the average. An account younger than seven days averages the days it has.
 * AWS credits and refunds stay out: they pay for the use, they do not undo it.
 */
export function budgetLines(
	costs: readonly DailyCost[],
	period: BudgetPeriod,
): BudgetLine[] {
	const month = period.closed.slice(0, 7)
	const closed = Date.parse(period.closed)
	const [year, number] = month.split('-').map(Number)
	const daysLeft =
		new Date(Date.UTC(year, number, 0)).getUTCDate() -
		new Date(closed).getUTCDate()
	const weekStart = new Date(closed - 6 * 86_400_000).toISOString().slice(0, 10)
	const daily = (cost: DailyCost) =>
		cost.type === 'Usage' && cost.service !== 'Amazon Registrar'
	const spent = costs.filter(
		({ type }) => type !== 'Credit' && type !== 'Refund',
	)
	const first = spent
		.filter((cost) => cost.usd !== 0)
		.map(({ day }) => day)
		.sort()[0]
	const averageStart = first && first > weekStart ? first : weekStart
	const averageDays =
		Math.round((closed - Date.parse(averageStart)) / 86_400_000) + 1
	const lines = new Map<string, BudgetLine>()

	for (const cost of spent) {
		const line = lines.get(cost.service) ?? {
			average: 0,
			day: 0,
			month: 0,
			projection: 0,
			service: cost.service,
		}

		lines.set(cost.service, line)
		line.day += cost.day === period.closed ? cost.usd : 0
		line.month += cost.day.startsWith(month) ? cost.usd : 0
		line.average +=
			cost.day >= averageStart && daily(cost) ? cost.usd / averageDays : 0
	}

	for (const line of lines.values()) {
		line.projection = line.month + line.average * daysLeft
	}

	return [
		...lines.values(),
	].sort(
		(left, right) =>
			right.projection - left.projection ||
			left.service.localeCompare(right.service),
	)
}

/** The services that cost more on the closed day than they usually do. */
export function budgetAnomalies(
	costs: readonly DailyCost[],
	period: BudgetPeriod,
	anomaly: NonNullable<BudgetSettings['anomaly']>,
): {
	average: number
	day: number
	service: string
}[] {
	const closed = Date.parse(period.closed)
	const before = new Set(
		[
			1,
			2,
			3,
			4,
			5,
			6,
		].map((days) =>
			new Date(closed - days * 86_400_000).toISOString().slice(0, 10),
		),
	)
	const services = new Map<
		string,
		{
			average: number
			day: number
		}
	>()

	for (const cost of costs) {
		if (cost.type !== 'Usage') {
			continue
		}

		const entry = services.get(cost.service) ?? {
			average: 0,
			day: 0,
		}

		services.set(cost.service, entry)
		entry.day += cost.day === period.closed ? cost.usd : 0
		entry.average += before.has(cost.day) ? cost.usd / before.size : 0
	}

	return [
		...services,
	]
		.map(([service, entry]) => ({
			...entry,
			service,
		}))
		.filter(
			({ average, day }) =>
				day - average >= anomaly.minimumUsd &&
				day > average * (1 + anomaly.percentAboveAverage / 100),
		)
		.sort((left, right) => right.day - left.day)
}

/** The daily message. */
export function budgetNotice(
	costs: readonly DailyCost[],
	/** The project's own, by its tag; empty until AWS counts by it. */
	own: readonly DailyCost[],
	period: BudgetPeriod,
	settings: BudgetSettings,
	parts: {
		budgetAnomalies: typeof budgetAnomalies
		budgetLines: typeof budgetLines
	},
	colors: typeof DISCORD_COLORS,
): DiscordNotice {
	const usd = (value: number) =>
		`${value < 0 ? '-' : ''}$${Math.abs(value).toFixed(2)}`
	const total = (lines: readonly BudgetLine[]): BudgetLine =>
		lines.reduce(
			(sum, line) => ({
				average: sum.average + line.average,
				day: sum.day + line.day,
				month: sum.month + line.month,
				projection: sum.projection + line.projection,
				service: 'Other',
			}),
			{
				average: 0,
				day: 0,
				month: 0,
				projection: 0,
				service: 'Other',
			},
		)
	const lines = parts.budgetLines(costs, period)
	const all = total(lines)
	const mine = total(parts.budgetLines(own, period))
	const others = lines.slice(settings.topServices)
	const shown = [
		...lines.slice(0, settings.topServices),
		...(others.length > 0
			? [
					total(others),
				]
			: []),
	]
	const limit = settings.monthlyLimitUsd
	const month = period.closed.slice(0, 7)
	const credits = costs
		.filter(({ day, type }) => type === 'Credit' && day.startsWith(month))
		.reduce((sum, cost) => sum - cost.usd, 0)
	const status =
		all.month >= limit
			? 'Over limit'
			: all.projection > limit
				? 'At risk'
				: 'On track'
	const anomalies = settings.anomaly
		? parts.budgetAnomalies(costs, period, settings.anomaly)
		: []
	const row = (line: BudgetLine) =>
		`${usd(line.day)} · month ${usd(line.month)} · projected ${usd(line.projection)}`

	return {
		color:
			status === 'Over limit'
				? colors.bad
				: status === 'At risk'
					? colors.waiting
					: colors.good,
		lines: [
			`**Last closed day (${period.closed}, UTC):** ${usd(all.day)}`,
			`**Month to date:** ${usd(all.month)}`,
			`**Projected for the month:** ${usd(all.projection)} of ${usd(limit)} (${Math.round((all.projection / limit) * 100)}%)`,
			...(credits >= 0.005
				? [
						`**Paid by AWS credits:** ${usd(credits)} of the month`,
					]
				: []),
			...(own.length > 0
				? [
						`**${settings.project} alone:** ${row(mine)}`,
					]
				: []),
			...(anomalies.length > 0
				? [
						'',
						'**Above the usual**',
						...anomalies.map(
							({ average, day, service }) =>
								`• ${service}: ${usd(day)}, usually ${usd(average)} a day`,
						),
					]
				: []),
			'',
			'**By service**',
			...shown.map((line) => `• ${line.service}: ${row(line)}`),
		],
		title: `${status}: AWS ${usd(all.projection)} projected of ${usd(limit)}`,
	}
}

/** What the Lambda is called with: AWS Budgets' records, or the schedule's nothing. */
export type BudgetEvent = {
	Records?: {
		Sns: {
			Message: string
			Subject?: string | null
		}
	}[]
}

/** Everything the Lambda's code takes from outside, so a test runs it whole. */
export type BudgetTools = {
	/** Makes `turystack:project` a cost tag. Doing it again changes nothing. */
	activateTag: () => Promise<void>
	colors: typeof DISCORD_COLORS
	/** The costs of a period, of the account or of one project's tag. */
	costs: (period: BudgetPeriod, project?: string) => Promise<DailyCost[]>
	now: () => number
	parts: {
		budgetAnomalies: typeof budgetAnomalies
		budgetLines: typeof budgetLines
		budgetNotice: typeof budgetNotice
		budgetPeriod: typeof budgetPeriod
	}
	post: (parameter: string, notice: DiscordNotice) => Promise<unknown>
}

/** One call: AWS Budgets' warning as it came, or the day's report. */
export async function handleBudget(
	event: BudgetEvent,
	parameter: string,
	settings: BudgetSettings,
	tools: BudgetTools,
): Promise<void> {
	if (event.Records) {
		for (const { Sns } of event.Records) {
			await tools.post(parameter, {
				color: tools.colors.bad,
				lines: [
					Sns.Message,
				],
				title: Sns.Subject || 'AWS Budgets: a limit was passed',
			})
		}

		return
	}

	const period = tools.parts.budgetPeriod(tools.now())
	const [account, own] = await Promise.all([
		tools.costs(period),
		tools.costs(period, settings.project),
	])

	await tools.post(
		parameter,
		tools.parts.budgetNotice(
			account,
			own,
			period,
			settings,
			tools.parts,
			tools.colors,
		),
	)

	// No cost under the tag: not a cost tag yet, or active since less than a day.
	if (own.length === 0) {
		await tools.activateTag()
	}
}

/**
 * Asks Billing to count by `turystack:project`. The account may refuse: only
 * a standalone account or the organization's management account may, and a tag
 * is known up to 24 hours after its first resource. The log says why, and
 * the next report asks again.
 */
export async function activateCostTag(
	update: () => Promise<{
		Errors?: {
			Code?: string
			Message?: string
		}[]
	}>,
	log: (line: string) => void,
): Promise<void> {
	try {
		const refused = (await update()).Errors?.[0]

		log(
			refused
				? `turystack:project is not a cost tag yet: ${refused.Message}`
				: 'turystack:project is an active cost tag: its costs come within 24 hours',
		)
	} catch (error) {
		log(
			`turystack:project could not be made a cost tag: ${error instanceof Error ? error.name : 'unknown'}`,
		)
	}
}

/**
 * The Lambda's code: an ES module for the Node.js runtime, whose AWS SDK v3
 * it uses. Cost Explorer has one endpoint, in `us-east-1`, and charges
 * US$ 0.01 a page: two reads a day, and no second try inside a call.
 */
export function budgetReportSource(settings: BudgetSettings): string {
	return [
		"import { CostExplorerClient, GetCostAndUsageCommand, UpdateCostAllocationTagsStatusCommand } from '@aws-sdk/client-cost-explorer'",
		...readParameterSource(),
		"const explorer = new CostExplorerClient({ maxAttempts: 1, region: 'us-east-1' })",
		'const costs = async (period, project) => {',
		'  const found = []',
		'  let next',
		'  do {',
		'    const page = await explorer.send(new GetCostAndUsageCommand({',
		"      ...(project && { Filter: { Tags: { Key: 'turystack:project', Values: [project] } } }),",
		"      Granularity: 'DAILY',",
		"      GroupBy: [{ Key: 'SERVICE', Type: 'DIMENSION' }, { Key: 'RECORD_TYPE', Type: 'DIMENSION' }],",
		"      Metrics: ['UnblendedCost'],",
		'      NextPageToken: next,',
		'      TimePeriod: { End: period.end, Start: period.start },',
		'    }))',
		'    for (const result of page.ResultsByTime ?? []) {',
		'      for (const group of result.Groups ?? []) {',
		'        const [service, type] = group.Keys',
		'        found.push({ day: result.TimePeriod.Start, service, type, usd: Number(group.Metrics.UnblendedCost.Amount) })',
		'      }',
		'    }',
		'    next = page.NextPageToken',
		'  } while (next)',
		'  return found',
		'}',
		`const activateCostTag = ${activateCostTag.toString()}`,
		'const tools = {',
		'  activateTag: () => activateCostTag(',
		"    () => explorer.send(new UpdateCostAllocationTagsStatusCommand({ CostAllocationTagsStatus: [{ Status: 'Active', TagKey: 'turystack:project' }] })),",
		'    console.log,',
		'  ),',
		`  colors: ${JSON.stringify(DISCORD_COLORS)},`,
		'  costs,',
		'  now: () => Date.now(),',
		'  parts: {',
		`    budgetAnomalies: ${budgetAnomalies.toString()},`,
		`    budgetLines: ${budgetLines.toString()},`,
		`    budgetNotice: ${budgetNotice.toString()},`,
		`    budgetPeriod: ${budgetPeriod.toString()},`,
		'  },',
		'  post: (parameter, notice) => postNotice(parameter, notice, readParameter, fetch, console.log),',
		'}',
		`const settings = ${JSON.stringify(settings)}`,
		`const handleBudget = ${handleBudget.toString()}`,
		'',
		'export const handler = (event) => handleBudget(event, process.env.PARAMETER, settings, tools)',
		'',
	].join('\n')
}
