# Proxy de saída do agente (Hermes/OpenClaw Kubernetes). Só aceita CONNECT (HTTPS) para hosts da lista.
# Não abre o TLS: vê apenas o nome do host e a porta pedidos. Cada tentativa vai para /tmp/egress/events.log.
# Lista: o mais novo entre /tmp/egress/allow.txt (empurrada pelo Paperclip na hora) e /etc/egress/allow.txt (Secret).
# Linhas: "exact <host> <porta>", "suffix <dominio> <porta>", "cidr <rede> <porta>".
import asyncio, ipaddress, json, os, sys, time

LIVE, BASE, LOG = "/tmp/egress/allow.txt", "/etc/egress/allow.txt", "/tmp/egress/events.log"
MAX_LOG = 512 * 1024
_rules = {"key": None, "list": []}


def load_rules():
    # Usa o arquivo mais novo: o empurrado na hora (/tmp) ou o do Secret (vale após reinícios).
    best = None
    for path in (LIVE, BASE):
        try:
            st = os.stat(path)
        except FileNotFoundError:
            continue
        if best is None or st.st_mtime_ns > best[1].st_mtime_ns:
            best = (path, st)
    if best is None:
        return []
    path, st = best
    key = (path, st.st_mtime_ns, st.st_size)
    if _rules["key"] != key:
        rules = []
        with open(path, encoding="utf-8") as f:
            for line in f:
                parts = line.split()
                if len(parts) != 3 or not parts[2].isdigit():
                    continue
                kind, value, port = parts[0], parts[1].lower(), int(parts[2])
                if kind == "cidr":
                    try:
                        value = ipaddress.ip_network(value, strict=False)
                    except ValueError:
                        continue
                elif kind not in ("exact", "suffix"):
                    continue
                rules.append((kind, value, port))
        _rules["key"], _rules["list"] = key, rules
    return _rules["list"]


def allowed(host, port):
    host = host.lower().rstrip(".")
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        ip = None
    for kind, value, p in load_rules():
        if p != port:
            continue
        if ip is not None:
            if kind == "cidr" and ip in value:
                return True
        elif kind == "exact" and host == value:
            return True
        elif kind == "suffix" and host.endswith("." + value):
            return True
    return False


def record(host, port, ok, reason=""):
    line = json.dumps({"t": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "host": host[:253],
                       "port": port, "ok": ok, "reason": reason}, ensure_ascii=False)
    print(line, flush=True)
    try:
        if os.path.exists(LOG) and os.path.getsize(LOG) > MAX_LOG:
            with open(LOG, "rb") as f:
                f.seek(-MAX_LOG // 2, os.SEEK_END)
                tail = f.read().split(b"\n", 1)[-1]
            with open(LOG, "wb") as f:
                f.write(tail)
        with open(LOG, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except OSError:
        pass


async def pipe(reader, writer):
    try:
        while True:
            data = await reader.read(65536)
            if not data:
                break
            writer.write(data)
            await writer.drain()
    except (ConnectionError, asyncio.CancelledError, OSError):
        pass
    finally:
        try:
            writer.close()
        except Exception:
            pass


async def reply(writer, status):
    writer.write(f"HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".encode())
    try:
        await writer.drain()
    finally:
        writer.close()


async def handle(reader, writer):
    try:
        request = (await asyncio.wait_for(reader.readline(), 15)).decode("latin-1").strip()
        while True:
            line = await asyncio.wait_for(reader.readline(), 15)
            if line in (b"\r\n", b"\n", b""):
                break
    except Exception:
        writer.close()
        return
    parts = request.split()
    if len(parts) < 2:
        return await reply(writer, "400 Bad Request")
    method, target = parts[0].upper(), parts[1]
    if method != "CONNECT":
        # HTTP sem TLS não é permitido: registra o host pedido e recusa.
        host = target.split("//", 1)[-1].split("/", 1)[0].rsplit(":", 1)[0] if "//" in target else target
        record(host, 80, False, "http")
        return await reply(writer, "403 Forbidden")
    host, _, port = target.rpartition(":")
    host = host.strip("[]")
    if not host or not port.isdigit():
        return await reply(writer, "400 Bad Request")
    port = int(port)
    if not allowed(host, port):
        record(host, port, False, "fora da lista")
        return await reply(writer, "403 Forbidden")
    try:
        up_reader, up_writer = await asyncio.wait_for(asyncio.open_connection(host, port), 15)
    except Exception as e:
        record(host, port, False, f"falha: {type(e).__name__}")
        return await reply(writer, "502 Bad Gateway")
    record(host, port, True)
    writer.write(b"HTTP/1.1 200 Connection Established\r\n\r\n")
    await writer.drain()
    await asyncio.gather(pipe(reader, up_writer), pipe(up_reader, writer))


async def main():
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    server = await asyncio.start_server(handle, "0.0.0.0", 3128)
    print(json.dumps({"t": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "start": True}), flush=True)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
