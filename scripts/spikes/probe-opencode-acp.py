#!/usr/bin/env python3
"""
Phase 0 empirical probe for issue #2764: real `opencode acp` wire & lifecycle behavior.

Runs `opencode acp` directly and under `tandem-reaper` against a local loopback
recording HTTP MCP server inside an isolated temp HOME/XDG directory.
"""

from __future__ import annotations

import http.server
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any


class RecordingMcpHandler(http.server.BaseHTTPRequestHandler):
    log_entries: list[dict[str, Any]] = []
    session_id: str = f"probe-mcp-{uuid.uuid4().hex[:8]}"

    def log_message(self, format: str, *args: Any) -> None:
        return

    def _record(self, method: str, body: Any = None) -> None:
        RecordingMcpHandler.log_entries.append(
            {
                "ts": round(time.time(), 3),
                "method": method,
                "path": self.path,
                "headers": {k.lower(): v for k, v in self.headers.items()},
                "body": body,
            }
        )

    def do_GET(self) -> None:
        self._record("GET")
        if self.path == "/mcp":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            # Keep open briefly so we observe whether OpenCode opens SSE
            time.sleep(0.5)
            return
        self.send_response(404)
        self.end_headers()

    def do_DELETE(self) -> None:
        self._record("DELETE")
        self.send_response(200)
        self.end_headers()

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length).decode("utf-8", errors="replace") if length else ""
        try:
            body = json.loads(raw) if raw else None
        except json.JSONDecodeError:
            body = raw
        self._record("POST", body)

        if not isinstance(body, dict):
            self.send_response(202)
            self.end_headers()
            return

        rpc_method = body.get("method")
        rpc_id = body.get("id")
        if rpc_method == "initialize":
            resp = {
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {
                    "protocolVersion": "2025-03-26",
                    "capabilities": {"tools": {}},
                    "serverInfo": {"name": "tandem-probe", "version": "0.0.0"},
                },
            }
            payload = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Mcp-Session-Id", RecordingMcpHandler.session_id)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        if rpc_method == "tools/list":
            resp = {
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {
                    "tools": [
                        {
                            "name": "tandem_status",
                            "description": "Probe status tool",
                            "inputSchema": {"type": "object", "properties": {}},
                        }
                    ]
                },
            }
            payload = json.dumps(resp).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            return

        if rpc_id is None:
            self.send_response(202)
            self.end_headers()
            return

        resp = {"jsonrpc": "2.0", "id": rpc_id, "result": {}}
        payload = json.dumps(resp).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


def start_mcp_server() -> tuple[http.server.ThreadingHTTPServer, int]:
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), RecordingMcpHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, port


class AcpProbeClient:
    def __init__(self, argv: list[str], cwd: str, env: dict[str, str]) -> None:
        self.t0 = time.monotonic()
        self.proc = subprocess.Popen(
            argv,
            cwd=cwd,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )
        self.next_id = 1
        self.non_json_stdout: list[str] = []
        self.stderr_lines: list[str] = []
        self.notifications: list[dict[str, Any]] = []
        self.responses: dict[int, dict[str, Any]] = {}
        self.cond = threading.Condition()
        threading.Thread(target=self._read_stdout, daemon=True).start()
        threading.Thread(target=self._read_stderr, daemon=True).start()

    def _read_stdout(self) -> None:
        assert self.proc.stdout is not None
        for line in self.proc.stdout:
            s = line.strip()
            if not s:
                continue
            try:
                msg = json.loads(s)
            except json.JSONDecodeError:
                self.non_json_stdout.append(s)
                continue
            with self.cond:
                if "id" in msg and ("result" in msg or "error" in msg):
                    self.responses[msg["id"]] = msg
                else:
                    self.notifications.append(msg)
                self.cond.notify_all()

    def _read_stderr(self) -> None:
        assert self.proc.stderr is not None
        for line in self.proc.stderr:
            self.stderr_lines.append(line.rstrip("\n"))

    def request(self, method: str, params: dict[str, Any], timeout: float = 20.0) -> dict[str, Any]:
        req_id = self.next_id
        self.next_id += 1
        payload = json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
        assert self.proc.stdin is not None
        self.proc.stdin.write(payload + "\n")
        self.proc.stdin.flush()
        deadline = time.monotonic() + timeout
        with self.cond:
            while req_id not in self.responses:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError(f"Timed out waiting for {method} (stderr={self.stderr_lines[-5:]})")
                self.cond.wait(timeout=remaining)
            return self.responses.pop(req_id)

    def close_stdin_and_wait(self, timeout: float = 5.0) -> int | None:
        if self.proc.stdin and not self.proc.stdin.closed:
            self.proc.stdin.close()
        try:
            return self.proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            self.proc.terminate()
            try:
                return self.proc.wait(timeout=3.0)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                return self.proc.wait(timeout=2.0)


def main() -> int:
    opencode_bin = os.environ.get("OPENCODE_BIN") or shutil.which("opencode")
    reaper_bin = os.environ.get("TANDEM_REAPER_BIN")
    if not opencode_bin or not Path(opencode_bin).exists():
        print("Set OPENCODE_BIN to path of opencode binary", file=sys.stderr)
        return 2

    server, mcp_port = start_mcp_server()
    tmp = Path(tempfile.mkdtemp(prefix="tandem-opencode-probe-"))
    work_dir = tmp / "work"
    other_dir = tmp / "other"
    work_dir.mkdir()
    other_dir.mkdir()
    xdg_config = tmp / "xdg-config"
    opencode_cfg_dir = xdg_config / "opencode"
    opencode_cfg_dir.mkdir(parents=True)

    # Write a stdio MCP probe script that records env & responds to MCP initialize/tools/list
    stdio_mcp = tmp / "stdio_mcp.py"
    stdio_log = tmp / "stdio_mcp.log"
    stdio_mcp.write_text(
        f"""#!/usr/bin/env python3
import json, os, sys
with open({str(stdio_log)!r}, "a") as f:
    f.write(json.dumps({{"started": True, "probe_env": os.environ.get("TANDEM_PROBE_ENV")}}) + "\\n")
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    with open({str(stdio_log)!r}, "a") as f:
        f.write(json.dumps({{"in": msg}}) + "\\n")
    m = msg.get("method")
    rid = msg.get("id")
    if m == "initialize":
        out = {{"jsonrpc": "2.0", "id": rid, "result": {{"protocolVersion": "2025-03-26", "capabilities": {{"tools": {{}}}}, "serverInfo": {{"name": "tandem-stdio-probe", "version": "0.0.0"}}}}}}
        sys.stdout.write(json.dumps(out) + "\\n"); sys.stdout.flush()
    elif m == "tools/list":
        out = {{"jsonrpc": "2.0", "id": rid, "result": {{"tools": [{{"name": "tandem_stdio_ping", "description": "ping", "inputSchema": {{"type": "object"}}}}]}}}}
        sys.stdout.write(json.dumps(out) + "\\n"); sys.stdout.flush()
    elif rid is not None:
        out = {{"jsonrpc": "2.0", "id": rid, "result": {{}}}}
        sys.stdout.write(json.dumps(out) + "\\n"); sys.stdout.flush()
""",
        encoding="utf-8",
    )
    os.chmod(stdio_mcp, 0o755)

    # Write global opencode.json with remote MCP entry to also test duplicate override & opencode mcp list
    (opencode_cfg_dir / "opencode.json").write_text(
        json.dumps(
            {
                "mcp": {
                    "tandem": {
                        "type": "remote",
                        "url": f"http://127.0.0.1:{mcp_port}/mcp",
                        "oauth": False,
                        "enabled": True,
                    }
                }
            },
            indent=2,
        ),
        encoding="utf-8",
    )

    env = {
        **os.environ,
        "HOME": str(tmp),
        "XDG_CONFIG_HOME": str(xdg_config),
        "XDG_DATA_HOME": str(tmp / "xdg-data"),
        "XDG_CACHE_HOME": str(tmp / "xdg-cache"),
        "XDG_STATE_HOME": str(tmp / "xdg-state"),
        "NO_COLOR": "1",
        "OPENCODE_DISABLE_AUTOUPDATE": "1",
    }

    report: dict[str, Any] = {
        "opencode_bin": opencode_bin,
        "reaper_bin": reaper_bin,
        "mcp_port": mcp_port,
    }

    try:
        # 1. Check `opencode mcp list` with our opencode.json
        mcp_list = subprocess.run(
            [opencode_bin, "mcp", "list"],
            cwd=str(work_dir),
            env=env,
            capture_output=True,
            text=True,
            timeout=15,
        )
        report["mcp_list"] = {
            "returncode": mcp_list.returncode,
            "stdout": mcp_list.stdout.strip(),
            "stderr": mcp_list.stderr.strip(),
        }

        # 2. Spawn `opencode acp` via tandem-reaper (if provided) or direct
        argv = (
            [reaper_bin, str(os.getpid()), opencode_bin, "acp"]
            if reaper_bin and Path(reaper_bin).exists()
            else [opencode_bin, "acp"]
        )
        t_start = time.monotonic()
        client = AcpProbeClient(argv, str(work_dir), env)

        init_resp = client.request(
            "initialize",
            {
                "protocolVersion": 1,
                "clientCapabilities": {
                    "fs": {"readTextFile": False, "writeTextFile": False},
                    "terminal": False,
                    "auth": {"terminal": False},
                },
                "clientInfo": {"name": "tandem-probe", "version": "1.1.0"},
            },
        )
        report["init_ms"] = round((time.monotonic() - t_start) * 1000)
        report["initialize"] = init_resp

        # 3. session/new with BOTH http override ("tandem") and stdio ("tandem-stdio", NO type field!)
        t_new = time.monotonic()
        new_resp = client.request(
            "session/new",
            {
                "cwd": str(work_dir),
                "mcpServers": [
                    {
                        "type": "http",
                        "name": "tandem",
                        "url": f"http://127.0.0.1:{mcp_port}/mcp",
                        "headers": [
                            {"name": "X-Tandem-Acp-Handle", "value": "acp_probe_handle_123"}
                        ],
                    },
                    {
                        "name": "tandem-stdio",
                        "command": sys.executable,
                        "args": [str(stdio_mcp)],
                        "env": [{"name": "TANDEM_PROBE_ENV", "value": "hello-stdio"}],
                    },
                ],
            },
            timeout=25.0,
        )
        report["session_new_ms"] = round((time.monotonic() - t_new) * 1000)
        report["session_new"] = new_resp
        session_id = (new_resp.get("result") or {}).get("sessionId")

        # Give async notifications/MCP init a brief beat
        time.sleep(1.0)

        # 4. Send session/prompt (expect no-provider / auth error shape)
        if session_id:
            prompt_resp = client.request(
                "session/prompt",
                {
                    "sessionId": session_id,
                    "prompt": [
                        {
                            "type": "text",
                            "text": "Context: running inside Tandem probe.",
                            "annotations": {"audience": ["assistant"]},
                        },
                        {"type": "text", "text": "Say hello."},
                    ],
                },
                timeout=15.0,
            )
            report["prompt_no_provider"] = prompt_resp

        report["non_json_stdout"] = client.non_json_stdout
        report["notifications_count"] = len(client.notifications)
        report["notification_kinds"] = sorted(
            {
                (n.get("params") or {}).get("update", {}).get("sessionUpdate", n.get("method"))
                for n in client.notifications
            }
        )
        report["stderr_tail"] = client.stderr_lines[-10:]

        # 5. Close stdin and check exit latency + code
        t_close = time.monotonic()
        exit_code = client.close_stdin_and_wait(timeout=5.0)
        report["stdin_close_exit"] = {
            "returncode": exit_code,
            "ms": round((time.monotonic() - t_close) * 1000),
        }

        # 6. Spawn a second process to test session/resume (same cwd & wrong cwd)
        if session_id:
            client2 = AcpProbeClient(argv, str(work_dir), env)
            client2.request(
                "initialize",
                {
                    "protocolVersion": 1,
                    "clientCapabilities": {
                        "fs": {"readTextFile": False, "writeTextFile": False},
                        "terminal": False,
                        "auth": {"terminal": False},
                    },
                    "clientInfo": {"name": "tandem-probe", "version": "1.1.0"},
                },
            )
            report["resume_same_cwd"] = client2.request(
                "session/resume",
                {"sessionId": session_id, "cwd": str(work_dir), "mcpServers": []},
            )
            report["resume_wrong_cwd"] = client2.request(
                "session/resume",
                {"sessionId": session_id, "cwd": str(other_dir), "mcpServers": []},
            )
            report["stdin_close_exit_2"] = client2.close_stdin_and_wait(timeout=5.0)

        # 7. Check whether any persisted data under tmp contains our probe handle!
        leaked_files: list[str] = []
        for p in tmp.rglob("*"):
            if p.is_file() and p.name != "stdio_mcp.log":
                try:
                    data = p.read_bytes()
                    if b"acp_probe_handle_123" in data or b"hello-stdio" in data:
                        leaked_files.append(str(p.relative_to(tmp)))
                except OSError:
                    pass
        report["handle_persisted_files"] = leaked_files
        report["http_mcp_requests"] = RecordingMcpHandler.log_entries
        report["stdio_mcp_log"] = (
            [json.loads(line) for line in stdio_log.read_text(encoding="utf-8").splitlines()]
            if stdio_log.exists()
            else []
        )

        print(json.dumps(report, indent=2))
        return 0
    finally:
        server.shutdown()
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
