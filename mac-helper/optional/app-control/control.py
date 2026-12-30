"""One-shot Swift Sim adapter for the unchanged, pinned iCTRL client."""
from __future__ import annotations
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import sys
import time

VERSION = "1.98.16"
LEGACY_BOUNDED_VERSION = "1.98.16-swiftsim.1"
DURATION_BOUNDED_VERSION = "1.98.16-swiftsim.2"
BOUNDED_VERSION = "1.98.16-swiftsim.4"
IDLE_BOUNDED_VERSIONS = ("1.98.16-swiftsim.3", BOUNDED_VERSION)
ADJUSTABLE_VERSIONS = (DURATION_BOUNDED_VERSION, *IDLE_BOUNDED_VERSIONS)
IDLE_TIMEOUT_SECONDS = 300
ACTIVATE_POLL_ATTEMPTS = 3
ACTIVATE_POLL_DELAY = 0.35
OPEN_SETTLE_SECONDS = 6
DURATIONS = [5, 10, 30, 60]
MAX_FILE = 64 * 1024
BUNDLE = re.compile(r"[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+\Z")
SAFE_APP_ID = re.compile(r"[A-Za-z0-9._-]{1,128}\Z")
GUIDANCE = {
    "NOT_CONFIGURED": "App testing is optional. Install/open the separately signed runner, then use app-control pair.",
    "UNAVAILABLE": "Open the phone runner and check Tailscale. A developer image must be available; silent startup is not supported.",
    "PRIVATE_STATE_REQUIRED": "Use regular, owner-only files and a private app-control directory; symlinks are not accepted.",
    "INVALID_OPTIONS": "Run swift-sim app-control help for the supported options.",
    "PAIRING_REQUIRED": "Open the runner and pair this Mac. Approve only the client you requested on the phone.",
    "UPDATE_REQUIRED": "This integration qualifies iCTRL 1.98.16 with protocol v1. Use the qualified runner; no automatic update was performed.",
    "DEVICE_CHANGED": "The runner identity differs from the selected phone. No app input was sent.",
    "SESSION_BUSY": "Another local testing session owns this phone. Finish that session before opening another.",
    "SESSION_REQUIRED": "Use the session returned by app-control open. Close an expired session before starting another.",
    "FOREGROUND_REQUIRED": "The selected app is not confirmed in front, or the phone is locked. Return to the app, then inspect it again.",
    "OBSERVATION_REQUIRED": "Inspect the app again; coordinates, typing and scrolling require a fresh, unused observation.",
    "ELEMENT_UNAVAILABLE": "The matching native control is missing or not tappable. Inspect the selected app before choosing another target.",
    "ACTION_UNCONFIRMED": "Input may have happened. Inspect the selected app before deciding what to do; do not repeat the input automatically.",
    "CAPTURE_UNAVAILABLE": "An app-only image could not be confirmed. No full-screen fallback was saved or returned.",
    "STOP_UNCONFIRMED": "Runner shutdown is unconfirmed. The session is retained; check the phone and close it before starting another.",
    "PROVIDER_INVALID": "The packaged testing client does not match its pinned source. Reinstall Swift Sim before using app control.",
    "PHONE_LOCKED": "Unlock your iPhone before starting app testing.",
    "CONNECTION_UNCONFIRMED": "Open App Testing in Swift Sim and tap Start App Testing. If it closes immediately, check Apple developer support before reinstalling. A closed connection alone does not identify the cause.",
    "SESSION_ENDING": "This phone testing session is ending. Let it stop, then tap Start App Testing for a fresh session; reconnecting does not extend its deadline.",
    "REQUEST_REQUIRED": "This testing request is missing, expired, or belongs to another phone or Mac pairing. Start a new request; no input was sent.",
    "APPROVAL_REQUIRED": "Allow this exact testing request in Swift Sim before the agent uses the phone.",
    "BOUNDED_SETUP_REQUIRED": "Update the optional testing runner with app-control setup --reinstall using this phone's existing signing settings. Adjustable approval requires Swift Sim App Testing 1.98.16-swiftsim.2 or later.",
}

class ControlError(Exception):
    def __init__(self, code, *, busy=None, detail=None):
        self.code = code
        self.busy = busy
        self.detail = detail

def fail(code): raise ControlError(code)

def sanitize_app_id(value):
    return value if isinstance(value, str) and SAFE_APP_ID.fullmatch(value) else None

def foreground_error(expected, *, foreground=None, locked=None):
    raise ControlError(
        "FOREGROUND_REQUIRED",
        detail={
            "expectedApp": sanitize_app_id(expected),
            "foregroundApp": sanitize_app_id(foreground),
            "screenLocked": locked if type(locked) is bool else None,
        },
    )

def foreground_guidance(detail):
    expected = detail.get("expectedApp") or "the selected app"
    front = detail.get("foregroundApp")
    locked = detail.get("screenLocked")
    if locked is True:
        return f"The iPhone is locked (expected {expected}). Unlock the phone, return to {expected}, then inspect it again."
    if front == "com.apple.springboard":
        return f"Foreground app is com.apple.springboard (Home Screen or a system alert), not {expected}. Dismiss any alert and return to {expected} (or run app-control open --app {expected} --session <id> to re-focus), then inspect it again."
    if front:
        return f"Foreground app is {front}, not {expected}. Return to {expected} (or run app-control open --app {expected} --session <id> to re-focus), then inspect it again."
    return f"Could not confirm {expected} in front (the runner reported no foreground app). Return to {expected} (or run app-control open --app {expected} --session <id> to re-focus), then inspect it again."

def private_read(path):
    path = Path(path)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as file:
            info = os.fstat(file.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_size > MAX_FILE:
                fail("PRIVATE_STATE_REQUIRED")
            return json.loads(file.read(MAX_FILE + 1))
    except ControlError: raise
    except Exception: fail("PRIVATE_STATE_REQUIRED")

def private_write(path, value):
    path = Path(path)
    temporary = path.with_name(path.name + "." + os.urandom(8).hex())
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(fd, "w") as file:
            json.dump(value, file); file.flush(); os.fsync(file.fileno())
        os.replace(temporary, path)
    finally:
        if temporary.exists(): temporary.unlink()

def check_root(root, create=False):
    # Check ancestors before mkdir so a redirected optional state root is never followed.
    for part in reversed([root, *root.parents]):
        if part.is_symlink(): fail("PRIVATE_STATE_REQUIRED")
    if not root.exists():
        if not create: return False
        root.mkdir(mode=0o700, parents=True)
    info = root.stat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        fail("PRIVATE_STATE_REQUIRED")
    return True

class _ExclusiveLock:
    def __init__(self, root, wait_seconds=0):
        self.root = root
        self.wait_seconds = wait_seconds
        self.fd = None

    def __enter__(self):
        fd = os.open(self.root / "operation.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        self.fd = fd
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_uid != os.getuid():
                fail("PRIVATE_STATE_REQUIRED")
            deadline = time.monotonic() + self.wait_seconds
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= deadline: fail("SESSION_BUSY")
                    time.sleep(0.05)
        except BaseException:
            os.close(fd)
            self.fd = None
            raise

    def __exit__(self, *_):
        if self.fd is not None:
            os.close(self.fd)
            self.fd = None

def exclusive(root, wait_seconds=0):
    return _ExclusiveLock(root, wait_seconds)

def endpoint(host, port):
    import ipaddress
    try:
        ip = ipaddress.ip_address(host)
        if not (ip in ipaddress.ip_network("100.64.0.0/10") if ip.version == 4 else ip in ipaddress.ip_network("fd7a:115c:a1e0::/48")):
            fail("INVALID_OPTIONS")
        if not 1 <= int(port) <= 65535: fail("INVALID_OPTIONS")
        return f"[{ip}]:{port}" if ip.version == 6 else f"{ip}:{port}"
    except (ValueError, TypeError): fail("INVALID_OPTIONS")

class Provider:
    def __init__(self, root, profile):
        import contextlib
        import hashlib
        import importlib.util
        import io
        import urllib.request

        self._redirect_stdout = contextlib.redirect_stdout
        self._redirect_stderr = contextlib.redirect_stderr
        self._StringIO = io.StringIO

        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs): return None

        directory = Path(__file__).parent / "vendor"
        metadata = json.loads((directory / "provenance.json").read_text())
        source = directory / "ictrl_rpc.py"
        if hashlib.sha256(source.read_bytes()).hexdigest() != metadata["sha256"]: fail("PROVIDER_INVALID")
        spec = importlib.util.spec_from_file_location("swift_sim_ictrl", source)
        self.client = importlib.util.module_from_spec(spec); spec.loader.exec_module(self.client)
        self.client.STORE = str(root / "credentials.json")
        self.host = endpoint(profile["host"], profile["port"])
        # Tailnet requests never use an ambient HTTP proxy or follow redirects.
        self.client._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
        # Cache validated credentials in-memory across the multiple RPCs of one command.
        token_cache = {}
        original_load = self.client.load_token
        original_save = self.client.save_token
        def cached_load(key):
            if key not in token_cache:
                value = original_load(key)
                if value is not None: token_cache[key] = value
                return value
            return token_cache[key]
        def cached_save(key, record):
            token_cache[key] = record
            return original_save(key, record)
        self.client.load_token = cached_load
        self.client.save_token = cached_save

    def call(self, method, params=None, *, timeout=12):
        with self._redirect_stdout(self._StringIO()), self._redirect_stderr(self._StringIO()):
            value = self.client.call(self.host, method, params or {}, timeout=timeout, store_key="swift-sim")
        if not isinstance(value, dict) or value.get("error") or not isinstance(value.get("result"), dict): fail("UNAVAILABLE")
        return value["result"]

    def pair(self):
        with self._redirect_stdout(self._StringIO()), self._redirect_stderr(self._StringIO()):
            return self.client.pair(self.host, "Swift Sim App Testing", plain=False, timeout=85, store_key="swift-sim")

def _is_finite(value):
    return isinstance(value, (float, int)) and not isinstance(value, bool) and value == value and abs(value) != float("inf")

def phone_lifetime(value):
    if value.get("server_version") not in (LEGACY_BOUNDED_VERSION, *ADJUSTABLE_VERSIONS): return None
    if "swift_sim_lifetime_v1" not in value.get("capabilities", []): fail("UPDATE_REQUIRED")
    lifetime = value.get("swift_sim_lifetime", {})
    seconds = lifetime.get("seconds_remaining")
    adjustable = value.get("server_version") in ADJUSTABLE_VERSIONS
    maximum = 3600 if adjustable else 600
    duration = lifetime.get("duration_seconds") if adjustable else 600
    if adjustable and ("swift_sim_duration_v1" not in value.get("capabilities", []) or isinstance(duration, bool) or duration not in [m * 60 for m in DURATIONS]): fail("UPDATE_REQUIRED")
    if lifetime.get("maximum_seconds") != maximum or not _is_finite(seconds) or not 0 <= seconds <= duration:
        fail("UPDATE_REQUIRED")
    if seconds < 5: fail("SESSION_ENDING")
    return seconds

def phone_idle_remaining(value):
    if value.get("server_version") not in IDLE_BOUNDED_VERSIONS: return None
    lifetime = value.get("swift_sim_lifetime", {})
    idle = lifetime.get("idle_seconds_remaining")
    if ("swift_sim_idle_expiry_v1" not in value.get("capabilities", [])
            or lifetime.get("idle_timeout_seconds") != IDLE_TIMEOUT_SECONDS
            or type(idle) not in (int, float) or not _is_finite(idle)
            or not 0 <= idle <= IDLE_TIMEOUT_SECONDS):
        fail("UPDATE_REQUIRED")
    if idle < 5: fail("SESSION_ENDING")
    return idle

def remember_idle_deadline(session, info):
    idle = phone_idle_remaining(info)
    if idle is not None: session["idleEndsAt"] = time.time() + idle

def lease_deadline(session):
    return min(session["expiresAt"], session.get("idleEndsAt", session["expiresAt"]))

def validate_provider_info(value):
    if value.get("server_version") not in (VERSION, LEGACY_BOUNDED_VERSION, *ADJUSTABLE_VERSIONS) or value.get("protocol_version") != 1: fail("UPDATE_REQUIRED")
    if not {"envelope_v1", "remote_ui", "find_element_ref", "stop_server"}.issubset(value.get("capabilities", [])): fail("UPDATE_REQUIRED")
    phone_lifetime(value)
    phone_idle_remaining(value)

def checked_info(provider, profile, foreground=None, *, call=None):
    value = (call or provider.call)("device_info")
    validate_provider_info(value)
    if value.get("device_id") != profile.get("deviceId"): fail("DEVICE_CHANGED")
    if foreground is not None:
        system = value.get("system", {})
        locked = system.get("screen_locked")
        front = system.get("foreground_app")
        if locked is not False or front != foreground:
            foreground_error(foreground, foreground=front, locked=locked)
    return value

def settling_feedback(result):
    # Project existing action telemetry only: no extra RPC, capture, wait or hint execution.
    value = result.get("settle")
    if not isinstance(value, dict) or type(value.get("stable")) is not bool:
        return {"status": "unavailable"}
    feedback = {"status": "settled" if value["stable"] else "unconfirmed"}
    for source, target in [("screen_changed", "screenChanged"), ("continuous_motion", "continuousMotion"),
                           ("small_change_near_tap", "smallChangeNearTap")]:
        if type(value.get(source)) is bool: feedback[target] = value[source]
    waited = value.get("waited_ms")
    if type(waited) is int and 0 <= waited <= 60_000: feedback["waitedMs"] = waited
    return feedback

def ensure_foreground(provider, profile, expected):
    value = checked_info(provider, profile)
    system = value.get("system", {})
    locked = system.get("screen_locked")
    front = system.get("foreground_app")
    if locked is False and front == expected:
        return value
    if locked is not False or front not in (None, ""):
        foreground_error(expected, foreground=front, locked=locked)
    provider.call("activate_app", {"bundle_id": expected})
    for attempt in range(ACTIVATE_POLL_ATTEMPTS):
        value = checked_info(provider, profile)
        system = value.get("system", {})
        locked = system.get("screen_locked")
        front = system.get("foreground_app")
        if locked is False and front == expected:
            return value
        if attempt + 1 >= ACTIVATE_POLL_ATTEMPTS or locked is not False or front not in (None, ""):
            foreground_error(expected, foreground=front, locked=locked)
        time.sleep(ACTIVATE_POLL_DELAY)

def observation(provider, profile, session, root, text_filter=None, recover_unknown=False, *, call=None):
    rpc = call or provider.call
    info = (ensure_foreground(provider, profile, session["app"]) if recover_unknown
            else checked_info(provider, profile, session["app"], call=rpc))
    params = {"bundle_id": session["app"], "visible_only": True, "max_elements": 120, "max_children": 100}
    if text_filter: params["filter"] = {"text": text_filter}
    value = rpc("page_source", params)
    if value.get("bundle_id") != session["app"]:
        foreground_error(session["app"], foreground=value.get("bundle_id"), locked=False)
    remember_idle_deadline(session, checked_info(provider, profile, session["app"], call=rpc))
    source = value.get("source")
    if not isinstance(source, str): fail("UNAVAILABLE")
    import hashlib
    session["observation"] = {"id": os.urandom(12).hex(), "at": time.time(), "used": False,
        "kind": "tree", "digest": hashlib.sha256(source.encode()).hexdigest(), "width": info.get("point_width"), "height": info.get("point_height")}
    private_write(root / "session.json", session)
    channel = value.get("channel", {})
    return {"app": session["app"], "observation": session["observation"]["id"], "source": source[:12000],
        "truncated": bool(value.get("truncated") or len(source) > 12000), "coordinateSpace": "points",
        "channel": channel.get("recommended", "tree"), "keyboardVisible": value.get("keyboard", {}).get("visible")}

def activate_and_observe(provider, profile, session, root):
    # A cold launch can briefly report the Companion, SpringBoard, or no app.
    # Send one activation and accept only a fresh, app-scoped observation.
    if time.time() >= lease_deadline(session):
        fail("SESSION_ENDING")
    activated = {}
    try:
        activated = provider.call("activate_app", {"bundle_id": session["app"]})
    except (TimeoutError, ConnectionError):
        pass
    except ControlError as error:
        if error.code != "UNAVAILABLE":
            raise

    deadline = time.monotonic() + OPEN_SETTLE_SECONDS

    def call(method, params=None):
        remaining = deadline - time.monotonic()
        if time.time() >= lease_deadline(session):
            fail("SESSION_ENDING")
        if remaining <= 0:
            fail("UNAVAILABLE")
        value = provider.call(method, params, timeout=remaining)
        if time.time() >= lease_deadline(session):
            fail("SESSION_ENDING")
        return value

    while True:
        try:
            return settling_feedback(activated), observation(provider, profile, session, root, call=call)
        except ControlError as error:
            if error.code != "UNAVAILABLE" and (error.code != "FOREGROUND_REQUIRED"
                    or (error.detail or {}).get("screenLocked") is not False):
                raise
            remaining = deadline - time.monotonic()
            if remaining <= ACTIVATE_POLL_DELAY:
                raise
            time.sleep(ACTIVATE_POLL_DELAY)


def use_observation(session, identifier):
    obs = session.get("observation", {})
    age = time.time() - obs.get("at", 0)
    if not identifier or obs.get("id") != identifier or obs.get("used") or not 0 <= age <= 60: fail("OBSERVATION_REQUIRED")
    obs["used"] = True
    return obs

def session_for(root, identifier, allow_expired=False):
    import hmac
    path = root / "session.json"
    if not path.exists(): fail("SESSION_REQUIRED")
    session = private_read(path)
    if not identifier or not hmac.compare_digest(str(session.get("id", "")), identifier): fail("SESSION_REQUIRED")
    if not allow_expired and time.time() >= session["expiresAt"]: fail("SESSION_REQUIRED")
    return session

def busy_lease(root, audience=None):
    path = root / "session.json"
    if not path.exists(): return None
    session = private_read(path)
    # Mobile lookups may describe only the lease on their own registration.
    if audience is not None and session.get("audience") != audience: return None
    return {"app": session["app"], "name": session.get("name") or session["app"],
        "startedAt": session.get("startedAt"), "leaseEndsAt": session["expiresAt"],
        "idleEndsAt": session.get("idleEndsAt"),
        "state": "ending" if lease_deadline(session) <= time.time() else "active"}

def lease_busy(lease):
    raise ControlError("SESSION_BUSY", busy=lease)

def busy_guidance(lease):
    import datetime
    if lease["state"] == "ending": return f"Busy: waiting for testing {lease['name']} to stop."
    end = datetime.datetime.fromtimestamp(lease["leaseEndsAt"]).strftime("%-I:%M %p")
    return f"Busy: testing {lease['name']} until {end}."

def read_profile(root):
    import hashlib
    if not (root / "profile.json").exists(): fail("NOT_CONFIGURED")
    value = private_read(root / "profile.json")
    if value.get("schemaVersion") != 1: fail("NOT_CONFIGURED")
    endpoint(value.get("host"), value.get("port"))
    if not isinstance(value.get("deviceId"), str) or not 1 <= len(value["deviceId"]) <= 128: fail("NOT_CONFIGURED")
    records = private_read(root / "credentials.json")
    record = records.get("swift-sim", {})
    try:
        key = bytes.fromhex(record["key"])
        if len(key) != 32 or record["tok"] != hashlib.sha256(key).digest()[:4].hex(): fail("PAIRING_REQUIRED")
    except (KeyError, ValueError, TypeError): fail("PAIRING_REQUIRED")
    return value

_COMMANDS = frozenset(["pair", "configure", "status", "check", "open", "screen", "tap", "type", "scroll", "screenshot", "close", "record-scope", "request-create", "request-get", "request-ready", "request-approve", "request-cancel"])
_STR_OPTS = frozenset(["host", "key-file", "record", "device-id", "app", "session", "filter", "text", "text-file", "type", "observation", "direction", "request", "authority", "audience", "name"])
_INT_OPTS = frozenset(["port", "minutes"])
_FLOAT_OPTS = frozenset(["x", "y"])
_BOOL_OPTS = frozenset(["clear", "submit", "queue", "keep-runner"])

class _ParsedArgs:
    pass

def parse(args):
    if not isinstance(args, list) or not args: fail("INVALID_OPTIONS")
    ns = _ParsedArgs()
    ns.command = None
    for opt in (*_STR_OPTS, *_INT_OPTS, *_FLOAT_OPTS):
        setattr(ns, opt.replace("-", "_"), None)
    for opt in _BOOL_OPTS:
        setattr(ns, opt.replace("-", "_"), False)
    i = 0
    n = len(args)
    while i < n:
        tok = args[i]
        if not isinstance(tok, str): fail("INVALID_OPTIONS")
        if tok.startswith("--"):
            if "=" in tok:
                opt, val = tok[2:].split("=", 1)
                has_eq = True
            else:
                opt, val, has_eq = tok[2:], None, False
            if opt in _BOOL_OPTS:
                if has_eq: fail("INVALID_OPTIONS")
                setattr(ns, opt.replace("-", "_"), True)
                i += 1
                continue
            if opt in _STR_OPTS or opt in _INT_OPTS or opt in _FLOAT_OPTS:
                if not has_eq:
                    if i + 1 >= n or not isinstance(args[i + 1], str): fail("INVALID_OPTIONS")
                    val = args[i + 1]
                    if val.startswith("--"): fail("INVALID_OPTIONS")
                    i += 2
                else:
                    i += 1
                key = opt.replace("-", "_")
                if opt in _INT_OPTS:
                    try: setattr(ns, key, int(val))
                    except ValueError: fail("INVALID_OPTIONS")
                elif opt in _FLOAT_OPTS:
                    try: setattr(ns, key, float(val))
                    except ValueError: fail("INVALID_OPTIONS")
                else:
                    setattr(ns, key, val)
                continue
            fail("INVALID_OPTIONS")
        elif ns.command is None and tok in _COMMANDS:
            ns.command = tok
            i += 1
        else:
            fail("INVALID_OPTIONS")
    if ns.command is None: fail("INVALID_OPTIONS")
    return ns

REQUEST_FIELDS = ("id", "app", "name", "expiresAt", "state", "minutes", "leaseStartedAt", "leaseEndsAt", "endedAt")

def request_matches(value, a):
    return value and value.get("authority") == a.authority and (not a.request or a.request == value.get("id")) \
        and (not a.audience or a.audience == value.get("audience")) and (not a.app or a.app == value.get("app"))

def request_result(root, a, value):
    result = {"outcome": "request-" + value["state"],
        "request": {key: value[key] for key in REQUEST_FIELDS if key in value}, "maximumSeconds": 3600}
    if a.command == "request-get" and a.audience:
        if occupied := busy_lease(root, a.audience): result["busy"] = occupied
        if not occupied and value.get("leaseStartedAt") is not None and value["state"] in ["closed", "cancelled"]:
            active_path = root / "request.json"
            successor = private_read(active_path) if active_path.exists() else None
            if (successor and successor.get("state") == "pending" and successor.get("authority") == a.authority
                    and successor.get("audience") == a.audience and successor.get("deviceId") == value.get("deviceId")
                    and time.time() < successor.get("expiresAt", 0)):
                result["nextRequest"] = {key: successor[key] for key in REQUEST_FIELDS if key in successor}
    return result

def testing_request(root, a, provider_factory=Provider):
    path, waiting_path, finished_path = (root / name for name in ("request.json", "waiting.json", "finished.json"))
    now = time.time()
    if not a.authority or not re.fullmatch(r"[a-f0-9]{64}", a.authority): fail("REQUEST_REQUIRED")
    value = private_read(path) if path.exists() else None
    waiting = private_read(waiting_path) if waiting_path.exists() else None
    if busy_lease(root) and a.command in ["request-create", "request-get"]:
        if reconcile_expired_runner(root) and path.exists():
            value = private_read(path)
    occupied = busy_lease(root)
    active = value and value.get("authority") == a.authority and value.get("createdAt", now + 1) <= now < value.get("expiresAt", 0) and value.get("state") in ["pending", "approved", "consumed"]
    waiting_active = waiting and waiting.get("authority") == a.authority and now < waiting.get("expiresAt", 0)
    if waiting and value and value["id"] == waiting["id"]:
        # Recover if promotion wrote the active request before interruption.
        waiting_path.unlink()
        waiting_active = False
    if waiting_active and not occupied and not active:
        profile = read_profile(root)
        if waiting["deviceId"] == profile["deviceId"]:
            if value and value.get("state") in ["closed", "cancelled"]:
                private_write(finished_path, value)
            value = {**waiting, "state": "pending", "expiresAt": now + 300}
            private_write(path, value)
            waiting_path.unlink()
            active, waiting_active = True, False
    if a.command == "request-create":
        if occupied and not a.queue: lease_busy(occupied)
        if waiting_active or (active and not occupied):
            if occupied: lease_busy(occupied)
            fail("SESSION_BUSY")
        installed = private_read(root / "installation.json") if (root / "installation.json").exists() else {}
        if installed.get("version") not in ADJUSTABLE_VERSIONS: fail("BOUNDED_SETUP_REQUIRED")
        profile = read_profile(root)
        if not a.app or not BUNDLE.fullmatch(a.app) or a.app.startswith("com.apple.") or not a.name or not 1 <= len(a.name) <= 80: fail("INVALID_OPTIONS")
        import uuid
        try: uuid.UUID(a.audience)
        except (ValueError, TypeError, AttributeError): fail("INVALID_OPTIONS")
        pending = {"id": str(uuid.uuid4()), "app": a.app, "name": a.name, "authority": a.authority,
            "audience": a.audience, "deviceId": profile["deviceId"], "createdAt": now, "expiresAt": now + 300, "state": "pending"}
        if occupied:
            pending.update(state="waiting", expiresAt=max(now, occupied["leaseEndsAt"]) + 300)
            private_write(waiting_path, pending)
        else:
            if value and value.get("state") in ["closed", "cancelled"]:
                private_write(finished_path, value)
            private_write(path, pending)
        result = request_result(root, a, pending)
        if occupied: result["busy"] = occupied
        return result
    if waiting_active and request_matches(waiting, a) and (a.request or not request_matches(value, a)):
        if a.command == "request-approve": fail("APPROVAL_REQUIRED")
        if a.command == "request-cancel":
            if not a.request: fail("REQUEST_REQUIRED")
            waiting_path.unlink()
            waiting.update(state="cancelled", endedAt=now)
        return request_result(root, a, waiting)
    if a.request and a.command in ["request-get", "request-cancel"]:
        terminal = value if request_matches(value, a) else private_read(finished_path) if finished_path.exists() else None
        if request_matches(terminal, a) and terminal.get("state") in ["closed", "cancelled"]:
            if a.command == "request-cancel":
                terminal["state"] = "cancelled"
                private_write(path if terminal is value else finished_path, terminal)
            return request_result(root, a, terminal)
    if a.command == "request-get" and not a.request and a.audience and not active:
        if (request_matches(value, a) and value.get("state") in ["closed", "cancelled"]
                and value.get("leaseStartedAt") is not None and 0 <= now - value.get("endedAt", 0) <= 300):
            return request_result(root, a, value)
    if not active or not request_matches(value, a):
        raise ControlError("REQUEST_REQUIRED", busy=busy_lease(root, a.audience) if a.audience else None)
    if a.command == "request-ready":
        if not a.request or value["audience"] != a.audience or value["state"] != "pending": fail("REQUEST_REQUIRED")
        if a.minutes not in DURATIONS: fail("INVALID_OPTIONS")
        if occupied: lease_busy(busy_lease(root, a.audience))
        profile = read_profile(root)
        if profile["deviceId"] != value["deviceId"]: fail("DEVICE_CHANGED")
        outcome = "runner-preparation-required"
        runner_duration_minutes = None
        runner_seconds_remaining = None
        try:
            info = checked_info(provider_factory(root, profile), profile)
        except ControlError as error:
            if error.code != "UNAVAILABLE": raise
        except OSError:
            pass
        else:
            remaining = phone_lifetime(info)
            if remaining is not None:
                duration_seconds = info.get("swift_sim_lifetime", {}).get("duration_seconds")
                if isinstance(duration_seconds, (int, float)) and not isinstance(duration_seconds, bool):
                    runner_duration_minutes = int(duration_seconds // 60)
                runner_seconds_remaining = int(remaining)
            if remaining is not None and info["swift_sim_lifetime"].get("duration_seconds") != a.minutes * 60:
                outcome = "runner-duration-mismatch"
            else:
                idle = phone_idle_remaining(info)
                valid = (remaining is not None and remaining > 2 and info["server_version"] in ADJUSTABLE_VERSIONS
                         and (idle is None or idle > 2)
                         and info.get("system", {}).get("screen_locked") is False)
                outcome = "runner-ready" if valid else "runner-preparation-required"
        if outcome != "runner-ready":
            extended = min(value["createdAt"] + 900, max(value["expiresAt"], now + 300))
            if extended > value["expiresAt"]:
                value["expiresAt"] = extended
                private_write(path, value)
        ready_result = {"outcome": outcome, "expiresAt": value["expiresAt"]}
        if runner_duration_minutes is not None:
            ready_result["runnerDurationMinutes"] = runner_duration_minutes
            ready_result["runnerSecondsRemaining"] = runner_seconds_remaining
        return ready_result
    if a.command == "request-approve":
        if a.audience != value["audience"]: fail("REQUEST_REQUIRED")
        minutes = 10 if a.minutes is None else a.minutes
        if minutes not in DURATIONS: fail("INVALID_OPTIONS")
        if value["state"] != "pending" and minutes != value.get("minutes", 10): fail("REQUEST_REQUIRED")
        if value["state"] == "pending":
            if occupied: lease_busy(busy_lease(root, a.audience))
            value["state"] = "approved"
            value["minutes"] = minutes
            private_write(path, value)
    elif a.command == "request-cancel":
        if value["state"] in ["approved", "consumed"]:
            session = private_read(root / "session.json") if (root / "session.json").exists() else {}
            if session and session.get("request") != value["id"]: fail("SESSION_BUSY")
            if value["state"] == "consumed" and not session and not value.get("sessionReleased"): fail("REQUEST_REQUIRED")
            profile = read_profile(root)
            if profile["deviceId"] != value["deviceId"]: fail("DEVICE_CHANGED")
            close_runner(provider_factory(root, profile), profile, root, allow_unleased=True)
        value.pop("sessionReleased", None)
        value.update(state="cancelled", endedAt=now)
        private_write(path, value)
    return request_result(root, a, value)

def release_session(root, session):
    if not session.get("automaticStopOnPhone"): fail("BOUNDED_SETUP_REQUIRED")
    if time.time() >= lease_deadline(session): fail("SESSION_REQUIRED")
    request_path = root / "request.json"
    if session.get("request") and request_path.exists():
        request = private_read(request_path)
        if request.get("id") == session["request"] and request.get("state") == "consumed":
            request["sessionReleased"] = True
            private_write(request_path, request)
    (root / "session.json").unlink(missing_ok=True)
    return {"outcome": "session-released", "runnerStopped": False, "automaticStopOnPhone": True,
        "expiresAt": session["expiresAt"]}

def __getattr__(name):
    if name in ("socket", "contextlib", "hashlib", "ipaddress", "io", "math", "secrets", "argparse"):
        module = __import__(name)
        globals()[name] = module
        return module
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")

def _socket_module():
    return globals().get("socket") or __getattr__("socket")

def close_runner(provider, profile, root, allow_unleased=False):
    sock = _socket_module()
    session = private_read(root / "session.json") if (root / "session.json").exists() else {}
    if not session and not allow_unleased: fail("SESSION_REQUIRED")
    try: provider.call("config", {"stop_server": True})
    except BaseException: pass
    closed = False
    for _ in range(8):
        try:
            with sock.create_connection((profile["host"], profile["port"]), timeout=0.4): pass
        except ConnectionRefusedError: closed = True; break
        except OSError: break
        time.sleep(0.2)
    if not closed: fail("STOP_UNCONFIRMED")
    retire_lease(root, session)
    return {"outcome": "session-closed", "runnerStopped": True}

def retire_lease(root, session):
    request_path = root / "request.json"
    if session.get("request") and request_path.exists():
        request = private_read(request_path)
        if request.get("id") == session["request"]:
            request.update(state="closed", endedAt=time.time())
            private_write(request_path, request)
    (root / "session.json").unlink(missing_ok=True)

def reconcile_expired_runner(root):
    sock = _socket_module()
    path = root / "session.json"
    if not path.exists(): return False
    session = private_read(path)
    if not session.get("automaticStopOnPhone") or time.time() < lease_deadline(session): return False
    profile = read_profile(root)
    if session.get("deviceId", profile["deviceId"]) != profile["deviceId"]: return False
    try:
        with sock.create_connection((profile["host"], profile["port"]), timeout=0.4): pass
    except ConnectionRefusedError:
        retire_lease(root, session)
        return True
    except OSError:
        pass  # An unreachable phone does not prove that the runner shut down.
    return False

def execute(args, root, provider_factory=Provider):
    a = parse(args)
    allowed = {
        "pair": {"host", "port"}, "configure": {"host", "port", "key_file", "record", "device_id"},
        "status": set(), "check": set(), "open": {"app", "minutes", "request", "authority", "session"}, "screen": {"session", "filter"},
        "tap": {"session", "text", "type", "observation", "x", "y"},
        "type": {"session", "text", "text_file", "observation", "clear", "submit"},
        "record-scope": {"session"},
        "scroll": {"session", "observation", "direction"}, "screenshot": {"session"}, "close": {"session", "keep_runner"},
        "request-create": {"app", "name", "authority", "audience", "queue"}, "request-get": {"app", "request", "authority", "audience"},
        "request-ready": {"request", "authority", "audience", "minutes"},
        "request-approve": {"request", "authority", "audience", "minutes"}, "request-cancel": {"request", "authority", "audience"},
    }
    if any(k != "command" and v is not None and v is not False and k not in allowed[a.command] for k,v in vars(a).items()): fail("INVALID_OPTIONS")
    if not root.is_absolute(): fail("INVALID_OPTIONS")
    if not check_root(root, create=a.command in ["pair", "configure"]):
        if a.command == "status": return {"outcome": "disabled", "configured": False, "backgroundWorker": False}
        fail("NOT_CONFIGURED")
    # Phone preflight, a tap and agent status polling can overlap. Serialize
    # these within Companion's HTTP budgets. Never queue app input or launch.
    wait = {"request-cancel": 30, "close": 30, "request-ready": 3,
            "request-get": 8, "request-approve": 8}.get(a.command, 0)
    with exclusive(root, wait_seconds=wait):
        if a.command.startswith("request-"): return testing_request(root, a, provider_factory)
        if a.command == "status":
            configured = (root / "profile.json").exists()
            if configured: read_profile(root)
            session = private_read(root / "session.json") if (root / "session.json").exists() else None
            return {"outcome": "configured" if configured else "disabled", "configured": configured,
                "backgroundWorker": False, "phoneConnection": "not-probed", "sessionActive": bool(session),
                "sessionExpired": bool(session and time.time() >= lease_deadline(session)),
                "provider": "ictrl", "version": VERSION}
        if a.command in ["pair", "configure"]:
            if (root / "session.json").exists(): fail("SESSION_BUSY")
            if (root / "profile.json").exists(): fail("INVALID_OPTIONS")
            profile = {"schemaVersion": 1, "host": a.host, "port": a.port or 8200, "deviceId": a.device_id}
            host = endpoint(profile["host"], profile["port"])
            if a.command == "configure":
                import hashlib
                if not a.key_file or not isinstance(a.device_id, str) or not 1 <= len(a.device_id) <= 128: fail("INVALID_OPTIONS")
                records = private_read(a.key_file)
                selected = records.get(a.record or host)
                if not isinstance(selected, dict): fail("PAIRING_REQUIRED")
                try:
                    key = bytes.fromhex(selected["key"])
                    if len(key) != 32 or selected["tok"] != hashlib.sha256(key).digest()[:4].hex(): fail("PAIRING_REQUIRED")
                except (KeyError, ValueError, TypeError): fail("PAIRING_REQUIRED")
                # Import one credential, never the caller's complete multi-device store.
                private_write(root / "credentials.json", {"swift-sim": {k: selected[k] for k in ["key", "tok"] if k in selected}})
            else:
                provider = provider_factory(root, profile)
                provider.pair()
                value = provider.call("device_info")
                validate_provider_info(value)
                profile["deviceId"] = value.get("device_id")
            if not isinstance(profile["deviceId"], str) or not 1 <= len(profile["deviceId"]) <= 128: fail("INVALID_OPTIONS")
            private_write(root / "profile.json", profile); read_profile(root)
            return {"outcome": "configured", "configured": True, "provider": "ictrl", "version": VERSION}
        profile = read_profile(root)
        if a.command == "close" and a.keep_runner:
            session = session_for(root, a.session, allow_expired=False)
            return release_session(root, session)
        if a.command == "check" or (a.command == "open" and not a.session):
            reconcile_expired_runner(root)
            if occupied := busy_lease(root): lease_busy(occupied)
        provider = provider_factory(root, profile)
        if a.command == "check":
            try: info = checked_info(provider, profile)
            except ControlError as error:
                if error.code != "UNAVAILABLE": raise
                fail("CONNECTION_UNCONFIRMED")
            except Exception: fail("CONNECTION_UNCONFIRMED")
            if info.get("system", {}).get("screen_locked") is not False: fail("PHONE_LOCKED")
            remaining = phone_lifetime(info)
            check_result = {"outcome": "ready", "phoneConnection": "authenticated", "phoneUnlocked": True,
                "inputAuthorized": False, "backgroundWorker": False, "provider": "ictrl", "version": info["server_version"],
                "automaticStopOnPhone": remaining is not None,
                "idleStopOnPhone": phone_idle_remaining(info) is not None}
            if remaining is not None:
                duration_seconds = info.get("swift_sim_lifetime", {}).get("duration_seconds")
                if isinstance(duration_seconds, (int, float)) and not isinstance(duration_seconds, bool):
                    check_result["runnerDurationMinutes"] = int(duration_seconds // 60)
                check_result["runnerSecondsRemaining"] = int(remaining)
            return check_result
        if a.command == "open":
            if not a.app or not BUNDLE.fullmatch(a.app) or a.app.startswith("com.apple."): fail("INVALID_OPTIONS")
            if a.session:
                if a.minutes is not None or a.request or a.authority: fail("INVALID_OPTIONS")
                session = session_for(root, a.session, allow_expired=False)
                if a.app != session["app"]: fail("APPROVAL_REQUIRED")
                info = checked_info(provider, profile)
                remaining = phone_lifetime(info)
                system = info.get("system", {})
                if system.get("screen_locked") is not False:
                    foreground_error(a.app, foreground=system.get("foreground_app"), locked=system.get("screen_locked"))
                remember_idle_deadline(session, info)
                private_write(root / "session.json", session)
                try:
                    settling, observed = activate_and_observe(provider, profile, session, root)
                except BaseException as error:
                    detail = error.detail if isinstance(error, ControlError) and error.detail else None
                    guidance = (foreground_guidance(detail) if detail else GUIDANCE["FOREGROUND_REQUIRED"]) + " Use this session to inspect or close."
                    failure = {"outcome": "needs-user-action", "code": "APP_CONTROL_FOREGROUND_REQUIRED", "session": session["id"],
                        "guidance": guidance}
                    if detail: failure.update(detail)
                    return failure
                refocus = {"outcome": "session-open", "session": session["id"],
                    "expiresInSeconds": int(max(0, lease_deadline(session) - time.time())),
                    "automaticStopOnPhone": bool(session.get("automaticStopOnPhone")),
                    "idleEndsAt": session.get("idleEndsAt"),
                    "settling": settling, **observed}
                if remaining is not None:
                    duration_seconds = info.get("swift_sim_lifetime", {}).get("duration_seconds")
                    if isinstance(duration_seconds, (int, float)) and not isinstance(duration_seconds, bool):
                        refocus["runnerDurationMinutes"] = int(duration_seconds // 60)
                    refocus["runnerSecondsRemaining"] = int(remaining)
                return refocus
            if a.minutes is not None and not 1 <= a.minutes <= 60: fail("INVALID_OPTIONS")
            info = checked_info(provider, profile)
            remaining = phone_lifetime(info)
            reopening_request = False
            if a.request:
                saved_command = a.command
                a.command = "request-get"
                testing_request(root, a)
                a.command = saved_command
                request = private_read(root / "request.json")
                # A status lookup can also resolve the previous, finished test.
                if not request_matches(request, a): fail("REQUEST_REQUIRED")
                reopening_request = request["state"] == "consumed" and request.get("sessionReleased") is True
                if request["state"] != "approved" and not reopening_request: fail("APPROVAL_REQUIRED")
                if request["deviceId"] != profile["deviceId"]: fail("DEVICE_CHANGED")
                if remaining is None: fail("BOUNDED_SETUP_REQUIRED")
                if info.get("server_version") not in ADJUSTABLE_VERSIONS: fail("BOUNDED_SETUP_REQUIRED")
                chosen = request.get("minutes", 10)
                if a.minutes is not None and a.minutes > chosen: fail("APPROVAL_REQUIRED")
                if info.get("swift_sim_lifetime", {}).get("duration_seconds") != chosen * 60: fail("UPDATE_REQUIRED")
                minutes = chosen if a.minutes is None else a.minutes
                seconds = min(minutes * 60, max(0, remaining - 2))
            elif a.authority: fail("INVALID_OPTIONS")
            elif remaining is not None:
                available = max(0, remaining - 2)
                seconds = available if a.minutes is None else min(a.minutes * 60, available)
            else:
                minutes = 10 if a.minutes is None else a.minutes
                seconds = minutes * 60
            system = info.get("system", {})
            if system.get("screen_locked") is not False:
                foreground_error(a.app, foreground=system.get("foreground_app"), locked=system.get("screen_locked"))
            started = time.time()
            if a.request and reopening_request:
                seconds = min(seconds, max(0, request.get("leaseEndsAt", 0) - started))
                if seconds < 3: fail("SESSION_ENDING")
            session = {"id": os.urandom(16).hex(), "app": a.app, "startedAt": started, "expiresAt": started + seconds,
                "deviceId": profile["deviceId"], "automaticStopOnPhone": remaining is not None}
            remember_idle_deadline(session, info)
            if a.request:
                session.update(request=a.request, name=request["name"], audience=request["audience"])
            private_write(root / "session.json", session)
            if a.request:
                request["state"] = "consumed"
                request.pop("sessionReleased", None)
                if not reopening_request:
                    request.update(leaseStartedAt=started, leaseEndsAt=session["expiresAt"])
                    request["expiresAt"] = session["expiresAt"]
                private_write(root / "request.json", request)
            try:
                settling, observed = activate_and_observe(provider, profile, session, root)
            except BaseException as error:
                # Keep the lease so an uncertain launch still has an owned cleanup path.
                detail = error.detail if isinstance(error, ControlError) and error.detail else None
                guidance = (foreground_guidance(detail) if detail else GUIDANCE["FOREGROUND_REQUIRED"]) + " Use this session to inspect or close."
                failure = {"outcome": "needs-user-action", "code": "APP_CONTROL_FOREGROUND_REQUIRED", "session": session["id"],
                    "guidance": guidance}
                if detail: failure.update(detail)
                return failure
            opened_result = {"outcome": "session-open", "session": session["id"], "expiresInSeconds": int(seconds),
                "automaticStopOnPhone": remaining is not None, "idleEndsAt": session.get("idleEndsAt"),
                "settling": settling, **observed}
            if remaining is not None:
                duration_seconds = info.get("swift_sim_lifetime", {}).get("duration_seconds")
                if isinstance(duration_seconds, (int, float)) and not isinstance(duration_seconds, bool):
                    opened_result["runnerDurationMinutes"] = int(duration_seconds // 60)
                opened_result["runnerSecondsRemaining"] = int(remaining)
            return opened_result
        session = session_for(root, a.session, allow_expired=a.command == "close" and not a.keep_runner)
        if a.command == "close":
            if a.keep_runner: return release_session(root, session)
            return close_runner(provider, profile, root)
        if a.command == "record-scope":
            if not session.get("request"): fail("APPROVAL_REQUIRED")
            request = private_read(root / "request.json")
            if (request.get("id") != session["request"] or request.get("state") != "consumed"
                    or request.get("app") != session["app"] or request.get("deviceId") != profile["deviceId"]):
                fail("APPROVAL_REQUIRED")
            remember_idle_deadline(session, checked_info(provider, profile, session["app"]))
            session_for(root, a.session)
            import ipaddress
            return {"outcome": "record-scope", "app": session["app"], "request": session["request"],
                "peer": str(ipaddress.ip_address(profile["host"])), "expiresAt": lease_deadline(session)}
        if a.command == "screen": return {"outcome": "observed", **observation(provider, profile, session, root, a.filter, recover_unknown=True)}
        if a.command == "screenshot":
            info = ensure_foreground(provider, profile, session["app"])
            value = provider.call("screenshot", {"bundle_id": session["app"], "format": "jpeg", "quality": 0.6, "scale": 1})
            if value.get("scope") != "app" or value.get("scoped_to") != session["app"]: fail("CAPTURE_UNAVAILABLE")
            remember_idle_deadline(session, checked_info(provider, profile, session["app"]))
            import base64
            encoded = value.get("data", "")
            if not isinstance(encoded, str) or len(encoded) > 6 * 1024 * 1024: fail("CAPTURE_UNAVAILABLE")
            try: image = base64.b64decode(encoded, validate=True)
            except Exception: fail("CAPTURE_UNAVAILABLE")
            if not image.startswith(b"\xff\xd8") or not image.endswith(b"\xff\xd9") or len(image) > 4 * 1024 * 1024: fail("CAPTURE_UNAVAILABLE")
            scale = value.get("scale")
            if not _is_finite(scale) or not 0 < scale <= 3: fail("CAPTURE_UNAVAILABLE")
            session["observation"] = {"id": os.urandom(12).hex(), "at": time.time(), "used": False, "kind": "image",
                "width": info.get("point_width"), "height": info.get("point_height")}
            directory = root / "screenshots"; check_root(directory, create=True)
            target = directory / (os.urandom(12).hex() + ".jpg")
            fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, "wb") as file: file.write(image)
            private_write(root / "session.json", session)
            return {"outcome": "captured", "app": session["app"], "path": str(target), "mimeType": "image/jpeg", "bytes": len(image),
                "observation": session["observation"]["id"], "imageScale": scale, "coordinateSpace": "points",
                "pointWidth": info.get("point_width"), "pointHeight": info.get("point_height") }
        checked_info(provider, profile, session["app"])
        before = session.get("observation", {}).get("digest") if session.get("observation", {}).get("kind") == "tree" else None
        params = {"settle": True, "settle_timeout": 1}
        if a.command == "tap" and a.text is not None:
            if a.x is not None or a.y is not None or not 1 <= len(a.text) <= 300: fail("INVALID_OPTIONS")
            found = provider.call("find_element", {"bundle_id": session["app"], "element_id": a.text, "match": "exact",
                **({"element_type": a.type} if a.type else {})})
            if found.get("exists") is not True or found.get("hittable") is not True or not found.get("ref"): fail("ELEMENT_UNAVAILABLE")
            checked_info(provider, profile, session["app"])
            params["ref"] = found["ref"]; method = "tap"
        else:
            obs = use_observation(session, a.observation)
            if a.command == "tap":
                if a.x is None or a.y is None or not all(_is_finite(v) for v in [a.x, a.y, obs.get("width"), obs.get("height")]): fail("INVALID_OPTIONS")
                if not 0 <= a.x <= obs["width"] or not 0 <= a.y <= obs["height"]: fail("INVALID_OPTIONS")
                params.update(x=a.x, y=a.y); method = "tap"
            elif a.command == "type":
                text = a.text
                if a.text_file:
                    if text is not None: fail("INVALID_OPTIONS")
                    # A JSON string file avoids putting sensitive test input in process arguments.
                    text = private_read(a.text_file)
                if not isinstance(text, str) or len(text) > 2000: fail("INVALID_OPTIONS")
                params.update(text=text, clear=a.clear, submit=a.submit); method = "type"
            elif a.command == "scroll":
                directions = {"down": "up", "up": "down", "left": "right", "right": "left"}
                if a.direction not in directions: fail("INVALID_OPTIONS")
                params.update(direction=directions[a.direction], distance=280, velocity="slow"); method = "swipe"
            else: fail("INVALID_OPTIONS")
        session.get("observation", {})["used"] = True
        private_write(root / "session.json", session)
        try: action_result = provider.call(method, params)
        except BaseException: fail("ACTION_UNCONFIRMED")
        try: observed = observation(provider, profile, session, root)
        except BaseException: fail("ACTION_UNCONFIRMED")
        return {"outcome": "input-sent", "sourceChanged": before != session["observation"]["digest"] if before is not None else None,
            "settling": settling_feedback(action_result), **observed}

def main():
    os.umask(0o077)
    try:
        request = json.loads(sys.stdin.read(65536))
        result = execute(request["args"], Path(request["stateRoot"]))
    except ControlError as error:
        result = {"outcome": "needs-user-action", "code": "APP_CONTROL_" + error.code, "guidance": GUIDANCE[error.code]}
        if error.busy:
            result["busy"] = error.busy
            if error.code == "SESSION_BUSY": result["guidance"] = busy_guidance(error.busy)
        if error.detail:
            result.update(error.detail)
            if error.code == "FOREGROUND_REQUIRED": result["guidance"] = foreground_guidance(error.detail)
    except BaseException:
        # Provider exceptions may contain tokens, addresses or typed text. Never echo them.
        result = {"outcome": "needs-user-action", "code": "APP_CONTROL_UNAVAILABLE", "guidance": GUIDANCE["UNAVAILABLE"]}
    result["schemaVersion"] = 1
    print(json.dumps(result))
    return 1 if result["outcome"] == "needs-user-action" else 0

if __name__ == "__main__": sys.exit(main())
