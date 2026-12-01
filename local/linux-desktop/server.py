import asyncio
import hmac
import io
import json
import os
import shutil
import subprocess
import tempfile
import time
from contextlib import asynccontextmanager, nullcontext
from pathlib import Path

import jwt
from aiohttp import WSMsgType, web
from PIL import Image

IMAGE = Path('/opt/qm-linux-desktop')
VIEWER = Path('/usr/share/novnc')
OWNER = os.environ['QM_DESKTOP_OWNER']
KEY = hmac.digest(os.environ['VIEWER_IDENTITY_KEY'].encode(), b'linux-desktop', 'sha256').hex()
DATA = Path(os.environ['DATA_DIR']) / 'linux-desktop'


@web.middleware
async def owner_only(request, handler):
    try:
        claims = jwt.decode(request.headers.get('x-portal-identity', ''), KEY, algorithms=['HS256'],
                            options={'require': ['p', 'exp'], 'verify_exp': False})
        if claims['p'] != OWNER or not isinstance(claims['exp'], int) or claims['exp'] <= time.time() * 1000:
            raise web.HTTPForbidden()
    except jwt.InvalidTokenError:
        raise web.HTTPForbidden()
    request['expires'] = claims['exp'] / 1000
    return await handler(request)


@asynccontextmanager
async def control(app):
    controller = app['controller']
    if controller.locked():
        raise web.HTTPConflict(text='desktop_control_busy')
    async with controller:
        yield


async def vnc(request):
    async with control(request.app):
        return await relay(request)


async def relay(request):
    reader, writer = await asyncio.open_unix_connection(request.app['runtime'] / 'vnc')
    ws = web.WebSocketResponse(protocols=['binary'])
    async def to_browser():
        while data := await reader.read(65536):
            await ws.send_bytes(data)
    async def to_guest():
        async for message in ws:
            if message.type != WSMsgType.BINARY:
                break
            writer.write(message.data)
            await writer.drain()
    try:
        await ws.prepare(request)
        pumps = [asyncio.create_task(to_browser()), asyncio.create_task(to_guest())]
        try:
            done, _ = await asyncio.wait(pumps, timeout=max(0, request['expires'] - time.time()),
                                         return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        finally:
            for task in pumps:
                task.cancel()
            await asyncio.gather(*pumps, return_exceptions=True)
    finally:
        writer.close()
        await writer.wait_closed()
    return ws


async def command(request):
    body = await request.json()
    action = body.get('action')
    runtime = request.app['runtime']
    async with nullcontext() if action == 'screen' else control(request.app), request.app['commands']:
        reader, writer = await asyncio.open_unix_connection(runtime / 'monitor')
        async def send(name, args=None):
            if request['expires'] <= time.time():
                raise web.HTTPForbidden(text='desktop_identity_expired')
            writer.write(json.dumps({'execute': name, 'arguments': args or {}}).encode() + b'\n')
            await writer.drain()
            while line := await reader.readline():
                reply = json.loads(line)
                if 'error' in reply:
                    raise web.HTTPBadRequest(text=reply['error']['desc'])
                if 'return' in reply:
                    return
            raise web.HTTPServiceUnavailable(text='Guest stopped')
        try:
            await reader.readline()
            await send('qmp_capabilities')
            if action == 'screen':
                frame = runtime / 'screen.ppm'
                await send('screendump', {'filename': str(frame)})
                with Image.open(frame) as image, io.BytesIO() as out:
                    image.save(out, format='JPEG', quality=90)
                    return web.Response(body=out.getvalue(), content_type='image/jpeg', headers={'Cache-Control': 'no-store'})
            if action in ('key', 'keys'):
                chords = [body.get('keys')] if action == 'key' else body.get('chords')
                if not isinstance(chords, list) or not chords or not all(
                    isinstance(chord, list) and chord and all(isinstance(key, str) for key in chord) for chord in chords
                ):
                    raise web.HTTPBadRequest(text='Expected nonempty key chords')
                for index, chord in enumerate(chords):
                    if index:
                        await asyncio.sleep(0.010)
                    events = [{'type': 'key', 'data': {'down': down, 'key': {'type': 'qcode', 'data': key}}}
                              for down, keys in ((True, chord), (False, reversed(chord))) for key in keys]
                    await send('input-send-event', {'events': events})
            elif action == 'pointer' and all(type(body.get(k)) is int and 0 <= body[k] <= 32767 for k in ('x', 'y')):
                events = [{'type': 'abs', 'data': {'axis': k, 'value': body[k]}} for k in ('x', 'y')]
                if body.get('click'):
                    events.extend({'type': 'btn', 'data': {'down': down, 'button': 'left'}} for down in (True, False))
                await send('input-send-event', {'events': events})
            else:
                raise web.HTTPBadRequest(text='Expected screen, key, keys or pointer')
            return web.json_response({'ok': True})
        finally:
            writer.close()
            await writer.wait_closed()


async def guest(app):
    if not DATA.exists():
        with tempfile.TemporaryDirectory(dir=DATA.parent) as stage:
            initial = Path(stage) / 'guest'
            initial.mkdir()
            for name in ('vmlinuz', 'initramfs', 'desktop.qcow2'):
                shutil.copyfile(IMAGE / name, initial / name)
            initial.rename(DATA)
    runtime = app['runtime']
    disk = DATA / 'desktop.qcow2'
    capacity = shutil.disk_usage(DATA).free // 512 * 512
    info = json.loads(subprocess.check_output(['qemu-img', 'info', '--output=json', '-f', 'qcow2', disk]))
    if capacity > info['virtual-size']:
        subprocess.run(['qemu-img', 'resize', '-f', 'qcow2', disk, str(capacity)], check=True)
    initramfs = runtime / 'initramfs'
    with initramfs.open('wb') as out:
        for archive in (DATA / 'initramfs', IMAGE / 'grow.cpio.gz'):
            with archive.open('rb') as source:
                shutil.copyfileobj(source, out)
    vm = await asyncio.create_subprocess_exec(
        'qemu-system-x86_64', '-accel', 'tcg', '-m', '256', '-smp', '1', '-nic', 'none',
        '-display', 'none', '-device', 'VGA,xres=1024,yres=768', '-usb', '-device', 'usb-tablet',
        '-drive', f'file={disk},if=virtio,format=qcow2,discard=unmap,detect-zeroes=unmap',
        '-kernel', str(DATA / 'vmlinuz'), '-initrd', str(initramfs),
        '-append', 'rdinit=/grow-root root=/dev/vda rootfstype=ext4 rootflags=noinit_itable console=tty0 consoleblank=0',
        '-serial', 'none', '-monitor', 'none',
        '-qmp', f'unix:{runtime}/monitor,server=on,wait=off', '-vnc', f'unix:{runtime}/vnc',
        env={'PATH': os.defpath}, stdin=asyncio.subprocess.DEVNULL)
    watch = asyncio.create_task(vm.wait())
    watch.add_done_callback(lambda _: os.kill(os.getpid(), 15))
    try:
        yield
    finally:
        if vm.returncode is None:
            vm.terminate()
        await watch


async def home(request):
    raise web.HTTPFound('/vnc.html?autoconnect=true&resize=scale&path=websockify')


if __name__ == '__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as runtime:
        app = web.Application(middlewares=[owner_only])
        app['runtime'] = Path(runtime)
        app['commands'] = asyncio.Lock()
        app['controller'] = asyncio.Lock()
        app.cleanup_ctx.append(guest)
        app.router.add_get('/', home)
        app.router.add_get('/websockify', vnc)
        app.router.add_post('/input', command)
        app.router.add_static('/', VIEWER)
        web.run_app(app, port=int(os.environ['PORT']), access_log=None)
