import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
	activateCostTag,
	type BudgetEvent,
	type BudgetSettings,
	type BudgetTools,
	budgetAnomalies,
	budgetLines,
	budgetNotice,
	budgetPeriod,
	budgetReportSource,
	type DailyCost,
	handleBudget,
} from './budget-report.js'
import { DISCORD_COLORS } from './discord.js'

const NOW = Date.parse('2026-12-22T12:00:00Z')
const PERIOD = budgetPeriod(NOW)
const SETTINGS: BudgetSettings = {
	anomaly: {
		minimumUsd: 2,
		percentAboveAverage: 50,
	},
	monthlyLimitUsd: 80,
	project: 'acme',
	topServices: 1,
}

/** The same cost every day of December until the 20th. */
const daily = (service: string, usd: number, from = 1): DailyCost[] =>
	Array.from(
		{
			length: 21 - from,
		},
		(_, index) => ({
			day: `2026-12-${String(from + index).padStart(2, '0')}`,
			service,
			type: 'Usage',
			usd,
		}),
	)
const once = (service: string, type: string, usd: number, day = '20') => ({
	day: `2026-12-${day}`,
	service,
	type,
	usd,
})
const notice = (
	costs: DailyCost[],
	own: DailyCost[] = [],
	settings: Partial<BudgetSettings> = {},
) =>
	budgetNotice(
		costs,
		own,
		PERIOD,
		{
			...SETTINGS,
			...settings,
		},
		{
			budgetAnomalies,
			budgetLines,
		},
		DISCORD_COLORS,
	)

describe('the days', () => {
	it('end in the last closed one, two days ago, and hold its month and seven days', () => {
		expect(PERIOD).toEqual({
			closed: '2026-12-20',
			end: '2026-12-21',
			start: '2026-12-01',
		})
		// On the 2nd the month reported is still the one before.
		expect(budgetPeriod(Date.parse('2027-01-02T12:00:00Z'))).toEqual({
			closed: '2026-12-31',
			end: '2027-01-01',
			start: '2026-12-01',
		})
		expect(budgetPeriod(Date.parse('2027-01-04T12:00:00Z')).start).toBe(
			'2026-12-27',
		)
	})
})

describe('the projection', () => {
	it('adds the average of seven days for each day left', () => {
		expect(budgetLines(daily('EC2', 2), PERIOD)).toEqual([
			{
				average: expect.closeTo(2),
				day: 2,
				month: 40,
				projection: expect.closeTo(62),
				service: 'EC2',
			},
		])
	})

	it('counts what comes once in the month, never in the days left', () => {
		const lines = budgetLines(
			[
				once('Amazon Registrar', 'Usage', 14),
				once('Tax', 'Tax', 6),
			],
			PERIOD,
		)

		expect(lines.map(({ projection }) => projection)).toEqual([
			14,
			6,
		])
	})

	it('averages the days a new account has, and leaves the month before out', () => {
		expect(budgetLines(daily('EC2', 3, 19), PERIOD)[0]?.projection).toBeCloseTo(
			6 + 33,
		)
		expect(
			budgetLines(
				[
					{
						...once('EC2', 'Usage', 7),
						day: '2026-12-31',
					},
				],
				budgetPeriod(Date.parse('2027-01-04T12:00:00Z')),
			)[0],
		).toMatchObject({
			month: 0,
			projection: expect.closeTo((7 / 3) * 29),
		})
	})

	it('of an account with no cost is empty', () => {
		expect(budgetLines([], PERIOD)).toEqual([])
		expect(notice([]).title).toBe('On track: AWS $0.00 projected of $80.00')
	})
})

describe('the message', () => {
	it('has the day, the month, the projection, the project’s part and the services', () => {
		expect(
			notice(
				[
					...daily('EC2', 2),
					...daily('S3', 0.1),
					...daily('SQS', 0.1),
				],
				daily('EC2', 1),
			),
		).toEqual({
			color: DISCORD_COLORS.good,
			lines: [
				'**Last closed day (2026-12-20, UTC):** $2.20',
				'**Month to date:** $44.00',
				'**Projected for the month:** $68.20 of $80.00 (85%)',
				'**acme alone:** $1.00 · month $20.00 · projected $31.00',
				'',
				'**By service**',
				'• EC2: $2.00 · month $40.00 · projected $62.00',
				'• Other: $0.20 · month $4.00 · projected $6.20',
			],
			title: 'On track: AWS $68.20 projected of $80.00',
		})
	})

	it('says at risk by the projection, and over the limit by what was spent', () => {
		expect(notice(daily('EC2', 3))).toMatchObject({
			color: DISCORD_COLORS.waiting,
			title: 'At risk: AWS $93.00 projected of $80.00',
		})
		expect(notice(daily('EC2', 4))).toMatchObject({
			color: DISCORD_COLORS.bad,
			title: 'Over limit: AWS $124.00 projected of $80.00',
		})
	})

	it('leaves the line of the project out while the tag has no cost', () => {
		expect(notice(daily('EC2', 2)).lines.join('\n')).not.toContain('acme alone')
	})

	it('shows what was spent when credits pay for all of it, and how much they paid', () => {
		const paid = notice([
			...daily('EC2', 3),
			...daily('EC2', -3).map((cost) => ({
				...cost,
				type: 'Credit',
			})),
			once('EC2', 'Refund', -1),
		])

		expect(paid).toMatchObject({
			color: DISCORD_COLORS.waiting,
			title: 'At risk: AWS $93.00 projected of $80.00',
		})
		expect(paid.lines.slice(0, 5)).toEqual([
			'**Last closed day (2026-12-20, UTC):** $3.00',
			'**Month to date:** $60.00',
			'**Projected for the month:** $93.00 of $80.00 (116%)',
			'**Paid by AWS credits:** $60.00 of the month',
			'',
		])
	})

	it('names a service only when it is far above its days before, and by enough', () => {
		const costs = [
			...daily('EC2', 2),
			once('EC2', 'Usage', 4),
			...daily('S3', 0.1),
			once('S3', 'Usage', 1),
			...daily('RDS', 10),
			once('RDS', 'Usage', 3),
			once('Tax', 'Tax', 50),
		]

		expect(notice(costs).lines).toContain('• EC2: $6.00, usually $2.00 a day')
		expect(budgetAnomalies(costs, PERIOD, SETTINGS.anomaly as never)).toEqual([
			{
				average: expect.closeTo(2),
				day: 6,
				service: 'EC2',
			},
		])
		expect(
			notice(costs, [], {
				anomaly: undefined,
			}).lines,
		).not.toContain('**Above the usual**')
	})
})

it('answers the schedule with a report, and AWS Budgets with what it said', async () => {
	const posted: string[] = []
	let activated = 0
	const tools: BudgetTools = {
		activateTag: async () => {
			activated += 1
		},
		colors: DISCORD_COLORS,
		costs: async (_, project) => (project ? [] : daily('EC2', 2)),
		now: () => NOW,
		parts: {
			budgetAnomalies,
			budgetLines,
			budgetNotice,
			budgetPeriod,
		},
		post: async (_, { title }) => posted.push(title),
	}

	await handleBudget({}, 'x', SETTINGS, tools)
	await handleBudget(
		{
			Records: [
				{
					Sns: {
						Message: 'x',
					},
				},
			],
		},
		'x',
		SETTINGS,
		tools,
	)
	expect(posted).toEqual([
		'On track: AWS $62.00 projected of $80.00',
		'AWS Budgets: a limit was passed',
	])
	expect(activated).toBe(1)
	await handleBudget({}, 'x', SETTINGS, {
		...tools,
		costs: async () => daily('EC2', 2),
	})
	expect(activated).toBe(1)
})

describe('the cost tag', () => {
	it('is asked for, and a refusal is a line in the log', async () => {
		const said: string[] = []
		const log = (line: string) => said.push(line)
		const denied = Object.assign(new Error('arn:aws:iam::123456789012:x'), {
			name: 'AccessDeniedException',
		})

		await activateCostTag(
			async () => ({
				Errors: [],
			}),
			log,
		)
		await activateCostTag(
			async () => ({
				Errors: [
					{
						Code: '404',
						Message: 'tag key missing',
					},
				],
			}),
			log,
		)
		await activateCostTag(() => Promise.reject(denied), log)
		expect(said).toEqual([
			'turystack:project is an active cost tag: its costs come within 24 hours',
			'turystack:project is not a cost tag yet: tag key missing',
			'turystack:project could not be made a cost tag: AccessDeniedException',
		])
	})
})

describe('the Lambda', () => {
	afterEach(() => {
		vi.useRealTimers()
		vi.unstubAllGlobals()
		vi.unstubAllEnvs()
	})

	it('reads the account and the project, a page at a time, and passes on AWS’s warnings', async () => {
		const directory = await mkdtemp(path.join(tmpdir(), 'budget-report-'))
		const asked: {
			Filter?: unknown
			NextPageToken?: string
		}[] = []
		const posted: {
			description: string
			title: string
		}[] = []

		try {
			vi.stubGlobal('__aws', {
				GetCostAndUsageCommand: (input: (typeof asked)[number]) => {
					asked.push(input)

					return {
						NextPageToken:
							input.Filter || input.NextPageToken ? undefined : 'second',
						ResultsByTime: [
							{
								Groups: [
									{
										Keys: [
											input.NextPageToken ? 'S3' : 'EC2',
											'Usage',
										],
										Metrics: {
											UnblendedCost: {
												Amount: '2.5',
											},
										},
									},
								],
								TimePeriod: {
									Start: '2026-12-20',
								},
							},
						],
					}
				},
				GetParameterCommand: () => ({
					Parameter: {
						Value: 'https://discord.example/x',
					},
				}),
			})
			vi.stubGlobal(
				'fetch',
				async (
					_: string,
					init: {
						body: string
					},
				) => {
					posted.push(...JSON.parse(init.body).embeds)

					return new Response(null, {
						status: 204,
					})
				},
			)
			vi.stubEnv('PARAMETER', '/acme/DISCORD_WEBHOOK_BUDGET')
			vi.useFakeTimers({
				now: NOW,
				toFake: [
					'Date',
				],
			})

			const file = path.join(directory, 'index.mjs')

			await writeFile(
				file,
				budgetReportSource(SETTINGS).replace(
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
				),
			)

			const { handler } = (await import(pathToFileURL(file).href)) as {
				handler: (event: BudgetEvent) => Promise<void>
			}

			await handler({})
			expect(asked).toHaveLength(3)
			expect(asked[0]).toMatchObject({
				Granularity: 'DAILY',
				TimePeriod: {
					End: '2026-12-21',
					Start: '2026-12-01',
				},
			})
			expect(posted[0]?.description).toContain(
				'**Last closed day (2026-12-20, UTC):** $5.00',
			)
			expect(posted[0]?.description).toContain('**acme alone:** $2.50')

			await handler({
				Records: [
					{
						Sns: {
							Message: 'You passed 80% of acme-budget.',
							Subject: 'AWS Budgets: acme-budget',
						},
					},
					{
						Sns: {
							Message: 'x',
						},
					},
				],
			})
			expect(posted.slice(1).map(({ title }) => title)).toEqual([
				'AWS Budgets: acme-budget',
				'AWS Budgets: a limit was passed',
			])
			expect(asked).toHaveLength(3)
		} finally {
			await rm(directory, {
				force: true,
				recursive: true,
			})
		}
	})
})
