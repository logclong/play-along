# Play Along

A local web app for playing guitar along with songs: the chord sheet scrolls with the music and
highlights each chord as it happens, with chord diagrams for the current and next chord.

## Run it

```
python server.py
```

Then open http://127.0.0.1:8765/. The server only listens on your own computer.

## What it does

- **Song library** (home page): add songs by pasting a chord sheet or loading a text file, with an
  optional audio file. Songs are stored in `songs/` (not tracked by git).
- **Auto-fill**: from a Spotify link (or a title and artist, with Spotify API keys) it looks up the
  details and album art, time-synced lyrics from LRCLIB, the tempo (SongBPM / GetSongBPM), and
  imports chords from an Ultimate Guitar tab page.
- **Chord timing**, several ways:
  - *Sync from lyrics*: each chord takes the timestamp of the word it sits over (LRCLIB word timings).
  - *Hybrid: lyrics + mic*: plays the Spotify track out loud and listens; lyric-timed chords are
    fine-tuned and the rest (intro, instrumental, outro) are placed from the audio. Only note
    measurements are kept, never audio.
  - *Audio file*: the same detection on an uploaded file.
  - *Record timings*: tap along by hand; taps are kept exactly when re-detecting.
- **Detector** (`dsp.js`): chroma features, chord templates from the actual voicings (with capo and
  overtones), key search, a known-tempo beat grid, and a forced alignment of the known chord order.

## Optional API keys

Set them on the home page under **⚙ API keys** (saved to `config.json`, not tracked by git):

| Key | Adds |
|---|---|
| Spotify Client ID + secret ([dashboard](https://developer.spotify.com/dashboard), redirect URI `http://127.0.0.1:8765/`) | find songs by name, exact track details |
| GetSongBPM ([getsongbpm.com/api](https://getsongbpm.com/api)) | tempo, key and time signature |
| Brave Search ([api-dashboard.search.brave.com](https://api-dashboard.search.brave.com/)) | find Ultimate Guitar tabs automatically |

## Credits

Tempo, key and time signature data provided by [GetSongBPM](https://getsongbpm.com).
Synced lyrics from [LRCLIB](https://lrclib.net). Track details from the Spotify Web API.
