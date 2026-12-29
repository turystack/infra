import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
	type AlarmChange,
	type AlarmNoticesEvent,
	type AlarmNoticesTools,
	alarmNotice,
	alarmNoticesSource,
	type Count,
	deadLetters,
	functionErrors,
	handleAlarms,
	workersMetricLine,
} from './alarm-notices.js'
import { DISCORD_COLORS } from './discord.js'

const CHANGE: AlarmChange = {
	AlarmDescription: 'The host uses more than 90% of its memory',
	AlarmName: 'prd-acme-host-memory',
	InsufficientDataActions: [],
	NewStateReason:
		'Threshold Crossed: 3 datapoints [93.41 (27/12/26 10:05:00), 92.8 (27/12/26 10:00:00)] were greater than the threshold (90.0).',
	NewStateValue: 'ALARM',
	OldStateValue: 'OK',
	StateChangeTime: '2026-12-27T10:10:00.000+0000',
	Trigger: {
		ComparisonOperator: 'GreaterThanThreshold',
		Dimensions: [
			{
				name: 'InstanceId',
				value: 'i-0abc',
			},
		],
		MetricName: 'mem_used_percent',
		Threshold: 90,
	},
}

const notice = (change: Partial<AlarmChange>, behind: Count[] = []) =>
	alarmNotice(
		{
			...CHANGE,
			...change,
		},
		behind,
		'us-east-1',
		DISCORD_COLORS,
	)

describe('the notice of an alarm', () => {
	it('says what, how much, the limit, since when, and where to look', () => {
		expect(notice({})).toEqual({
			color: DISCORD_COLORS.bad,
			lines: [
				'The host uses more than 90% of its memory',
				'',
				'**Resource:** InstanceId i-0abc',
				'**Value:** 93.41',
				'**Alarms when:** mem_used_percent > 90',
				'**Since:** <t:1798366200:f>',
				'[CloudWatch](https://us-east-1.console.aws.amazon.com/cloudwatch/home?region=us-east-1#alarmsV2:alarm/prd-acme-host-memory)',
			],
			title: 'ALARM: prd-acme-host-memory',
		})
	})

	it('comes back to normal only after an alarm: a new one that settles says nothing', () => {
		expect(
			notice({
				NewStateValue: 'OK',
				OldStateValue: 'ALARM',
			}),
		).toMatchObject({
			color: DISCORD_COLORS.good,
			title: 'Back to normal: prd-acme-host-memory',
		})
		expect(
			notice({
				NewStateValue: 'OK',
				OldStateValue: 'INSUFFICIENT_DATA',
			}),
		).toBeUndefined()
	})

	it('tells the silence of a watch, and its return', () => {
		const watched = {
			InsufficientDataActions: [
				'arn:topic',
			],
			NewStateReason: 'Insufficient Data: 1 datapoint was unknown.',
		}

		expect(
			notice({
				...watched,
				NewStateValue: 'INSUFFICIENT_DATA',
			}),
		).toMatchObject({
			color: DISCORD_COLORS.waiting,
			title: 'No data: prd-acme-host-memory',
		})
		expect(
			notice({
				...watched,
				NewStateValue: 'OK',
				OldStateValue: 'INSUFFICIENT_DATA',
			})?.title,
		).toBe('Back to normal: prd-acme-host-memory')
	})

	it('lists ten of what is behind it, and says how many more', () => {
		const lines =
			notice(
				{},
				Array.from(
					{
						length: 12,
					},
					(_, index) => ({
						count: 12 - index,
						name: `queue-${index}`,
					}),
				),
			)?.lines ?? []

		expect(lines).toContain('• `queue-0`: 12')
		expect(lines).toContain('• and 2 more')
		expect(lines.join()).not.toContain('queue-10')
	})

	it('says what it has of an alarm with no metric of its own', () => {
		expect(
			alarmNotice(
				{
					AlarmName: 'x',
					NewStateReason: 'set by hand',
					NewStateValue: 'ALARM',
					OldStateValue: 'OK',
					StateChangeTime: 'now',
				},
				[],
				'us-east-1',
				DISCORD_COLORS,
			)?.lines.slice(0, 2),
		).toEqual([
			'**Value:** no data',
			'**Since:** now',
		])
		expect(
			notice({
				Trigger: {
					Threshold: 1,
				},
			})?.lines,
		).toContain('**Alarms when:** value  1')
	})
})

describe('the watch', () => {
	const NOW = Date.parse('2026-12-27T10:12:00Z')
	const reader = (errors: Record<string, number>) => {
		const asked: unknown[] = []

		return {
			asked,
			errors: async (byFunction: boolean, start: Date, end: Date) => {
				asked.push([
					byFunction,
					start.toISOString(),
					end.toISOString(),
				])

				return Object.entries(errors).map(([label, value]) => ({
					label,
					values: [
						value,
						0,
					],
				}))
			},
			queues: async () =>
				[
					'a-dlq',
					'b-dlq',
					'c-dlq',
					'a-q',
				].map((name) => `https://sqs/1/prd-acme-${name}`),
			waiting: async (queue: string) =>
				({
					a: 1,
					b: 3,
				})[queue.split('-')[2] ?? ''] ?? 0,
		}
	}

	it('lists the dead-letter queues with a message, the fullest first', async () => {
		expect(await deadLetters(reader({}), 'prd-acme-')).toEqual([
			{
				count: 3,
				name: 'prd-acme-b-dlq',
			},
			{
				count: 1,
				name: 'prd-acme-a-dlq',
			},
		])
	})

	it('asks for each function only when the region had an error, five minutes back', async () => {
		const quiet = reader({
			x: 0,
		})

		expect(await functionErrors(quiet, 'prd-acme-', NOW, 5)).toEqual([])
		expect(quiet.asked).toEqual([
			[
				false,
				'2026-12-27T10:00:00.000Z',
				'2026-12-27T10:05:00.000Z',
			],
		])

		const failing = reader({
			'dev-acme-a-fn': 9,
			'prd-acme-a-fn': 1,
			'prd-acme-b-fn': 2,
		})

		expect(await functionErrors(failing, 'prd-acme-', NOW, 5)).toEqual([
			{
				count: 2,
				name: 'prd-acme-b-fn',
			},
			{
				count: 1,
				name: 'prd-acme-a-fn',
			},
		])
		expect(failing.asked).toHaveLength(2)
	})

	it('answers the schedule with the metrics, and an alarm with its notice', async () => {
		const lines: string[] = []
		const posted: string[][] = []
		const tools: AlarmNoticesTools = {
			colors: DISCORD_COLORS,
			log: (line) => lines.push(line),
			metrics: {
				deadLetters: 'DeadLetters',
				functionErrors: 'FunctionErrors',
				namespace: 'Turystack/Workers',
			},
			now: () => NOW,
			parts: {
				alarmNotice,
				deadLetters,
				functionErrors,
				workersMetricLine,
			},
			post: async (_, { lines: said }) => posted.push(said),
			reader: reader({
				'prd-acme-a-fn': 1,
			}),
			watchMinutes: 5,
		}
		const call = (event: AlarmNoticesEvent) =>
			handleAlarms(
				event,
				{
					AWS_REGION: 'us-east-1',
					PARAMETER: 'x',
					PROJECT: 'acme',
					STAGE: 'prd',
				},
				tools,
			)
		const record = (change: Partial<AlarmChange>) => ({
			Sns: {
				Message: JSON.stringify({
					...CHANGE,
					...change,
				}),
			},
		})

		await call({})
		expect(JSON.parse(lines[0] ?? '')).toMatchObject({
			DeadLetters: 4,
			FunctionErrors: 1,
		})
		await call({
			Records: [
				record({
					Trigger: {
						MetricName: 'DeadLetters',
					},
				}),
				record({
					Trigger: {
						MetricName: 'FunctionErrors',
					},
				}),
				record({}),
				record({
					NewStateValue: 'OK',
				}),
			],
		})
		expect(posted).toHaveLength(3)
		expect(posted[0]).toContain('• `prd-acme-b-dlq`: 3')
		expect(posted[1]).toContain('• `prd-acme-a-fn`: 1')
	})
})

/** The shipped code itself, on SDK clients that answer from memory. */
describe('the Lambda', () => {
	const URL_PREFIX = 'https://sqs.us-east-1.amazonaws.com/123456789012/'
	let directory: string
	let handler: (event: AlarmNoticesEvent) => Promise<void>
	let account: {
		address: string | undefined
		errors: Record<string, number>
		queues: Record<string, number>
		region: number
	}
	let printed: string[]
	let posted: {
		body: string
		url: string
	}[]
	let status: number

	beforeEach(async () => {
		account = {
			address: 'https://discord.example/very-secret',
			errors: {},
			queues: {},
			region: 0,
		}
		printed = []
		posted = []
		status = 204
		directory = await mkdtemp(path.join(tmpdir(), 'alarm-notices-'))
		vi.stubGlobal('__aws', {
			GetMetricDataCommand: ({
				MetricDataQueries: [query],
			}: {
				MetricDataQueries: {
					Expression?: string
				}[]
			}) =>
				query?.Expression
					? {
							MetricDataResults: Object.entries(account.errors).map(
								([Label, value]) => ({
									Label,
									Values: [
										value,
									],
								}),
							),
						}
					: {
							MetricDataResults: [
								{
									Values: [
										account.region,
									],
								},
							],
						},
			GetParameterCommand: () => {
				if (account.address === undefined) {
					throw Object.assign(new Error('none'), {
						name: 'ParameterNotFound',
					})
				}

				return {
					Parameter: {
						Value: account.address,
					},
				}
			},
			GetQueueAttributesCommand: ({ QueueUrl }: { QueueUrl: string }) => ({
				Attributes: {
					ApproximateNumberOfMessages: String(
						account.queues[QueueUrl.slice(URL_PREFIX.length)],
					),
				},
			}),
			// A page per queue: the next one is asked for.
			ListQueuesCommand: ({
				NextToken = '0',
				QueueNamePrefix,
			}: {
				NextToken?: string
				QueueNamePrefix: string
			}) => {
				const names = Object.keys(account.queues).filter((name) =>
					name.startsWith(QueueNamePrefix),
				)
				const index = Number(NextToken)

				return {
					NextToken: index + 1 < names.length ? String(index + 1) : undefined,
					QueueUrls: names
						.slice(index, index + 1)
						.map((name) => `${URL_PREFIX}${name}`),
				}
			},
		})
		vi.stubGlobal(
			'fetch',
			async (
				url: string,
				init: {
					body: string
				},
			) => {
				posted.push({
					body: init.body,
					url,
				})

				if (status === 0) {
					throw new TypeError(`fetch failed: ${url}`)
				}

				return new Response(null, {
					status,
				})
			},
		)
		vi.spyOn(process.stdout, 'write').mockImplementation((line) => {
			printed.push(String(line))

			return true
		})
		vi.stubEnv('AWS_REGION', 'us-east-1')
		vi.stubEnv('PARAMETER', '/prd/acme/DISCORD_WEBHOOK_ALERTS')
		vi.stubEnv('PROJECT', 'acme')
		vi.stubEnv('STAGE', 'prd')

		const source = alarmNoticesSource().replace(
			/^import \{ (.*) \} from '@aws-sdk\/.*'$/gmu,
			(_, names: string) =>
				names
					.split(', ')
					.map((name) =>
						name.endsWith('Client')
							? `class ${name} { async send(command) { return globalThis.__aws[command.constructor.name](command.input) } }`
							: `class ${name} { constructor(input) { this.input = input } }`,
					)
					.join('\n'),
		)
		const file = path.join(directory, 'index.mjs')

		expect(source).not.toContain('@aws-sdk/')
		await writeFile(file, source)
		handler = (
			(await import(pathToFileURL(file).href)) as {
				handler: typeof handler
			}
		).handler
	})

	afterEach(async () => {
		vi.restoreAllMocks()
		vi.unstubAllGlobals()
		vi.unstubAllEnvs()
		await rm(directory, {
			force: true,
			recursive: true,
		})
	})

	const alarm = (change: Partial<AlarmChange>): AlarmNoticesEvent => ({
		Records: [
			{
				Sns: {
					Message: JSON.stringify({
						...CHANGE,
						...change,
					}),
				},
			},
		],
	})
	const embed = () => JSON.parse(posted[0]?.body ?? '{}').embeds?.[0]

	it('publishes the two counts of this stage alone, a zero too', async () => {
		account.queues = {
			'prd-acme-ord-close-dlq': 1,
			'prd-acme-pay-refund-dlq': 2,
			'prd-acme-pay-refund-q': 40,
			'prd-other-x-dlq': 9,
		}
		account.region = 5
		account.errors = {
			'dev-acme-pay-refund-fn': 2,
			'prd-acme-pay-refund-fn': 3,
		}
		await handler({})

		const [line] = printed

		expect(JSON.parse(line ?? '')).toMatchObject({
			_aws: {
				CloudWatchMetrics: [
					{
						Dimensions: [
							[
								'Project',
								'Stage',
							],
						],
						Namespace: 'Turystack/Workers',
					},
				],
			},
			DeadLetters: 3,
			FunctionErrors: 3,
			Project: 'acme',
			Stage: 'prd',
		})

		account.queues = {}
		account.region = 0
		await handler({})
		expect(JSON.parse(printed[1] ?? '')).toMatchObject({
			DeadLetters: 0,
			FunctionErrors: 0,
		})
		expect(posted).toEqual([])
	})

	it('names the queue behind the alarm, and the function behind the other', async () => {
		account.queues = {
			'prd-acme-pay-refund-dlq': 2,
		}
		account.region = 1
		account.errors = {
			'prd-acme-ord-close-fn': 1,
		}
		await handler(
			alarm({
				Trigger: {
					MetricName: 'DeadLetters',
				},
			}),
		)
		expect(posted[0]?.url).toBe(account.address)
		expect(embed().description).toContain('• `prd-acme-pay-refund-dlq`: 2')
		expect(JSON.parse(posted[0]?.body ?? '').allowed_mentions).toEqual({
			parse: [],
		})

		posted = []
		await handler(
			alarm({
				Trigger: {
					MetricName: 'FunctionErrors',
				},
			}),
		)
		expect(embed().description).toContain('• `prd-acme-ord-close-fn`: 1')
	})

	it('ends well without the address, and posts nothing of an alarm that settles', async () => {
		account.address = undefined
		await handler(alarm({}))
		expect(printed).toEqual([
			'/prd/acme/DISCORD_WEBHOOK_ALERTS is not in SSM: nothing was sent\n',
		])
		account.address = 'https://discord.example/very-secret'
		await handler(
			alarm({
				NewStateValue: 'OK',
				OldStateValue: 'INSUFFICIENT_DATA',
			}),
		)
		expect(posted).toEqual([])
	})

	it.each([
		[
			500,
			'Discord answered 500 to the address in /prd/acme/DISCORD_WEBHOOK_ALERTS',
		],
		[
			0,
			'The address in /prd/acme/DISCORD_WEBHOOK_ALERTS could not be reached',
		],
	])(
		'fails on a %s, for AWS to call again, and never tells the address',
		async (answer, message) => {
			status = answer

			const error = await handler(alarm({})).catch((reason: Error) => reason)

			expect((error as Error).message).toBe(message)
			expect(printed.join()).not.toContain('very-secret')
		},
	)
})
