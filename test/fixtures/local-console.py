"""Optional Linux/macOS PTY replay. Literal Ctrl+C at real npm start; no private transcript."""
import json, os, pathlib, pty, re, secrets, select, shutil, signal, socket, subprocess, tempfile, time
import urllib.request as http

repo = pathlib.Path(__file__).resolve().parents[2]
with tempfile.TemporaryDirectory(prefix='wa private console ') as root:
    p = pathlib.Path(root)
    (p / 'config').mkdir()
    for name in ('owner.example.json', 'countries.json'):
        shutil.copyfile(repo / 'config' / name, p / 'config' / name)
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        port = s.getsockname()[1]
    env = dict(PATH=os.environ['PATH'], HOME=root, DRY_RUN='1', ENV_FILE=str(p / 'unused.env'),
               PLATFORM_ENABLED='1', PLATFORM_PORT=str(port))
    (p / 'package.json').write_text(json.dumps({'private': True, 'scripts': {
        'start': 'node "' + str(repo / 'src/index.js') + '"',
        'local:procs': 'node "' + str(repo / 'scripts/local-processes.js') + '" procs'}}))
    child, tty = pty.fork()
    if not child:
        os.chdir(root)
        os.execvpe('npm', ['npm', '--silent', 'start'], env)
    alive = True
    try:
        deadline = time.monotonic() + 20
        out = b''
        while time.monotonic() < deadline and not re.search(rb'#login=([\w-]+)[\r\n]', out):
            if select.select([tty], [], [], 1)[0]:
                out += os.read(tty, 8192)
        match = re.search(rb'#login=([\w-]+)[\r\n]', out)
        assert match, 'private login did not appear'
        origin = 'http://127.0.0.1:' + str(port)
        cookie, csrf = '', ''

        def request(op, body=None):
            global cookie
            req = http.Request(origin + '/api/platform/local/' + op,
                               data=None if body is None else json.dumps(body).encode(), headers={
                'Content-Type': 'application/json', 'Origin': origin, 'Cookie': cookie, 'X-Platform-CSRF': csrf})
            with http.urlopen(req, timeout=8) as response:
                if response.headers.get('set-cookie'):
                    cookie = response.headers['set-cookie'].split(';')[0]
                return json.load(response)

        request('exchange', {'ticket': match[1].decode()})
        csrf = request('me')['csrf']
        request('password', {'password': secrets.token_hex(24)})
        csrf = request('me')['csrf']
        request('start', {})
        deadline = time.monotonic() + 20
        while not (p / 'data/assistant.db').exists() and time.monotonic() < deadline:
            time.sleep(.05)
        assert (p / 'data/assistant.db').exists(), 'real dry worker not initialized'
        inventory = subprocess.check_output(['npm', '--silent', 'run', 'local:procs'], cwd=root, env=env)
        pids = [int(s) for s in re.findall(rb'PID: (\d+)', inventory)]
        assert len(set(pids)) == 3 and pids[0] == child, 'npm, controller and worker not identified'
        os.write(tty, b'\x03')  # terminal driver delivers SIGINT to its foreground process group
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            if os.waitpid(child, os.WNOHANG)[0]:
                alive = False
                break
            time.sleep(.05)
        assert not alive, 'npm did not exit on Ctrl+C'
        for pid in pids:
            try:
                os.kill(pid, 0)
                raise AssertionError('a recorded process survived Ctrl+C')
            except ProcessLookupError:
                pass
        for name in ['sessions/session.lock', '.local-control/runtime/session.lock',
                     '.local-control/runtime/worker.json', '.local-control/runtime/commands.json']:
            assert not (p / name).exists(), 'runtime record survived shutdown'
        print('PASS: literal Ctrl+C at npm start; npm, controller, real dry worker and both locks gone.')
    finally:
        os.close(tty)
        if alive:
            try:
                os.killpg(child, signal.SIGTERM)
            except ProcessLookupError:
                pass
            os.waitpid(child, 0)
