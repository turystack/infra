import {
	amplify,
	defineInfra,
	type InfraDeclaration,
	network,
	postgres,
	redis,
	service,
	site,
	workers,
} from '../declaration.js'

/** The declaration `turystack create acme` writes. */
export const ACME: InfraDeclaration = defineInfra({
	api: service({
		app: 'api',
		migrate: 'pnpm database:migrate',
	}),
	blueprint: amplify({
		app: 'blueprint',
	}),
	cache: redis(),
	database: postgres(),
	network: network(),
	project: 'acme',
	region: 'us-east-1',
	secrets: [
		'ACCESS_SECRET',
		'TEST_API_KEY',
		'TEST_EMAIL_DOMAIN',
	],
	sites: {
		auth: site({
			app: 'auth',
			signIn: true,
		}),
		backoffice: site({
			app: 'backoffice',
		}),
		console: site({
			app: 'console',
		}),
		customer: site({
			app: 'customer',
		}),
	},
})

/**
 * ACME on one host in `prd` only: the API and Postgres (behind PgBouncer)
 * on a t4g.medium that is also the NAT.
 */
export const ACME_HOST: InfraDeclaration = {
	...ACME,
	api: service({
		app: 'api',
		migrate: 'pnpm database:migrate',
		runtime: 'host',
	}),
	cache: undefined,
	database: postgres({
		pooler: 'pgbouncer',
		runtime: 'host',
	}),
	network: network({
		host: {
			instanceType: 't4g.medium',
		},
		natGateways: 'host',
	}),
	stages: [
		'prd',
	],
}

/** ACME with the API as functions, one Lambda per audience and domain. */
export const ACME_FUNCTIONS: InfraDeclaration = {
	...ACME,
	api: service({
		app: 'api',
		migrate: 'pnpm database:migrate',
		runtime: 'serverless',
	}),
	workers: workers({
		app: 'workers',
	}),
}
