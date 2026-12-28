import { promises as dns } from 'node:dns'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ACME } from './__fixtures__/declaration.js'
import type { Shell } from './commands.js'
import {
	delegation,
	delegationLine,
	normaliseNameServer,
	PUBLIC_RESOLVERS,
	publicNameServers,
	registrarInstructions,
	requireDelegation,
	withExistingZone,
	zoneNameServers,
} from './domain.js'

afterEach(() => {
	vi.restoreAllMocks()
})

const ZONE_SERVERS = [
	'ns-1.awsdns-01.org',
	'ns-2.awsdns-02.co.uk',
	'ns-3.awsdns-03.com',
	'ns-4.awsdns-04.net',
]

/** A shell answering Route 53 as it would for the zone `bootstrap` created. */
function route53(
	answers: { owner?: string; servers?: string; zone?: string } = {},
): {
	commands: string[]
	shell: Shell
} {
	const commands: string[] = []

	return {
		commands,
		shell: {
			async run(command) {
				const line = command.join(' ')

				commands.push(line)

				if (line.startsWith('aws route53 list-hosted-zones-by-name')) {
					return answers.zone ?? '/hostedzone/ZCREATED0123\tbookingshop.io.\n'
				}

				if (line.startsWith('aws route53 list-tags-for-resource')) {
					return `${answers.owner ?? 'None'}\n`
				}

				return (
					answers.servers ??
					'NS-1.AWSDNS-01.ORG\tns-2.awsdns-02.co.uk\tns-3.awsdns-03.com\tns-4.awsdns-04.net\n'
				)
			},
		},
	}
}

const failing = (code: string) => async () => {
	throw Object.assign(new Error(code), {
		code,
	})
}

describe('the zone bootstrap creates', () => {
	const declaration = {
		...ACME,
		domain: {
			create: true,
			zone: 'bookingshop.io',
		},
	}

	it('is created when the account has none, and stays the project own on the next run', async () => {
		expect(
			await withExistingZone(
				declaration,
				route53({
					zone: 'None\tNone\n',
				}).shell,
			),
		).toBe(declaration)
		expect(
			await withExistingZone(
				declaration,
				route53({
					owner: ACME.project,
				}).shell,
			),
		).toBe(declaration)
	})

	it('is not doubled when the account already has one the project did not make', async () => {
		const { commands, shell } = route53()

		expect((await withExistingZone(declaration, shell)).domain).toEqual({
			create: false,
			zone: 'bookingshop.io',
		})
		expect(commands[1]).toContain('--resource-id ZCREATED0123 ')
	})

	it('asks nothing of a declaration that only looks the zone up', async () => {
		const { commands, shell } = route53()

		await withExistingZone(ACME, shell)
		expect(commands).toEqual([])
	})
})

describe('the delegation of a domain bought outside AWS', () => {
	it('reads the zone name servers from Route 53, normalised', async () => {
		const { commands, shell } = route53()

		expect(await zoneNameServers(shell, 'bookingshop.io')).toEqual(ZONE_SERVERS)
		expect(commands).toEqual([
			'aws route53 list-hosted-zones-by-name --dns-name bookingshop.io --max-items 1 --query HostedZones[0].[Id,Name] --output text',
			'aws route53 get-hosted-zone --id /hostedzone/ZCREATED0123 --query DelegationSet.NameServers --output text',
		])
		expect(normaliseNameServer('NS-1.AWSDNS-01.ORG.')).toBe(
			'ns-1.awsdns-01.org',
		)
	})

	it('names bootstrap when the account has no zone of that name', async () => {
		for (const zone of [
			'None\tNone\n',
			'/hostedzone/ZOTHER\tanother.io.\n',
		]) {
			await expect(
				zoneNameServers(
					route53({
						zone,
					}).shell,
					'bookingshop.io',
				),
			).rejects.toThrow(
				'bookingshop.io has no Route 53 hosted zone in this account: run turystack-infra bootstrap',
			)
		}
	})

	it('is delegated when every name server the resolvers return is the zone one', async () => {
		expect(
			await delegation({
				expected: ZONE_SERVERS,
				resolve: async () => [
					'NS-3.AWSDNS-03.COM.',
					'ns-1.awsdns-01.org',
				],
				zone: 'bookingshop.io',
			}),
		).toEqual({
			state: 'delegated',
		})
	})

	it('is elsewhere while the registrar own name servers still answer, even mixed with the zone ones', async () => {
		expect(
			await delegation({
				expected: ZONE_SERVERS,
				resolve: async () => [
					'ns1.registrar.example',
					'ns-1.awsdns-01.org',
				],
				zone: 'bookingshop.io',
			}),
		).toEqual({
			found: [
				'ns-1.awsdns-01.org',
				'ns1.registrar.example',
			],
			state: 'elsewhere',
		})
	})

	it('is missing with no NS answer, and unknown when the resolvers cannot be asked', async () => {
		for (const code of [
			'ENOTFOUND',
			'ENODATA',
		]) {
			expect(
				await delegation({
					expected: ZONE_SERVERS,
					resolve: failing(code),
					zone: 'bookingshop.io',
				}),
			).toEqual({
				state: 'missing',
			})
		}

		expect(
			await delegation({
				expected: ZONE_SERVERS,
				resolve: failing('ETIMEOUT'),
				zone: 'bookingshop.io',
			}),
		).toEqual({
			error: 'ETIMEOUT',
			state: 'unknown',
		})
	})

	it('stops up with the name servers to set while the domain is not delegated, and only warns when it cannot tell', async () => {
		const logged: string[] = []
		const check = (resolve: () => Promise<string[]>) =>
			requireDelegation({
				log: (line) => logged.push(line),
				resolve,
				shell: route53().shell,
				zone: 'bookingshop.io',
			})

		await expect(check(failing('ENOTFOUND'))).rejects.toThrow(
			[
				'bookingshop.io is not delegated yet: the public resolvers find no name servers for it.',
				registrarInstructions('bookingshop.io', ZONE_SERVERS),
				'Then run up again.',
			].join('\n'),
		)
		await expect(
			check(async () => [
				'ns1.registrar.example',
			]),
		).rejects.toThrow(
			'bookingshop.io still answers through ns1.registrar.example, not its Route 53 zone.',
		)
		await expect(check(async () => ZONE_SERVERS)).resolves.toBeUndefined()
		await expect(check(failing('ECONNREFUSED'))).resolves.toBeUndefined()
		expect(logged).toEqual([
			"warning: could not check that bookingshop.io is delegated to its Route 53 zone (ECONNREFUSED); if it is not yet, the certificates' DNS validation will wait for it",
		])
	})

	it('is broken on SERVFAIL — a DNSSEC record left at the registrar — and up stops on it', async () => {
		expect(
			await delegation({
				expected: ZONE_SERVERS,
				resolve: failing('ESERVFAIL'),
				zone: 'bookingshop.io',
			}),
		).toEqual({
			state: 'broken',
		})
		await expect(
			requireDelegation({
				log: () => {},
				resolve: failing('ESERVFAIL'),
				shell: route53().shell,
				zone: 'bookingshop.io',
			}),
		).rejects.toThrow('bookingshop.io fails to resolve (SERVFAIL)')
	})
})

describe('what a person reads of a delegation', () => {
	it.each([
		[
			{
				state: 'delegated',
			},
			'bookingshop.io answers through these name servers: up can run.',
		],
		[
			{
				found: [
					'ns1.registrar.example',
					'ns2.registrar.example',
				],
				state: 'elsewhere',
			},
			'bookingshop.io still answers through ns1.registrar.example, ns2.registrar.example.',
		],
		[
			{
				state: 'missing',
			},
			'bookingshop.io has no name servers the public resolvers see yet.',
		],
		[
			{
				state: 'broken',
			},
			'bookingshop.io fails to resolve (SERVFAIL): remove any DNSSEC (DS) record at the registrar.',
		],
		[
			{
				error: 'ETIMEOUT',
				state: 'unknown',
			},
			'Could not ask the public resolvers (ETIMEOUT).',
		],
	] as const)('says $state in one line', (status, line) => {
		expect(
			delegationLine(
				'bookingshop.io',
				status.state === 'elsewhere'
					? {
							...status,
							found: [
								...status.found,
							],
						}
					: status,
			),
		).toBe(line)
	})

	it('is missing on an empty answer, and unknown with the error itself when it has no code', async () => {
		expect(
			await delegation({
				expected: ZONE_SERVERS,
				resolve: async () => [],
				zone: 'bookingshop.io',
			}),
		).toEqual({
			state: 'missing',
		})
		expect(
			await delegation({
				expected: ZONE_SERVERS,
				resolve: async () => {
					throw new Error('no network')
				},
				zone: 'bookingshop.io',
			}),
		).toEqual({
			error: 'Error: no network',
			state: 'unknown',
		})
	})
})

describe('publicNameServers', () => {
	it("asks the public resolvers, never the machine's own", async () => {
		const setServers = vi.spyOn(dns.Resolver.prototype, 'setServers')
		const resolveNs = vi
			.spyOn(dns.Resolver.prototype, 'resolveNs')
			.mockResolvedValue(ZONE_SERVERS)

		expect(await publicNameServers('bookingshop.io')).toEqual(ZONE_SERVERS)
		expect(setServers).toHaveBeenCalledExactlyOnceWith(PUBLIC_RESOLVERS)
		expect(resolveNs).toHaveBeenCalledExactlyOnceWith('bookingshop.io')
	})
})
