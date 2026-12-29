import {
	DISCORD_COLORS,
	type DiscordNotice,
	readParameterSource,
} from './discord.js'

/**
 * `#alerts`: what a stage's CloudWatch alarms say on Discord, and the watch
 * over the workers' queues and functions two of those alarms read. One
 * Lambda does both: an alarm reaches it through the stage's topic, the watch
 * by a schedule.
 *
 * One alarm per queue and one per function would cost US$ 0.20 a month a
 * handler. The watch reads them all and publishes two metrics of the stage;
 * the notice then names the queue or the function behind the alarm.
 */

/** The SSM key of the address of `#alerts`: `/<stage>/<project>/DISCORD_WEBHOOK_ALERTS`. */
export const ALERTS_WEBHOOK_PARAMETER = 'DISCORD_WEBHOOK_ALERTS'

/** The namespace the watch publishes in. */
export const WORKERS_NAMESPACE = 'Turystack/Workers'

/** What the watch counts. */
export const DEAD_LETTERS_METRIC = 'DeadLetters'
export const FUNCTION_ERRORS_METRIC = 'FunctionErrors'

/** Minutes between two looks at the queues and the functions. */
export const WORKERS_WATCH_MINUTES = 5

/** What CloudWatch sends of an alarm that changed: the part a notice reads. */
export type AlarmChange = {
	AlarmDescription?: string | null
	AlarmName: string
	InsufficientDataActions?: string[]
	NewStateReason: string
	NewStateValue: string
	OldStateValue: string
	StateChangeTime: string
	Trigger?: {
		ComparisonOperator?: string
		Dimensions?: {
			name: string
			value: string
		}[]
		MetricName?: string
		Threshold?: number
	}
}

/** A queue or a function, and how many messages or errors it has. */
export type Count = {
	count: number
	name: string
}

/**
 * The notice of an alarm: undefined when nobody needs it — an alarm that was
 * just created goes from no data to OK, and that is no recovery.
 */
export function alarmNotice(
	change: AlarmChange,
	behind: readonly Count[],
	region: string,
	colors: typeof DISCORD_COLORS,
): DiscordNotice | undefined {
	const open = change.NewStateValue === 'ALARM'
	const silent = change.NewStateValue === 'INSUFFICIENT_DATA'
	const watched = (change.InsufficientDataActions ?? []).length > 0

	if (!open && !silent && change.OldStateValue !== 'ALARM' && !watched) {
		return undefined
	}

	const trigger = change.Trigger ?? {}
	const resource = (trigger.Dimensions ?? [])
		.map((dimension) => `${dimension.name} ${dimension.value}`)
		.join(', ')
	// "Threshold Crossed: 1 datapoint [91.2 (27/12/26 10:00:00)] was greater…"
	const value = /\[(-?[\d.]+(?:E-?\d+)?)/u.exec(change.NewStateReason)?.[1]
	const seconds = Math.floor(Date.parse(change.StateChangeTime) / 1000)
	const link = `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#alarmsV2:alarm/${encodeURIComponent(change.AlarmName)}`
	const signs: Record<string, string> = {
		GreaterThanOrEqualToThreshold: '≥',
		GreaterThanThreshold: '>',
		LessThanOrEqualToThreshold: '≤',
		LessThanThreshold: '<',
	}

	return {
		color: open ? colors.bad : silent ? colors.waiting : colors.good,
		lines: [
			...(change.AlarmDescription
				? [
						change.AlarmDescription,
						'',
					]
				: []),
			...behind
				.slice(0, 10)
				.map(({ count, name }) => `• \`${name}\`: ${count}`),
			...(behind.length > 10
				? [
						`• and ${behind.length - 10} more`,
					]
				: []),
			...(resource
				? [
						`**Resource:** ${resource}`,
					]
				: []),
			`**Value:** ${value ?? 'no data'}`,
			...(trigger.Threshold === undefined
				? []
				: [
						`**Alarms when:** ${trigger.MetricName ?? 'value'} ${signs[trigger.ComparisonOperator ?? ''] ?? ''} ${trigger.Threshold}`,
					]),
			`**Since:** ${Number.isNaN(seconds) ? change.StateChangeTime : `<t:${seconds}:f>`}`,
			`[CloudWatch](${link})`,
		],
		title: `${open ? 'ALARM' : silent ? 'No data' : 'Back to normal'}: ${change.AlarmName}`,
	}
}

/** The line that makes CloudWatch Logs publish the two metrics (embedded metric format). */
export function workersMetricLine(
	now: number,
	project: string,
	stage: string,
	namespace: string,
	metrics: Record<string, number>,
): string {
	return JSON.stringify({
		...metrics,
		_aws: {
			CloudWatchMetrics: [
				{
					Dimensions: [
						[
							'Project',
							'Stage',
						],
					],
					Metrics: Object.keys(metrics).map((name) => ({
						Name: name,
						Unit: 'Count',
					})),
					Namespace: namespace,
				},
			],
			Timestamp: now,
		},
		Project: project,
		Stage: stage,
	})
}

/** The calls the watch makes, over the runtime's SDK. */
export type WorkersReader = {
	/** The errors of a period: of the whole region, or by function. */
	errors(
		byFunction: boolean,
		start: Date,
		end: Date,
	): Promise<
		{
			label: string
			values: number[]
		}[]
	>
	/** The queues' addresses whose name starts with `prefix`. */
	queues(prefix: string): Promise<string[]>
	/** How many messages a queue holds. */
	waiting(queue: string): Promise<number>
}

/** The stage's dead-letter queues that hold a message, the fullest first. */
export async function deadLetters(
	reader: WorkersReader,
	prefix: string,
): Promise<Count[]> {
	const queues = (await reader.queues(prefix)).filter((queue) =>
		queue.endsWith('-dlq'),
	)
	const counts = await Promise.all(
		queues.map(async (queue) => ({
			count: await reader.waiting(queue),
			name: queue.slice(queue.lastIndexOf('/') + 1),
		})),
	)

	return counts
		.filter(({ count }) => count > 0)
		.sort((left, right) => right.count - left.count)
}

/**
 * The stage's functions that failed in the `minutes` before the last five,
 * which Lambda may still be counting. The region's own sum is read first: it
 * is one metric, and most of the time it is zero.
 */
export async function functionErrors(
	reader: WorkersReader,
	prefix: string,
	now: number,
	minutes: number,
): Promise<Count[]> {
	const period = 300_000
	const end = Math.floor(now / period) * period - period
	const range = [
		new Date(end - minutes * 60_000),
		new Date(end),
	] as const
	const sum = (values: number[]) =>
		values.reduce((total, value) => total + value, 0)
	const everywhere = await reader.errors(false, ...range)

	if (everywhere.every(({ values }) => sum(values) === 0)) {
		return []
	}

	return (await reader.errors(true, ...range))
		.map(({ label, values }) => ({
			count: sum(values),
			name: label,
		}))
		.filter(({ count, name }) => count > 0 && name.startsWith(prefix))
		.sort((left, right) => right.count - left.count)
}

/** What the Lambda is called with: the topic's records, or the schedule's nothing. */
export type AlarmNoticesEvent = {
	Records?: {
		Sns: {
			Message: string
		}
	}[]
}

/** The Lambda's variables. */
export type AlarmNoticesEnvironment = {
	AWS_REGION: string
	PARAMETER: string
	PROJECT: string
	STAGE: string
}

/** Everything the Lambda's code takes from outside, so a test runs it whole. */
export type AlarmNoticesTools = {
	colors: typeof DISCORD_COLORS
	log: (line: string) => void
	metrics: {
		deadLetters: string
		functionErrors: string
		namespace: string
	}
	now: () => number
	parts: {
		alarmNotice: typeof alarmNotice
		deadLetters: typeof deadLetters
		functionErrors: typeof functionErrors
		workersMetricLine: typeof workersMetricLine
	}
	post: (parameter: string, notice: DiscordNotice) => Promise<unknown>
	reader: WorkersReader
	watchMinutes: number
}

/** One call: the watch when the schedule makes it, else a notice per alarm. */
export async function handleAlarms(
	event: AlarmNoticesEvent,
	environment: AlarmNoticesEnvironment,
	tools: AlarmNoticesTools,
): Promise<void> {
	const { metrics, parts, reader } = tools
	const prefix = `${environment.STAGE}-${environment.PROJECT}-`

	if (!event.Records) {
		const [letters, errors] = await Promise.all([
			parts.deadLetters(reader, prefix),
			parts.functionErrors(reader, prefix, tools.now(), tools.watchMinutes),
		])
		const total = (counts: Count[]) =>
			counts.reduce((sum, { count }) => sum + count, 0)

		tools.log(
			parts.workersMetricLine(
				tools.now(),
				environment.PROJECT,
				environment.STAGE,
				metrics.namespace,
				{
					[metrics.deadLetters]: total(letters),
					[metrics.functionErrors]: total(errors),
				},
			),
		)

		return
	}

	for (const record of event.Records) {
		const change = JSON.parse(record.Sns.Message) as AlarmChange
		const metric = change.Trigger?.MetricName
		const open = change.NewStateValue === 'ALARM'
		const behind =
			open && metric === metrics.deadLetters
				? await parts.deadLetters(reader, prefix)
				: open && metric === metrics.functionErrors
					? await parts.functionErrors(reader, prefix, tools.now(), 30)
					: []
		const notice = parts.alarmNotice(
			change,
			behind,
			environment.AWS_REGION,
			tools.colors,
		)

		if (notice) {
			await tools.post(environment.PARAMETER, notice)
		}
	}
}

/**
 * The Lambda's code: an ES module for the Node.js runtime, whose AWS SDK v3
 * it uses. Its log takes one line at a time as it is: the metrics are one.
 */
export function alarmNoticesSource(): string {
	return [
		"import { CloudWatchClient, GetMetricDataCommand } from '@aws-sdk/client-cloudwatch'",
		"import { GetQueueAttributesCommand, ListQueuesCommand, SQSClient } from '@aws-sdk/client-sqs'",
		...readParameterSource(),
		'const cloudwatch = new CloudWatchClient({})',
		'const sqs = new SQSClient({})',
		"const log = (line) => process.stdout.write(line + '\\n')",
		'const reader = {',
		'  errors: async (byFunction, start, end) => {',
		'    const { MetricDataResults } = await cloudwatch.send(new GetMetricDataCommand({',
		'      EndTime: end,',
		'      MetricDataQueries: [byFunction',
		"        ? { Expression: `SEARCH('{AWS/Lambda,FunctionName} MetricName=\"Errors\"', 'Sum', 300)`, Id: 'errors', Label: \"${PROP('Dim.FunctionName')}\" }",
		"        : { Id: 'errors', MetricStat: { Metric: { MetricName: 'Errors', Namespace: 'AWS/Lambda' }, Period: 300, Stat: 'Sum' } }],",
		'      StartTime: start,',
		'    }))',
		'    return (MetricDataResults ?? []).map((result) => ({ label: result.Label, values: result.Values ?? [] }))',
		'  },',
		'  queues: async (prefix) => {',
		'    const urls = []',
		'    let next',
		'    do {',
		'      const page = await sqs.send(new ListQueuesCommand({ MaxResults: 1000, NextToken: next, QueueNamePrefix: prefix }))',
		'      urls.push(...(page.QueueUrls ?? []))',
		'      next = page.NextToken',
		'    } while (next)',
		'    return urls',
		'  },',
		'  waiting: async (queue) => {',
		"    const { Attributes } = await sqs.send(new GetQueueAttributesCommand({ AttributeNames: ['ApproximateNumberOfMessages'], QueueUrl: queue }))",
		'    return Number(Attributes?.ApproximateNumberOfMessages ?? 0)',
		'  },',
		'}',
		`const tools = {`,
		`  colors: ${JSON.stringify(DISCORD_COLORS)},`,
		'  log,',
		`  metrics: ${JSON.stringify({
			deadLetters: DEAD_LETTERS_METRIC,
			functionErrors: FUNCTION_ERRORS_METRIC,
			namespace: WORKERS_NAMESPACE,
		})},`,
		'  now: () => Date.now(),',
		'  parts: {',
		`    alarmNotice: ${alarmNotice.toString()},`,
		`    deadLetters: ${deadLetters.toString()},`,
		`    functionErrors: ${functionErrors.toString()},`,
		`    workersMetricLine: ${workersMetricLine.toString()},`,
		'  },',
		'  post: (parameter, notice) => postNotice(parameter, notice, readParameter, fetch, log),',
		'  reader,',
		`  watchMinutes: ${WORKERS_WATCH_MINUTES},`,
		'}',
		`const handleAlarms = ${handleAlarms.toString()}`,
		'',
		'export const handler = (event) => handleAlarms(event, process.env, tools)',
		'',
	].join('\n')
}
