import argparse
import asyncio
import fcntl
import hashlib
import json
import os
import shutil
import signal
import sys
import tempfile
import time
from contextlib import AsyncExitStack
from pathlib import Path

from aiohttp import ClientSession, web

HERE = Path(__file__).resolve().parent
RUNNER = HERE.parents[1] / 'skills-seed/browse/runner.py'
ENV = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'}
CAGE = ['bwrap', '--unshare-all', '--new-session', '--die-with-parent', '--clearenv',
        '--ro-bind', '/usr', '/usr', '--tmpfs', '/usr/local', '--symlink', 'usr/lib', '/lib',
        '--symlink', 'usr/lib', '/lib64', '--symlink', 'usr/bin', '/bin', '--proc', '/proc',
        '--dev', '/dev', '--tmpfs', '/dev/shm', '--tmpfs', '/tmp', '--dir', '/home/guest',
        '--setenv', 'HOME', '/home/guest', '--setenv', 'PATH', '/usr/bin', '--setenv', 'LANG', 'C.UTF-8',
        '--ro-bind-try', '/etc/fonts', '/etc/fonts', '--ro-bind-try', '/etc/ssl/certs', '/etc/ssl/certs',
        '--chdir', '/home/guest']
CHROME = '''set -eu
Xvnc :1 -geometry 1280x800 -depth 24 -SecurityTypes None -rfbport -1 -rfbunixpath /io/view -nolisten tcp -localhost &
xvnc=$!
socat TCP-LISTEN:3128,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/proxy &
socat UNIX-LISTEN:/io/cdp,fork TCP:127.0.0.1:9222 &
while [ ! -S /tmp/.X11-unix/X1 ]; do kill -0 "$xvnc" || exit 1; sleep .05; done
exec chromium --no-first-run --no-default-browser-check --disable-background-networking --disable-sync --disable-component-update --disable-quic --user-data-dir=/tmp/profile --proxy-server=http://127.0.0.1:3128 '--proxy-bypass-list=<-loopback>' --remote-debugging-address=127.0.0.1 --remote-debugging-port=9222 --window-position=0,0 --window-size=1280,800 about:blank'''
DRIVE = '''set -eu
socat TCP-LISTEN:9222,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/cdp &
socat TCP-LISTEN:8123,bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:/broker &
exec "$@"'''


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()[:32]


async def socket_ready(path, proc):
    while not path.is_socket():
        if proc.returncode is not None:
            raise RuntimeError(f'local browser dependency exited with status {proc.returncode}')
        await asyncio.sleep(.05)


async def stop(proc):
    if proc.returncode is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        await proc.wait()


async def serve(app, path):
    runner = web.AppRunner(app, access_log=None, handler_cancellation=True)
    await runner.setup()
    await web.UnixSite(runner, str(path)).start()
    return runner


async def main(a):
    if os.getuid() == 0:
        raise SystemExit('run as an unprivileged user')
    os.umask(0o077)
    root = a.directory.resolve(strict=True)
    if root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077:
        raise SystemExit('socket directory must be owned by this user and mode 0700')
    sid = digest(a.session)
    directory = root / digest(json.dumps([a.tenant, a.owner, sid], ensure_ascii=False, separators=(',', ':')))
    directory.mkdir()
    async with AsyncExitStack() as stack:
        stack.callback(shutil.rmtree, directory)
        private = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix='qm-browser-')))
        x11 = private / 'x11'
        x11.mkdir()
        io = private / 'io'
        io.mkdir()
        files = private / 'uploads'
        files.mkdir()
        if a.file:
            for f in a.file:
                if not f.is_file() or ',' in f.name or (files / f.name).exists():
                    raise ValueError('select distinct regular upload files without commas')
                shutil.copyfile(f, files / f.name)
        lockfile = private / 'driver'
        lockfile.touch()
        finished = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in [signal.SIGTERM, signal.SIGINT]:
            loop.add_signal_handler(sig, finished.set)
        display = ()
        policy = None
        token = None
        http = await stack.enter_async_context(ClientSession())

        async def broker(req):
            if not token:
                raise web.HTTPForbidden()
            async with http.post(a.model_url, data=await req.read(), allow_redirects=False,
                                 headers={'content-type': 'application/json', 'x-agent-capability': token}) as reply:
                return web.Response(status=reply.status, body=await reply.read(), content_type='application/json')

        broker_app = web.Application(client_max_size=16 * 1024 * 1024)
        broker_app.router.add_post('/v1/browser-model/chat/completions', broker)
        stack.push_async_callback((await serve(broker_app, private / 'broker')).cleanup)

        async def child(*args, env=ENV, **kwargs):
            p = await asyncio.create_subprocess_exec(*map(str, args), env=env, start_new_session=True, **kwargs)
            stack.push_async_callback(stop, p)
            return p

        async def start_display(grant):
            proxy = await child(shutil.which('node'), HERE/'egress.mjs', private/'proxy', a.egress_proxy,
                                stdin=asyncio.subprocess.PIPE)
            proxy.stdin.write(json.dumps({'token': grant['egressToken'], 'expires': grant['expires']}).encode() + b'\n')
            await proxy.stdin.drain()
            proxy.stdin.close()
            await socket_ready(private/'proxy', proxy)
            browser = await child(*CAGE, '--bind', io, '/io', '--ro-bind', private/'proxy', '/proxy',
                                  '--bind', x11, '/tmp/.X11-unix', '--ro-bind', files, '/uploads',
                                  '--setenv', 'DISPLAY', ':1', '/bin/sh', '-c', CHROME)
            await socket_ready(io/'view', browser)
            viewer = await child(Path(sys.executable).parent/'websockify', '--unix-listen', directory/'viewer.sock',
                                 '--unix-target', io/'view', '--auth-plugin', 'driver_lock.Viewer', '--auth-source', lockfile,
                                 env={**ENV, 'PYTHONPATH': str(HERE), 'PYTHONDONTWRITEBYTECODE': '1'})
            await socket_ready(directory/'viewer.sock', viewer)
            return proxy, browser, viewer

        def display_ready():
            return display and not finished.is_set() and all(p.returncode is None for p in display)

        async def run(req):
            nonlocal display, token, policy
            grant = await req.json()
            if grant['expires'] <= time.time() * 1000:
                return web.json_response({'error': 'grant expired'}, status=403)
            with lockfile.open('rb') as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return web.json_response({'error': 'human or agent already controls this browser; disconnect or finish first'}, status=409)
                if display and policy != grant['policy']:
                    finished.set()
                    return web.json_response({'error': 'egress policy changed; start a fresh worker'}, status=409)
                if not display and not finished.is_set():
                    lifetime = max(0, grant['expires'] / 1000 - time.time())
                    loop.call_later(lifetime, finished.set)
                    try:
                        async with asyncio.timeout(lifetime):
                            display = await start_display(grant)
                            policy = grant['policy']
                    finally:
                        if not display:
                            finished.set()
                if not display_ready():
                    finished.set()
                    raise web.HTTPServiceUnavailable(text='local browser stopped')
                if not grant.get('task'):
                    return web.json_response({'outcome': 'ready'})
                token = grant['token']
                venv = Path(sys.prefix)
                base = Path(sys.base_prefix)
                binds = ['--ro-bind', venv, venv]
                if base != Path('/usr'):
                    binds += ['--ro-bind', base, Path(sys._base_executable).parent.parent]
                params = {'BROWSE_LAB_MODEL': grant['model'], 'BROWSE_LAB_MODEL_TOKEN': 'local-broker',
                          'BROWSE_LAB_BASE_URL': 'http://127.0.0.1:8123/v1/browser-model',
                          'BROWSER_USE_LOGGING_LEVEL': 'error',
                          'ANONYMIZED_TELEMETRY': 'false', 'BROWSER_USE_CLOUD_SYNC': 'false', 'QM_LOCAL_BROWSER': '1',
                          'BROWSE_FILES': ','.join('/uploads/' + f.name for f in files.iterdir())}
                proc = await asyncio.create_subprocess_exec(*map(str, [*CAGE, *binds, '--ro-bind', io/'cdp', '/cdp',
                    '--ro-bind', private/'broker', '/broker', '--ro-bind', files, '/uploads', '--ro-bind', RUNNER, '/runner.py',
                    *[i for k, v in params.items() for i in ['--setenv', k, v]], '/bin/sh', '-c', DRIVE, 'drive',
                    sys.executable, '/runner.py', '-', 'http://127.0.0.1:9222']), env=ENV, stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL, start_new_session=True)
                try:
                    proc.stdin.write(grant['task'].encode())
                    await proc.stdin.drain()
                    proc.stdin.close()
                    last = None
                    async for line in proc.stdout:
                        if line.startswith(b'{'):
                            last = line
                    if await proc.wait() or not last:
                        return web.json_response({'error': 'browser runner failed', 'exitCode': proc.returncode}, status=502)
                    return web.json_response(json.loads(last))
                finally:
                    token = None
                    await stop(proc)

        async def read_display(req):
            if not display_ready():
                raise web.HTTPNotFound()
            if req.path == '/ready':
                return web.Response(status=204)
            proc = await asyncio.create_subprocess_exec(*CAGE, '--ro-bind', str(x11), '/tmp/.X11-unix',
                '--setenv', 'DISPLAY', ':1', 'import', '-silent', '-window', 'root', 'jpeg:-',
                env=ENV, stdout=asyncio.subprocess.PIPE, start_new_session=True)
            try:
                image, _ = await proc.communicate()
                if proc.returncode or not image:
                    raise web.HTTPBadGateway(text='display capture failed')
                return web.Response(body=image, content_type='image/jpeg')
            finally:
                await stop(proc)

        app = web.Application()
        app.router.add_post('/run', run)
        app.router.add_get('/ready', read_display)
        app.router.add_get('/preview', read_display)
        stack.push_async_callback((await serve(app, directory/'agent.sock')).cleanup)
        print(f'Waiting for QM session {sid}', flush=True)
        await finished.wait()


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    for flag in ['tenant', 'owner', 'session', 'egress-proxy', 'model-url']:
        p.add_argument('--' + flag, required=True)
    p.add_argument('--directory', type=Path, required=True)
    p.add_argument('--file', type=Path, action='append')
    asyncio.run(main(p.parse_args()))
