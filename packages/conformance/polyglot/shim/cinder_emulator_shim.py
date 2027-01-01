"""Harness shim for firebase-admin-python's integration tests (loaded with `pytest -p cinder_emulator_shim`).

The suite's own sign-in helpers (integration/test_auth.py: _sign_in, _sign_in_with_password, ...) post to the
production Identity Toolkit at https://www.googleapis.com/identitytoolkit/v3/... with a hard-coded URL, because the
suite normally runs against a real project. When FIREBASE_AUTH_EMULATOR_HOST is set, this shim sends those calls to
the emulator address instead, using the Auth emulator's URL scheme (http://{host}/{original host}{original path}),
which is exactly how the Firebase client SDKs reach the Auth emulator. Nothing else in the suite changes: the
requests, their bodies and the assertions on the answers are the suite's own.

Every other request to a non-local host (Google's OAuth token endpoint, IAM, the tenant management API, which
firebase-admin-python calls without an emulator override) is refused with a ConnectionError, so a conformance run
never sends the throwaway credentials anywhere: those tests fail with "blocked by the conformance harness".
"""
import os
from urllib.parse import urlsplit

import requests

_HOSTS = ("www.googleapis.com", "identitytoolkit.googleapis.com", "securetoken.googleapis.com")
_emulator = os.environ.get("FIREBASE_AUTH_EMULATOR_HOST")
_original = requests.Session.request


def _request(self, method, url, *args, **kwargs):
    if _emulator and isinstance(url, str):
        parts = urlsplit(url)
        if parts.scheme == "https" and parts.hostname in _HOSTS and (
            parts.hostname != "www.googleapis.com" or parts.path.startswith("/identitytoolkit/")
        ):
            url = f"http://{_emulator}/{parts.hostname}{parts.path}" + (f"?{parts.query}" if parts.query else "")
            parts = urlsplit(url)
        if parts.hostname not in ("127.0.0.1", "localhost", "::1"):
            raise requests.ConnectionError(f"{parts.scheme}://{parts.hostname} blocked by the conformance harness (no emulator override in the SDK)")
    return _original(self, method, url, *args, **kwargs)


if _emulator:
    requests.Session.request = _request
