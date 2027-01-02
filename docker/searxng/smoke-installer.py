"""Disposable Ubuntu runner only. Keep diagnostics and synthetic credentials out of CI output."""

import contextlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import secrets
import select
import signal
import subprocess as sp
import tempfile
import time

ROOT = Path(__file__).resolve().parents[2]
SERVICES = ('frontend', 'backend', 'postgres', 'redis', 'mcp-docs', 'searxng')
# Only these fixed labels may reach the CI log. Codes match installer-egress.bt.
ROLES = ('unattributed', *SERVICES)
CHECKS = {
    1: 'unspecified IPv4 connect',
    2: 'loopback connect policy',
    3: 'IPv4 connect policy',
    4: 'mapped IPv4 connect policy',
    5: 'IPv6 connect policy',
    6: 'connect address family',
    7: 'IPv4 send policy',
    8: 'IPv6 send policy',
    9: 'send address family',
    10: 'resolver buffer format',
    11: 'resolver question header',
    12: 'unexpected Compose lookup',
    13: 'resolver question policy',
}
IMAGES = ('frontend', 'backend', 'mcp-docs', 'searxng')
PROJECT = 'startup' + secrets.token_hex(6)
SLICE = PROJECT + '.slice'
PREVIOUS = '0.11.1'
COMPOSE = ('docker', 'compose', '-p', PROJECT, '-f', 'docker-compose.yml', '-f', 'check.yml')
UP = ('up', '-d', '--wait', '--wait-timeout', '120', '--no-build', '--pull', 'never')


@contextlib.contextmanager
def check(label):
    # Labels are constants, never command arguments, subprocess output or
    # exception text. Report failures before cleanup can mask their origin.
    try:
        yield
    except (Exception, KeyboardInterrupt):
        print(f'{label}: FAIL', flush=True)
        raise
    print(f'{label}: PASS', flush=True)


def require(ok):
    if not ok:
        raise RuntimeError('check failed')


def run(*args, **kwargs):
    return sp.run(args, check=True, stdout=sp.PIPE, stderr=sp.DEVNULL, text=True,
                  timeout=kwargs.pop('timeout', 150), **kwargs).stdout.strip()


def image(service, version=PROJECT):
    return f'ghcr.io/compendiq/compendiq-ce-{service}:{version}'


def install(version):
    # Same generators as the installer tests; no automatic pulls during observation.
    run('bash', '-c', r'''
        set -euo pipefail
        eval "$(sed 's/^main "\$@"//' "$1")"
        setup_colors
        write_env .env
        write_compose docker-compose.yml
    ''', 'installer', ROOT / 'scripts/install.sh', env=dict(os.environ, COMPENDIQ_VERSION=version))
    # Keep ports private and assign the scope before Docker starts ANY process.
    override = 'services:\n'
    for service in SERVICES:
        override += f'  {service}:\n    cgroup_parent: {SLICE}\n    logging: {{driver: none}}\n'
        if service == 'frontend':
            override += '    ports: !override ["127.0.0.1:8080:8081"]\n'
    Path('check.yml').write_text(override)
    require(set(run(*COMPOSE, 'config', '--services').split()) == set(SERVICES))


def build():
    with check('Release installer configuration'):
        install(PREVIOUS)
    with check('Image acquisition'):
        run(*COMPOSE, 'pull', timeout=420)
    with check('Current installer configuration'):
        install(PROJECT)
    # Same contexts and default build arguments as docker-compose.build.yml.
    # The manual Compose file also requires an operator-owned docker/.env.
    for service in ('frontend', 'backend', 'mcp-docs'):
        with check(f'Build {service}'):
            run('docker', 'build', '--tag', image(service), '-f', ROOT / service / 'Dockerfile',
                ROOT, timeout=600)
    with check('Reuse offline smoke image'):
        run('docker', 'tag', 'compendiq-searxng-startup-smoke:' + os.environ['GITHUB_SHA'], image('searxng'))
    with check('Create fresh installation'):
        run(*COMPOSE, 'create', '--pull', 'never', '--no-build')


def dns_question(alias):
    # Compare fixed wire constants in place, never extract or retain a query.
    # Header counts (one question only) are checked separately in the probe.
    name = bytes([len(alias)]) + alias.encode('ascii') + b'\0'
    end = 12 + len(name)
    tests = [f'arg2 == {end + 4}']
    offset = 12
    for size in (8, 4, 2, 1):
        if len(name) >= size:
            value = int.from_bytes(name[:size], 'little')
            tests.append(f'*(uptr((uint{size * 8} *)($base + {offset}))) == {value}')
            offset += size
            name = name[size:]
    # A or AAAA, class IN, no suffixes, extra questions or extensions.
    field = f'*(uptr((uint32 *)($base + {end})))'
    tests.append(f'({field} == 0x01000100 || {field} == 0x01001c00)')
    return '(' + ' && '.join(tests) + ')'


def program():
    bridges = []
    for name in ('frontend', 'backend', 'data'):
        net = json.loads(run('docker', 'network', 'inspect', f'{PROJECT}_{name}'))[0]
        require(net['Labels']['com.docker.compose.project'] == PROJECT and not net['Containers'])
        require(net['Internal'] == (name == 'data') and not net['EnableIPv6'])
        subnet, = net['IPAM']['Config']
        network = ipaddress.IPv4Network(subnet['Subnet'])
        require(network.is_private and network.prefixlen >= 16)
        mask = int.from_bytes(network.netmask.packed, 'little')
        base = int.from_bytes(network.network_address.packed, 'little')
        gateway = int.from_bytes(ipaddress.IPv4Address(subnet['Gateway']).packed, 'little')
        bridges.append(f'(($ip & {mask}) == {base} && $ip != {gateway})')
    # nginx resolves backend; the application and sidecar resolve their stores.
    aliases = ' || '.join(map(dns_question, ('backend', 'redis', 'postgres')))
    # Distinguish other project aliases without allowing them: they might not
    # exist on the sender's bridge, so Docker could still forward the lookup.
    other = ' || '.join(map(dns_question, ('frontend', 'mcp-docs', 'searxng')))
    source = Path(__file__).with_name('installer-egress.bt').read_text()
    return (source.replace('PROJECT_BRIDGES', '(' + ' || '.join(bridges) + ')')
            .replace('INTERNAL_QUESTION', aliases).replace('OTHER_COMPOSE_QUESTION', other))


def service_scopes():
    # docker- plus 16 hex digits; the same scope name is reused on restart.
    # Pass prefixes as data, never as code or diagnostic labels.
    scopes = []
    for service in SERVICES:
        container = run(*COMPOSE, 'ps', '-aq', service)
        require(len(container) == 64 and all(c in '0123456789abcdef' for c in container))
        scopes.append('docker-' + container[:16])
    require(len(set(scopes)) == len(SERVICES))
    return scopes


# Only the internal bridge: no route off the runner, even for the controls.
# Exercise denied TCP/UDP, an internal A question and an unrecognised name.
CONTROL = r'''
import errno, socket as s
for family, ip in [(s.AF_INET, '192.0.2.1'), (s.AF_INET6, '2001:db8::1')]:
    with s.socket(family, s.SOCK_STREAM) as sock:
        sock.settimeout(2)
        if sock.connect_ex((ip, 443)) not in (errno.ENETUNREACH, errno.EHOSTUNREACH):
            raise RuntimeError()
    # Same port and socket type as libc's listener sort. Neither a denied
    # nonlocal target nor a wildcard outside postgres may pass that filter.
    with s.socket(family, s.SOCK_DGRAM) as sock:
        if sock.connect_ex((ip, 5432)) not in (errno.ENETUNREACH, errno.EHOSTUNREACH):
            raise RuntimeError()
    with s.socket(family, s.SOCK_DGRAM) as sock:
        wildcard = '0.0.0.0' if family == s.AF_INET else '::'
        if sock.connect_ex((wildcard, 5432)) not in (0, errno.ENETUNREACH, errno.EADDRNOTAVAIL):
            raise RuntimeError()
with s.socket(s.AF_INET, s.SOCK_DGRAM) as sock:
    try:
        sock.sendto(b'', ('192.0.2.1', 53))
    except OSError as exc:
        if exc.errno not in (errno.ENETUNREACH, errno.EHOSTUNREACH):
            raise
    else:
        raise RuntimeError()
    sock.connect(('127.0.0.11', 53))
    for name in (b'\x05redis', b'\x07invalid'):
        sock.send(b'\x00\x01\x01\x00\x00\x01' + bytes(6) + name + b'\x00\x00\x01\x00\x01')
'''


def check_verdict(status, output):
    # A missing verdict, truncated output or an interrupted observer must not
    # be reported as either a successful check or a policy violation.
    with check('Observer exit'):
        require(status == 0)
    with check('Observer verdict'):
        verdict, *details = output.strip().splitlines()
        require(verdict in (b'pass', b'incomplete', b'policy', b'listener'))
        require(bool(details) == (verdict == b'policy'))
        if details:
            labels = {f'{i}:{code}'.encode(): f'{role} {label}'
                      for i, role in enumerate(ROLES) for code, label in CHECKS.items()}
            require(all(detail in labels for detail in details))
    with check('Installation observation coverage'):
        require(verdict != b'incomplete')
    if details:
        for detail in sorted(set(details)):
            print(f'{labels[detail]}: FAIL', flush=True)
    else:
        with check('Postgres listener address selection'):
            require(verdict == b'pass')
    with check('Installer socket and DNS checks'):
        require(verdict == b'pass')


@contextlib.contextmanager
def observation():
    with check('Isolated bridge configuration'):
        source = program()
    with check('Project service scopes'):
        scopes = service_scopes()
    # Use a separate session so cancellation cannot interrupt cleanup. Keep
    # a hard deadline even if the caller exits without running its finally.
    with check('Launch observer'):
        probe = sp.Popen(['sudo', '-n', '/usr/bin/timeout', '--preserve-status', '-k', '5', '360',
                          '/usr/bin/bpftrace', '-q', '-B', 'line', '-e', source, SLICE, *scopes],
                         stdout=sp.PIPE, stderr=sp.DEVNULL, start_new_session=True)

    def expect(marker):
        require(select.select([probe.stdout], [], [], 30)[0])
        require(probe.stdout.readline().strip() == marker)

    try:
        with check('Observer readiness'):
            expect(b'ready')
        with check('Run isolated controls'):
            run('docker', 'run', '--rm', '--pull', 'never', '--network', PROJECT + '_data',
                '--cgroup-parent', SLICE, '--cap-drop', 'ALL', '--log-driver', 'none',
                '--security-opt', 'no-new-privileges', '--entrypoint', '/usr/local/searxng/.venv/bin/python',
                image('searxng'), '-c', CONTROL, timeout=15)
        with check('Observer control detection'):
            expect(b'armed')
        yield
        with check('Observer stayed active'):
            require(probe.poll() is None)
    finally:
        with check('Stop observer'):
            if probe.poll() is None:
                # Only this unreaped child; sudo relays TERM to the bounded probe.
                run('sudo', '-n', '/usr/bin/kill', '-TERM', str(probe.pid), timeout=5)
            output, _ = probe.communicate(timeout=15)
    check_verdict(probe.returncode, output)


def healthy(version):
    # Validate actual placement, image IDs and health, including after restart.
    ids = run(*COMPOSE, 'ps', '-aq').split()
    require(len(ids) == len(SERVICES))
    started = {}
    for row in run('docker', 'inspect', '-f', '{{index .Config.Labels "com.docker.compose.service"}} '
                   '{{.State.Health.Status}} {{.State.Pid}} {{.State.StartedAt}} {{.Image}} {{.RestartCount}}',
                   *ids).splitlines():
        service, status, pid, since, digest, restarts = row.split()
        require(status == 'healthy' and restarts == '0')
        require(Path(f'/proc/{int(pid)}/cgroup').read_text().startswith(f'0::/{SLICE}/docker-'))
        if service in IMAGES:
            require(digest == run('docker', 'image', 'inspect', '-f', '{{.Id}}', image(service, version)))
        started[service] = since
    require(set(started) == set(SERVICES))
    return started


def api(path, token=None, body=None, method='GET'):
    headers = {'Authorization': 'Bearer ' + token} if token else {}
    if body is not None:
        headers['Content-Type'] = 'application/json'
        body = json.dumps(body)
    with contextlib.closing(http.client.HTTPConnection('127.0.0.1', 8080, timeout=30)) as conn:
        conn.request(method, '/api/' + path, body, headers)
        response = conn.getresponse()
        require(response.status in (200, 201))
        return json.load(response)


def login(account, fresh):
    if fresh:
        with check('Create synthetic administrator'):
            api('setup/admin', body=account, method='POST')
    with check('Synthetic login'):
        token = api('auth/login', body=account, method='POST')['accessToken']
    with check('Default search setting' if fresh else 'Retained search setting'):
        require(api('admin/mcp-docs', token)['enabled'] is (not fresh))
    return token


def enable(token):
    with check('Enable search'):
        api('admin/mcp-docs', token, {'enabled': True}, 'PUT')
        require(api('admin/mcp-docs', token)['enabled'] is True)


def search(token):
    # Check the actual sidecar cache, not just the admin route's HTTP status.
    with check('Search cache configuration'):
        password, = [line.split('=', 1)[1] for line in Path('.env').read_text().splitlines()
                     if line.startswith('REDIS_PASSWORD=')]
        require(password)

    def cached():
        return run(*COMPOSE, 'exec', '-T', '-e', 'REDISCLI_AUTH', 'redis', 'redis-cli',
                   '--scan', '--pattern', 'mcp:docs:search:*', env=dict(os.environ, REDISCLI_AUTH=password))

    with check('Empty search cache'):
        require(not cached())
    with check('Live search request'):
        result = api('admin/searxng/test', token, method='POST')
        require(result['ok'] is True)
    with check('Nonempty live search'):
        require(result['resultCount'] > 0)
    with check('Search cache populated'):
        require(cached())


def fresh_install(account):
    with observation():
        start = time.monotonic()
        with check('Start fresh installation'):
            run(*COMPOSE, *UP, '--no-recreate')
        with check('Initial health, scope and images'):
            before = healthy(PROJECT)
        token = login(account, fresh=True)
        with check('Restart search service'):
            run(*COMPOSE, 'restart', 'searxng')
            run(*COMPOSE, *UP, '--no-recreate')
        with check('Complete observation window'):
            time.sleep(max(30, 150 - (time.monotonic() - start)))
        with check('Post-restart health, scope and images'):
            after = healthy(PROJECT)
            require({s for s in SERVICES if before[s] != after[s]} == {'searxng'})
        with check('Search still disabled'):
            require(api('admin/mcp-docs', token)['enabled'] is False)
    enable(token)
    search(token)
    with check('Live opt-in without restart'):
        require(healthy(PROJECT) == after)


def upgrade(account):
    with check('Start previous release'):
        install(PREVIOUS)
        run(*COMPOSE, *UP)
        healthy(PREVIOUS)
    enable(login(account, fresh=True))
    with check('Upgrade enabled installation'):
        install(PROJECT)
        run(*COMPOSE, *UP)
        healthy(PROJECT)
    search(login(account, fresh=False))
    print('Enabled upgrade: PASS', flush=True)


def main():
    with check('Hosted Linux and Docker prerequisites'):
        require(os.environ.get('GITHUB_ACTIONS') == 'true' and os.environ.get('RUNNER_OS') == 'Linux')
        require(run('docker', 'info', '-f', '{{.CgroupDriver}}:{{.CgroupVersion}}') == 'systemd:2')
    account = {'username': 'smokeadmin', 'password': secrets.token_hex(20) + 'aB1!'}
    with tempfile.TemporaryDirectory() as directory, contextlib.chdir(directory):
        try:
            build()
            fresh_install(account)
            with check('Remove fresh installation'):
                run(*COMPOSE, 'down', '-v')
            upgrade(account)
        finally:
            try:
                if Path('check.yml').exists():
                    with check('Remove installer resources'):
                        run(*COMPOSE, 'down', '-v')
            finally:
                sp.run(['docker', 'image', 'rm', *map(image, IMAGES)], stdout=sp.DEVNULL, stderr=sp.DEVNULL)


if __name__ == '__main__':
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        main()
    except (Exception, KeyboardInterrupt):
        raise SystemExit('Installer integration: FAIL') from None
