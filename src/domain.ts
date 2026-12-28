import { promises as dns } from 'node:dns'

import type { Shell } from './commands.js'
import type { InfraDeclaration } from './declaration.js'
import { PROJECT_TAG } from './names.js'

// A domain bought outside AWS (`domain: { zone, create: true }`): `bootstrap`
// creates its Route 53 zone, a person sets the zone's name servers at the
// registrar, and only once the internet answers through them may `up` run —
// ACM's DNS validation and SES's DKIM verification wait for records nobody
// can see before the delegation, and would hold the deploy until they time
// out.

/** The name servers a domain is delegated to, as the internet answers them. */
export type NameServerResolver = (zone: string) => Promise<string[]>

/**
 * Public resolvers (Cloudflare's and Google's), asked for the zone's NS
 * records: what any client sees, cached as it caches it — a registrar's
 * change shows here once it has propagated.
 */
export const PUBLIC_RESOLVERS = [
	'1.1.1.1',
	'8.8.8.8',
]

/** Node's resolver, on {@link PUBLIC_RESOLVERS} rather than the machine's. */
export const publicNameServers: NameServerResolver = async (zone) => {
	const resolver = new dns.Resolver({
		timeout: 5000,
		tries: 2,
	})

	resolver.setServers(PUBLIC_RESOLVERS)

	return resolver.resolveNs(zone)
}

/** `NS-123.AWSDNS-45.COM.` → `ns-123.awsdns-45.com`. */
export function normaliseNameServer(name: string): string {
	return name.trim().toLowerCase().replace(/\.$/, '')
}

/** The answers that say the domain has no NS records the resolver sees. */
const NOT_DELEGATED = [
	'ENODATA',
	'ENOTFOUND',
]

export type Delegation =
	| {
			/** The domain answers through the zone's name servers only. */
			state: 'delegated'
	  }
	| {
			/** It answers through other name servers: the registrar's own, still. */
			found: string[]
			state: 'elsewhere'
	  }
	| {
			/** No NS record at all: nothing set at the registrar yet. */
			state: 'missing'
	  }
	| {
			/**
			 * The resolvers answer SERVFAIL: the delegation is broken — most
			 * often a DNSSEC DS record left at the registrar, which the new
			 * zone does not sign for.
			 */
			state: 'broken'
	  }
	| {
			/** The resolvers did not answer: no network, a timeout. Unknown. */
			error: string
			state: 'unknown'
	  }

/**
 * Whether the domain is delegated to the zone's name servers: every NS the
 * public resolvers return is one of the zone's. A registrar may list fewer
 * than the four; one it adds that is not the zone's is refused.
 */
export async function delegation(options: {
	expected: readonly string[]
	resolve: NameServerResolver
	zone: string
}): Promise<Delegation> {
	const expected = new Set(options.expected.map(normaliseNameServer))
	let found: string[]

	try {
		found = (await options.resolve(options.zone)).map(normaliseNameServer)
	} catch (error) {
		const code =
			(
				error as {
					code?: string
				}
			).code ?? ''

		if (NOT_DELEGATED.includes(code)) {
			return {
				state: 'missing',
			}
		}

		if (code === 'ESERVFAIL') {
			return {
				state: 'broken',
			}
		}

		return {
			error: code || String(error),
			state: 'unknown',
		}
	}

	if (found.length === 0) {
		return {
			state: 'missing',
		}
	}

	return found.every((server) => expected.has(server))
		? {
				state: 'delegated',
			}
		: {
				found: found.sort(),
				state: 'elsewhere',
			}
}

/** The id of the account's hosted zone of that name; undefined without one. */
async function hostedZoneId(
	shell: Shell,
	zone: string,
): Promise<string | undefined> {
	const [id = '', name = ''] = (
		await shell.run(
			[
				'aws',
				'route53',
				'list-hosted-zones-by-name',
				'--dns-name',
				zone,
				'--max-items',
				'1',
				'--query',
				'HostedZones[0].[Id,Name]',
				'--output',
				'text',
			],
			{
				capture: true,
			},
		)
	)
		.trim()
		.split(/\s+/)

	return id === '' || id === 'None' || normaliseNameServer(name) !== zone
		? undefined
		: id
}

/**
 * The declaration `bootstrap` runs: with `domain.create`, a zone the account
 * already has and this project did not make — the domain bought in Route 53,
 * or a zone made by hand — is used as it is, never doubled by a second one
 * nobody delegates to. The project's own keeps being its: the tag tells.
 */
export async function withExistingZone(
	declaration: InfraDeclaration,
	shell: Shell,
): Promise<InfraDeclaration> {
	const domain = declaration.domain
	const id = domain?.create ? await hostedZoneId(shell, domain.zone) : undefined

	if (!domain || !id) {
		return declaration
	}

	const owner = (
		await shell.run(
			[
				'aws',
				'route53',
				'list-tags-for-resource',
				'--resource-type',
				'hostedzone',
				'--resource-id',
				id.replace('/hostedzone/', ''),
				'--query',
				`ResourceTagSet.Tags[?Key=='${PROJECT_TAG}'].Value | [0]`,
				'--output',
				'text',
			],
			{
				capture: true,
			},
		)
	).trim()

	return owner === declaration.project
		? declaration
		: {
				...declaration,
				domain: {
					create: false,
					zone: domain.zone,
				},
			}
}

/**
 * The zone's own name servers, from Route 53: the one public hosted zone of
 * that name in the account. Throws, naming `bootstrap`, when there is none.
 */
export async function zoneNameServers(
	shell: Shell,
	zone: string,
): Promise<string[]> {
	const id = await hostedZoneId(shell, zone)

	if (!id) {
		throw new Error(
			`${zone} has no Route 53 hosted zone in this account: run turystack-infra bootstrap, which creates it (domain.create in infra/infra.ts)`,
		)
	}

	return (
		await shell.run(
			[
				'aws',
				'route53',
				'get-hosted-zone',
				'--id',
				id,
				'--query',
				'DelegationSet.NameServers',
				'--output',
				'text',
			],
			{
				capture: true,
			},
		)
	)
		.trim()
		.split(/\s+/)
		.filter(Boolean)
		.map(normaliseNameServer)
		.sort()
}

/** One line saying where the delegation stands. */
export function delegationLine(zone: string, status: Delegation): string {
	switch (status.state) {
		case 'delegated':
			return `${zone} answers through these name servers: up can run.`
		case 'elsewhere':
			return `${zone} still answers through ${status.found.join(', ')}.`
		case 'missing':
			return `${zone} has no name servers the public resolvers see yet.`
		case 'broken':
			return `${zone} fails to resolve (SERVFAIL): remove any DNSSEC (DS) record at the registrar.`
		case 'unknown':
			return `Could not ask the public resolvers (${status.error}).`
	}
}

/** What a person sets at the registrar, one name server a line. */
export function registrarInstructions(
	zone: string,
	nameServers: readonly string[],
): string {
	return [
		`Set these name servers for ${zone} at the domain's registrar (replacing the registrar's own):`,
		...nameServers.map((server) => `  ${server}`),
		'The change may take from minutes to a couple of days to propagate; `turystack-infra domain` says when it has, and `up` waits for it.',
	].join('\n')
}

/**
 * Stops `up` before Pulumi while the domain is not delegated to the zone
 * `bootstrap` created: with a clear message instead of an ACM validation
 * that hangs. When the resolvers cannot be reached the answer is unknown,
 * and `up` goes on with a warning.
 */
export async function requireDelegation(options: {
	log: (line: string) => void
	resolve: NameServerResolver
	shell: Shell
	zone: string
}): Promise<void> {
	const expected = await zoneNameServers(options.shell, options.zone)
	const status = await delegation({
		expected,
		resolve: options.resolve,
		zone: options.zone,
	})

	switch (status.state) {
		case 'delegated':
			return
		case 'unknown':
			options.log(
				`warning: could not check that ${options.zone} is delegated to its Route 53 zone (${status.error}); if it is not yet, the certificates' DNS validation will wait for it`,
			)

			return
		case 'missing':
			throw new Error(
				`${options.zone} is not delegated yet: the public resolvers find no name servers for it.\n${registrarInstructions(options.zone, expected)}\nThen run up again.`,
			)
		case 'broken':
			throw new Error(
				`${options.zone} fails to resolve (SERVFAIL): the delegation is broken — most often a DNSSEC (DS) record left at the registrar, which the Route 53 zone does not sign for. Remove it at the registrar, check the name servers below, and run up again.\n${registrarInstructions(options.zone, expected)}`,
			)
		case 'elsewhere':
			throw new Error(
				`${options.zone} still answers through ${status.found.join(', ')}, not its Route 53 zone.\n${registrarInstructions(options.zone, expected)}\nThen run up again once it has propagated.`,
			)
	}
}
