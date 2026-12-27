// Chord timings from time-synced lyrics (LRCLIB). Each chord sits over a column of a lyric line;
// the word under that column has a timestamp, so the chord gets that time. Chords with no word
// under them (after the end of a line, intro / instrumental / outro bars) are spread evenly in the
// gaps and flagged as estimates.

function lrcUnquote(s){
  s = s.trim();
  if (s.startsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  if (s.startsWith('"')) { try { return JSON.parse(s); } catch (e) { return s.slice(1, -1); } }
  return s;
}

// LRCLIB "lyricsfile" (YAML with word timings) -> [{text, start, end, words:[{text, start}]}]
function parseLyricsFile(y){
  const lines = []; let cur = null, w = null, m;
  for (const raw of y.split('\n')){
    if (/^plain:/.test(raw)) break;
    if ((m = raw.match(/^- text: (.*)$/))){ cur = {text: lrcUnquote(m[1]), start: 0, end: 0, words: []}; lines.push(cur); w = null; }
    else if (cur && (m = raw.match(/^  (start_ms|end_ms): (\d+)/))) cur[m[1] === 'start_ms' ? 'start' : 'end'] = +m[2]/1000;
    else if (cur && (m = raw.match(/^  - text: (.*)$/))){ w = {text: lrcUnquote(m[1]), start: 0}; cur.words.push(w); }
    else if (w && (m = raw.match(/^    start_ms: (\d+)/))) w.start = +m[1]/1000;
  }
  return lines.filter(l => l.text.trim());
}

// Plain LRC ("[mm:ss.xx] text") -> same shape, words spread evenly across each line
function parseLRC(lrc, duration){
  const raw = [];
  for (const l of lrc.split('\n')){
    const m = l.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/);
    if (m) raw.push({start: +m[1]*60 + +m[2], text: m[3]});
  }
  const lines = [];
  raw.forEach((l, i) => {
    if (!l.text.trim()) return;
    const next = i+1 < raw.length ? raw[i+1].start : (duration || l.start + 5);
    const ws = l.text.split(/\s+/).filter(Boolean);
    const span = Math.min(next - l.start, 0.38*ws.length + 0.5);
    lines.push({text: l.text, start: l.start, end: next, words: ws.map((t, k) => ({text: t, start: l.start + span*k/ws.length}))});
  });
  return lines;
}

const lrcNorm = s => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const lrcToks = s => s.split(/\s+/).map(lrcNorm).filter(Boolean);
function lrcSim(a, b){
  const A = new Set(a), B = new Set(b); let n = 0;
  A.forEach(x => { if (B.has(x)) n++; });
  return n / Math.max(1, A.size, B.size);
}
// longest-common-subsequence match of two token lists -> map from a-index to b-index
function lrcLCS(a, b){
  const n = a.length, m = b.length, L = [];
  for (let i = 0; i <= n; i++) L.push(new Int32Array(m+1));
  for (let i = n-1; i >= 0; i--) for (let j = m-1; j >= 0; j--)
    L[i][j] = a[i] === b[j] ? L[i+1][j+1] + 1 : Math.max(L[i+1][j], L[i][j+1]);
  const map = new Array(n).fill(-1);
  for (let i = 0, j = 0; i < n && j < m;){
    if (a[i] === b[j]){ map[i] = j; i++; j++; } else if (L[i+1][j] >= L[i][j+1]) i++; else j++;
  }
  return map;
}

// sections/events: the parsed chord sheet. lines: parsed synced lyrics. duration: track length (s).
// Returns {times, conf (1 = from a sung word, 0 = estimated), matchedLines, totalLines}
function lyricSync(sections, events, lines, duration){
  const N = events.length;
  const times = new Array(N).fill(null), lower = new Array(N).fill(null), cap = new Array(N).fill(null);
  const lineStart = new Array(N).fill(false);   // chord on the first sung word of a line
  const rows = [];
  sections.forEach(s => s.rows.forEach(r => { if (!r.bars && r.lyric && r.chords.length) rows.push(r); }));

  let p = 0, matched = 0;
  for (const r of rows){
    const st = lrcToks(r.lyric);
    // earliest good match in the next few lyric lines (repeated lines stay in order)
    let j = -1, bestV = 0.45;
    for (let k = p; k < Math.min(lines.length, p + 6); k++){
      const v = lrcSim(st, lrcToks(lines[k].text));
      if (v >= 0.6){ j = k; break; }
      if (v > bestV){ bestV = v; j = k; }
    }
    if (j < 0) continue;
    matched++;
    const skipped = j > p ? lines[p].start : null;     // e.g. a spoken count-in before this line
    p = j + 1;
    const L = lines[j];

    // sheet words with their columns, and a timestamp for each
    const sw = []; const re = /\S+/g; let m;
    while ((m = re.exec(r.lyric))) sw.push({tok: lrcNorm(m[0]), col: m.index, end: m.index + m[0].length});
    const lw = L.words.length ? L.words : [{text: L.text, start: L.start}];
    const map = lrcLCS(sw.map(w => w.tok), lw.map(w => lrcNorm(w.text)));
    const wt = sw.map((w, i) => map[i] >= 0 ? lw[map[i]].start : null);
    for (let i = 0; i < wt.length; i++) if (wt[i] == null){
      let a = i-1; while (a >= 0 && wt[a] == null) a--;
      let b = i+1; while (b < wt.length && wt[b] == null) b++;
      const ta = a >= 0 ? wt[a] : L.start, tb = b < wt.length ? wt[b] : (a >= 0 ? wt[a] + 0.35*(b - a) : L.start + 0.35*b);
      wt[i] = ta + (tb - ta) * (i - a) / (b - a);
    }
    const lastWord = wt.length ? wt[wt.length-1] : L.start;
    const len = r.lyric.trimEnd().length;

    r.chords.forEach((c, k) => {
      if (k === 0 && skipped != null) cap[c.idx] = skipped;
      if (c.col >= len || !sw.length){ lower[c.idx] = lastWord + 0.6; return; }   // after the sung words
      let i = sw.findIndex(w => w.end > c.col);
      if (i < 0) i = sw.length - 1;
      let t;
      if (i === 0) lineStart[c.idx] = true;
      if (c.col <= sw[i].col + 1) t = wt[i];                 // on (or just before) the start of a word
      else {                                                  // partway through a word: interpolate
        const nxt = i+1 < wt.length ? wt[i+1] : wt[i] + 0.5;
        t = wt[i] + (c.col - sw[i].col) / (sw[i].end - sw[i].col) * (nxt - wt[i]);
      }
      times[c.idx] = t;
    });
  }

  // keep the sung-word times in order
  let last = -1;
  for (let i = 0; i < N; i++) if (times[i] != null){ if (times[i] <= last) times[i] = last + 0.05; last = times[i]; }

  // fill the chords with no word: spread evenly between the known neighbours
  const conf = times.map(t => t == null ? 0 : 1);
  const end = duration || ((last > 0 ? last : 0) + 10);
  for (let i = 0; i < N;){
    if (times[i] != null){ i++; continue; }
    let j = i; while (j < N && times[j] == null) j++;
    const t0 = i > 0 ? times[i-1] : 0;
    let t1 = j < N ? times[j] : end - 2;
    if (j < N && cap[j] != null) t1 = Math.min(t1, cap[j]);
    const k = j - i;
    const lb = lower[i] != null ? Math.max(t0 + 0.05, lower[i]) : null;
    if (i === 0 || lb != null){                 // first chord of the run sits at the start of the gap
      const a = i === 0 ? 0 : lb;
      const b = Math.max(t1, a + 0.3*k);
      for (let q = 0; q < k; q++) times[i+q] = a + q*(b - a)/k;
    } else {
      const b = Math.max(t1, t0 + 0.3*(k+1));
      for (let q = 0; q < k; q++) times[i+q] = t0 + (q+1)*(b - t0)/(k+1);
    }
    i = j;
  }
  for (let i = 1; i < N; i++) if (times[i] <= times[i-1]) times[i] = times[i-1] + 0.05;
  return {times: times.map(t => Math.round(t*1000)/1000), conf, lineStart, matchedLines: matched, totalLines: rows.length};
}
