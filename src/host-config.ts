import { createHash } from 'node:crypto'

import {
	HOST_SYSTEM_RESERVED_MEMORY_MIB,
	PGBOUNCER_PORT,
	POSTGRES_PORT,
	postgresMajor,
} from './declaration.js'

// What the stage's host runs, as text: the derived Postgres image, the
// containers' commands, the instance's user data and the CloudWatch agent's
// configuration. Plain functions, no Pulumi: the stage program fills them
// in, the tests read them.

/**
 * The public SSM parameter that names the newest ECS-optimized Amazon Linux
 * 2023 AMI for Graviton (ECS developer guide, "Retrieving Amazon ECS-optimized
 * Linux AMI metadata").
 */
export const HOST_AMI_PARAMETER =
	'/aws/service/ecs/optimized-ami/amazon-linux-2023/arm64/recommended/image_id'

/** Where the data volume is mounted on the host. */
export const HOST_DATA_MOUNT = '/data'

/** The host folder that holds Postgres's data, on the data volume. */
export const HOST_POSTGRES_FOLDER = `${HOST_DATA_MOUNT}/postgres`

/**
 * The file the user data writes on the data volume once it is mounted. The
 * Postgres container refuses to start without it, so an instance that has
 * not mounted the volume yet never initialises an empty cluster on its root
 * disk.
 */
export const HOST_VOLUME_MARKER = '.turystack-data-volume'

/** The pgBackRest stanza of the host's cluster. */
export const PGBACKREST_STANZA = 'main'

/** The Postgres role every client of the host connects as. */
export const HOST_POSTGRES_USER = 'turystack'

/** The CloudWatch namespace of the host's Postgres metrics. */
export const HOST_DATABASE_NAMESPACE = 'Turystack/Database'

/** The CloudWatch namespace of the host's own metrics, beside `CWAgent`. */
export const HOST_NAMESPACE = 'Turystack/Host'

/** The CloudWatch agent's namespace (its default). */
export const CLOUDWATCH_AGENT_NAMESPACE = 'CWAgent'

/**
 * `archive_timeout`: a WAL segment is closed and archived at least every
 * minute while anything is written — "settings of a minute or so are usually
 * reasonable" (PostgreSQL docs, "Continuous Archiving and Point-in-Time
 * Recovery").
 */
export const ARCHIVE_TIMEOUT_SECONDS = 60

/**
 * The Postgres container's stop timeout. The image stops on SIGINT, a fast
 * shutdown, and the agent waits this long before SIGKILL; to confirm on a
 * real host that it is enough (README, "To validate in the POC").
 */
export const POSTGRES_STOP_TIMEOUT_SECONDS = 120

/**
 * Where the official image wants its volume: `/var/lib/postgresql/data` up
 * to 17; from 18 the volume is `/var/lib/postgresql` and PGDATA a
 * versioned folder under it (https://hub.docker.com/_/postgres, "PGDATA").
 */
export function postgresLayout(engineVersion: string): {
	/** The container path the host's data folder is mounted at. */
	mount: string
	/** PGDATA. */
	data: string
	/** The marker the user data writes, as the container sees it. */
	marker: string
	/** pgBackRest's spool and lock folders, on the volume. */
	spool: string
	lock: string
	/** Where the backup container keeps what it last did. */
	state: string
	/** Where the weekly restore test restores to, on the volume. */
	restore: string
	/**
	 * A socket folder on the volume, so the backup container — another
	 * container, the same volume — reaches Postgres: pgBackRest talks to the
	 * local cluster through its unix socket only (`pg-socket-path`).
	 */
	socket: string
} {
	const major = Number(postgresMajor(engineVersion))

	if (major >= 18) {
		const mount = '/var/lib/postgresql'

		return {
			data: `${mount}/${major}/docker`,
			lock: `${mount}/pgbackrest/lock`,
			marker: `${mount}/${HOST_VOLUME_MARKER}`,
			mount,
			restore: `${mount}/restore-test`,
			socket: `${mount}/run`,
			spool: `${mount}/pgbackrest/spool`,
			state: `${mount}/backup-state`,
		}
	}

	const mount = '/var/lib/postgresql/data'

	// PGDATA one folder down: the mount point is the volume's root (with its
	// lost+found), and pgBackRest and the restore test live beside it.
	return {
		data: `${mount}/pgdata`,
		lock: `${mount}/pgbackrest/lock`,
		marker: `${mount}/${HOST_VOLUME_MARKER}`,
		mount,
		restore: `${mount}/restore-test`,
		socket: `${mount}/run`,
		spool: `${mount}/pgbackrest/spool`,
		state: `${mount}/backup-state`,
	}
}

/**
 * The Debian release the derived image is built on, pinned: the official
 * image's plain `<major>` tag moves to a new Debian release with it, and a
 * new glibc may change the collation order an index was built with — moving
 * this is a decision (README, "The host"), with a `REINDEX` after it.
 */
export const HOST_POSTGRES_DEBIAN = 'trixie'

/**
 * The derived Postgres image: the official image of the major on the pinned
 * Debian release, plus pgBackRest from the PostgreSQL apt repository the
 * image already configures and the AWS CLI from Debian's own.
 * `archive_command` runs inside the server's container, so pgBackRest must
 * be installed there: a sidecar cannot archive.
 */
export function hostPostgresDockerfile(engineVersion: string): string {
	const major = postgresMajor(engineVersion)

	return [
		`FROM postgres:${major}-${HOST_POSTGRES_DEBIAN}`,
		'RUN apt-get update \\',
		'\t&& apt-get install --yes --no-install-recommends awscli ca-certificates pgbackrest \\',
		'\t&& rm -rf /var/lib/apt/lists/*',
		'',
	].join('\n')
}

/**
 * The derived image's tag: the major and a hash of its Dockerfile, so the
 * same image is built once and a new one only when the Dockerfile changes.
 * The repository's tags are immutable.
 */
export function hostPostgresImageTag(engineVersion: string): string {
	const hash = createHash('sha256')
		.update(hostPostgresDockerfile(engineVersion))
		.digest('hex')
		.slice(0, 12)

	return `postgres-${postgresMajor(engineVersion)}-${hash}`
}

/**
 * The environment pgBackRest reads its options from — `PGBACKREST_<OPTION>`
 * (pgBackRest configuration reference). The repository is the stage's
 * bucket, written with the instance profile's credentials (`auto`),
 * encrypted by pgBackRest too; full backups are kept for the declared days.
 */
export function pgBackRestEnvironment(options: {
	bucket: string
	engineVersion: string
	region: string
	retentionDays: number
}): Record<string, string> {
	const layout = postgresLayout(options.engineVersion)

	return {
		PGBACKREST_ARCHIVE_ASYNC: 'y',
		PGBACKREST_COMPRESS_TYPE: 'zst',
		PGBACKREST_LOCK_PATH: layout.lock,
		PGBACKREST_LOG_LEVEL_CONSOLE: 'info',
		PGBACKREST_LOG_LEVEL_FILE: 'off',
		PGBACKREST_PG1_PATH: layout.data,
		PGBACKREST_PG1_PORT: String(POSTGRES_PORT),
		PGBACKREST_PG1_SOCKET_PATH: layout.socket,
		PGBACKREST_PG1_USER: HOST_POSTGRES_USER,
		PGBACKREST_PROCESS_MAX: '2',
		PGBACKREST_REPO1_CIPHER_TYPE: 'aes-256-cbc',
		PGBACKREST_REPO1_PATH: '/pgbackrest',
		PGBACKREST_REPO1_RETENTION_FULL: String(options.retentionDays),
		PGBACKREST_REPO1_RETENTION_FULL_TYPE: 'time',
		PGBACKREST_REPO1_S3_BUCKET: options.bucket,
		PGBACKREST_REPO1_S3_ENDPOINT: `s3.${options.region}.amazonaws.com`,
		PGBACKREST_REPO1_S3_KEY_TYPE: 'auto',
		PGBACKREST_REPO1_S3_REGION: options.region,
		PGBACKREST_REPO1_TYPE: 's3',
		PGBACKREST_SPOOL_PATH: layout.spool,
		PGBACKREST_STANZA: PGBACKREST_STANZA,
	}
}

/**
 * The Postgres container's command: refuse to start until the data volume is
 * mounted, prepare pgBackRest's folders on it, then the image's own entry
 * point with continuous archiving on. `shared_buffers` takes a quarter of
 * the container's memory.
 */
export function postgresCommand(options: {
	engineVersion: string
	memory: number
}): string[] {
	const layout = postgresLayout(options.engineVersion)
	const sharedBuffers = Math.max(32, Math.floor(options.memory / 4))
	const script = [
		'set -eu',
		`if [ ! -f ${layout.marker} ]; then echo "the host's data volume is not mounted: refusing to start Postgres on the root disk" >&2; exit 1; fi`,
		`mkdir -p ${layout.spool} ${layout.lock} ${layout.state} ${layout.socket}`,
		`chown -R postgres:postgres ${layout.spool} ${layout.lock} ${layout.state} ${layout.socket}`,
		[
			'exec docker-entrypoint.sh postgres',
			"-c listen_addresses='*'",
			`-c port=${POSTGRES_PORT}`,
			`-c unix_socket_directories=/var/run/postgresql,${layout.socket}`,
			`-c shared_buffers=${sharedBuffers}MB`,
			// Compiling a query costs more than an API's short queries take to run.
			'-c jit=off',
			'-c wal_level=replica',
			'-c archive_mode=on',
			`-c archive_timeout=${ARCHIVE_TIMEOUT_SECONDS}`,
			`-c "archive_command=pgbackrest --stanza=${PGBACKREST_STANZA} archive-push %p"`,
		].join(' '),
	].join('\n')

	return [
		'bash',
		'-c',
		script,
	]
}

/**
 * The Postgres container's `/dev/shm`, in MiB: a quarter of its memory, at
 * least Docker's 64 — parallel queries exchange data through it.
 */
export function postgresSharedMemory(memory: number): number {
	return Math.max(64, Math.floor(memory / 4))
}

/** When the backup container runs each job, in UTC, and how often it may try. */
export const HOST_BACKUP_SCHEDULE = {
	/** A failed backup is tried again an hour later, at most this often a day. */
	backupAttempts: 3,
	/** pgBackRest: a full backup on Sundays, a differential the other days. */
	backupHour: 3,
	/**
	 * A backup counts as fresh this many hours: a day, plus the two retries
	 * an hour apart, plus a margin. Older, `BackupSucceeded` is published as 0.
	 */
	backupValidHours: 30,
	/** The weekly `pg_dump`, Sundays. */
	dumpHour: 4,
	/** The weekly restore test, Sundays: one attempt, whatever its outcome. */
	restoreTestHour: 5,
	/** The restore test counts as passed for this many days. */
	restoreTestValidDays: 8,
	/** Seconds between two attempts of the same job. */
	retrySeconds: 3600,
} as const

/**
 * The file, in the backup container's state folder, that asks for a restore
 * test now: the loop runs one within five minutes and removes it.
 */
export const HOST_RESTORE_REQUEST = 'restore-now'

/** The CloudWatch metrics the backup container publishes, each 1 or 0. */
export const HOST_DATABASE_METRICS = [
	'ArchiveFailing',
	'BackupSucceeded',
	'RestoreTestSucceeded',
	'StanzaReady',
] as const

/**
 * The backup container's command, a loop that wakes every five minutes:
 *
 * - creates pgBackRest's stanza (through the shared socket) until it
 *   succeeds, publishing `StanzaReady` 0 on every failure and 1 once done —
 *   no archive can be pushed before it, so it never fails quietly;
 * - in the background, apart from the jobs — a long backup, dump or
 *   restore never silences it — publishes whether archiving fails
 *   (`pg_stat_archiver`) every five minutes: the heartbeat whose silence
 *   reads as an alarm; and every hour each outcome's freshness — 1 only for
 *   a backup that passed within
 *   {@link HOST_BACKUP_SCHEDULE}`.backupValidHours` and a restore test within
 *   `.restoreTestValidDays`, 0 for a failure, a stale pass, or no result once
 *   the container has run that long — so a job that stops running, even with
 *   the loop alive, reads as a failure. Before a first result and that
 *   delay, nothing is published and no alarm fires;
 * - runs pgBackRest's daily backup (full on Sundays) and publishes
 *   `BackupSucceeded`; a failure is tried again an hour later, at most
 *   {@link HOST_BACKUP_SCHEDULE}`.backupAttempts` times a day;
 * - on Sundays, `pg_dump` to `dumps/` of the bucket, then the restore test,
 *   **once a week whatever its outcome**: a named restore point is created
 *   on the live cluster and its WAL switched and archived — ten minutes
 *   without that is a failure, with no restore — pgBackRest restores to it
 *   (`--type=name`) on the data volume, a throwaway Postgres recovers it —
 *   with the primary's own connection and lock settings, which a server in
 *   recovery may not lower — and the restored cluster must hold as many
 *   tables as the live one.
 */
export function backupCommand(options: {
	bucket: string
	engineVersion: string
	project: string
	region: string
	stage: string
}): string[] {
	const layout = postgresLayout(options.engineVersion)
	const schedule = HOST_BACKUP_SCHEDULE
	const live = `psql -h 127.0.0.1 -p ${POSTGRES_PORT} -U ${HOST_POSTGRES_USER} -d "$POSTGRES_DB" -Atc`
	const restored = `psql -h /tmp -p 5433 -U ${HOST_POSTGRES_USER} -d "$POSTGRES_DB" -Atc`
	const tables =
		"\"select count(*) from information_schema.tables where table_schema not in ('pg_catalog', 'information_schema')\""
	const script = [
		'set -u',
		`STATE=${layout.state}`,
		// Stopped by ECS (SIGTERM, forwarded by the container's init): stop
		// every job and the heartbeat at once — the waits below are
		// interruptible — rather than hold the task's stop for the agent's
		// timeout. An interrupted pgBackRest backup is not counted, and the
		// next one resumes it (README, "The host").
		// It ignores the signal it sends its own group, then exits cleanly.
		`trap 'trap "" TERM INT; kill 0 2>/dev/null; exit 0' TERM INT`,
		'pause() { sleep "$1" & wait $!; }',
		'export PGPASSWORD="$POSTGRES_PASSWORD"',
		`metric() { aws cloudwatch put-metric-data --region ${options.region} --namespace ${HOST_DATABASE_NAMESPACE} --dimensions Stage=${options.stage},Project=${options.project} --metric-name "$1" --value "$2" --unit "\${3:-None}" || echo "could not publish $1" >&2; }`,
		// attempt <job> <period> <most tries> <command…>: runs the command at
		// most that many times in the period, an hour apart, and never again
		// once it succeeded; every try is recorded, failed or not.
		[
			'attempt() {',
			'  job=$1; period=$2; most=$3; shift 3',
			'  last=; tries=0; done=0; at=0',
			'  if [ -f "$STATE/$job" ]; then read -r last tries done at < "$STATE/$job"; fi',
			'  if [ "$last" != "$period" ]; then tries=0; done=0; at=0; fi',
			'  [ "$done" = 1 ] && return 0',
			'  [ "$tries" -ge "$most" ] && return 0',
			`  [ $(( $(date +%s) - at )) -lt ${schedule.retrySeconds} ] && return 0`,
			'  tries=$((tries + 1)); done=0',
			// The job in the background, waited for: a stop interrupts it.
			'  "$@" &',
			'  if wait $!; then done=1; fi',
			'  echo "$period $tries $done $(date +%s)" > "$STATE/$job"',
			'}',
		].join('\n'),
		'outcome() { [ -f "$STATE/$1-result" ] && read -r value at < "$STATE/$1-result" && echo "$value $at"; }',
		'record() { echo "$2 $(date -u +%s)" > "$STATE/$1-result"; metric "$3" "$2"; }',
		// A failure that a later try of the day may still cure publishes
		// nothing: only the last try's failure is recorded as 0 — so a passing
		// retry never leaves the daily alarm on a 0 for the rest of the day.
		`backup() { type=diff; [ "$(date -u +%u)" = 7 ] && type=full; if pgbackrest backup --type=$type; then record backup 1 BackupSucceeded; elif [ "$tries" -ge "$most" ]; then record backup 0 BackupSucceeded; return 1; else echo "backup failed, try $tries of $most: tried again in an hour, no failure published yet" >&2; return 1; fi; }`,
		`dump() { set -o pipefail; pg_dump -h 127.0.0.1 -p ${POSTGRES_PORT} -U ${HOST_POSTGRES_USER} -Fc "$POSTGRES_DB" | aws s3 cp - "s3://${options.bucket}/dumps/$(date -u +%Y-%m-%dT%H%MZ).dump" --region ${options.region}; }`,
		[
			'restore_test() {',
			'  started=$(date +%s); ok=0; point="restore-test-$(date -u +%Y%m%dT%H%M%SZ)"',
			// The target: a named restore point, its segment switched and
			// archived — a time target fails on an idle database whose last
			// commit is older, or whose last segment is not archived yet.
			`  lsn=$(${live} "select pg_create_restore_point('$point')") && ${live} 'select pg_switch_wal()' >/dev/null || { record restore 0 RestoreTestSucceeded; return 1; }`,
			`  segment=$(${live} "select pg_walfile_name('$lsn')")`,
			// WAL names compare by their first 24 characters (timeline, log,
			// segment): a `.backup` or `.history` file archived last would read
			// as past the segment otherwise.
			`  for attempt in $(seq 1 120); do archived=$(${live} "select coalesce(last_archived_wal, '') from pg_stat_archiver"); archived=\${archived:0:24}; [ -n "$archived" ] && [ ! "$archived" \\< "\${segment:0:24}" ] && break; pause 5; done`,
			// Not archived in ten minutes: archiving is broken, and a restore
			// could not reach the point — give up now, as a failure.
			'  if [ -z "$archived" ] || [ "$archived" \\< "${segment:0:24}" ]; then record restore 0 RestoreTestSucceeded; return 1; fi',
			`  rm -rf ${layout.restore}; mkdir -p ${layout.restore}; chmod 700 ${layout.restore}`,
			`  if pgbackrest restore --pg1-path=${layout.restore} --type=name --target="$point" --target-action=promote --archive-mode=off \\`,
			// Only what is not a hot-standby minimum is lowered: the
			// connection and lock settings stay the primary's.
			`    && pg_ctl -D ${layout.restore} -o "-p 5433 -c listen_addresses='' -c unix_socket_directories=/tmp -c shared_buffers=32MB -c archive_mode=off" -w -t 3600 start; then`,
			`    for attempt in $(seq 1 720); do [ "$(${restored} 'select pg_is_in_recovery()' 2>/dev/null)" = f ] && break; pause 5; done`,
			`    got=$(${restored} ${tables}); want=$(${live} ${tables})`,
			'    [ -n "$got" ] && [ "$got" -gt 0 ] && [ "$got" = "$want" ] && ok=1',
			'  fi',
			`  pg_ctl -D ${layout.restore} -m fast -w stop >/dev/null 2>&1 || true`,
			`  rm -rf ${layout.restore}`,
			'  record restore "$ok" RestoreTestSucceeded',
			'  metric RestoreTestSeconds $(( $(date +%s) - started )) Seconds',
			'  [ "$ok" = 1 ]',
			'}',
		].join('\n'),
		'archiving() { failing=$(' +
			live +
			' "select coalesce(last_failed_time > coalesce(last_archived_time, \'epoch\'), false)::int from pg_stat_archiver" 2>/dev/null || echo 1); metric ArchiveFailing "$failing"; }',
		// fresh <job> <seconds> <metric>: 1 only for a pass younger than that;
		// 0 for a failure, a pass too old, or no result once the container has
		// run that long — a job that stopped running reads as a failure.
		[
			'fresh() {',
			'  now=$(date -u +%s)',
			'  if result=$(outcome "$1"); then',
			'    value=${result% *}; at=${result#* }',
			'    if [ "$value" = 1 ] && [ $(( now - at )) -le "$2" ]; then metric "$3" 1; else metric "$3" 0; fi',
			'  elif [ $(( now - started )) -gt "$2" ]; then metric "$3" 0; fi',
			'}',
		].join('\n'),
		// The heartbeat, apart from the jobs: a long backup, dump or restore
		// never silences it. Every five minutes whether archiving fails; every
		// hour the outcomes' freshness and, once created, the stanza.
		[
			'heartbeat() {',
			'  checked=0',
			'  while true; do',
			'    archiving',
			'    if [ $(( $(date -u +%s) - checked )) -ge 3600 ]; then',
			`      fresh backup $(( ${schedule.backupValidHours} * 3600 )) BackupSucceeded`,
			`      fresh restore $(( ${schedule.restoreTestValidDays} * 86400 )) RestoreTestSucceeded`,
			'      [ -f "$STATE/stanza-ready" ] && metric StanzaReady 1',
			'      checked=$(date -u +%s)',
			'    fi',
			'    pause 300',
			'  done',
			'}',
		].join('\n'),
		'started=$(date -u +%s)',
		`until pg_isready -h 127.0.0.1 -p ${POSTGRES_PORT} -q; do pause 5; done`,
		'mkdir -p "$STATE"',
		// The heartbeat runs in the background for the container's life: when
		// the main loop ends the container stops, and the heartbeat with it.
		'heartbeat &',
		// No archive is pushed before the stanza exists: keep trying, loudly.
		'until pgbackrest stanza-create; do metric StanzaReady 0; pause 300; done',
		'touch "$STATE/stanza-ready"; metric StanzaReady 1',
		'while true; do',
		'  day=$(date -u +%F); week=$(date -u +%G-W%V); hour=$((10#$(date -u +%H))); weekday=$(date -u +%u)',
		`  [ "$hour" -ge ${schedule.backupHour} ] && attempt backup "$day" ${schedule.backupAttempts} backup`,
		`  [ "$weekday" = 7 ] && [ "$hour" -ge ${schedule.dumpHour} ] && attempt dump "$week" 1 dump`,
		`  [ "$weekday" = 7 ] && [ "$hour" -ge ${schedule.restoreTestHour} ] && attempt restore "$week" 1 restore_test`,
		// A person asks for one more restore test — after fixing a failed one —
		// by creating this file (README, "The host").
		[
			`  if [ -f "$STATE/${HOST_RESTORE_REQUEST}" ]; then`,
			`    rm -f "$STATE/${HOST_RESTORE_REQUEST}"`,
			`    if [ -f "$STATE/${HOST_RESTORE_REQUEST}-day" ] && [ "$(cat "$STATE/${HOST_RESTORE_REQUEST}-day")" = "$day" ]; then`,
			`      echo "${HOST_RESTORE_REQUEST} ignored: one requested restore test a day, and one already ran on $day" >&2`,
			'    else',
			`      echo "$day" > "$STATE/${HOST_RESTORE_REQUEST}-day"`,
			'      restore_test & wait $!',
			'    fi',
			'  fi',
		].join('\n'),
		'  pause 300',
		'done',
	].join('\n')

	return [
		'bash',
		'-c',
		script,
	]
}

/**
 * PgBouncer's environment, as the `edoburu/pgbouncer` image reads it: every
 * client through transaction pooling — the server connection goes back to
 * the pool when the transaction ends — with protocol-level prepared
 * statements kept per server connection (PgBouncer's `max_prepared_statements`,
 * its default since 1.24), and SCRAM between the clients and PgBouncer.
 */
export function pgBouncerEnvironment(database: string): Record<string, string> {
	return {
		AUTH_TYPE: 'scram-sha-256',
		DB_HOST: '127.0.0.1',
		DB_NAME: database,
		DB_PORT: String(POSTGRES_PORT),
		DB_USER: HOST_POSTGRES_USER,
		DEFAULT_POOL_SIZE: '20',
		LISTEN_PORT: String(PGBOUNCER_PORT),
		MAX_CLIENT_CONN: '1000',
		MAX_PREPARED_STATEMENTS: '200',
		POOL_MODE: 'transaction',
	}
}

/** `sun:06:00-sun:07:00` → systemd's `Sun *-*-* 06:00:00 UTC`, the window's start. */
export function maintenanceCalendar(window: string): string {
	const [start = ''] = window.split('-')
	const [day = 'sun', hour = '06', minute = '00'] = start.split(':')
	const name = `${day.charAt(0).toUpperCase()}${day.slice(1)}`

	return `${name} *-*-* ${hour}:${minute}:00 UTC`
}

/**
 * The CloudWatch agent's configuration: memory and the root and data disks'
 * use, by instance (and path), every minute — the metrics the host's alarms
 * read.
 */
export function cloudWatchAgentConfig(): string {
	return JSON.stringify(
		{
			agent: {
				metrics_collection_interval: 60,
			},
			metrics: {
				aggregation_dimensions: [
					[
						'InstanceId',
						'path',
					],
					[
						'InstanceId',
					],
				],
				append_dimensions: {
					// The agent's own placeholder, not a template literal.
					// biome-ignore lint/suspicious/noTemplateCurlyInString: the CloudWatch agent expands it
					InstanceId: '${aws:InstanceId}',
				},
				metrics_collected: {
					disk: {
						drop_device: true,
						measurement: [
							'used_percent',
						],
						resources: [
							'/',
							HOST_DATA_MOUNT,
						],
					},
					mem: {
						measurement: [
							'used_percent',
						],
					},
				},
				namespace: CLOUDWATCH_AGENT_NAMESPACE,
			},
		},
		null,
		2,
	)
}

/**
 * The host's user data, run once by cloud-init when the instance first
 * boots:
 *
 * 1. the ECS agent's configuration: the stage's cluster, task roles for
 *    bridge-mode tasks, the memory kept for the system;
 * 2. with `nat`, forwarding and masquerading for the VPC's private subnets
 *    (VPC user guide, "NAT instances");
 * 3. a firewall unit run after Docker on every boot: bridge-mode containers
 *    never reach the instance metadata (so the API takes its task role, not
 *    the instance's — ECS developer guide, "Task IAM role"), and the NAT's
 *    forwarded traffic passes Docker's FORWARD policy;
 * 4. the data volume — formatted only when it holds no file system — mounted
 *    at `/data`, and the marker the Postgres container waits for;
 * 5. the CloudWatch agent (disk and memory);
 * 6. security updates in the maintenance window, never a reboot: AL2023
 *    applies nothing by itself, and this installs the security advisories
 *    of the newest release (`dnf upgrade --releasever=latest --security`),
 *    keeping Docker and the ECS agent for an AMI replacement; whether a
 *    reboot is needed is published as `RebootRequired`.
 */
export function hostUserData(options: {
	cluster: string
	maintenanceWindow: string
	nat: boolean
	project: string
	region: string
	stage: string
	vpcCidr: string
	volumeId: string
}): string {
	const device = `/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${options.volumeId.replace('-', '')}`
	const firewall = [
		'#!/bin/bash',
		'set -eu',
		'iptables -N DOCKER-USER 2>/dev/null || true',
		'rule() { iptables -C DOCKER-USER "$@" 2>/dev/null || iptables -I DOCKER-USER 1 "$@"; }',
		'rule --in-interface docker+ --destination 169.254.169.254/32 --jump DROP',
		...(options.nat
			? [
					"IFACE=$(ip route show default | awk '{ print $5; exit }')",
					`rule --in-interface "$IFACE" --out-interface "$IFACE" --source ${options.vpcCidr} --jump ACCEPT`,
					`rule --in-interface "$IFACE" --out-interface "$IFACE" --destination ${options.vpcCidr} --match conntrack --ctstate RELATED,ESTABLISHED --jump ACCEPT`,
					`iptables -t nat -C POSTROUTING --out-interface "$IFACE" --source ${options.vpcCidr} --jump MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING --out-interface "$IFACE" --source ${options.vpcCidr} --jump MASQUERADE`,
				]
			: []),
	].join('\n')

	return [
		'#!/bin/bash',
		'set -euxo pipefail',
		'',
		'# 1. The ECS agent.',
		'cat > /etc/ecs/ecs.config <<EOF',
		`ECS_CLUSTER=${options.cluster}`,
		'ECS_ENABLE_TASK_IAM_ROLE=true',
		`ECS_RESERVED_MEMORY=${HOST_SYSTEM_RESERVED_MEMORY_MIB}`,
		`ECS_CONTAINER_STOP_TIMEOUT=${POSTGRES_STOP_TIMEOUT_SECONDS}s`,
		'EOF',
		'',
		'# 2. Forwarding for the NAT.',
		...(options.nat
			? [
					"echo 'net.ipv4.ip_forward = 1' > /etc/sysctl.d/90-turystack-nat.conf",
					'sysctl --system',
				]
			: [
					'# (not the NAT of this stage)',
				]),
		'',
		'# 3. The firewall, after Docker on every boot.',
		"cat > /usr/local/sbin/turystack-firewall <<'EOF'",
		firewall,
		'EOF',
		'chmod 755 /usr/local/sbin/turystack-firewall',
		"cat > /etc/systemd/system/turystack-firewall.service <<'EOF'",
		'[Unit]',
		'Description=Turystack host firewall (instance metadata, NAT)',
		'After=docker.service',
		'PartOf=docker.service',
		'[Service]',
		'Type=oneshot',
		'RemainAfterExit=yes',
		'ExecStart=/usr/local/sbin/turystack-firewall',
		'[Install]',
		'WantedBy=docker.service multi-user.target',
		'EOF',
		'systemctl daemon-reload',
		'systemctl enable turystack-firewall.service',
		'systemctl start --no-block turystack-firewall.service',
		'',
		'# 4. The data volume.',
		`DEVICE=${device}`,
		'for attempt in $(seq 1 120); do [ -e "$DEVICE" ] && break; sleep 5; done',
		'blkid "$DEVICE" || mkfs.xfs "$DEVICE"',
		`mkdir -p ${HOST_DATA_MOUNT}`,
		`grep -q ' ${HOST_DATA_MOUNT} ' /etc/fstab || echo "UUID=$(blkid -s UUID -o value "$DEVICE") ${HOST_DATA_MOUNT} xfs defaults,nofail 0 2" >> /etc/fstab`,
		`mountpoint -q ${HOST_DATA_MOUNT} || mount ${HOST_DATA_MOUNT}`,
		`mkdir -p ${HOST_POSTGRES_FOLDER}`,
		`touch ${HOST_POSTGRES_FOLDER}/${HOST_VOLUME_MARKER}`,
		// The official image's postgres user and group.
		`chown 999:999 ${HOST_POSTGRES_FOLDER}`,
		'',
		'# 5. The CloudWatch agent.',
		'dnf install --assumeyes amazon-cloudwatch-agent',
		"cat > /opt/aws/amazon-cloudwatch-agent/etc/turystack.json <<'EOF'",
		cloudWatchAgentConfig(),
		'EOF',
		'/opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a fetch-config -m ec2 -c file:/opt/aws/amazon-cloudwatch-agent/etc/turystack.json -s',
		'',
		'# 6. Security updates in the maintenance window, without a reboot.',
		"cat > /usr/local/sbin/turystack-security-updates <<'EOF'",
		'#!/bin/bash',
		'set -u',
		"dnf upgrade --assumeyes --releasever=latest --security --exclude='docker*' --exclude='containerd*' --exclude='ecs-init*'",
		'needed=0; dnf needs-restarting --reboothint >/dev/null 2>&1 || needed=1',
		`INSTANCE=$(TOKEN=$(curl -sX PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60'); curl -s -H "X-aws-ec2-metadata-token: $TOKEN" http://169.254.169.254/latest/meta-data/instance-id)`,
		`aws cloudwatch put-metric-data --region ${options.region} --namespace ${HOST_NAMESPACE} --dimensions InstanceId="$INSTANCE" --metric-name RebootRequired --value "$needed"`,
		'EOF',
		'chmod 755 /usr/local/sbin/turystack-security-updates',
		"cat > /etc/systemd/system/turystack-security-updates.service <<'EOF'",
		'[Unit]',
		'Description=Turystack security updates (no reboot)',
		'[Service]',
		'Type=oneshot',
		'ExecStart=/usr/local/sbin/turystack-security-updates',
		'EOF',
		"cat > /etc/systemd/system/turystack-security-updates.timer <<'EOF'",
		'[Unit]',
		`Description=Security updates in ${options.stage}-${options.project}'s maintenance window`,
		'[Timer]',
		`OnCalendar=${maintenanceCalendar(options.maintenanceWindow)}`,
		'[Install]',
		'WantedBy=timers.target',
		'EOF',
		'systemctl daemon-reload',
		'systemctl enable --now turystack-security-updates.timer',
		'',
	].join('\n')
}
