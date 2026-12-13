"""Static assets for an offline, single-file viewer. No access to feed data or tokens."""
from __future__ import annotations

import hashlib
import html
import re
from base64 import b64encode
from importlib.resources import files


def portable_head() -> str:
    static = files("aio_scope").joinpath("static")
    assets = static.joinpath("assets")

    def data(path, mime):
        return f"data:{mime};base64," + b64encode(path.read_bytes()).decode("ascii")

    def font(match):
        return data(assets.joinpath(match[1]), "font/" + match[2])

    js_path, = (p for p in assets.iterdir() if p.name.endswith(".js"))
    css_path, = (p for p in assets.iterdir() if p.name.endswith(".css"))
    js = js_path.read_text(encoding="utf-8")
    css = re.sub(r"/assets/([A-Za-z0-9_-]+\.(woff2?))", font, css_path.read_text(encoding="utf-8"))
    if "/assets/" in css or "</style" in css.lower() or "</script" in js.lower():
        raise ValueError("cannot inline this browser bundle")
    digest = b64encode(hashlib.sha256(js.encode()).digest()).decode("ascii")
    licenses = "\n\n".join(static.joinpath(name).read_text(encoding="utf-8")
                           for name in ("licenses.txt", "fonts.txt", "LICENSE.txt"))
    # Module execution is deferred until the embedded recording and root are parsed.
    return f"""<meta id="scope-csp" http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-{digest}'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'">
<link id="scope-icon" rel="icon" href="{data(static.joinpath('icon.svg'), 'image/svg+xml')}">
<style id="scope-style">{css}</style>
<script id="scope-app" type="module">{js}</script>
<template id="scope-licenses">{html.escape(licenses)}</template>"""
