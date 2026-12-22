"""Log in to Instagram with instagrapi and hand the session to the Node CLI.

Instagram only accepts password logins through the Android app's current
Bloks/CAA flow, which instagrapi (subzeroid/instagrapi) implements and keeps up
to date. The Node CLI runs this script for the login only, then reuses the
session *and* the device identity below for its own API calls, so Instagram
sees a single device.

Protocol, one JSON object per line:
- stdin, first line: {"username", "password", "settings_path",
  "legacy_settings_path", "verbose"}
- stdout, progress: {"event": "step", "text"} for the CLI's spinner
- stdout, prompt: {"event": "prompt", "message"}; the CLI asks the user and
  answers with the code on the next stdin line, or closes stdin when it cannot
- stdout, last line: the session, or {"error", "type"} with exit status 1
"""

import json
import logging
import os
import sys
from pathlib import Path

from instagrapi import Client


def send(payload):
    sys.stdout.write(json.dumps(payload) + "\n")
    sys.stdout.flush()


def step(text):
    send({"event": "step", "text": text})


class NoAnswer(Exception):
    """The CLI has nobody to ask for a code."""


def ask(message):
    """Have the CLI prompt the user; it answers on stdin."""
    send({"event": "prompt", "message": message})
    line = sys.stdin.readline()
    if not line:
        # Not an empty code: instagrapi would wait and ask again for minutes
        raise NoAnswer("No verification code was provided.")
    return line.strip()


def emit(payload, status=0):
    # Leading newline: instagrapi may have printed a partial line to stdout.
    sys.stdout.write("\n" + json.dumps(payload) + "\n")
    sys.stdout.flush()
    sys.exit(status)


def error_type(exc):
    """Map an instagrapi exception onto the CLI's InstagramErrorType."""
    names = {cls.__name__ for cls in type(exc).__mro__}
    if names & {"BadPassword", "BadCredentials", "UserNotFound"}:
        return "INVALID_CREDENTIALS"
    if names & {"PleaseWaitFewMinutes", "RateLimitError"}:
        return "RATE_LIMITED"
    if names & {"ClientConnectionError", "ConnectionError", "Timeout"}:
        return "NETWORK_ERROR"
    # Anything else (challenge, 2FA, CAA refusal…) is not fixed by logging in
    # again: the CLI must not retry it.
    return "CHALLENGE_REQUIRED"


def save(client, settings_path):
    settings_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    client.dump_settings(settings_path)
    os.chmod(settings_path, 0o600)


def login(client, username, password):
    try:
        client.login(username, password)
    except Exception as exc:  # TwoFactorRequired's import path varies by version
        if type(exc).__name__ != "TwoFactorRequired":
            raise
        code = ask(
            "Two-factor authentication is enabled. Enter the code from your "
            "authenticator app or SMS."
        )
        if not code:
            raise
        step("Verifying the 2FA code")
        client.login(username, password, verification_code=code)


def ask_challenge_code(username, choice):
    channel = str(getattr(choice, "name", choice)).lower()
    code = ask(f"Instagram sent a verification code by {channel}.")
    step("Verifying the code")
    return code


def new_client():
    client = Client()
    client.challenge_code_handler = ask_challenge_code
    verify_certificates(client)
    return client


def verify_certificates(client):
    """Check the certificate of every server, whatever the saved settings or an
    older instagrapi (INSTA_PYTHON) say: the session must only reach Instagram."""
    client.tls_verify = True
    for name in ("public", "private", "graphql"):
        session = getattr(client, name, None)
        if session is not None:
            session.verify = True


def restore(client, path):
    """Load saved settings: the device, and the session when there is one."""
    client.load_settings(path)
    verify_certificates(client)
    return bool(client.user_id)


def is_owner(client, username):
    """Whether the restored session is the one of this account.

    Raises when the session is no longer valid, or cannot be checked.
    """
    account = client.account_info()
    phone = str(getattr(account, "phone_number", None) or "").lstrip("+")
    names = {str(account.username).lower(), str(account.email or "").lower(), phone}
    return username.strip().lower().lstrip("+") in names - {""}


def restore_legacy(client, path, username):
    """Take over a settings file named by an earlier version of the CLI.

    Its name could be shared by several accounts, so the session is used only if
    Instagram says that it is of this one. The file itself is left as it is.
    Returns the client to use, and whether it has a session.
    """
    try:
        restored = restore(client, path)
    except Exception:
        return new_client(), False  # not a settings file
    if not restored:
        return client, False  # only a device, never logged in
    step("Checking the owner of the saved session")
    try:
        if is_owner(client, username):
            return client, True
    except Exception as exc:
        if type(exc).__name__ != "LoginRequired":
            raise
        return client, True  # expired: login() logs in again on this device
    return new_client(), False


def main():
    request = json.loads(sys.stdin.readline())
    logging.basicConfig(level=logging.INFO if request.get("verbose") else logging.ERROR)

    settings_path = Path(request["settings_path"])
    legacy_path = Path(request["legacy_settings_path"])
    client = new_client()
    restored = False
    if settings_path.exists():
        try:
            # Reusing the saved device + session avoids a fresh login (and its
            # checkpoints) on every run; login() validates it first.
            restored = restore(client, settings_path)
        except Exception:
            pass
    elif legacy_path.exists():
        try:
            client, restored = restore_legacy(client, legacy_path, request["username"])
        except Exception as exc:
            # The owner is unknown: nothing is saved, and the next run asks again
            emit({"error": str(exc) or type(exc).__name__, "type": error_type(exc)}, 1)

    step("Checking the saved session" if restored else "Logging in to Instagram")
    try:
        login(client, request["username"], request["password"])
    except Exception as exc:
        # Keep the device even on failure: the next attempt (e.g. with the code
        # Instagram just sent) must come from the same phone, not a new one.
        save(client, settings_path)
        emit({"error": str(exc) or type(exc).__name__, "type": error_type(exc)}, 1)

    save(client, settings_path)

    settings = client.get_settings()
    emit(
        {
            "authorization": client.authorization,
            "user_id": str(client.user_id),
            "username": client.username or "",
            "mid": settings.get("mid") or "",
            "uuids": settings["uuids"],
            "device_settings": settings["device_settings"],
            "locale": settings.get("locale") or "",
            "timezone_offset": settings.get("timezone_offset"),
        }
    )


if __name__ == "__main__":
    main()
