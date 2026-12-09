"""A TLS proxy between an agent CLI and the stack's Server that turns chosen live-feed changes into an unknown kind.

A real Server only sends kinds every client of its version knows, so a feed kind from a newer Server has to be
made up. The proxy serves the CLI with a certificate from its own authority, forwards every request to the real
Server over the identity's own client certificate, and passes every reply through unchanged except the agent
SSE feed (`/v2/agent/changes` as `text/event-stream`): the first event whose data contains one of `triggers`
has its `event:` name replaced by `kind`, keeping its id and data. Each trigger is rewritten once, so if the
CLI later asks for that change again it arrives as the real change it is.

Every request is sent upstream with `Connection: close`, and the feed is passed back without chunking, ended by
the connection closing.
"""
import os, re, socket, ssl, subprocess, threading


def make_authority(directory, names):
    """A certificate authority and a server certificate for `names`; returns (ca.pem, server.pem, server.key)."""
    os.makedirs(directory, exist_ok=True)
    ca_key, ca, key, csr, cert = (os.path.join(directory, n) for n in ("ca.key", "ca.pem", "server.key", "server.csr", "server.pem"))
    ext = os.path.join(directory, "server.ext")
    alt = ",".join(f"IP:{n}" if re.fullmatch(r"[0-9.]+", n) else f"DNS:{n}" for n in names)
    with open(ext, "w") as f:
        f.write(f"basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n"
                f"subjectAltName={alt}\n")
    run = lambda *a: subprocess.run(a, check=True, capture_output=True)
    run("openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "2",
        "-subj", "/CN=mixed-version proxy CA", "-keyout", ca_key, "-out", ca,
        "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign")
    run("openssl", "req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-subj", f"/CN={names[0]}",
        "-keyout", key, "-out", csr)
    run("openssl", "x509", "-req", "-in", csr, "-CA", ca, "-CAkey", ca_key, "-CAcreateserial", "-days", "2",
        "-extfile", ext, "-out", cert)
    return ca, cert, key


class FeedProxy:
    def __init__(self, cert, key, upstream, sni, upstream_ctx, kind, triggers, log):
        self.listen_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.listen_ctx.load_cert_chain(cert, key)
        self.upstream, self.sni, self.upstream_ctx = upstream, sni, upstream_ctx
        self.kind, self.triggers, self.log = kind, list(triggers), log
        self.feed_opens = 0
        self.rewritten = []           # (trigger, event id) of each change sent as the unknown kind
        self.lock = threading.Lock()
        self.sock = socket.create_server(("127.0.0.1", 0))
        self.port = self.sock.getsockname()[1]
        threading.Thread(target=self._accept, daemon=True).start()

    def say(self, text):
        with self.lock, open(self.log, "a") as f:
            f.write(f"proxy: {text}\n")

    def _accept(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            threading.Thread(target=self._serve, args=(conn,), daemon=True).start()

    def close(self):
        self.sock.close()

    def _serve(self, raw):
        try:
            down = self.listen_ctx.wrap_socket(raw, server_side=True)
            rd = down.makefile("rb")
            line = rd.readline()
            if not line:
                return
            method, path, _ = line.decode("latin-1").split(" ", 2)
            headers = []
            while True:
                h = rd.readline()
                if h in (b"\r\n", b"\n", b""):
                    break
                name, _, value = h.decode("latin-1").partition(":")
                headers.append((name.strip(), value.strip()))
            length = int(next((v for n, v in headers if n.lower() == "content-length"), "0") or 0)
            body = rd.read(length) if length else b""
            headers = [(n, v) for n, v in headers if n.lower() not in ("connection", "keep-alive")] + [("Connection", "close")]
            up = self.upstream_ctx.wrap_socket(socket.create_connection(self.upstream, 30), server_hostname=self.sni)
            up.sendall(f"{method} {path} HTTP/1.1\r\n".encode() + "".join(f"{n}: {v}\r\n" for n, v in headers).encode() + b"\r\n" + body)
            ur = up.makefile("rb")
            status = ur.readline()
            rheaders = []
            while True:
                h = ur.readline()
                if h in (b"\r\n", b"\n", b""):
                    break
                name, _, value = h.decode("latin-1").partition(":")
                rheaders.append((name.strip(), value.strip()))
            get = lambda k: next((v for n, v in rheaders if n.lower() == k), "")
            sse = path.startswith("/v2/agent/changes") and get("content-type").startswith("text/event-stream")
            self.say(f"{method} {path} -> {status.decode('latin-1').strip()}{' (agent SSE feed)' if sse else ''}")
            if not sse:
                down.sendall(status + b"".join(f"{n}: {v}\r\n".encode() for n, v in rheaders) + b"\r\n")
                while chunk := ur.read1(65536):
                    down.sendall(chunk)
                return
            with self.lock:
                self.feed_opens += 1
            keep = [(n, v) for n, v in rheaders if n.lower() not in ("transfer-encoding", "content-length", "connection")]
            down.sendall(status + b"".join(f"{n}: {v}\r\n".encode() for n, v in keep + [("Connection", "close")]) + b"\r\n")
            self._feed(ur, down, get("transfer-encoding").lower() == "chunked")
        except (OSError, ValueError) as error:
            self.say(f"connection ended: {type(error).__name__}: {error}")
        finally:
            try:
                raw.close()
            except OSError:
                pass

    def _feed(self, ur, down, chunked):
        def body():
            if not chunked:
                while chunk := ur.read1(65536):
                    yield chunk
                return
            while True:
                size = int(ur.readline().split(b";")[0].strip() or b"0", 16)
                if size == 0:
                    return
                yield ur.read(size)
                ur.readline()

        buf = b""
        for chunk in body():
            buf += chunk
            while True:
                m = re.search(rb"\r?\n\r?\n", buf)
                if not m:
                    break
                block, buf = buf[:m.end()], buf[m.end():]
                done = {t for t, _ in self.rewritten}
                hit = next((t for t in self.triggers if t not in done and t.encode() in block), None)
                if hit and re.search(rb"^event:", block, re.M):
                    block = re.sub(rb"^event:[^\r\n]*", f"event: {self.kind}".encode(), block, count=1, flags=re.M)
                    ident = re.search(rb"^id:\s*(\d+)", block, re.M)
                    self.rewritten.append((hit, int(ident.group(1)) if ident else None))
                    self.say(f"sent the change for {hit!r} as {self.kind}: {block!r}")
                down.sendall(block)
