import asyncio
import hmac
import os
import time

import jwt
from aiohttp import ClientSession, WSServerHandshakeError, WSMsgType


async def test_controller():
    url = f"http://127.0.0.1:{os.environ['PORT']}"
    key = hmac.digest(os.environ['VIEWER_IDENTITY_KEY'].encode(), b'linux-desktop', 'sha256').hex()

    def headers(lifetime):
        claims = {'p': os.environ['QM_DESKTOP_OWNER'], 'exp': int(time.time() * 1000) + lifetime}
        return {'x-portal-identity': jwt.encode(claims, key)}

    async with ClientSession(headers=headers(60000)) as client:
        async def input(body, status):
            async with client.post(url + '/input', json=body) as reply:
                assert reply.status == status, (reply.status, await reply.text())
                if body['action'] == 'screen':
                    assert reply.content_type == 'image/jpeg' and reply.headers['Cache-Control'] == 'no-store'
                    assert (await reply.read()).startswith(b'\xff\xd8')

        async def claim():
            return await client.ws_connect(url + '/websockify', protocols=['binary'])

        first, second = await asyncio.gather(claim(), claim(), return_exceptions=True)
        if isinstance(first, Exception):
            first, second = second, first
        assert isinstance(second, WSServerHandshakeError) and second.status == 409
        assert (await first.receive_bytes()).startswith(b'RFB ')
        await input({'action': 'keys', 'chords': [['shift']]}, 409)
        await input({'action': 'pointer', 'x': 0, 'y': 0}, 409)
        await input({'action': 'screen'}, 200)
        await first.close()
        async with client.ws_connect(url + '/websockify', headers=headers(500), protocols=['binary']) as expiring:
            assert (await expiring.receive_bytes()).startswith(b'RFB ')
            assert (await expiring.receive(timeout=3)).type == WSMsgType.CLOSE
        await input({'action': 'key', 'keys': ['shift']}, 200)


if __name__ == '__main__':
    asyncio.run(test_controller())
