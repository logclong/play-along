"""Local server for the play-along app: serves the pages and stores songs in ./songs.

Run:  python server.py   (then open http://127.0.0.1:8765/)
Only listens on 127.0.0.1, so nothing is reachable from other machines.

API
  GET    /api/songs                  list of songs (summary)
  POST   /api/songs                  create a song (JSON body) -> {id}
  GET    /api/songs/<id>             full song JSON
  PUT    /api/songs/<id>             update fields (JSON body, merged)
  DELETE /api/songs/<id>             delete the song and its files
  PUT    /api/songs/<id>/audio       upload an audio file (raw body, X-Filename header)
  DELETE /api/songs/<id>/audio       remove the audio file
  GET    /api/songs/<id>/features    saved analysis (note measurements, no audio)
  PUT    /api/songs/<id>/features    save analysis
  GET    /api/lookup/spotify?url=    title, artist, year, length, album art of a Spotify track
  GET    /api/lookup/bpm?title=&artist=   tempo from SongBPM
  GET    /api/lookup/ug?url=         chord sheet, capo, tuning, chord shapes from an Ultimate Guitar tab page
  GET    /api/lookup/ugsearch?title=&artist=   find Ultimate Guitar chord tabs through a web search API
                                     (Brave Search API or Google Programmable Search; key in config.json)
  GET    /api/lookup/spotifysearch?title=&artist=   find the song on Spotify (Spotify Web API keys)

config.json (next to this file, never served to the browser), either of:
  {"brave_api_key": "..."}                                   https://api-dashboard.search.brave.com/
  {"google_api_key": "...", "google_cx": "..."}              Google Programmable Search JSON API
plus, optionally:
  {"spotify_client_id": "...", "spotify_client_secret": "..."}   https://developer.spotify.com/dashboard
  {"getsongbpm_api_key": "..."}                              https://getsongbpm.com/api (needs a backlink)

Lookups fetch one public page per request, only when you ask (each site's robots.txt allows
those pages; Ultimate Guitar's search page is disallowed, so it is never fetched here).
"""
import html, json, os, re, secrets, time, urllib.parse, urllib.request
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler

ROOT = os.path.dirname(os.path.abspath(__file__))
SONGS = os.path.join(ROOT, "songs")
os.makedirs(SONGS, exist_ok=True)
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,80}$")
AUDIO_EXT = {".mp3", ".m4a", ".aac", ".wav", ".ogg", ".oga", ".flac", ".opus", ".webm"}
MAX_JSON = 20 * 1024 * 1024
MAX_AUDIO = 200 * 1024 * 1024


def song_path(sid):
    return os.path.join(SONGS, sid + ".json")


def read_song(sid):
    with open(song_path(sid), encoding="utf-8") as f:
        return json.load(f)


def write_song(song):
    song["updated"] = int(time.time())
    tmp = song_path(song["id"]) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(song, f, ensure_ascii=False, indent=1)
    os.replace(tmp, song_path(song["id"]))


def slugify(title):
    s = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")[:50] or "song"
    sid = s
    while os.path.exists(song_path(sid)):
        sid = f"{s}-{secrets.token_hex(2)}"
    return sid


CONFIG = os.path.join(ROOT, "config.json")


def config():
    try:
        with open(CONFIG, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return {}


CONFIG_KEYS = ("brave_api_key", "google_api_key", "google_cx", "spotify_client_id", "spotify_client_secret", "getsongbpm_api_key")


def config_status(c=None):
    c = config() if c is None else c
    return {"brave": bool(c.get("brave_api_key")), "google": bool(c.get("google_api_key") and c.get("google_cx")),
            "spotify": bool(c.get("spotify_client_id") and c.get("spotify_client_secret")),
            "getsongbpm": bool(c.get("getsongbpm_api_key"))}


# ---- Spotify Web API (client-credentials: app-only access, no user login)
_sp_token = {"value": None, "exp": 0, "id": None}


def spotify_token():
    c = config()
    cid, sec = c.get("spotify_client_id"), c.get("spotify_client_secret")
    if not (cid and sec):
        return None
    if _sp_token["value"] and _sp_token["id"] == cid and time.time() < _sp_token["exp"] - 60:
        return _sp_token["value"]
    import base64
    req = urllib.request.Request("https://accounts.spotify.com/api/token", data=b"grant_type=client_credentials",
                                 headers={"Authorization": "Basic " + base64.b64encode(f"{cid}:{sec}".encode()).decode(),
                                          "Content-Type": "application/x-www-form-urlencoded", "User-Agent": UA})
    with urllib.request.urlopen(req, timeout=12) as r:
        d = json.load(r)
    _sp_token.update(value=d["access_token"], exp=time.time() + int(d.get("expires_in", 3600)), id=cid)
    return _sp_token["value"]


def spotify_api(path):
    tok = spotify_token()
    if not tok:
        raise LookupError("no Spotify keys: add them with the settings button")
    req = urllib.request.Request("https://api.spotify.com/v1/" + path, headers={"Authorization": "Bearer " + tok, "User-Agent": UA})
    with urllib.request.urlopen(req, timeout=12) as r:
        return json.load(r)


def track_info(t):
    imgs = (t.get("album") or {}).get("images") or []
    rd = (t.get("album") or {}).get("release_date") or ""
    return {"spotify": "https://open.spotify.com/track/" + t["id"], "title": t.get("name"),
            "artist": ", ".join(a.get("name", "") for a in t.get("artists") or []),
            "album": (t.get("album") or {}).get("name"), "year": int(rd[:4]) if rd[:4].isdigit() else None,
            "duration": round((t.get("duration_ms") or 0) / 1000) or None,
            "art": (sorted(imgs, key=lambda i: abs((i.get("width") or 300) - 300))[0]["url"] if imgs else None)}


def search_spotify(title, artist):
    if not title:
        raise ValueError("a title is needed")
    q = f'track:"{title}"' + (f' artist:"{artist}"' if artist else "")
    d = spotify_api("search?" + urllib.parse.urlencode({"q": q, "type": "track", "limit": 8}))
    items = (d.get("tracks") or {}).get("items") or []
    if not items and artist:                                   # loosen the query once
        d = spotify_api("search?" + urllib.parse.urlencode({"q": f"{title} {artist}", "type": "track", "limit": 8}))
        items = (d.get("tracks") or {}).get("items") or []
    want_t, want_a = slug(title), slug(artist)
    out = []
    for t in items:
        info = track_info(t)
        score = (3 if slug(info["title"]) == want_t else 1 if want_t in slug(info["title"]) else 0)
        score += (2 if want_a and want_a in slug(info["artist"]) else 0)
        score -= 1 if re.search(r"\b(live|remix|acoustic|demo|instrumental|karaoke|cover)\b", (info["title"] or "") + " " + (info["album"] or ""), re.I) else 0
        out.append(info | {"score": score})
    out.sort(key=lambda x: -x["score"])
    return {"results": out}


# ---- GetSongBPM API (tempo, key, time signature)
def getsongbpm(title, artist):
    key = config().get("getsongbpm_api_key")
    if not key:
        return None
    base = "https://api.getsong.co"                             # docs v1.3; old domain redirects here
    hdrs = {"User-Agent": UA, "X-API-KEY": key}                 # header keeps the key out of URLs
    if artist:
        url = f"{base}/search/?" + urllib.parse.urlencode({"type": "both", "lookup": f"song:{title} artist:{artist}", "limit": 10})
    else:
        url = f"{base}/search/?" + urllib.parse.urlencode({"type": "song", "lookup": title, "limit": 30})
    with urllib.request.urlopen(urllib.request.Request(url, headers=hdrs), timeout=12) as r:
        d = json.load(r)
    items = d.get("search") if isinstance(d.get("search"), list) else []
    want_t, want_a = slug(title), slug(artist)
    def score(x):
        a = (x.get("artist") or {}).get("name") if isinstance(x.get("artist"), dict) else x.get("artist")
        return (2 if slug(x.get("title") or x.get("song_title")) == want_t else 0) + (2 if want_a and want_a in slug(a or "") else 0)
    items.sort(key=lambda x: -score(x))
    if not items or score(items[0]) < 2:
        raise ValueError("GetSongBPM has no match for this song")
    it = items[0]
    if not it.get("tempo") and it.get("id"):                    # details live on the song endpoint
        try:
            url = f"{base}/song/?" + urllib.parse.urlencode({"id": it["id"]})
            with urllib.request.urlopen(urllib.request.Request(url, headers=hdrs), timeout=12) as r:
                it = (json.load(r).get("song") or it)
        except Exception:
            pass
    tempo = it.get("tempo") or it.get("song_tempo")
    try:
        tempo = float(tempo); tempo = int(tempo) if tempo.is_integer() else tempo
    except (TypeError, ValueError):
        tempo = None
    ts = it.get("time_sig")                                     # "4/4" in examples, integer per the field table
    if isinstance(ts, (int, float)) or (isinstance(ts, str) and ts.strip().isdigit()):
        ts = f"{int(ts)}/4"
    out = {"bpm": tempo, "key": it.get("key_of") or it.get("song_key"), "timeSig": ts or None,
           "source": "GetSongBPM", "link": it.get("uri") or "https://getsongbpm.com"}
    if not out["bpm"]:
        raise ValueError("GetSongBPM has no tempo for this song")
    return out


def search_ug(title, artist):
    """Find Ultimate Guitar tab pages for a song with a web search API. Returns ranked tab links."""
    if not title:
        raise ValueError("a title is needed")
    cfg = config()
    q = f'site:tabs.ultimate-guitar.com "{title}"' + (f' "{artist}"' if artist else "") + " chords"
    hits = []
    if cfg.get("brave_api_key"):
        req = urllib.request.Request("https://api.search.brave.com/res/v1/web/search?" + urllib.parse.urlencode({"q": q, "count": 20}),
                                     headers={"Accept": "application/json", "X-Subscription-Token": cfg["brave_api_key"], "User-Agent": UA})
        with urllib.request.urlopen(req, timeout=12) as r:
            data = json.load(r)
        hits = [(x.get("url"), x.get("title")) for x in (data.get("web") or {}).get("results") or []]
        engine = "Brave Search"
    elif cfg.get("google_api_key") and cfg.get("google_cx"):
        url = "https://www.googleapis.com/customsearch/v1?" + urllib.parse.urlencode({"key": cfg["google_api_key"], "cx": cfg["google_cx"], "q": q, "num": 10})
        with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=12) as r:
            data = json.load(r)
        hits = [(x.get("link"), x.get("title")) for x in data.get("items") or []]
        engine = "Google"
    else:
        raise LookupError("no search API key: add one to config.json (see the top of server.py)")
    want_t, want_a = slug(title), slug(artist)
    out, seen = [], set()
    for link, ttl in hits:
        m = re.match(r"^https://tabs\.ultimate-guitar\.com/tab/([\w-]+)/([\w-]+?)-(chords|tabs|ukulele|bass|official|pro|power|guitar-pro|video)-(\d+)/?$", link or "")
        if not m or link in seen:
            continue
        seen.add(link)
        art_slug, song_slug, kind = m.group(1), m.group(2), m.group(3)
        score = (3 if kind == "chords" else 1 if kind in ("tabs", "ukulele") else 0)
        score += 2 if song_slug == want_t else (1 if want_t and want_t in song_slug else -2)
        score += (2 if art_slug == want_a else 0) if want_a else 0
        out.append({"url": link.rstrip("/"), "title": html.unescape(re.sub(r"<[^>]+>", "", ttl or "")), "kind": kind, "score": score})
    out.sort(key=lambda x: -x["score"])
    return {"engine": engine, "results": out}


UA = "PlayAlong/1.0 (personal chord practice app; one page per user request)"


def fetch(url, timeout=12):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "en"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read(3 * 1024 * 1024).decode("utf-8", "replace")


def meta(page, prop):
    m = re.search(r'<meta[^>]+(?:property|name)="' + re.escape(prop) + r'"[^>]+content="([^"]*)"', page)
    return html.unescape(m.group(1)) if m else None


def lookup_spotify(url):
    m = re.search(r"open\.spotify\.com/(?:intl-[a-z-]+/)?track/([A-Za-z0-9]{10,30})", url or "")
    if not m:
        raise ValueError("not a Spotify track link")
    tid = m.group(1)
    track = f"https://open.spotify.com/track/{tid}"
    if spotify_token():
        try:
            return track_info(spotify_api("tracks/" + tid)) | {"via": "Spotify Web API"}
        except Exception:
            pass                                               # fall back to the public page
    out = {"spotify": track}
    try:
        oe = json.loads(fetch("https://open.spotify.com/oembed?url=" + urllib.parse.quote(track, safe="")))
        out["title"] = oe.get("title"); out["art"] = oe.get("thumbnail_url")
    except Exception:
        pass
    page = fetch(track)
    out["title"] = meta(page, "og:title") or out.get("title")
    desc = meta(page, "og:description") or ""          # "Artist · Album · Song · 2018"
    parts = [p.strip() for p in desc.split("·")]
    if parts and parts[0]:
        out["artist"] = parts[0]
    if len(parts) >= 2 and parts[1] and parts[1] != "Song":
        out["album"] = parts[1]
    yr = re.search(r"\b(19|20)\d{2}\b", desc)
    if yr:
        out["year"] = int(yr.group(0))
    dur = meta(page, "music:duration")
    if dur and dur.isdigit():
        out["duration"] = int(dur)
    out["art"] = out.get("art") or meta(page, "og:image")
    return out


def slug(s):
    return re.sub(r"-+", "-", re.sub(r"[^a-z0-9]+", "-", (s or "").lower().replace("&", "and"))).strip("-")


def lookup_bpm(title, artist):
    if not title or not artist:
        raise ValueError("title and artist are needed")
    try:
        g = getsongbpm(title, artist)
        if g:
            return g
    except Exception:
        pass                                                   # fall back to SongBPM's page
    url = f"https://songbpm.com/@{slug(artist)}/{slug(title)}"
    page = fetch(url)
    text = re.sub(r"\s+", " ", html.unescape(re.sub(r"<script[\s\S]*?</script>|<style[\s\S]*?</style>|<[^>]+>", " ", page)))
    m = re.search(r"Tempo \(BPM\) (\d{2,3}(?:\.\d+)?)", text) or re.search(r"with a tempo of (\d{2,3}(?:\.\d+)?) BPM", text)
    if not m:
        raise ValueError("SongBPM has no tempo for this song")
    return {"bpm": float(m.group(1)) if "." in m.group(1) else int(m.group(1)), "source": "SongBPM", "link": url}


def ug_to_text(content):
    t = content.replace("\r", "")
    t = re.sub(r"\[/?tab\]", "", t)
    t = re.sub(r"\[ch\](.*?)\[/ch\]", r"\1", t)
    return t.strip("\n") + "\n"


def lookup_ug(url):
    if not re.match(r"^https://tabs\.ultimate-guitar\.com/tab/[\w%./-]+$", url or ""):
        raise ValueError("paste a tabs.ultimate-guitar.com/tab/... link")
    page = fetch(url)
    m = re.search(r'class="js-store" data-content="([^"]*)"', page)
    if not m:
        raise ValueError("couldn't read that tab page")
    data = json.loads(html.unescape(m.group(1)))["store"]["page"]["data"]
    tab, tv = data.get("tab") or {}, data.get("tab_view") or {}
    content = (tv.get("wiki_tab") or {}).get("content")
    if not content:
        raise ValueError("that page has no chord sheet text (it may be a Pro/official tab)")
    mt = tv.get("meta") or {}
    shapes = {}
    for name, variants in (tv.get("applicature") or {}).items():
        try:
            fr = variants[0]["frets"][::-1]               # UG lists high E first
            shapes[name] = ["x" if f < 0 else f for f in fr]
        except Exception:
            pass
    bpm = None
    for st in tv.get("strummings") or []:
        if st.get("bpm"):
            bpm = st["bpm"]; break
    cover = ((tab.get("album_cover") or {}).get("web_album_cover") or {}).get("small")
    return {
        "title": tab.get("song_name"), "artist": tab.get("artist_name"), "type": tab.get("type"),
        "rating": round(tab.get("rating") or 0, 2), "votes": tab.get("votes"), "version": tab.get("version"),
        "capo": mt.get("capo") or 0, "tuning": (mt.get("tuning") or {}).get("value"),
        "sheet": ug_to_text(content), "shapes": shapes, "strumBpm": bpm, "art": cover, "url": url,
        "versions": [{"url": v.get("tab_url"), "version": v.get("version"), "type": v.get("type"),
                      "rating": round(v.get("rating") or 0, 2), "votes": v.get("votes")}
                     for v in (tv.get("versions") or []) if v.get("tab_url")],
    }


def summary(song):
    st = song.get("state") or {}
    times = st.get("times") or []
    return {k: song.get(k) for k in ("id", "title", "artist", "capo", "bpm", "updated", "audio", "spotify", "lrclib", "art", "year", "key", "timeSig")} | {
        "timed": sum(1 for t in times if t is not None), "chords": len(times)}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, fmt, *args):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    # ---- helpers
    def send_json(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def error_json(self, code, msg):
        self.send_json({"error": msg}, code)

    def body(self, limit):
        n = int(self.headers.get("Content-Length") or 0)
        if n > limit:
            raise ValueError("too large")
        return self.rfile.read(n)

    def send_audio(self, fn):
        """Serve an uploaded audio file with Range support (browsers need it to seek)."""
        if "/" in fn or "\\" in fn or ".." in fn:
            return self.error_json(400, "bad name")
        fp = os.path.join(SONGS, fn)
        if not os.path.isfile(fp):
            return self.error_json(404, "not found")
        size = os.path.getsize(fp)
        ctype = self.guess_type(fp)
        start, end, code = 0, size - 1, 200
        m = re.match(r"bytes=(\d*)-(\d*)$", self.headers.get("Range") or "")
        if m and (m.group(1) or m.group(2)):
            if m.group(1):
                start = int(m.group(1)); end = int(m.group(2)) if m.group(2) else size - 1
            else:
                start = max(0, size - int(m.group(2)))
            end = min(end, size - 1)
            if start > end:
                self.send_response(416); self.send_header("Content-Range", f"bytes */{size}"); self.end_headers(); return
            code = 206
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        if code == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        with open(fp, "rb") as f:
            f.seek(start)
            left = end - start + 1
            while left > 0:
                chunk = f.read(min(1 << 16, left))
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError):
                    return
                left -= len(chunk)

    def route(self):
        path = urllib.parse.urlparse(self.path).path
        m = re.match(r"^/api/songs(?:/([^/]+))?(?:/(audio|features))?/?$", path)
        if not m:
            return None
        sid, sub = m.group(1), m.group(2)
        if sid is not None and not ID_RE.match(sid):
            return "bad"
        return sid, sub

    # ---- methods
    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if u.path.startswith("/api/lookup/"):
            q = {k: v[0] for k, v in urllib.parse.parse_qs(u.query).items()}
            kind = u.path[len("/api/lookup/"):].strip("/")
            try:
                if kind == "spotify":
                    return self.send_json(lookup_spotify(q.get("url")))
                if kind == "bpm":
                    return self.send_json(lookup_bpm(q.get("title"), q.get("artist")))
                if kind == "ug":
                    return self.send_json(lookup_ug(q.get("url")))
                if kind == "spotifysearch":
                    return self.send_json(search_spotify(q.get("title"), q.get("artist")))
                if kind == "ugsearch":
                    return self.send_json(search_ug(q.get("title"), q.get("artist")))
                return self.error_json(404, "unknown lookup")
            except ValueError as e:
                return self.error_json(400, str(e))
            except LookupError as e:
                return self.error_json(409, str(e))
            except urllib.error.HTTPError as e:
                return self.error_json(502, f"the site answered {e.code}")
            except Exception as e:
                return self.error_json(502, f"lookup failed: {e}")
        if u.path == "/api/config":                       # which search keys exist (never the keys)
            return self.send_json(config_status())
        r = self.route()
        if r is None:
            # don't serve the server's own source or temp files
            p = urllib.parse.urlparse(self.path).path
            if p.endswith((".py", ".tmp")) or os.path.basename(p).lower() == "config.json":
                return self.error_json(404, "not found")
            if p.startswith("/songs/") and ".audio." in p:
                return self.send_audio(urllib.parse.unquote(p[len("/songs/"):]))
            return super().do_GET()
        if r == "bad":
            return self.error_json(400, "bad id")
        sid, sub = r
        if sid is None:
            out = []
            for fn in os.listdir(SONGS):
                if fn.endswith(".json") and not fn.endswith(".features.json"):
                    try:
                        out.append(summary(read_song(fn[:-5])))
                    except Exception:
                        pass
            out.sort(key=lambda s: (s.get("title") or "").lower())
            return self.send_json(out)
        if not os.path.exists(song_path(sid)):
            return self.error_json(404, "no such song")
        if sub == "features":
            fp = os.path.join(SONGS, sid + ".features.json")
            if not os.path.exists(fp):
                return self.error_json(404, "no saved analysis")
            with open(fp, encoding="utf-8") as f:
                return self.send_json(json.load(f))
        song = read_song(sid)
        song["hasFeatures"] = os.path.exists(os.path.join(SONGS, sid + ".features.json"))
        return self.send_json(song)

    def do_POST(self):
        r = self.route()
        if r is None or r == "bad" or r[0] is not None:
            return self.error_json(404, "not found")
        try:
            data = json.loads(self.body(MAX_JSON) or b"{}")
        except Exception as e:
            return self.error_json(400, f"bad request: {e}")
        title = (data.get("title") or "").strip()
        if not title:
            return self.error_json(400, "title is required")
        song = {"id": slugify(title), "created": int(time.time())}
        for k in ("title", "artist", "capo", "tuning", "bpm", "spotify", "lrclib", "sheet", "shapes", "notes",
                  "art", "album", "year", "duration", "ug", "key", "timeSig"):
            if k in data:
                song[k] = data[k]
        song["title"] = title
        write_song(song)
        return self.send_json({"id": song["id"]}, 201)

    def do_PUT(self):
        if urllib.parse.urlparse(self.path).path == "/api/config":
            try:
                data = json.loads(self.body(64 * 1024) or b"{}")
            except Exception:
                return self.error_json(400, "bad request")
            c = config()
            for k in CONFIG_KEYS:
                if k in data:
                    v = str(data[k] or "").strip()
                    if v:
                        c[k] = v
                    else:
                        c.pop(k, None)
            with open(CONFIG, "w", encoding="utf-8") as f:
                json.dump(c, f, indent=1)
            return self.send_json(config_status(c))
        r = self.route()
        if r is None or r == "bad" or r[0] is None:
            return self.error_json(404, "not found")
        sid, sub = r
        if not os.path.exists(song_path(sid)):
            return self.error_json(404, "no such song")
        try:
            if sub == "audio":
                name = urllib.parse.unquote(self.headers.get("X-Filename") or "audio.mp3")
                ext = os.path.splitext(name)[1].lower()
                if ext not in AUDIO_EXT:
                    return self.error_json(400, "unsupported audio type " + ext)
                data = self.body(MAX_AUDIO)
                song = read_song(sid)
                old = song.get("audio")
                if old and os.path.exists(os.path.join(SONGS, old)):
                    os.remove(os.path.join(SONGS, old))
                fn = f"{sid}.audio{ext}"
                with open(os.path.join(SONGS, fn), "wb") as f:
                    f.write(data)
                song["audio"], song["audioName"] = fn, os.path.basename(name)
                write_song(song)
                return self.send_json({"audio": fn})
            data = json.loads(self.body(MAX_JSON) or b"{}")
            if sub == "features":
                with open(os.path.join(SONGS, sid + ".features.json"), "w", encoding="utf-8") as f:
                    json.dump(data, f)
                return self.send_json({"ok": True})
            song = read_song(sid)
            for k, v in data.items():
                if k not in ("id", "created", "updated", "audio", "audioName", "hasFeatures"):
                    song[k] = v
            write_song(song)
            return self.send_json({"ok": True, "updated": song["updated"]})
        except ValueError as e:
            return self.error_json(413 if "large" in str(e) else 400, str(e))

    def do_DELETE(self):
        r = self.route()
        if r is None or r == "bad" or r[0] is None:
            return self.error_json(404, "not found")
        sid, sub = r
        if not os.path.exists(song_path(sid)):
            return self.error_json(404, "no such song")
        song = read_song(sid)
        if sub == "audio":
            if song.get("audio") and os.path.exists(os.path.join(SONGS, song["audio"])):
                os.remove(os.path.join(SONGS, song["audio"]))
            song.pop("audio", None); song.pop("audioName", None)
            write_song(song)
            return self.send_json({"ok": True})
        for fn in (sid + ".json", sid + ".features.json", song.get("audio") or ""):
            p = os.path.join(SONGS, fn)
            if fn and os.path.exists(p):
                os.remove(p)
        return self.send_json({"ok": True})


if __name__ == "__main__":
    port = int(os.environ.get("PORT", "8765"))
    print(f"Play-along server on http://127.0.0.1:{port}/  (songs in {SONGS})", flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
