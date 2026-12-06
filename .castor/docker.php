<?php

namespace docker;

use Castor\Attribute\AsOption;
use Castor\Attribute\AsTask;
use Castor\Context;
use Castor\Helper\PathHelper;
use Symfony\Component\Console\Input\InputOption;
use Symfony\Component\Process\Exception\ExceptionInterface;
use Symfony\Component\Process\Exception\ProcessFailedException;
use Symfony\Component\Process\ExecutableFinder;
use Symfony\Component\Process\Process;

use function Castor\capture;
use function Castor\context;
use function Castor\finder;
use function Castor\fs;
use function Castor\io;
use function Castor\run;
use function Castor\variable;

#[AsTask(description: 'Builds the infrastructure', aliases: ['build'])]
function build(
    #[AsOption(description: 'The service to build (default: all services)', autocomplete: 'docker\get_service_names')]
    ?string $service = null,
    ?string $profile = null,
): void {
    generate_certificates(force: false);

    io()->title('Building infrastructure');

    $command = [];

    $command[] = '--profile';
    if ($profile) {
        $command[] = $profile;
    } else {
        $command[] = '*';
    }

    $command = [
        ...$command,
        'build',
        '--build-arg', 'PHP_VERSION=' . variable('php_version'),
        '--build-arg', 'PHP_SURY_REFRESH=' . variable('php_sury_refresh'),
        '--build-arg', 'PROJECT_NAME=' . variable('project_name'),
    ];

    if ($service) {
        $command[] = $service;
    }

    docker_compose($command);
}

/**
 * @param list<string> $profiles
 */
#[AsTask(description: 'Builds and starts the infrastructure', aliases: ['up'])]
function up(
    #[AsOption(description: 'The service to start (default: all services)', autocomplete: 'docker\get_service_names')]
    ?string $service = null,
    #[AsOption(mode: InputOption::VALUE_IS_ARRAY | InputOption::VALUE_REQUIRED)]
    array $profiles = [],
): void {
    if (!$service && !$profiles) {
        io()->title('Starting infrastructure');
    }

    $command = ['up', '--detach', '--wait', '--no-build'];

    if ($service) {
        $command[] = $service;
    }

    remove_containers_without_network();

    try {
        docker_compose($command, profiles: $profiles);
    } catch (ExceptionInterface $e) {
        io()->error('An error occurred while starting the infrastructure.');
        io()->note('Did you forget to run "castor docker:build"?');
        io()->note('Or you forget to login to the registry?');

        throw $e;
    }
}

/**
 * Docker Engine 29 wipes a container's network settings for good when its start
 * fails, typically because another project's router still holds ports 80/443.
 * Later starts then "succeed" with no network and no published port, and
 * compose keeps reusing that container. Remove such containers so that `up`
 * recreates them.
 */
function remove_containers_without_network(): void
{
    $ids = capture([
        'docker', 'ps', '--all', '--quiet',
        '--filter', 'label=com.docker.compose.project=' . variable('project_name'),
    ]);
    if ('' === $ids) {
        return;
    }

    $lines = capture([
        'docker', 'inspect',
        '--format', '{{.Id}} {{.Name}} {{.HostConfig.NetworkMode}} {{len .NetworkSettings.Networks}}',
        ...explode("\n", $ids),
    ]);

    foreach (explode("\n", $lines) as $line) {
        [$id, $name, $networkMode, $networkCount] = explode(' ', $line);
        if ('0' !== $networkCount || \in_array($networkMode, ['none', 'host'], true) || str_starts_with($networkMode, 'container:')) {
            continue;
        }

        io()->warning(\sprintf('Container %s lost its network (Docker bug after a failed start), removing it so it gets recreated.', mb_ltrim($name, '/')));
        run(['docker', 'rm', '--force', $id], context: context()->withQuiet());
    }
}

/**
 * @param list<string> $profiles
 */
#[AsTask(description: 'Stops the infrastructure', aliases: ['stop', 'down'])]
function stop(
    #[AsOption(description: 'The service to stop (default: all services)', autocomplete: 'docker\get_service_names')]
    ?string $service = null,
    #[AsOption(mode: InputOption::VALUE_IS_ARRAY | InputOption::VALUE_REQUIRED)]
    array $profiles = [],
): void {
    if (!$service || !$profiles) {
        io()->title('Stopping infrastructure');
    }

    $command = ['stop'];

    if ($service) {
        $command[] = $service;
    }

    docker_compose($command, profiles: $profiles);
}

/**
 * @param list<string> $profiles
 */
#[AsTask(description: 'Displays infrastructure logs', aliases: ['logs'])]
function logs(
    ?string $service = null,
    #[AsOption(mode: InputOption::VALUE_IS_ARRAY | InputOption::VALUE_REQUIRED)]
    array $profiles = [],
): void {
    $command = ['logs', '-f', '--tail', '150'];

    if ($service) {
        $command[] = $service;
    }

    docker_compose($command, c: context()->withTty(), profiles: $profiles);
}

#[AsTask(description: 'Lists containers status', aliases: ['ps'])]
function ps(bool $ports = false): void
{
    $command = [
        'ps',
        '--format', 'table {{.Name}}\t{{.Image}}\t{{.Status}}\t{{.RunningFor}}\t{{.Command}}',
        '--no-trunc',
    ];

    if ($ports) {
        $command[2] .= '\t{{.Ports}}';
    }

    docker_compose($command, profiles: ['*']);

    if (!$ports) {
        io()->comment('You can use the "--ports" option to display ports.');
    }
}

#[AsTask(description: 'Cleans the infrastructure (remove container, volume, networks)', aliases: ['destroy'])]
function destroy(
    #[AsOption(description: 'Force the destruction without confirmation', shortcut: 'f')]
    bool $force = false,
): void {
    io()->title('Destroying infrastructure');

    if (!$force) {
        io()->warning('This will permanently remove all containers, volumes, networks... created for this project.');
        io()->note('You can use the --force option to avoid this confirmation.');
        if (!io()->confirm('Are you sure?', false)) {
            io()->comment('Aborted.');

            return;
        }
    }

    docker_compose(['down', '--remove-orphans', '--volumes', '--rmi=local'], profiles: ['*']);
    $files = finder()
        ->in(variable('root_dir') . '/infrastructure/docker/services/router/certs/')
        ->name('*.pem')
        ->files()
    ;
    fs()->remove($files);
}

#[AsTask(description: 'Generates SSL certificates (with mkcert if available or self-signed if not)')]
function generate_certificates(
    #[AsOption(description: 'Force the certificates re-generation without confirmation', shortcut: 'f')]
    bool $force = false,
): void {
    $sslDir = variable('root_dir') . '/infrastructure/docker/services/router/certs';

    if (file_exists("{$sslDir}/cert.pem") && !$force) {
        io()->comment('SSL certificates already exists.');
        io()->note('Run "castor docker:generate-certificates --force" to generate new certificates.');

        return;
    }

    io()->title('Generating SSL certificates');

    if ($force) {
        if (file_exists($f = "{$sslDir}/cert.pem")) {
            io()->comment('Removing existing certificates in infrastructure/docker/services/router/certs/*.pem.');
            unlink($f);
        }

        if (file_exists($f = "{$sslDir}/key.pem")) {
            unlink($f);
        }
    }

    $finder = new ExecutableFinder();
    $mkcert = $finder->find('mkcert');

    if ($mkcert) {
        $pathCaRoot = capture(['mkcert', '-CAROOT']);

        if (!is_dir($pathCaRoot)) {
            io()->warning('You must have mkcert CA Root installed on your host with "mkcert -install" command.');

            return;
        }

        $rootDomain = variable('root_domain');

        run([
            'mkcert',
            '-cert-file', "{$sslDir}/cert.pem",
            '-key-file', "{$sslDir}/key.pem",
            $rootDomain,
            "*.{$rootDomain}",
            ...variable('extra_domains'),
        ]);

        io()->success('Successfully generated SSL certificates with mkcert.');

        if ($force) {
            io()->note('Please restart the infrastructure to use the new certificates with "castor up" or "castor start".');
        }

        return;
    }

    run(['infrastructure/docker/services/router/generate-ssl.sh'], context: context()->withQuiet());

    io()->success('Successfully generated self-signed SSL certificates in infrastructure/docker/services/router/certs/*.pem.');
    io()->comment('Consider installing mkcert to generate locally trusted SSL certificates and run "castor docker:generate-certificates --force".');

    if ($force) {
        io()->note('Please restart the infrastructure to use the new certificates with "castor up" or "castor start".');
    }
}

#[AsTask(description: 'Starts the workers', namespace: 'docker:worker', name: 'start', aliases: ['start-workers'])]
function workers_start(): void
{
    io()->title('Starting workers');

    $command = ['up', '--detach', '--wait', '--no-build'];
    $profiles = ['worker', 'default'];

    try {
        docker_compose($command, profiles: $profiles);
    } catch (ProcessFailedException $e) {
        preg_match('/service "(\w+)" depends on undefined service "(\w+)"/', $e->getProcess()->getErrorOutput(), $matches);
        if (!$matches) {
            throw $e;
        }

        $r = new \ReflectionFunction(__FUNCTION__);

        io()->newLine();
        io()->error('An error occurred while starting the workers.');
        io()->warning(\sprintf(
            <<<'EOT'
                The "%1$s" service depends on the "%2$s" service, which is not defined in the current docker-compose configuration.

                Usually, this means that the service "%2$s" is not defined in the same profile (%3$s) as the "%1$s" service.

                You can try to add its profile in the current task: %4$s:%5$s
                EOT,
            $matches[1],
            $matches[2],
            implode(', ', $profiles),
            PathHelper::makeRelative((string) $r->getFileName()),
            $r->getStartLine(),
        ));
    }
}

#[AsTask(description: 'Stops the workers', namespace: 'docker:worker', name: 'stop', aliases: ['stop-workers'])]
function workers_stop(): void
{
    io()->title('Stopping workers');

    // Docker compose cannot stop a single service in a profile, if it depends
    // on another service in another profile. To make it work, we need to select
    // both profiles, and so stop both services

    // So we find all services, in all profiles, and manually filter the one
    // that has the "worker" profile, then we stop it
    $command = ['stop'];

    foreach (get_services() as $name => $service) {
        foreach ($service['profiles'] ?? [] as $profile) {
            if ('worker' === $profile) {
                $command[] = $name;

                continue 2;
            }
        }
    }

    docker_compose($command, profiles: ['*']);
}

/**
 * @param list<string> $subCommand
 * @param list<string> $profiles
 */
function docker_compose(array $subCommand, ?Context $c = null, array $profiles = []): Process
{
    $c ??= context();
    $profiles = $profiles ?: ['default'];

    $domains = [$c['root_domain'], ...$c['extra_domains']];
    $domains = '`' . implode('`) || Host(`', $domains) . '`';

    $c = $c->withEnvironment([
        'PROJECT_NAME' => $c['project_name'],
        'PROJECT_ROOT_DOMAIN' => $c['root_domain'],
        'PROJECT_DOMAINS' => $domains,
        'USER_ID' => $c['user_id'],
        'PHP_VERSION' => $c['php_version'],
        'REGISTRY' => $c['registry'] ?? '',
    ]);

    if ($c['APP_ENV'] ?? false) {
        $c = $c->withEnvironment([
            'APP_ENV' => $c['APP_ENV'] ?? '',
        ]);
    }

    $command = [
        'docker',
        'compose',
        '-p', $c['project_name'],
    ];
    foreach ($profiles as $profile) {
        $command[] = '--profile';
        $command[] = $profile;
    }

    foreach ($c['docker_compose_files'] as $file) {
        $command[] = '-f';
        $command[] = $c['root_dir'] . '/' . $file;
    }

    $command = array_merge($command, $subCommand);

    io()->writeln('<fg=cyan>Will execute: ' . implode(' ', $command) . "\n</>");

    return run($command, context: $c);
}

function docker_compose_run(
    string $runCommand,
    ?Context $c = null,
    string $service = 'builder',
    bool $noDeps = true,
    ?string $workDir = null,
    bool $portMapping = false,
): Process {
    $c ??= context();

    $command = [
        'run',
        '--rm',
    ];

    if ($noDeps) {
        $command[] = '--no-deps';
    }

    if ($portMapping) {
        $command[] = '--service-ports';
    }

    if (null !== $workDir) {
        $command[] = '-w';
        $command[] = $workDir;
    }

    foreach ($c['docker_compose_run_environment'] as $key => $value) {
        $command[] = '-e';
        $command[] = "{$key}={$value}";
    }

    $command[] = $c['service'] ?? $service;
    $command[] = '/bin/bash';
    $command[] = '-c';
    $command[] = "{$runCommand}";

    return docker_compose($command, c: $c, profiles: ['*']);
}

function docker_exit_code(
    string $runCommand,
    ?Context $c = null,
    string $service = 'builder',
    bool $noDeps = true,
    ?string $workDir = null,
): int {
    $c = ($c ?? context())->withAllowFailure();

    $process = docker_compose_run(
        runCommand: $runCommand,
        c: $c,
        service: $service,
        noDeps: $noDeps,
        workDir: $workDir,
    );

    return $process->getExitCode() ?? 0;
}

#[AsTask(description: 'Push images cache to the registry', namespace: 'docker', name: 'push', aliases: ['push'])]
function push(bool $dryRun = false): void
{
    $registry = variable('registry');

    if (!$registry) {
        throw new \RuntimeException('You must define a registry to push images.');
    }

    // Generate bake file
    $targets = [];

    foreach (get_services() as $service => $config) {
        $cacheFrom = $config['build']['cache_from'][0] ?? null;

        if (null === $cacheFrom) {
            continue;
        }

        $cacheFrom = explode(',', $cacheFrom);
        $reference = null;
        $type = null;

        if (1 === \count($cacheFrom)) {
            $reference = $cacheFrom[0];
            $type = 'registry';
        } else {
            foreach ($cacheFrom as $part) {
                $from = explode('=', $part);

                if (2 !== \count($from)) {
                    continue;
                }

                if ('type' === $from[0]) {
                    $type = $from[1];
                }

                if ('ref' === $from[0]) {
                    $reference = $from[1];
                }
            }
        }

        $targets[] = [
            'reference' => $reference,
            'type' => $type,
            'context' => $config['build']['context'],
            'dockerfile' => $config['build']['dockerfile'] ?? 'Dockerfile',
            'target' => $config['build']['target'] ?? null,
        ];
    }

    $content = \sprintf(<<<'EOHCL'
        group "default" {
            targets = [%s]
        }

        EOHCL, implode(', ', array_map(static fn ($target) => \sprintf('"%s"', $target['target']), $targets)));

    foreach ($targets as $target) {
        $content .= \sprintf(<<<'EOHCL'
            target "%s" {
                context    = "%s"
                dockerfile = "%s"
                cache-from = ["%s"]
                cache-to   = ["type=%s,ref=%s,mode=max"]
                target     = "%s"
                args = {
                    PHP_VERSION = "%s"
                    PHP_SURY_REFRESH = "%s"
                }
            }

            EOHCL, $target['target'], $target['context'], $target['dockerfile'], $target['reference'], $target['type'], $target['reference'], $target['target'], variable('php_version'), variable('php_sury_refresh'));
    }

    if ($dryRun) {
        io()->write($content);

        return;
    }

    // write bake file in tmp file
    $bakeFile = tempnam(sys_get_temp_dir(), 'bake');
    file_put_contents($bakeFile, $content);

    // Run bake
    run(['docker', 'buildx', 'bake', '-f', $bakeFile]);
}

/**
 * @return array<string, array{profiles?: list<string>, build: array{context: string, dockerfile?: string, cache_from?: list<string>, target?: string}}>
 */
function get_services(): array
{
    return json_decode(
        docker_compose(
            ['config', '--format', 'json'],
            context()->withQuiet(),
            profiles: ['*'],
        )->getOutput(),
        true,
    )['services'];
}

/**
 * @return string[]
 */
function get_service_names(): array
{
    return array_keys(get_services());
}
