import argparse
import json
import os
import string
import sys
import urllib.error
import urllib.request
import uuid
from pathlib import Path

CHORDS_PER_REQUEST = 128


def chord(char):
    if char in string.ascii_lowercase + string.digits:
        return [char]
    if char in string.ascii_uppercase:
        return ['shift', char.lower()]
    plain = "`-=[]\\;',./"
    shifted = '~_+{}|:"<>?'
    names = ['grave_accent', 'minus', 'equal', 'bracket_left', 'bracket_right', 'backslash',
             'semicolon', 'apostrophe', 'comma', 'dot', 'slash']
    if char in plain:
        return [names[plain.index(char)]]
    if char in shifted:
        return ['shift', names[shifted.index(char)]]
    if char in '!@#$%^&*()':
        return ['shift', '1234567890'['!@#$%^&*()'.index(char)]]
    return [{' ': 'spc', '\n': 'ret', '\t': 'tab'}[char]]


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Interact with your private QM Linux guest')
    parser.add_argument('app', type=uuid.UUID)
    commands = parser.add_subparsers(dest='action', required=True)
    commands.add_parser('screen').add_argument('file', type=Path)
    commands.add_parser('key').add_argument('keys', nargs='+')
    commands.add_parser('type').add_argument('text')
    pointer = commands.add_parser('pointer')
    pointer.add_argument('x', type=int)
    pointer.add_argument('y', type=int)
    pointer.add_argument('--click', action='store_true')
    args = parser.parse_args()
    url = f"{os.environ['AGENT_API_URL'].rstrip('/')}/v1/apps/{args.app}/linux-desktop"
    headers = {'x-agent-capability': os.environ['AGENT_API_TOKEN'], 'content-type': 'application/json'}

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, hdrs, newurl):
            return None

    client = urllib.request.build_opener(NoRedirect)
    def send(body):
        request = urllib.request.Request(url, json.dumps(body).encode(), headers)
        try:
            with client.open(request, timeout=15) as response:
                return response.read()
        except urllib.error.HTTPError as error:
            with error:
                detail = error.read(2048).decode(errors='replace').strip()
            sys.exit(f'HTTP {error.code}: {detail or error.reason}')

    if args.action == 'screen':
        args.file.write_bytes(send({'action': 'screen'}))
    elif args.action == 'key':
        send({'action': 'key', 'keys': args.keys})
    elif args.action == 'pointer':
        send({'action': 'pointer', 'x': args.x, 'y': args.y, 'click': args.click})
    else:
        try:
            keys = [chord(c) for c in args.text]
        except KeyError:
            sys.exit('Only printable US keyboard characters, tabs and newlines are supported.')
        for start in range(0, len(keys), CHORDS_PER_REQUEST):
            send({'action': 'keys', 'chords': keys[start:start + CHORDS_PER_REQUEST]})
