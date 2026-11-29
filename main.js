/* Watch Logger v3 — log movies & series with TMDB posters into this vault.
   Flow: Ctrl+Shift+M (or Home buttons / ribbon / Ctrl+P "Log")
         1) Movie or Series + search  →  2) pick the title  →  3) status + only the questions that status needs. */
const {
  Plugin, Modal, Notice, Setting, PluginSettingTab, requestUrl, normalizePath,
} = require("obsidian");

const API = "https://api.themoviedb.org/3";
const IMG = "https://image.tmdb.org/t/p/";

// Stored status values stay the same for movies & series (so the dashboard works); labels differ.
const OPTIONS = {
  movie: [
    { key: "Watched",   icon: "✅", label: "Watched it" },
    { key: "Watchlist", icon: "🔖", label: "Want to watch" },
    { key: "Dropped",   icon: "⛔", label: "Stopped halfway" },
  ],
  tv: [
    { key: "Watching",  icon: "▶️", label: "Watching it" },
    { key: "Watched",   icon: "✅", label: "Finished it" },
    { key: "Watchlist", icon: "🔖", label: "Want to watch" },
    { key: "Dropped",   icon: "⛔", label: "Dropped it" },
  ],
};
const opt = (kind, key) => OPTIONS[kind].find((o) => o.key === key) || OPTIONS[kind][0];

const PLATFORMS = ["", "Netflix", "Shahid", "OSN+", "Prime Video", "Disney+", "Apple TV+", "YouTube", "Cinema", "TV", "Other"];

const SHARED = "_watch/settings.json";
const DEFAULTS = { token: "", moviesFolder: "Movies", seriesFolder: "Series", postersFolder: "Posters", downloadPosters: true };

// ---------- helpers (shown/typed as DD-MM-YYYY, stored as YYYY-MM-DD so Obsidian treats it as a real date) ----------
const pad = (n) => String(n).padStart(2, "0");
function todayDMY() { const d = new Date(); return `${pad(d.getDate())}-${pad(d.getMonth() + 1)}-${d.getFullYear()}`; }
function dmyToISO(s) {
  const m = String(s || "").trim().match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (!m) return null;
  const [, d, mo, y] = m;
  const dt = new Date(+y, +mo - 1, +d);
  if (dt.getDate() !== +d || dt.getMonth() !== +mo - 1) return null;
  return `${y}-${pad(mo)}-${pad(d)}`;
}
const isoToDMY = (v) => { const m = String(v || "").match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? `${m[3]}-${m[2]}-${m[1]}` : String(v || ""); };
const cleanName = (s) => String(s).replace(/[\\/:*?"<>|#^[\]]/g, "").replace(/\s+/g, " ").trim();
const yearOf = (r) => ((r && (r.release_date || r.first_air_date)) || "").slice(0, 4);
const stars = (v) => (v ? `${"★".repeat(Math.round(v / 2))}${"☆".repeat(5 - Math.round(v / 2))}  ${v}/10` : "Not rated yet");
const se = (s, e) => (s ? `S${pad(s)}` : "") + (e ? `E${pad(e)}` : "");

module.exports = class WatchLogger extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    // settings also live in a normal vault file so Dropbox/Vaultbox carries them to the phone
    this.app.workspace.onLayoutReady(async () => {
      try {
        const f = this.app.vault.getAbstractFileByPath(SHARED);
        if (f) {
          const shared = JSON.parse(await this.app.vault.read(f));
          let changed = false;
          for (const [k, v] of Object.entries(shared)) if (v !== undefined && v !== "" && !this.settings[k]) { this.settings[k] = v; changed = true; }
          if (changed) await this.saveData(this.settings);
        } else if (this.settings.token) await this.saveSettings();
      } catch (e) { console.warn("Watch Logger: shared settings", e); }
      // the vault is designed for dark mode
      try {
        if (document.body.hasClass("theme-light") && this.settings.forceDark !== false) {
          if (typeof this.app.changeTheme === "function") this.app.changeTheme("obsidian");
          else { document.body.removeClass("theme-light"); document.body.addClass("theme-dark"); }
        }
      } catch (e) {}
    });

    this.addRibbonIcon("clapperboard", "Log a movie or series", () => this.openLog());
    this.addCommand({ id: "log-watch", name: "🎬 Log a movie or series", callback: () => this.openLog() });
    this.addCommand({ id: "log-movie", name: "🎬 Log a movie", callback: () => this.openLog("movie") });
    this.addCommand({ id: "log-series", name: "📺 Log a series", callback: () => this.openLog("tv") });
    this.addCommand({
      id: "update-this",
      name: "🔁 Update this title (next episode, finished, rewatch…)",
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        const fm = f && this.app.metadataCache.getFileCache(f)?.frontmatter;
        if (!fm || !fm.tmdb_id) return false;
        if (!checking) {
          const kind = fm.type === "Series" ? "tv" : "movie";
          new DetailsModal(this, { id: fm.tmdb_id, media_type: kind, title: fm.title, name: fm.title }, f).open();
        }
        return true;
      },
    });

    // ```watch-logger``` code block → big buttons on the Home page (one tap on iPhone)
    this.registerMarkdownCodeBlockProcessor("watch-logger", (src, el) => {
      const row = el.createDiv("wl-btn-row");
      row.createEl("button", { text: "🎬  Log a movie", cls: "mod-cta wl-big" }).onclick = () => this.openLog("movie");
      row.createEl("button", { text: "📺  Log a series", cls: "mod-cta wl-big" }).onclick = () => this.openLog("tv");
    });

    this.addCommand({
      id: "change-poster",
      name: "🖼️ Change the poster of this title",
      checkCallback: (checking) => {
        const f = this.app.workspace.getActiveFile();
        const fm = f && this.app.metadataCache.getFileCache(f)?.frontmatter;
        if (!fm || !fm.tmdb_id) return false;
        if (!checking) new PosterModal(this, { id: fm.tmdb_id, media_type: fm.type === "Series" ? "tv" : "movie" }, f).open();
        return true;
      },
    });

    // ```watch-tmdb``` code block → live TMDB poster grid (trending, in cinemas…). Content = TMDB list path.
    this.registerMarkdownCodeBlockProcessor("watch-tmdb", (src, el) => this.renderGrid(src.trim(), el));
    // ```watch-shelf``` → a row of your own titles (status/type/sort/limit/min_rating)
    this.registerMarkdownCodeBlockProcessor("watch-shelf", (src, el) => this.live(el, () => this.renderShelf(src, el)));
    // ```watch-hero``` → cinematic header at the top of each title note
    this.registerMarkdownCodeBlockProcessor("watch-stats", (src, el) => this.live(el, () => this.renderStats(el, src.trim() || "full")));
    this.registerMarkdownCodeBlockProcessor("watch-spotlight", (src, el) => this.live(el, () => this.renderSpotlight(el)));
    this.registerMarkdownCodeBlockProcessor("watch-extras", (src, el, ctx) => this.renderExtras(el, ctx.sourcePath));
    this.registerMarkdownCodeBlockProcessor("watch-hero", (src, el, ctx) => this.live(el, () => this.renderHero(el, ctx.sourcePath), ctx.sourcePath));
    this.registerEvent(this.app.metadataCache.on("changed", (file) => {
      clearTimeout(this._rt);
      this._rt = setTimeout(() => this.refresh(file.path), 250);
    }));

    this.addSettingTab(new WatchSettingTab(this.app, this));

    // open the Home dashboard when the vault starts (PC and iPhone)
    this.app.workspace.onLayoutReady(() => {
      if (this.settings.openHome === false) return;
      const home = this.app.vault.getMarkdownFiles().find((f) => f.basename.endsWith("Home") && !f.path.includes("/"));
      const active = this.app.workspace.getActiveFile();
      if (home && (!active || active.path !== home.path)) this.app.workspace.getLeaf(false).openFile(home, { state: { mode: "preview" } });
    });
  }

  async saveSettings() {
    await this.saveData(this.settings);
    try {
      await this.ensureFolder("_watch");
      const json = JSON.stringify(this.settings, null, 2);
      const f = this.app.vault.getAbstractFileByPath(SHARED);
      if (f) await this.app.vault.modify(f, json); else await this.app.vault.create(SHARED, json);
    } catch (e) { console.warn(e); }
  }

  openLog(kind) {
    if (!this.settings.token) { new Notice("Watch Logger: add your TMDB token in Settings → Watch Logger."); return; }
    new SearchModal(this, kind || this.lastKind || "movie").open();
  }

  async tmdb(path, params = {}) {
    const qs = new URLSearchParams(Object.assign({ language: "en-US" }, params)).toString();
    const res = await requestUrl({ url: `${API}${path}?${qs}`, headers: { Authorization: `Bearer ${this.settings.token}`, accept: "application/json" } });
    return res.json;
  }

  async details(item) {
    this._cache = this._cache || {};
    const key = `${item.media_type}-${item.id}`;
    if (!this._cache[key]) this._cache[key] = await this.tmdb(`/${item.media_type}/${item.id}`, { append_to_response: "credits" });
    return this._cache[key];
  }

  /** All posters for a title, the "best alternate artwork" first and the official one last. */
  async posters(item) {
    this._pcache = this._pcache || {};
    const key = `${item.media_type}-${item.id}`;
    if (!this._pcache[key]) {
      try {
        const d = await this.details(item);
        const data = await this.tmdb(`/${item.media_type}/${item.id}/images`, { include_image_language: "en,null" });
        const all = (data.posters || []).filter((p) => p.file_path);
        const official = d.poster_path;
        const alt = all.filter((p) => p.file_path !== official)
          .sort((a, b) => (b.vote_average - a.vote_average) || (b.vote_count - a.vote_count));
        const list = alt.map((p) => p.file_path).slice(0, 19);
        if (official) list.push(official);
        this._pcache[key] = { list, official };
      } catch (e) { console.warn(e); this._pcache[key] = { list: [], official: null }; }
    }
    return this._pcache[key];
  }

  async setPoster(file, kind, id, posterPath) {
    const link = await this.downloadPoster(posterPath, `${kind}-${id}-${posterPath.replace(/^\//, "").split(".")[0].slice(0, 10)}`);
    await this.app.fileManager.processFrontMatter(file, (fm) => { fm.poster = link; });
    let body = await this.app.vault.read(file);
    const embed = link.startsWith("[[") ? `!${link.replace("]]", "|160]]")}` : `![|160](${link})`;
    const re = /^(!\[\[[^\]]*Posters\/[^\]]+\]\]|!\[\|\d+\]\([^)]+\))/m;
    if (re.test(body)) { body = body.replace(re, embed); await this.app.vault.modify(file, body); }
    new Notice("🖼️ Poster changed");
  }

  live(el, fn, path) {
    this._live = this._live || new Set();
    const entry = { el, fn, path };
    this._live.add(entry);
    fn();
  }
  refresh(changedPath) {
    if (!this._live) return;
    for (const x of [...this._live]) {
      if (!x.el.isConnected) { this._live.delete(x); continue; }
      if (!x.path || x.path === changedPath) x.fn();
    }
  }

  imgSrc(link) {
    if (!link) return null;
    const m = String(link).match(/^\[\[([^\]|]+)/);
    if (!m) return link;
    const f = this.app.vault.getAbstractFileByPath(m[1]);
    return f ? this.app.vault.getResourcePath(f) : null;
  }

  tile(parent, { src, title, sub, rating, badge, ribbon, onclick }) {
    const t = parent.createDiv("wl-tile");
    const frame = t.createDiv("wl-frame");
    if (src) frame.createEl("img", { attr: { src, loading: "lazy", alt: "" } });
    else frame.createDiv({ cls: "wl-noposter", text: "🎞️" });
    frame.createDiv("wl-shade");
    if (rating) frame.createDiv({ cls: "wl-rate", text: `★ ${rating}` });
    if (badge) frame.createDiv({ cls: "wl-badge-top", text: badge });
    if (ribbon) frame.createDiv({ cls: "wl-ribbon", text: ribbon });
    const cap = frame.createDiv("wl-cap");
    cap.createDiv({ cls: "wl-cap-title", text: title });
    if (sub) cap.createDiv({ cls: "wl-cap-sub", text: sub });
    t.onclick = onclick;
    return t;
  }

  makeRow(el) {
    const wrap = el.createDiv("wl-row-wrap");
    const row = wrap.createDiv("wl-row");
    const mk = (cls, txt, dir) => {
      const b = wrap.createEl("button", { cls: `wl-arrow ${cls}`, text: txt });
      b.onclick = (ev) => { ev.stopPropagation(); row.scrollBy({ left: dir * row.clientWidth * 0.85, behavior: "smooth" }); };
      return b;
    };
    const left = mk("wl-left", "‹", -1), right = mk("wl-right", "›", 1);
    const update = () => {
      const max = row.scrollWidth - row.clientWidth - 2;
      left.toggleClass("is-hidden", row.scrollLeft <= 2);
      right.toggleClass("is-hidden", row.scrollLeft >= max);
      wrap.toggleClass("fade-left", row.scrollLeft > 2);
      wrap.toggleClass("fade-right", row.scrollLeft < max);
    };
    row.addEventListener("scroll", update, { passive: true });
    wrap.addEventListener("mouseenter", update);
    if (window.ResizeObserver) new ResizeObserver(update).observe(row);
    setTimeout(update, 60); setTimeout(update, 800); setTimeout(update, 2500);
    return row;
  }

  parseOpts(src) {
    const o = {};
    String(src).split("\n").forEach((l) => { const m = l.match(/^\s*(\w+)\s*:\s*(.+?)\s*$/); if (m) o[m[1]] = m[2]; });
    return o;
  }

  renderShelf(src, el) {
    const o = this.parseOpts(src);
    el.empty();
    let items = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
      if (!fm || !fm.tmdb_id) continue;
      if (o.status && !o.status.split(",").map((x) => x.trim()).includes(fm.status)) continue;
      if (o.type && fm.type !== o.type) continue;
      if (o.min_rating && !(Number(fm.rating) >= Number(o.min_rating))) continue;
      items.push({ f, fm });
    }
    const pr = { High: 1, Medium: 2, Low: 3 };
    const sort = o.sort || "recent";
    const ts = (x) => String(x.fm.watched || x.fm.dropped || x.fm.started || x.fm.added || "") + String(x.f.stat ? x.f.stat.mtime : 0).padStart(15, "0");
    items.sort((a, b) =>
      sort === "rating" ? (Number(b.fm.rating) || 0) - (Number(a.fm.rating) || 0)
      : sort === "priority" ? (pr[a.fm.priority] || 2) - (pr[b.fm.priority] || 2) || ts(b).localeCompare(ts(a))
      : sort === "title" ? String(a.fm.title).localeCompare(String(b.fm.title))
      : ts(b).localeCompare(ts(a)));
    if (o.limit) items = items.slice(0, Number(o.limit));

    const row = this.makeRow(el);
    if (!items.length) {
      const empty = row.createDiv("wl-empty");
      empty.createDiv({ text: "🎞️" });
      empty.createDiv({ text: o.empty || "Nothing here yet" });
      return;
    }
    for (const { f, fm } of items) {
      const kind = fm.type === "Series" ? "tv" : "movie";
      let sub = String(fm.year || "");
      if (fm.status === "Watching" && fm.current_season) sub = `S${fm.current_season}${fm.current_episode ? ` · E${fm.current_episode}` : ""}`;
      else if (fm.status === "Watchlist") sub = { High: "🔥 Can't wait", Medium: "👍 Soon", Low: "🤷 Maybe" }[fm.priority] || sub;
      else if (fm.status === "Dropped") sub = "⛔ Dropped";
      else if (fm.watched) sub = isoToDMY(fm.watched);
      this.tile(row, {
        src: this.imgSrc(fm.poster), title: fm.title || f.basename, sub,
        rating: fm.rating && fm.status !== "Watchlist" ? fm.rating : null,
        badge: o.type ? null : (kind === "tv" ? "📺" : null),
        ribbon: Number(fm.times_watched) > 1 ? `×${fm.times_watched}` : null,
        onclick: () => this.app.workspace.getLeaf(false).openFile(f),
      });
    }
  }

  renderHero(el, sourcePath) {
    el.empty();
    const file = this.app.vault.getAbstractFileByPath(sourcePath);
    const fm = file && this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!fm) return;
    const kind = fm.type === "Series" ? "tv" : "movie";
    const hero = el.createDiv("wl-hero");
    const bg = this.imgSrc(fm.backdrop) || this.imgSrc(fm.poster);
    if (bg) hero.createDiv({ cls: fm.backdrop ? "wl-hero-bg" : "wl-hero-bg is-blur", attr: { style: `background-image:url("${bg}")` } });
    hero.createDiv("wl-hero-fade");
    const inner = hero.createDiv("wl-hero-inner");
    const ps = this.imgSrc(fm.poster);
    if (ps) inner.createEl("img", { cls: "wl-hero-poster", attr: { src: ps } });
    const info = inner.createDiv("wl-hero-info");
    info.createDiv({ cls: "wl-hero-kicker", text: kind === "tv" ? "📺 SERIES" : "🎬 MOVIE" });
    info.createDiv({ cls: "wl-hero-title", text: fm.title || file.basename });
    const meta = [];
    if (fm.year) meta.push(fm.year);
    if (fm.runtime) meta.push(`${Math.floor(fm.runtime / 60)}h ${fm.runtime % 60}m`);
    if (fm.seasons) meta.push(`${fm.seasons} season${fm.seasons > 1 ? "s" : ""}`);
    if (fm.tmdb_rating) meta.push(`TMDB ★ ${fm.tmdb_rating}`);
    info.createDiv({ cls: "wl-hero-meta", text: meta.join("  •  ") });
    const people = fm.director || fm.creator;
    if (people && people.length) info.createDiv({ cls: "wl-hero-people", text: `${fm.director ? "Directed by" : "Created by"} ${[].concat(people).join(", ")}` });
    if (fm.genres && fm.genres.length) {
      const g = info.createDiv("wl-hero-genres");
      [].concat(fm.genres).forEach((x) => g.createSpan({ cls: "wl-pill", text: x }));
    }
    const mine = info.createDiv("wl-hero-mine");
    const o = opt(kind, fm.status);
    mine.createSpan({ cls: `wl-status wl-st-${String(fm.status || "").toLowerCase()}`, text: `${o.icon} ${o.label}` });
    if (fm.status === "Watching" && fm.current_season) mine.createSpan({ cls: "wl-pill", text: se(fm.current_season, fm.current_episode) });
    if (fm.rating && fm.status !== "Watchlist") mine.createSpan({ cls: "wl-hero-stars", text: `${"★".repeat(Math.round(fm.rating / 2))}${"☆".repeat(5 - Math.round(fm.rating / 2))} ${fm.rating}/10` });
    if (fm.watched && fm.status === "Watched") mine.createSpan({ cls: "wl-hero-date", text: isoToDMY(fm.watched) });
    if (fm.where) mine.createSpan({ cls: "wl-pill", text: fm.where });
    if (fm.overview) info.createDiv({ cls: "wl-hero-overview", text: fm.overview });
    if (fm.cast && fm.cast.length) info.createDiv({ cls: "wl-hero-cast", text: `Starring ${[].concat(fm.cast).slice(0, 5).join(", ")}` });
    const acts = info.createDiv("wl-hero-actions");
    acts.createEl("button", { text: "🔁 Update", cls: "mod-cta" }).onclick = () =>
      new DetailsModal(this, { id: fm.tmdb_id, media_type: kind, title: fm.title, name: fm.title }, file).open();
    if (fm.trailer && fm.trailer !== "none") acts.createEl("a", { text: "▶ Trailer", cls: "wl-trailer external-link", href: fm.trailer, attr: { target: "_blank", rel: "noopener" } });
    acts.createEl("button", { text: "🖼️ Poster" }).onclick = () => new PosterModal(this, { id: fm.tmdb_id, media_type: kind }, file).open();
    if (fm.tmdb_url) acts.createEl("a", { text: "TMDB ↗", cls: "wl-link external-link", href: fm.tmdb_url, attr: { target: "_blank", rel: "noopener" } });

    // one-time upgrade for older notes: fetch backdrop + overview
    if ((!fm.backdrop || !fm.overview || fm.trailer === undefined) && !this._upgrading?.has(sourcePath)) {
      (this._upgrading = this._upgrading || new Set()).add(sourcePath);
      this.upgradeNote(file, kind, fm.tmdb_id).catch((e) => console.warn(e));
    }
  }

  async upgradeNote(file, kind, id) {
    const d = await this.details({ id, media_type: kind });
    const backdrop = d.backdrop_path ? await this.downloadPoster(d.backdrop_path, `${kind}-${id}-backdrop`, "w780") : null;
    const trailer = await this.trailer(kind, id);
    await this.app.fileManager.processFrontMatter(file, (fm) => {
      if (fm.trailer === undefined) fm.trailer = trailer || "none";
      if (kind === "tv" && !fm.episode_runtime && d.episode_run_time && d.episode_run_time[0]) fm.episode_runtime = d.episode_run_time[0];
      if (backdrop && !fm.backdrop) fm.backdrop = backdrop;
      if (!fm.overview && d.overview) fm.overview = d.overview.replace(/\n+/g, " ");
      if (!fm.cssclasses) fm.cssclasses = ["watch-title"];
    });
  }

  async trailer(kind, id) {
    try {
      const v = await this.tmdb(`/${kind}/${id}/videos`);
      const yt = (v.results || []).filter((x) => x.site === "YouTube");
      const pick = yt.find((x) => x.type === "Trailer" && x.official) || yt.find((x) => x.type === "Trailer") || yt.find((x) => x.type === "Teaser");
      return pick ? `https://www.youtube.com/watch?v=${pick.key}` : null;
    } catch (e) { return null; }
  }

  allTitles() {
    const out = [];
    for (const f of this.app.vault.getMarkdownFiles()) {
      const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
      if (fm && fm.tmdb_id) out.push({ f, fm });
    }
    return out;
  }

  renderStats(el, mode) {
    el.empty();
    const all = this.allTitles();
    const watched = all.filter((x) => x.fm.status === "Watched" || Number(x.fm.times_watched) > 0);
    const movies = watched.filter((x) => x.fm.type === "Movie");
    const series = watched.filter((x) => x.fm.type === "Series" && x.fm.status === "Watched");
    let minutes = 0;
    movies.forEach((x) => (minutes += (Number(x.fm.runtime) || 120) * Math.max(1, Number(x.fm.times_watched) || 1)));
    series.forEach((x) => (minutes += (Number(x.fm.episodes) || 10) * (Number(x.fm.episode_runtime) || 45)));
    const rated = all.filter((x) => Number(x.fm.rating) > 0 && x.fm.status !== "Watchlist");
    const avg = rated.length ? (rated.reduce((a, x) => a + Number(x.fm.rating), 0) / rated.length).toFixed(1) : "—";
    const year = String(new Date().getFullYear());
    const thisYear = watched.filter((x) => String(x.fm.watched || "").startsWith(year)).length;
    const hours = Math.round(minutes / 60);

    const tiles = el.createDiv(`wl-stats ${mode === "compact" ? "is-compact" : ""}`);
    const tile = (big, label, icon) => { const t = tiles.createDiv("wl-stat"); t.createDiv({ cls: "wl-stat-icon", text: icon }); t.createDiv({ cls: "wl-stat-num", text: String(big) }); t.createDiv({ cls: "wl-stat-label", text: label }); };
    tile(movies.length, "movies watched", "🎬");
    tile(series.length, "series finished", "📺");
    tile(hours >= 1000 ? `${(hours / 1000).toFixed(1)}k` : hours, "hours watched", "⏱️");
    tile(avg, "average rating", "⭐");
    if (mode !== "compact") {
      tile(thisYear, `watched in ${year}`, "📅");
      tile(all.filter((x) => x.fm.status === "Watching").length, "in progress", "▶️");
      tile(all.filter((x) => x.fm.status === "Watchlist").length, "on watchlist", "🔖");
      tile(all.reduce((a, x) => a + Math.max(0, (Number(x.fm.times_watched) || 0) - 1), 0), "rewatches", "🔁");
    }
    if (mode === "compact") return;

    // genres
    const gcount = {};
    all.filter((x) => x.fm.status !== "Watchlist").forEach((x) => [].concat(x.fm.genres || []).forEach((g) => (gcount[g] = (gcount[g] || 0) + 1)));
    const genres = Object.entries(gcount).sort((a, b) => b[1] - a[1]).slice(0, 8);
    const gbox = el.createDiv("wl-panel");
    gbox.createDiv({ cls: "wl-panel-title", text: "🎭 Favourite genres" });
    if (!genres.length) gbox.createDiv({ cls: "wl-muted", text: "Log a few titles to see your taste." });
    const gmax = genres.length ? genres[0][1] : 1;
    genres.forEach(([g, n]) => {
      const r = gbox.createDiv("wl-bar-row");
      r.createDiv({ cls: "wl-bar-label", text: g });
      const track = r.createDiv("wl-bar-track");
      track.createDiv({ cls: "wl-bar-fill", attr: { style: `width:${Math.max(6, (n / gmax) * 100)}%` } });
      r.createDiv({ cls: "wl-bar-num", text: String(n) });
    });

    // months
    const mbox = el.createDiv("wl-panel");
    mbox.createDiv({ cls: "wl-panel-title", text: "📅 Last 12 months" });
    const months = [];
    const now = new Date();
    for (let i = 11; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      months.push({ key: `${d.getFullYear()}-${pad(d.getMonth() + 1)}`, label: d.toLocaleString("en", { month: "short" }), n: 0 });
    }
    watched.forEach((x) => { const m = months.find((mm) => String(x.fm.watched || "").startsWith(mm.key)); if (m) m.n++; });
    const mmax = Math.max(1, ...months.map((m) => m.n));
    const chart = mbox.createDiv("wl-months");
    months.forEach((m) => {
      const c = chart.createDiv("wl-month");
      c.createDiv({ cls: "wl-month-num", text: m.n ? String(m.n) : "" });
      c.createDiv({ cls: "wl-month-bar", attr: { style: `height:${m.n ? Math.max(8, (m.n / mmax) * 100) : 3}%` } });
      c.createDiv({ cls: "wl-month-label", text: m.label });
    });

    // top rated list
    const best = rated.sort((a, b) => Number(b.fm.rating) - Number(a.fm.rating)).slice(0, 5);
    if (best.length) {
      const bbox = el.createDiv("wl-panel");
      bbox.createDiv({ cls: "wl-panel-title", text: "🏆 Your all-time top 5" });
      best.forEach((x, i) => {
        const r = bbox.createDiv("wl-top-row");
        r.createDiv({ cls: "wl-top-rank", text: String(i + 1) });
        const src = this.imgSrc(x.fm.poster);
        if (src) r.createEl("img", { attr: { src } });
        r.createDiv({ cls: "wl-top-title", text: `${x.fm.title}${x.fm.year ? ` (${x.fm.year})` : ""}` });
        r.createDiv({ cls: "wl-top-rate", text: `★ ${x.fm.rating}` });
        r.onclick = () => this.app.workspace.getLeaf(false).openFile(x.f);
      });
    }
  }

  renderSpotlight(el, shuffle) {
    el.empty();
    const list = this.allTitles().filter((x) => x.fm.status === "Watchlist");
    if (!list.length) return;
    const high = list.filter((x) => x.fm.priority === "High");
    const pool = high.length ? high : list;
    const day = new Date().toISOString().slice(0, 10);
    let idx = [...day].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7) % pool.length;
    if (shuffle) idx = Math.floor(Math.random() * list.length);
    const pick = shuffle ? list[idx] : pool[idx];
    const { f, fm } = pick;
    const kind = fm.type === "Series" ? "tv" : "movie";
    const box = el.createDiv("wl-spot");
    const bg = this.imgSrc(fm.backdrop) || this.imgSrc(fm.poster);
    if (bg) box.createDiv({ cls: fm.backdrop ? "wl-spot-bg" : "wl-spot-bg is-blur", attr: { style: `background-image:url("${bg}")` } });
    box.createDiv("wl-spot-fade");
    const inner = box.createDiv("wl-spot-inner");
    inner.createDiv({ cls: "wl-hero-kicker", text: "🎟️ TONIGHT'S PICK — FROM YOUR WATCHLIST" });
    inner.createDiv({ cls: "wl-spot-title", text: fm.title || f.basename });
    const meta = [fm.year, kind === "tv" ? (fm.seasons ? `${fm.seasons} seasons` : "Series") : (fm.runtime ? `${Math.floor(fm.runtime / 60)}h ${fm.runtime % 60}m` : "Movie")];
    if (fm.genres) meta.push([].concat(fm.genres).slice(0, 2).join(", "));
    if (fm.tmdb_rating) meta.push(`TMDB ★ ${fm.tmdb_rating}`);
    inner.createDiv({ cls: "wl-hero-meta", text: meta.filter(Boolean).join("  •  ") });
    if (fm.overview) inner.createDiv({ cls: "wl-spot-overview", text: fm.overview });
    const acts = inner.createDiv("wl-hero-actions");
    acts.createEl("button", { text: kind === "tv" ? "▶ Start watching" : "✅ I watched it", cls: "mod-cta" }).onclick = () =>
      new DetailsModal(this, { id: fm.tmdb_id, media_type: kind, title: fm.title, name: fm.title }, f).open();
    acts.createEl("button", { text: "Open" }).onclick = () => this.app.workspace.getLeaf(false).openFile(f);
    if (fm.trailer && fm.trailer !== "none") acts.createEl("a", { text: "▶ Trailer", cls: "wl-trailer external-link", href: fm.trailer, attr: { target: "_blank", rel: "noopener" } });
    if (list.length > 1) acts.createEl("button", { text: "🔀 Shuffle" }).onclick = () => this.renderSpotlight(el, true);
  }

  async renderExtras(el, sourcePath) {
    el.empty();
    const file = this.app.vault.getAbstractFileByPath(sourcePath);
    const fm = file && this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (!fm || !fm.tmdb_id) return;
    const kind = fm.type === "Series" ? "tv" : "movie";
    try {
      const d = await this.details({ id: fm.tmdb_id, media_type: kind });
      const cast = ((d.credits && d.credits.cast) || []).slice(0, 12);
      if (cast.length) {
        el.createEl("h2", { text: "🎭 Cast" });
        const row = this.makeRow(el);
        row.addClass("wl-cast-row");
        cast.forEach((c) => {
          const p = row.createDiv("wl-person");
          if (c.profile_path) p.createEl("img", { attr: { src: `${IMG}w185${c.profile_path}`, loading: "lazy" } });
          else p.createDiv({ cls: "wl-person-blank", text: (c.name || "?").slice(0, 1) });
          p.createDiv({ cls: "wl-person-name", text: c.name });
          if (c.character) p.createDiv({ cls: "wl-person-role", text: c.character });
        });
      }
      const rec = await this.tmdb(`/${kind}/${fm.tmdb_id}/recommendations`);
      const items = (rec.results || []).filter((r) => r.poster_path).slice(0, 15);
      if (items.length) {
        el.createEl("h2", { text: "🍿 More like this" });
        const row = this.makeRow(el);
        items.forEach((r) => {
          r.media_type = kind;
          const existing = this.findExisting(kind, r.id);
          this.tile(row, {
            src: `${IMG}w342${r.poster_path}`, title: r.title || r.name, sub: yearOf(r),
            rating: r.vote_average ? r.vote_average.toFixed(1) : null, badge: existing ? "📌" : null,
            onclick: () => new DetailsModal(this, r, existing, existing ? null : "Watchlist").open(),
          });
        });
      }
    } catch (e) { /* offline: just skip extras */ }
  }

  async renderGrid(path, el) {
    const kind = path.includes("/tv") ? "tv" : "movie";
    const grid = this.makeRow(el);
    grid.createDiv({ cls: "wl-muted", text: "Loading from TMDB…" });
    try {
      const data = await this.tmdb(path.startsWith("/") ? path : `/${path}`);
      grid.empty();
      (data.results || []).slice(0, 20).forEach((r) => {
        r.media_type = r.media_type === "tv" || r.media_type === "movie" ? r.media_type : kind;
        const existing = this.findExisting(r.media_type, r.id);
        this.tile(grid, {
          src: r.poster_path ? `${IMG}w342${r.poster_path}` : null,
          title: r.title || r.name, sub: yearOf(r),
          rating: r.vote_average ? r.vote_average.toFixed(1) : null,
          badge: existing ? "📌" : null,
          onclick: () => new DetailsModal(this, r, existing, existing ? null : "Watchlist").open(),
        });
      });
    } catch (e) {
      grid.empty();
      grid.createDiv({ cls: "wl-muted", text: "Couldn't load from TMDB — check your internet." });
    }
  }

  async ensureFolder(path) {
    const p = normalizePath(path);
    if (!this.app.vault.getAbstractFileByPath(p)) await this.app.vault.createFolder(p).catch(() => {});
  }

  async downloadPoster(posterPath, fileBase, size = "w500") {
    if (!posterPath) return null;
    const url = `${IMG}${size}${posterPath}`;
    if (!this.settings.downloadPosters) return url;
    try {
      await this.ensureFolder(this.settings.postersFolder);
      const ext = posterPath.split(".").pop() || "jpg";
      const target = normalizePath(`${this.settings.postersFolder}/${fileBase}.${ext}`);
      if (!this.app.vault.getAbstractFileByPath(target)) {
        const res = await requestUrl({ url });
        await this.app.vault.createBinary(target, res.arrayBuffer);
      }
      return `[[${target}]]`;
    } catch (e) { console.warn("Watch Logger: poster download failed", e); return url; }
  }

  findExisting(kind, id) {
    const type = kind === "tv" ? "Series" : "Movie";
    for (const f of this.app.vault.getMarkdownFiles()) {
      const fm = this.app.metadataCache.getFileCache(f)?.frontmatter;
      if (fm && String(fm.tmdb_id) === String(id) && fm.type === type) return f;
    }
    return null;
  }

  logLine(kind, e, isRewatch) {
    const o = opt(kind, e.status);
    const parts = [e.date, `${o.icon} ${o.label}${isRewatch ? " (rewatch)" : ""}`];
    if (kind === "tv" && e.status !== "Watchlist" && e.status !== "Watched" && (e.season || e.episode)) parts.push(se(e.season, e.episode));
    if (e.status !== "Watchlist" && e.rating) parts.push(`⭐ ${e.rating}/10`);
    if (e.status === "Watchlist") {
      parts.push(`priority ${e.priority}`);
      if (e.recommended) parts.push(`recommended by ${e.recommended}`);
    }
    if (e.where) parts.push(e.status === "Watchlist" ? `available on ${e.where}` : `on ${e.where}`);
    if (e.notes) parts.push(e.notes.replace(/\n+/g, " "));
    return `- ${parts.join(" — ")}`;
  }

  /** Writes only the fields that make sense for the chosen status, and clears ones that no longer apply. */
  applyEntry(fm, kind, e) {
    const iso = dmyToISO(e.date);
    const prev = fm.status;
    fm.status = e.status;
    if (e.where) fm.where = e.where;

    if (e.status === "Watchlist") {
      fm.priority = e.priority;
      if (e.recommended) fm.recommended_by = e.recommended;
      if (!fm.added) fm.added = iso;
      return;
    }
    // no longer on the watchlist
    delete fm.priority;
    if (e.rating) fm.rating = e.rating;

    if (e.status === "Watched") {
      if (prev === "Watched" || Number(fm.times_watched) > 0) fm.times_watched = (Number(fm.times_watched) || 1) + 1;
      else fm.times_watched = 1;
      fm.watched = iso;
      if (kind === "tv") { delete fm.current_season; delete fm.current_episode; }
      delete fm.dropped;
    }
    if (e.status === "Watching") {
      if (!fm.started) fm.started = iso;
      if (e.season) fm.current_season = Number(e.season);
      if (e.episode) fm.current_episode = Number(e.episode); else delete fm.current_episode;
    }
    if (e.status === "Dropped") {
      fm.dropped = iso;
      if (kind === "tv") {
        if (e.season) fm.current_season = Number(e.season);
        if (e.episode) fm.current_episode = Number(e.episode); else delete fm.current_episode;
      }
    }
  }

  /** Create or update the note for a title. */
  async save(item, e, existingFile) {
    const kind = item.media_type;
    const isTV = kind === "tv";
    const file = existingFile || this.findExisting(kind, item.id);

    if (file) {
      const before = this.app.metadataCache.getFileCache(file)?.frontmatter || {};
      const isRewatch = e.status === "Watched" && Number(before.times_watched) > 0;
      const line = this.logLine(kind, e, isRewatch);
      await this.app.fileManager.processFrontMatter(file, (fm) => this.applyEntry(fm, kind, e));
      let body = await this.app.vault.read(file);
      if (e.notes && body.includes("## My notes\n")) body = body.replace("## My notes\n", `## My notes\n${e.notes}\n\n`);
      body = body.includes("## Watch log\n") ? body.replace("## Watch log\n", `## Watch log\n${line}\n`)
                                             : `${body.trimEnd()}\n\n## Watch log\n${line}\n`;
      await this.app.vault.modify(file, body);
      new Notice(`${opt(kind, e.status).icon} Updated: ${file.basename}`);
      await this.app.workspace.getLeaf(false).openFile(file);
      return;
    }

    const d = await this.details(item);
    const title = isTV ? d.name : d.title;
    const year = yearOf(d);
    const fileBase = cleanName(`${title}${year ? ` (${year})` : ""}`);
    const folder = isTV ? this.settings.seriesFolder : this.settings.moviesFolder;
    await this.ensureFolder(folder);
    let path = normalizePath(`${folder}/${fileBase}.md`);
    if (this.app.vault.getAbstractFileByPath(path)) path = normalizePath(`${folder}/${fileBase} ${item.id}.md`);

    const chosen = e.poster || d.poster_path;
    const poster = chosen ? await this.downloadPoster(chosen, chosen === d.poster_path ? `${kind}-${d.id}` : `${kind}-${d.id}-${chosen.replace(/^\//, "").split(".")[0].slice(0, 10)}`) : null;
    const backdrop = d.backdrop_path ? await this.downloadPoster(d.backdrop_path, `${kind}-${d.id}-backdrop`, "w780") : null;
    const body = [
      "```watch-hero", "```", "",
      d.tagline ? `> *“${d.tagline}”*\n` : "",
      "## My notes", e.notes || "", "",
      "## Watch log", this.logLine(kind, e, false), "",
      "```watch-extras", "```", "",
    ].join("\n");

    const trailerUrl = await this.trailer(kind, d.id);
    const f = await this.app.vault.create(path, body);
    await this.app.fileManager.processFrontMatter(f, (fm) => {
      fm.title = title;
      fm.type = isTV ? "Series" : "Movie";
      fm.year = year ? Number(year) : null;
      this.applyEntry(fm, kind, e);
      fm.poster = poster;
      fm.genres = (d.genres || []).map((g) => g.name);
      fm[isTV ? "creator" : "director"] = isTV ? (d.created_by || []).map((c) => c.name)
        : ((d.credits && d.credits.crew) || []).filter((c) => c.job === "Director").map((c) => c.name);
      fm.cast = ((d.credits && d.credits.cast) || []).slice(0, 6).map((c) => c.name);
      if (isTV) {
        fm.seasons = d.number_of_seasons || null;
        fm.episode_runtime = (d.episode_run_time && d.episode_run_time[0]) || null;
        fm.episodes = d.number_of_episodes || null;
        fm.show_status = d.status || null;
      } else fm.runtime = d.runtime || null;
      fm.country = (d.production_countries || []).map((c) => c.name);
      fm.tmdb_rating = d.vote_average ? Math.round(d.vote_average * 10) / 10 : null;
      fm.tmdb_id = d.id;
      fm.tmdb_url = `https://www.themoviedb.org/${kind}/${d.id}`;
      fm.tags = [isTV ? "watch/series" : "watch/movie"];
      fm.backdrop = backdrop;
      fm.overview = (d.overview || "").replace(/\n+/g, " ");
      fm.cssclasses = ["watch-title"];
      fm.trailer = trailerUrl || "none";
    });
    new Notice(`${opt(kind, e.status).icon} Logged: ${title}`);
    await this.app.workspace.getLeaf(false).openFile(f);
  }
};

// ---------- Step 1: Movie or Series + search ----------
class SearchModal extends Modal {
  constructor(plugin, kind) { super(plugin.app); this.plugin = plugin; this.kind = kind; }

  onOpen() {
    const { contentEl } = this;
    this.modalEl.addClass("wl-modal");
    contentEl.createEl("h2", { text: "🎬 Log a movie or series" });

    const chips = contentEl.createDiv("wl-chips");
    const btns = [["movie", "🎬 Movie"], ["tv", "📺 Series"]].map(([v, t]) => {
      const b = chips.createEl("button", { text: t, cls: "wl-chip" });
      b.onclick = () => {
        this.kind = v; this.plugin.lastKind = v;
        btns.forEach((x) => x.b.toggleClass("is-active", x.v === v));
        this.input.placeholder = v === "tv" ? "Series name…" : "Movie name…";
        this.results.empty(); this.search(); this.input.focus();
      };
      return { b, v };
    });
    btns.forEach((x) => x.b.toggleClass("is-active", x.v === this.kind));

    const row = contentEl.createDiv("wl-search-row");
    this.input = row.createEl("input", { type: "text", cls: "wl-input", placeholder: this.kind === "tv" ? "Series name…" : "Movie name…" });
    row.createEl("button", { text: "Search", cls: "mod-cta" }).onclick = () => this.search();
    this.input.addEventListener("keydown", (ev) => { if (ev.key === "Enter") { clearTimeout(this.timer); this.search(); } });
    // live suggestions while typing
    this.input.addEventListener("input", () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.search(), 300);
    });

    this.results = contentEl.createDiv("wl-results");
    setTimeout(() => this.input.focus(), 50);
    this.search();
  }

  async search() {
    const q = this.input.value.trim();
    const kind = this.kind;
    const ticket = (this.ticket = (this.ticket || 0) + 1);
    if (q.length === 1) return;
    if (!this.results.childElementCount) this.results.createDiv({ text: "Searching…", cls: "wl-muted" });
    try {
      const data = q
        ? await this.plugin.tmdb(`/search/${kind}`, { query: q, include_adult: "false" })
        : await this.plugin.tmdb(`/trending/${kind}/week`);
      if (ticket !== this.ticket) return; // a newer search already started
      const items = (data.results || []).map((r) => Object.assign(r, { media_type: kind }));
      this.results.empty();
      if (!q) this.results.createDiv({ cls: "wl-section", text: `🔥 Trending this week — or start typing` });
      if (!items.length) {
        this.results.createDiv({ cls: "wl-muted", text: `No ${kind === "tv" ? "series" : "movies"} found. Try another spelling, or switch to ${kind === "tv" ? "🎬 Movie" : "📺 Series"}.` });
        return;
      }
      items.slice(0, 15).forEach((r) => {
        const card = this.results.createDiv("wl-result");
        if (r.poster_path) card.createEl("img", { attr: { src: `${IMG}w92${r.poster_path}` } });
        else card.createDiv({ cls: "wl-noposter", text: "🎞️" });
        const info = card.createDiv("wl-info");
        info.createDiv({ cls: "wl-title", text: `${r.title || r.name}${yearOf(r) ? ` (${yearOf(r)})` : ""}` });
        const existing = this.plugin.findExisting(kind, r.id);
        const fm = existing && this.plugin.app.metadataCache.getFileCache(existing)?.frontmatter;
        const meta = [kind === "tv" ? "📺 Series" : "🎬 Movie"];
        if (r.vote_average) meta.push(`TMDB ${r.vote_average.toFixed(1)}`);
        if (fm) { const o = opt(kind, fm.status); meta.push(`📌 In your vault: ${o.icon} ${o.label}`); }
        info.createDiv({ cls: "wl-meta", text: meta.join(" · ") });
        const ov = r.overview || "";
        info.createDiv({ cls: "wl-overview", text: ov.length > 150 ? ov.slice(0, 150) + "…" : ov });
        card.onclick = () => { this.close(); new DetailsModal(this.plugin, r, existing).open(); };
      });
    } catch (err) {
      if (ticket !== this.ticket) return;
      console.error(err);
      this.results.empty();
      this.results.createDiv({ text: "Couldn't reach TMDB — check your internet.", cls: "wl-muted" });
    }
  }

  onClose() { this.contentEl.empty(); }
}

// ---------- Step 2: status + only the questions that status needs ----------
class DetailsModal extends Modal {
  constructor(plugin, item, existingFile, presetStatus) {
    super(plugin.app);
    this.plugin = plugin; this.item = item; this.kind = item.media_type; this.existingFile = existingFile || null;
    this.presetStatus = presetStatus;
    const fm = (existingFile && plugin.app.metadataCache.getFileCache(existingFile)?.frontmatter) || {};
    this.fm = fm;
    this.e = {
      status: (!existingFile && presetStatus) || this.suggestStatus(fm.status),
      poster: null,
      rating: fm.rating || 0,
      date: todayDMY(),
      notes: "",
      season: fm.current_season ? String(fm.current_season) : "",
      episode: fm.current_episode ? String(fm.current_episode) : "",
      priority: fm.priority || "Medium",
      recommended: "",
      where: fm.where || "",
    };
  }

  // The most likely next step, so usually you only press Save.
  suggestStatus(current) {
    const tv = this.kind === "tv";
    if (!current) return tv ? "Watching" : "Watched";
    if (current === "Watchlist") return tv ? "Watching" : "Watched";
    if (current === "Watching") return "Watching";
    if (current === "Dropped") return tv ? "Watching" : "Watched";
    return "Watched"; // already watched → rewatch
  }

  async onOpen() {
    this.modalEl.addClass("wl-modal");
    this.contentEl.createDiv({ cls: "wl-muted", text: "Loading…" });
    try { this.d = await this.plugin.details(this.item); } catch (e) { this.d = null; }
    if (!this.existingFile) {
      this.pl = await this.plugin.posters(this.item);
      this.e.poster = this.pl.list[0] || null; // best alternate artwork by default
    }
    // first time on a series that's "Watching": start at S1E1 if nothing known
    this.render();
  }

  render() {
    const { contentEl } = this;
    contentEl.empty();
    const it = this.item, d = this.d || {};
    const tv = this.kind === "tv";
    const st = this.e.status;
    const poster = this.e.poster || d.poster_path || it.poster_path;

    // header
    const head = contentEl.createDiv("wl-head");
    if (poster) head.createEl("img", { attr: { src: `${IMG}w185${poster}` } });
    const hi = head.createDiv();
    const name = d.title || d.name || it.title || it.name;
    const yr = yearOf(d) || yearOf(it);
    hi.createEl("h2", { text: `${name}${yr ? ` (${yr})` : ""}` });
    const meta = [tv ? "📺 Series" : "🎬 Movie"];
    if (tv && d.number_of_seasons) meta.push(`${d.number_of_seasons} season${d.number_of_seasons > 1 ? "s" : ""}`);
    if (!tv && d.runtime) meta.push(`${Math.floor(d.runtime / 60)}h ${d.runtime % 60}m`);
    if (d.genres && d.genres.length) meta.push(d.genres.map((g) => g.name).slice(0, 3).join(", "));
    hi.createDiv({ cls: "wl-meta", text: meta.join(" · ") });
    if (this.existingFile) {
      const o = opt(this.kind, this.fm.status);
      hi.createDiv({ cls: "wl-badge", text: `📌 Already in your vault — ${o.icon} ${o.label}${tv && this.fm.current_season ? ` (${se(this.fm.current_season, this.fm.current_episode)})` : ""}` });
    }
    if (d.overview || it.overview) hi.createDiv({ cls: "wl-overview", text: d.overview || it.overview });

    if (!this.existingFile && this.pl && this.pl.list.length > 1) {
      contentEl.createDiv({ cls: "wl-section", text: "🖼️ Pick a poster" });
      posterStrip(contentEl, this.pl, this.e.poster, (p) => { this.e.poster = p; this.render(); });
    }

    // status question
    contentEl.createDiv({ cls: "wl-question", text: tv ? "Where are you with this show?" : "What about this movie?" });
    const chips = contentEl.createDiv("wl-chips");
    for (const o of OPTIONS[this.kind]) {
      const b = chips.createEl("button", { text: `${o.icon} ${o.label}`, cls: "wl-chip" });
      b.toggleClass("is-active", o.key === st);
      b.onclick = () => { this.e.status = o.key; this.render(); };
    }

    const form = contentEl.createDiv("wl-form");
    const isRewatch = st === "Watched" && Number(this.fm.times_watched) > 0;
    if (isRewatch) form.createDiv({ cls: "wl-badge", text: `🔁 This will count as a rewatch (#${Number(this.fm.times_watched) + 1})` });

    // --- series: season / episode (only while watching or when dropped) ---
    if (tv && (st === "Watching" || st === "Dropped")) {
      const seasons = (d.seasons || []).filter((s) => s.season_number > 0);
      if (st === "Watching" && !this.e.season) { this.e.season = "1"; }
      const s = new Setting(form).setName(st === "Watching" ? "I'm on" : "I stopped at")
        .setDesc(st === "Watching" ? "The last episode you watched" : "");
      s.addDropdown((dd) => {
        dd.addOption("", "Season…");
        if (seasons.length) seasons.forEach((x) => dd.addOption(String(x.season_number), `Season ${x.season_number}`));
        else for (let i = 1; i <= 20; i++) dd.addOption(String(i), `Season ${i}`);
        dd.setValue(this.e.season).onChange((v) => { this.e.season = v; this.e.episode = ""; this.render(); });
      });
      const cur = seasons.find((x) => String(x.season_number) === this.e.season);
      s.addDropdown((dd) => {
        dd.addOption("", "Episode…");
        const n = (cur && cur.episode_count) || 30;
        for (let i = 1; i <= n; i++) dd.addOption(String(i), `Episode ${i}`);
        dd.setValue(this.e.episode).onChange((v) => (this.e.episode = v));
      });
    }

    // --- rating: required feel for Watched, optional otherwise, hidden for Want to watch ---
    if (st !== "Watchlist") {
      const label = st === "Watched" ? "My rating" : st === "Watching" ? "Rating so far (optional)" : "Rating (optional)";
      const rs = new Setting(form).setName(label).setDesc(stars(this.e.rating));
      rs.addSlider((sl) => sl.setLimits(0, 10, 0.5).setValue(this.e.rating).setDynamicTooltip()
        .onChange((v) => { this.e.rating = v; rs.setDesc(stars(v)); }));
    }

    // --- want to watch: priority + who recommended it ---
    if (st === "Watchlist") {
      new Setting(form).setName("How badly do you want to watch it?").addDropdown((dd) => {
        [["High", "🔥 Can't wait"], ["Medium", "👍 Sometime soon"], ["Low", "🤷 Maybe one day"]].forEach(([v, t]) => dd.addOption(v, t));
        dd.setValue(this.e.priority).onChange((v) => (this.e.priority = v));
      });
      new Setting(form).setName("Who recommended it? (optional)").addText((t) =>
        t.setPlaceholder("e.g. Riwa, a friend, TikTok").setValue(this.e.recommended).onChange((v) => (this.e.recommended = v.trim())));
    }

    // --- where ---
    if (st !== "Dropped") {
      const wl = st === "Watchlist" ? "Where can you watch it? (optional)" : st === "Watching" ? "Watching on (optional)" : "Watched on (optional)";
      new Setting(form).setName(wl).addDropdown((dd) => {
        PLATFORMS.forEach((v) => dd.addOption(v, v || "—"));
        dd.setValue(this.e.where).onChange((v) => (this.e.where = v));
      });
    }

    // --- date: only when it's an actual "watched" moment; otherwise today is used silently ---
    if (st === "Watched") {
      new Setting(form).setName(tv ? "When did you finish it?" : "When did you watch it?").setDesc("DD-MM-YYYY").addText((t) =>
        t.setValue(this.e.date).onChange((v) => (this.e.date = v.trim())));
    }

    // --- notes ---
    const ph = {
      Watched: tv ? "What did you think of the show?" : "What did you think?",
      Watching: "Thoughts so far…",
      Watchlist: "Why do you want to watch it?",
      Dropped: "Why did you stop?",
    }[st];
    new Setting(form).setName("Notes (optional)").setClass("wl-notes").addTextArea((t) => {
      t.setPlaceholder(ph).setValue(this.e.notes).onChange((v) => (this.e.notes = v));
      t.inputEl.rows = 3;
    });

    const o = opt(this.kind, st);
    new Setting(form).addButton((b) => b.setButtonText(`${o.icon} Save — ${o.label}`).setCta().onClick(async () => {
      if (st !== "Watched") this.e.date = todayDMY();
      if (!dmyToISO(this.e.date)) { new Notice("Date must be DD-MM-YYYY, e.g. 29-11-2026"); return; }
      b.setDisabled(true).setButtonText("Saving…");
      try { await this.plugin.save(this.item, Object.assign({}, this.e), this.existingFile); this.close(); }
      catch (err) { console.error(err); new Notice("Watch Logger: couldn't save — check your internet."); b.setDisabled(false).setButtonText("Save"); }
    }));
  }

  onClose() { this.contentEl.empty(); }
}

// ---------- poster picker ----------
function posterStrip(parent, pl, selected, onPick) {
  const strip = parent.createDiv("wl-posters");
  pl.list.forEach((p) => {
    const w = strip.createDiv("wl-poster-opt");
    w.createEl("img", { attr: { src: `${IMG}w154${p}`, loading: "lazy" } });
    if (p === pl.official) w.createDiv({ cls: "wl-poster-tag", text: "Official" });
    w.toggleClass("is-active", p === selected);
    w.onclick = () => onPick(p);
  });
}

class PosterModal extends Modal {
  constructor(plugin, item, file) { super(plugin.app); this.plugin = plugin; this.item = item; this.file = file; }
  async onOpen() {
    this.modalEl.addClass("wl-modal");
    this.contentEl.createEl("h2", { text: "🖼️ Choose a poster" });
    const box = this.contentEl.createDiv();
    box.createDiv({ cls: "wl-muted", text: "Loading posters…" });
    const pl = await this.plugin.posters(this.item);
    box.empty();
    if (!pl.list.length) { box.createDiv({ cls: "wl-muted", text: "No posters found on TMDB." }); return; }
    posterStrip(box, pl, null, async (p) => {
      this.close();
      await this.plugin.setPoster(this.file, this.item.media_type, this.item.id, p);
    });
    box.querySelector && box.querySelector(".wl-posters") && box.querySelector(".wl-posters").addClass("wl-posters-wrap");
  }
  onClose() { this.contentEl.empty(); }
}

// ---------- Settings ----------
class WatchSettingTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl } = this;
    const s = this.plugin.settings;
    containerEl.empty();
    const text = (name, key, desc) => new Setting(containerEl).setName(name).setDesc(desc || "").addText((t) =>
      t.setValue(s[key]).onChange(async (v) => { s[key] = v.trim(); await this.plugin.saveSettings(); }));
    text("TMDB read access token", "token", "API Read Access Token from themoviedb.org → Settings → API");
    text("Movies folder", "moviesFolder");
    text("Series folder", "seriesFolder");
    text("Posters folder", "postersFolder");
    new Setting(containerEl).setName("Open Home when the vault starts")
      .addToggle((t) => t.setValue(s.openHome !== false).onChange(async (v) => { s.openHome = v; await this.plugin.saveSettings(); }));
    new Setting(containerEl).setName("Save posters inside the vault")
      .setDesc("On: posters work offline on iPhone. Off: posters load from TMDB links.")
      .addToggle((t) => t.setValue(s.downloadPosters).onChange(async (v) => { s.downloadPosters = v; await this.plugin.saveSettings(); }));
  }
}
