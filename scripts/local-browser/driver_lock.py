import fcntl
from websockify.auth_plugins import AuthenticationError, BasePlugin


class Viewer(BasePlugin):
    def authenticate(self, headers, target_host, target_port):
        lock = open(self.source, 'rb')
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            lock.close()
            raise AuthenticationError(response_code=409, response_msg='Browser is already being driven')
        self.lock = lock
