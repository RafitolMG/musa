"""
Encryption at rest for the Google refresh tokens (docs/YOUTUBE-ACCOUNT.md).

AES-256-GCM with a fresh nonce each time, and the owner's user id as
associated data: a token copied onto another user's row doesn't open.

The key is GOOGLE_OAUTH_TOKEN_KEY, stretched with HKDF so any string will do.
Without it, the key is derived from the media-token secret (MEDIA_TOKEN_SECRET,
or the one kept beside the database). Either way, a key that changes leaves the
stored tokens unreadable: their owners see the account as revoked and connect
again.
"""
from __future__ import annotations

import base64
import os

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from src import config

_PREFIX = "v1."
_NONCE = 12


def _key() -> bytes:
    if config.GOOGLE_OAUTH_TOKEN_KEY:
        material, salt = config.GOOGLE_OAUTH_TOKEN_KEY.encode(), b"musa google oauth token key"
    else:
        from src import media_token

        material, salt = media_token._SECRET, b"musa google oauth from media secret"
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=salt, info=b"refresh tokens").derive(material)


_box: dict = {}


def _aead() -> AESGCM:
    # Built on first use, so a test can set the key before.
    if "aead" not in _box:
        _box["aead"] = AESGCM(_key())
    return _box["aead"]


def seal(plaintext: str, owner: str) -> str:
    nonce = os.urandom(_NONCE)
    sealed = _aead().encrypt(nonce, plaintext.encode(), owner.encode())
    return _PREFIX + base64.urlsafe_b64encode(nonce + sealed).decode()


def open_(sealed: str | None, owner: str) -> str | None:
    """The plaintext, or None when it can't be read (another key, another
    owner, damaged)."""
    if not sealed or not sealed.startswith(_PREFIX):
        return None
    try:
        raw = base64.urlsafe_b64decode(sealed[len(_PREFIX):])
        return _aead().decrypt(raw[:_NONCE], raw[_NONCE:], owner.encode()).decode()
    except (InvalidTag, ValueError):
        return None
