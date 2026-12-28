import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
	backupCommand,
	cloudWatchAgentConfig,
	HOST_AMI_PARAMETER,
	hostPostgresDockerfile,
	hostPostgresImageTag,
	hostUserData,
	maintenanceCalendar,
	pgBackRestEnvironment,
	pgBouncerEnvironment,
	postgresCommand,
	postgresLayout,
	postgresSharedMemory,
} from './host-config.js'

const USER_DATA = {
	cluster: 'prd-acme-cluster',
	maintenanceWindow: 'sun:06:00-sun:07:00',
	nat: true,
	project: 'acme',
	region: 'us-east-1',
	stage: 'prd',
	volumeId: 'vol-0123456789abcdef0',
	vpcCidr: '10.0.0.0/16',
}

describe('the host Postgres', () => {
	it('mounts the volume where the official image wants it: data up to 17, the parent from 18', () => {
		expect(postgresLayout('16')).toMatchObject({
			data: '/var/lib/postgresql/data/pgdata',
			marker: '/var/lib/postgresql/data/.turystack-data-volume',
			mount: '/var/lib/postgresql/data',
		})
		expect(postgresLayout('17.2').mount).toBe('/var/lib/postgresql/data')
		expect(postgresLayout('18')).toMatchObject({
			data: '/var/lib/postgresql/18/docker',
			mount: '/var/lib/postgresql',
		})
	})

	it('derives the image from the official one of the same major, with pgBackRest', () => {
		expect(hostPostgresDockerfile('16.4')).toBe(
			[
				'FROM postgres:16-trixie',
				'RUN apt-get update \\',
				'\t&& apt-get install --yes --no-install-recommends awscli ca-certificates pgbackrest \\',
				'\t&& rm -rf /var/lib/apt/lists/*',
				'',
			].join('\n'),
		)
		expect(hostPostgresImageTag('16')).toMatch(/^postgres-16-[0-9a-f]{12}$/)
		expect(hostPostgresImageTag('16.4')).toBe(hostPostgresImageTag('16'))
		expect(hostPostgresImageTag('17')).not.toBe(hostPostgresImageTag('16'))
	})

	it('refuses to start before the volume is mounted, then archives every WAL with pgBackRest', () => {
		const [shell, flag, script] = postgresCommand({
			engineVersion: '16',
			memory: 768,
		})

		expect([
			shell,
			flag,
		]).toEqual([
			'bash',
			'-c',
		])
		expect(script).toContain(
			'if [ ! -f /var/lib/postgresql/data/.turystack-data-volume ]; then',
		)
		expect(script).toContain('-c shared_buffers=192MB')
		expect(script).toContain('-c archive_mode=on')
		expect(script).toContain('-c jit=off')
		expect(script).toContain('-c archive_timeout=60')
		expect(script).toContain(
			'-c "archive_command=pgbackrest --stanza=main archive-push %p"',
		)
		expect(script?.split('\n').at(-1)).toMatch(
			/^exec docker-entrypoint\.sh postgres /,
		)
	})

	it('keeps pgBackRest in the stage bucket, encrypted, with the instance credentials, for the declared days', () => {
		expect(
			pgBackRestEnvironment({
				bucket: 'prd-acme-database-backup-1a2b3c',
				engineVersion: '16',
				region: 'us-east-1',
				retentionDays: 14,
			}),
		).toMatchObject({
			PGBACKREST_ARCHIVE_ASYNC: 'y',
			PGBACKREST_PG1_PATH: '/var/lib/postgresql/data/pgdata',
			PGBACKREST_REPO1_CIPHER_TYPE: 'aes-256-cbc',
			PGBACKREST_REPO1_RETENTION_FULL: '14',
			PGBACKREST_REPO1_RETENTION_FULL_TYPE: 'time',
			PGBACKREST_REPO1_S3_BUCKET: 'prd-acme-database-backup-1a2b3c',
			PGBACKREST_REPO1_S3_KEY_TYPE: 'auto',
			PGBACKREST_REPO1_TYPE: 's3',
			PGBACKREST_STANZA: 'main',
		})
	})

	it('backs up daily, dumps and tests a restore weekly, and publishes each outcome', () => {
		const script =
			backupCommand({
				bucket: 'prd-acme-database-backup-1a2b3c',
				engineVersion: '16',
				project: 'acme',
				region: 'us-east-1',
				stage: 'prd',
			})[2] ?? ''

		expect(script).toContain('pgbackrest stanza-create')
		expect(script).toContain('record backup 1 BackupSucceeded')
		expect(script).toContain('s3://prd-acme-database-backup-1a2b3c/dumps/')
		expect(script).toContain('--target-action=promote')
		expect(script).toContain(
			'fresh restore $(( 8 * 86400 )) RestoreTestSucceeded',
		)
		expect(script).toContain('fresh backup $(( 30 * 3600 )) BackupSucceeded')
		expect(script).toContain('metric ArchiveFailing')
		expect(script).toContain('--namespace Turystack/Database')
		expect(script).toContain('--dimensions Stage=prd,Project=acme')
	})

	it('pools in transaction mode, on 6432, with prepared statements and SCRAM', () => {
		expect(pgBouncerEnvironment('acme')).toEqual({
			AUTH_TYPE: 'scram-sha-256',
			DB_HOST: '127.0.0.1',
			DB_NAME: 'acme',
			DB_PORT: '5432',
			DB_USER: 'turystack',
			DEFAULT_POOL_SIZE: '20',
			LISTEN_PORT: '6432',
			MAX_CLIENT_CONN: '1000',
			MAX_PREPARED_STATEMENTS: '200',
			POOL_MODE: 'transaction',
		})
	})
})

describe('the host instance', () => {
	it('reads the AMI from the ECS-optimized AL2023 arm64 public parameter', () => {
		expect(HOST_AMI_PARAMETER).toBe(
			'/aws/service/ecs/optimized-ami/amazon-linux-2023/arm64/recommended/image_id',
		)
	})

	it('joins the cluster, task roles on, memory kept for the system', () => {
		const script = hostUserData(USER_DATA)

		expect(script).toContain('ECS_CLUSTER=prd-acme-cluster')
		expect(script).toContain('ECS_ENABLE_TASK_IAM_ROLE=true')
		expect(script).toContain('ECS_RESERVED_MEMORY=512')
		// The agent waits for cloud-init: the user data never starts it.
		expect(script).not.toMatch(/systemctl (re)?start ecs/)
	})

	it('is the NAT only when asked: forwarding and masquerading for the VPC', () => {
		const nat = hostUserData(USER_DATA)
		const plain = hostUserData({
			...USER_DATA,
			nat: false,
		})

		expect(nat).toContain('net.ipv4.ip_forward = 1')
		expect(nat).toContain('--source 10.0.0.0/16 --jump MASQUERADE')
		expect(plain).not.toContain('ip_forward')
		expect(plain).not.toContain('MASQUERADE')
	})

	it('keeps bridge-mode containers off the instance metadata', () => {
		expect(hostUserData(USER_DATA)).toContain(
			'rule --in-interface docker+ --destination 169.254.169.254/32 --jump DROP',
		)
	})

	it('mounts the data volume by its id, formatting it only when empty, and writes the marker', () => {
		const script = hostUserData(USER_DATA)

		expect(script).toContain(
			'DEVICE=/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_vol0123456789abcdef0',
		)
		expect(script).toContain('blkid "$DEVICE" || mkfs.xfs "$DEVICE"')
		expect(script).toContain('touch /data/postgres/.turystack-data-volume')
	})

	it('applies security updates in the maintenance window, never rebooting', () => {
		const script = hostUserData(USER_DATA)

		expect(script).toContain('--releasever=latest --security')
		expect(script).toContain('OnCalendar=Sun *-*-* 06:00:00 UTC')
		expect(script).not.toMatch(/^\s*(reboot|shutdown -r|systemctl reboot)\b/m)
		expect(maintenanceCalendar('wed:03:30-wed:04:30')).toBe(
			'Wed *-*-* 03:30:00 UTC',
		)
	})

	it('collects memory and both disks with the CloudWatch agent', () => {
		const config = JSON.parse(cloudWatchAgentConfig())

		expect(config.metrics.metrics_collected).toEqual({
			disk: {
				drop_device: true,
				measurement: [
					'used_percent',
				],
				resources: [
					'/',
					'/data',
				],
			},
			mem: {
				measurement: [
					'used_percent',
				],
			},
		})
		expect(config.metrics.append_dimensions).toEqual({
			// biome-ignore lint/suspicious/noTemplateCurlyInString: the CloudWatch agent's placeholder
			InstanceId: '${aws:InstanceId}',
		})
	})
})

/** Whether bash parses a script: the commands are generated text. */
function parses(script: string): string {
	const result = spawnSync('bash', [
		'-n',
		'-c',
		script,
	])

	return result.status === 0 ? 'ok' : String(result.stderr)
}

const BACKUP = {
	bucket: 'prd-acme-database-backup-1a2b3c',
	engineVersion: '16',
	project: 'acme',
	region: 'us-east-1',
	stage: 'prd',
}

describe('the review of the host', () => {
	it('generates scripts bash parses: Postgres, the backups, the user data', () => {
		expect(
			parses(
				postgresCommand({
					engineVersion: '16',
					memory: 768,
				})[2] ?? '',
			),
		).toBe('ok')
		expect(parses(backupCommand(BACKUP)[2] ?? '')).toBe('ok')
		expect(parses(hostUserData(USER_DATA))).toBe('ok')
	})

	it('puts a socket on the shared volume and points pgBackRest at it', () => {
		const layout = postgresLayout('16')
		const script =
			postgresCommand({
				engineVersion: '16',
				memory: 768,
			})[2] ?? ''

		expect(layout.socket).toBe('/var/lib/postgresql/data/run')
		expect(script).toContain(
			'-c unix_socket_directories=/var/run/postgresql,/var/lib/postgresql/data/run',
		)
		expect(
			pgBackRestEnvironment({
				bucket: 'b',
				engineVersion: '16',
				region: 'us-east-1',
				retentionDays: 1,
			}).PGBACKREST_PG1_SOCKET_PATH,
		).toBe(layout.socket)
		expect(postgresLayout('18').socket).toBe('/var/lib/postgresql/run')
	})

	it('keeps trying the stanza, loudly, and never swallows its failure', () => {
		const script = backupCommand(BACKUP)[2] ?? ''

		expect(script).toContain(
			'until pgbackrest stanza-create; do metric StanzaReady 0; pause 300; done',
		)
		expect(script).not.toMatch(/stanza-create \|\|/)
	})

	it('restores to a named restore point, archived first, with the primary connection settings', () => {
		const script = backupCommand(BACKUP)[2] ?? ''

		expect(script).toContain("pg_create_restore_point('$point')")
		expect(script).toContain('pg_switch_wal()')
		expect(script).toContain('last_archived_wal')
		expect(script).toContain('--type=name --target="$point"')
		expect(script).not.toContain('--type=time')
		// A server in recovery may not lower what hot standby needs.
		for (const setting of [
			'max_connections',
			'max_prepared_transactions',
			'max_locks_per_transaction',
			'max_wal_senders',
			'max_worker_processes',
		]) {
			expect(script).not.toContain(setting)
		}
	})

	it('tries the restore test once a week and a failed backup at most three times a day, an hour apart', () => {
		const script = backupCommand(BACKUP)[2] ?? ''

		expect(script).toContain('attempt restore "$week" 1 restore_test')
		expect(script).toContain('attempt backup "$day" 3 backup')
		expect(script).toContain('attempt dump "$week" 1 dump')
		expect(script).toContain('-lt 3600 ] && return 0')
		// Every try is recorded, failed or not.
		expect(script).toContain(
			'echo "$period $tries $done $(date +%s)" > "$STATE/$job"',
		)
	})

	it('pins the Debian release of the derived image and sizes /dev/shm', () => {
		expect(hostPostgresDockerfile('17')).toMatch(/^FROM postgres:17-trixie\n/)
		expect(postgresSharedMemory(768)).toBe(192)
		expect(postgresSharedMemory(128)).toBe(64)
	})

	it('runs the heartbeat in the background, apart from the jobs, and before the stanza', () => {
		const lines = (backupCommand(BACKUP)[2] ?? '').split('\n')
		const loop = lines.indexOf('while true; do')

		expect(lines.indexOf('heartbeat &')).toBeGreaterThan(-1)
		expect(lines.indexOf('heartbeat &')).toBeLessThan(
			lines.findIndex((line) => line.startsWith('until pgbackrest')),
		)
		// The main loop runs the jobs only.
		expect(lines.slice(loop).join('\n')).not.toContain('archiving')
	})

	it('reads a stale or missing outcome as a failure, a fresh pass as 1, and nothing before the first delay', () => {
		const script = backupCommand(BACKUP)[2] ?? ''
		const definitions = script
			.split('\n')
			.filter((line) => line.startsWith('outcome()'))
			.join('\n')
		const fresh = script.slice(
			script.indexOf('fresh() {'),
			script.indexOf('\n}', script.indexOf('fresh() {')) + 2,
		)
		const run = (setup: string) =>
			String(
				spawnSync('bash', [
					'-c',
					[
						'set -u',
						'STATE=$(mktemp -d)',
						'metric() { echo "$1=$2"; }',
						definitions,
						fresh,
						setup,
						'fresh backup 3600 BackupSucceeded',
					].join('\n'),
				]).stdout,
			).trim()

		expect(
			run(
				'started=$(date -u +%s); echo "1 $(date -u +%s)" > "$STATE/backup-result"',
			),
		).toBe('BackupSucceeded=1')
		expect(
			run(
				'started=$(date -u +%s); echo "1 $(( $(date -u +%s) - 7200 ))" > "$STATE/backup-result"',
			),
		).toBe('BackupSucceeded=0')
		expect(
			run(
				'started=$(date -u +%s); echo "0 $(date -u +%s)" > "$STATE/backup-result"',
			),
		).toBe('BackupSucceeded=0')
		// No result: nothing while the container is young, 0 once it is not.
		expect(run('started=$(date -u +%s)')).toBe('')
		expect(run('started=$(( $(date -u +%s) - 7200 ))')).toBe(
			'BackupSucceeded=0',
		)
	})

	it('gives up the restore, as a failure, when the restore point is not archived in ten minutes, comparing WAL names by 24 characters', () => {
		const script = backupCommand(BACKUP)[2] ?? ''

		expect(script).toContain('archived=${archived:0:24}')
		expect(script).toContain(
			'if [ -z "$archived" ] || [ "$archived" \\< "${segment:0:24}" ]; then record restore 0 RestoreTestSucceeded; return 1; fi',
		)
	})

	it('reads its state files without a noisy redirect when they do not exist yet', () => {
		const script = backupCommand(BACKUP)[2] ?? ''

		expect(script).not.toMatch(/read -r [^<]*< "[^"]*" 2>\/dev\/null/)
		expect(script).toContain(
			'if [ -f "$STATE/$job" ]; then read -r last tries done at < "$STATE/$job"; fi',
		)
	})

	it('runs one requested restore test a day, and logs a request it ignores', () => {
		const script = backupCommand(BACKUP)[2] ?? ''

		expect(script).toContain(
			'restore-now ignored: one requested restore test a day',
		)
		expect(script).toContain('echo "$day" > "$STATE/restore-now-day"')
		expect(script).toContain('restore_test & wait $!')
	})

	it('stops within seconds on SIGTERM, a long job and the heartbeat included', async () => {
		const stubs = mkdtempSync(join(tmpdir(), 'turystack-backup-stubs-'))
		const state = mkdtempSync(join(tmpdir(), 'turystack-backup-state-'))

		// Every tool the script calls, answering at once — but a backup, which
		// hangs as a long one would.
		for (const [tool, body] of [
			[
				'pg_isready',
				'exit 0',
			],
			[
				'psql',
				'echo 0',
			],
			[
				'aws',
				'exit 0',
			],
			[
				'pgbackrest',
				'[ "$1" = backup ] && exec sleep 1000; exit 0',
			],
		] as const) {
			writeFileSync(join(stubs, tool), `#!/bin/bash\n${body}\n`)
			chmodSync(join(stubs, tool), 0o755)
		}

		const script = (backupCommand(BACKUP)[2] ?? '')
			.replace('STATE=/var/lib/postgresql/data/backup-state', `STATE=${state}`)
			// Whatever the hour, the backup is due now.
			.replace('[ "$hour" -ge 3 ] && ', '')
		// Its own process group: the script's `kill 0` must not reach the test.
		const child = spawn(
			'bash',
			[
				'-c',
				script,
			],
			{
				detached: true,
				env: {
					...process.env,
					PATH: `${stubs}:${process.env.PATH}`,
					POSTGRES_DB: 'acme',
					POSTGRES_PASSWORD: 'secret',
				},
				stdio: 'ignore',
			},
		)
		const exited = new Promise<number | null>((resolve) =>
			child.on('exit', (code) => resolve(code)),
		)

		await new Promise((resolve) => setTimeout(resolve, 1500))

		const sent = Date.now()

		child.kill('SIGTERM')

		const code = await Promise.race([
			exited,
			new Promise<'still running'>((resolve) =>
				setTimeout(() => resolve('still running'), 5000),
			),
		])

		if (code === 'still running' && child.pid) {
			process.kill(-child.pid, 'SIGKILL')
		}

		expect(code).toBe(0)
		expect(Date.now() - sent).toBeLessThan(5000)
		// Nothing of its group is left behind: the hung backup is gone too.
		expect(
			spawnSync('pgrep', [
				'-f',
				`${stubs}/pgbackrest`,
			]).status,
		).toBe(1)
	})

	it('publishes a backup failure only on the last try of the day, never when a retry passes', () => {
		const script = backupCommand(BACKUP)[2] ?? ''
		const block = (name: string) =>
			script.slice(
				script.indexOf(`${name}() {`),
				script.indexOf('\n}', script.indexOf(`${name}() {`)) + 2,
			)
		const line = (name: string) =>
			script.split('\n').find((entry) => entry.startsWith(`${name}() {`)) ?? ''
		const run = (outcomes: string[]) =>
			String(
				spawnSync('bash', [
					'-c',
					[
						'set -u',
						'STATE=$(mktemp -d)',
						'metric() { echo "metric $1=$2"; }',
						`OUTCOMES="${outcomes.join(' ')}"`,
						// Each try takes the next outcome; the hour between tries is
						// skipped by moving the last try back in the state file.
						'pgbackrest() { set -- $OUTCOMES; next=$1; shift; OUTCOMES="$*"; echo "$*" > "$STATE/outcomes"; [ "$next" = ok ]; }',
						block('attempt'),
						line('record'),
						line('backup'),
						'for try in 1 2 3; do',
						'  [ -f "$STATE/outcomes" ] && OUTCOMES=$(cat "$STATE/outcomes")',
						'  attempt backup day 3 backup 2>/dev/null',
						'  [ -f "$STATE/backup" ] && read -r p t d a < "$STATE/backup" && echo "$p $t $d 0" > "$STATE/backup"',
						'done',
					].join('\n'),
				]).stdout,
			).trim()

		expect(
			run([
				'fail',
				'ok',
				'ok',
			]),
		).toBe('metric BackupSucceeded=1')
		expect(
			run([
				'fail',
				'fail',
				'ok',
			]),
		).toBe('metric BackupSucceeded=1')
		expect(
			run([
				'fail',
				'fail',
				'fail',
			]),
		).toBe('metric BackupSucceeded=0')
		expect(
			run([
				'ok',
				'ok',
				'ok',
			]),
		).toBe('metric BackupSucceeded=1')
	})
})
