const GENRE_PALETTE = [
  { fg: "#C4B5FD", bg: "rgba(159, 122, 234, 0.14)" },
  { fg: "#93C5FD", bg: "rgba(96, 165, 250, 0.14)" },
  { fg: "#F9A8D4", bg: "rgba(244, 114, 182, 0.14)" },
  { fg: "#FDBA74", bg: "rgba(251, 146, 60, 0.14)" },
  { fg: "#6EE7B7", bg: "rgba(52, 211, 153, 0.14)" },
];

const state = {
  user: null,
  movies: [],
  moviesById: new Map(),
  genres: [],
  years: [],
  userData: {
    ratings: {},
    watchlist: [],
    favourites: [],
  },
  dashboard: {
    popular: [],
    topRated: [],
    recentlyAdded: [],
    recommended: [],
  },
  currentView: "landing",
  staticMode: false,
  libraryTab: "watchlist",
  pickerSelectedGenres: new Set(),
  regSelectedGenres: new Set(),
  profileSelectedGenres: new Set(),
};

// ---------------------------------------------------------------------------
// Static Client-Side TF-IDF Engine (for Netlify / static hosting)
// ---------------------------------------------------------------------------
const StaticEngine = {
  ready: false,
  movies: [],
  idToIndex: new Map(),
  vectors: [],

  parseCSV(text) {
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;
    const clean = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (inQuotes) {
        if (ch === '"') {
          if (clean[i + 1] === '"') { field += '"'; i++; }
          else inQuotes = false;
        } else field += ch;
      } else {
        if (ch === '"') inQuotes = true;
        else if (ch === ",") { row.push(field); field = ""; }
        else if (ch === "\n") {
          row.push(field);
          if (row.length > 1 || row[0] !== "") rows.push(row);
          row = []; field = "";
        } else field += ch;
      }
    }
    if (field.length > 0 || row.length > 0) { row.push(field); rows.push(row); }
    if (!rows.length) return [];
    const headers = rows[0].map((h) => h.trim());
    return rows.slice(1).map((r) => {
      const obj = {};
      headers.forEach((h, idx) => { obj[h] = r[idx] !== undefined ? r[idx] : ""; });
      return obj;
    });
  },

  tokenize(text) {
    const stop = new Set(["the","a","an","and","or","of","in","to","is","it","for","on","with","as","by","at","from","that","this","his","her","their","into","who","when","after"]);
    return String(text || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((t) => t.length > 1 && !stop.has(t));
  },

  async ensureLoaded() {
    if (this.ready) return;
    const res = await fetch("/data/movies.csv");
    if (!res.ok) throw new Error("Could not load /data/movies.csv");
    const raw = this.parseCSV(await res.text());
    this.movies = raw.map((r) => ({
      movie_id: parseInt(r.movie_id, 10),
      title: r.title || "",
      release_year: r.release_year ? parseInt(r.release_year, 10) : null,
      genres: r.genres || "",
      genre_list: (r.genres || "").split("|").map((g) => g.trim()).filter(Boolean),
      imdb_rating: r.imdb_rating ? parseFloat(r.imdb_rating) : null,
      popularity: r.popularity ? parseFloat(r.popularity) : 0,
      runtime: r.runtime ? parseInt(r.runtime, 10) : null,
      overview: r.overview || "",
      keywords: r.keywords || "",
      poster_path: r.poster_path || "",
      added_date: r.added_date || "",
    })).filter((m) => !Number.isNaN(m.movie_id));

    const docs = this.movies.map((m, i) => {
      this.idToIndex.set(m.movie_id, i);
      return this.tokenize(`${m.genres.replace(/\|/g, " ")} ${m.keywords} ${m.overview}`);
    });
    const df = new Map();
    docs.forEach((tokens) => new Set(tokens).forEach((t) => df.set(t, (df.get(t) || 0) + 1)));
    const N = docs.length;
    this.vectors = docs.map((tokens) => {
      const tf = new Map();
      tokens.forEach((t) => tf.set(t, (tf.get(t) || 0) + 1));
      const vec = new Map();
      let norm = 0;
      tf.forEach((cnt, t) => {
        const w = (cnt / (tokens.length || 1)) * (Math.log((N + 1) / ((df.get(t) || 0) + 1)) + 1);
        vec.set(t, w);
        norm += w * w;
      });
      norm = Math.sqrt(norm) || 1;
      vec.forEach((w, t) => vec.set(t, w / norm));
      return vec;
    });
    this.ready = true;
  },

  dot(a, b) {
    let s = 0;
    const [sm, lg] = a.size < b.size ? [a, b] : [b, a];
    sm.forEach((v, k) => { const lv = lg.get(k); if (lv) s += v * lv; });
    return s;
  },

  getStore() {
    try {
      const saved = JSON.parse(localStorage.getItem("cinematch_static_v1") || "null");
      if (saved) return saved;
    } catch {}
    return { user: null, ratings: {}, watchlist: [], favourites: [] };
  },

  saveStore(st) {
    localStorage.setItem("cinematch_static_v1", JSON.stringify(st));
  },

  getSimilar(id, topN = 6) {
    const idx = this.idToIndex.get(id);
    if (idx === undefined) return [];
    return this.movies
      .map((m, i) => (i === idx ? null : { m, sim: this.dot(this.vectors[idx], this.vectors[i]) }))
      .filter(Boolean)
      .sort((a, b) => b.sim - a.sim)
      .slice(0, topN)
      .map((x) => x.m);
  },

  getRecommended(st, topN = 12) {
    const seeds = new Map();
    Object.entries(st.ratings || {}).forEach(([id, r]) => { if (r >= 3.5) seeds.set(Number(id), r - 2.5); });
    (st.favourites || []).forEach((id) => seeds.set(id, (seeds.get(id) || 0) + 2.0));
    (st.watchlist || []).forEach((id) => seeds.set(id, (seeds.get(id) || 0) + 0.8));
    const prefs = new Set((st.user?.preferred_genres || []).map((g) => g.toLowerCase()));
    return this.movies
      .map((m) => {
        let bestSim = 0, bestSeed = null, simSum = 0, wSum = 0;
        seeds.forEach((w, sid) => {
          const sIdx = this.idToIndex.get(sid);
          const mIdx = this.idToIndex.get(m.movie_id);
          if (sIdx !== undefined && mIdx !== undefined && sid !== m.movie_id) {
            const sim = this.dot(this.vectors[sIdx], this.vectors[mIdx]);
            simSum += sim * w; wSum += w;
            if (sim > bestSim) { bestSim = sim; bestSeed = this.movies[sIdx]; }
          }
        });
        const baseSim = wSum ? simSum / wSum : 0;
        const prefHit = m.genre_list.filter((g) => prefs.has(g.toLowerCase()));
        const score = 0.55 * baseSim + 0.2 * (prefHit.length ? 1 : 0) + 0.15 * ((m.imdb_rating || 0) / 10) + 0.1 * Math.min(m.popularity / 100, 1);
        let reason = `Top pick • ★ ${m.imdb_rating ? m.imdb_rating.toFixed(1) : "N/A"}`;
        if (bestSeed && bestSim > 0.05) reason = `Because you liked ${bestSeed.title}`;
        else if (prefHit.length) reason = `Matches your ${prefHit.slice(0, 2).join(", ")} taste`;
        return { movie: m, score, reason };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, topN)
      .map(({ movie, reason }) => ({ movie, reason }));
  },

  async handle(url, options = {}) {
    await this.ensureLoaded();
    const u = new URL(url, window.location.origin);
    const p = u.pathname;
    const body = options.body ? JSON.parse(options.body) : {};
    const st = this.getStore();

    if (p === "/api/bootstrap") {
      const genres = Array.from(new Set(this.movies.flatMap((m) => m.genre_list))).sort();
      const years = Array.from(new Set(this.movies.map((m) => m.release_year).filter(Boolean))).sort((a, b) => b - a);
      return {
        user: st.user,
        movies: this.movies,
        genres,
        years,
        userData: { ratings: st.ratings, watchlist: st.watchlist, favourites: st.favourites },
        dashboard: {
          popular: [...this.movies].sort((a, b) => b.popularity - a.popularity).slice(0, 12),
          topRated: [...this.movies].sort((a, b) => (b.imdb_rating || 0) - (a.imdb_rating || 0)).slice(0, 12),
          recentlyAdded: [...this.movies].sort((a, b) => b.added_date.localeCompare(a.added_date)).slice(0, 12),
          indianCinema: this.movies.filter((m) => /indian|bollywood|telugu|kannada|marathi/i.test(m.keywords)).sort((a, b) => (b.imdb_rating || 0) - (a.imdb_rating || 0)),
          recommended: this.getRecommended(st, 12),
        },
      };
    }

    if (p === "/api/auth/login") {
      const id = String(body.identifier || "").trim().toLowerCase();
      if (!id || !body.password) throw new Error("Please enter both username/email and password.");
      st.user = { user_id: 1, username: id === "demo@cinematch.local" ? "demo" : id.split("@")[0], email: id.includes("@") ? id : `${id}@cinematch.local`, preferred_genres: ["Sci-Fi", "Drama", "Thriller"], created_at: "2026-12-10" };
      this.saveStore(st);
      return { message: `Welcome back, ${st.user.username}!`, user: st.user, userData: { ratings: st.ratings, watchlist: st.watchlist, favourites: st.favourites }, recommended: this.getRecommended(st, 12) };
    }

    if (p === "/api/auth/register") {
      st.user = { user_id: 1, username: body.username, email: body.email, preferred_genres: body.preferred_genres || [], created_at: "2026-12-10" };
      this.saveStore(st);
      return { message: `Welcome aboard, ${st.user.username}!`, user: st.user, userData: { ratings: st.ratings, watchlist: st.watchlist, favourites: st.favourites }, recommended: this.getRecommended(st, 12) };
    }

    if (p === "/api/auth/logout") {
      st.user = null;
      this.saveStore(st);
      return { ok: true, recommended: this.getRecommended(st, 12) };
    }

    if (p === "/api/user/genres") {
      if (!st.user) throw new Error("Sign in required.");
      st.user.preferred_genres = body.genres || [];
      this.saveStore(st);
      return { user: st.user, recommended: this.getRecommended(st, 12) };
    }

    if (p === "/api/user/rate") {
      if (!st.user) throw new Error("Please sign in to rate movies.");
      if (Number(body.rating) === 0) delete st.ratings[body.movie_id];
      else st.ratings[body.movie_id] = Number(body.rating);
      this.saveStore(st);
      return { ratings: st.ratings, recommended: this.getRecommended(st, 12) };
    }

    if (p === "/api/user/watchlist") {
      if (!st.user) throw new Error("Please sign in to manage your watchlist.");
      const mid = Number(body.movie_id);
      const idx = st.watchlist.indexOf(mid);
      const active = idx === -1;
      if (active) st.watchlist.push(mid); else st.watchlist.splice(idx, 1);
      this.saveStore(st);
      return { active, watchlist: st.watchlist, recommended: this.getRecommended(st, 12) };
    }

    if (p === "/api/user/favourite") {
      if (!st.user) throw new Error("Please sign in to manage favourites.");
      const mid = Number(body.movie_id);
      const idx = st.favourites.indexOf(mid);
      const active = idx === -1;
      if (active) st.favourites.push(mid); else st.favourites.splice(idx, 1);
      this.saveStore(st);
      return { active, favourites: st.favourites, recommended: this.getRecommended(st, 12) };
    }

    if (p === "/api/surprise") {
      const pool = this.getRecommended(st, 15).map((x) => x.movie);
      const pick = pool[Math.floor(Math.random() * pool.length)] || this.movies[0];
      return { movie: pick, similar: this.getSimilar(pick.movie_id, 6) };
    }

    if (p.startsWith("/api/movies/")) {
      const id = parseInt(p.split("/").pop(), 10);
      const movie = this.movies[this.idToIndex.get(id)];
      if (!movie) throw new Error("Movie not found.");
      return { movie, similar: this.getSimilar(id, 6) };
    }

    if (p === "/api/explore") {
      const q = (u.searchParams.get("q") || "").trim().toLowerCase();
      const g = u.searchParams.get("genre") || "All";
      const y = u.searchParams.get("year") || "All";
      const sort = u.searchParams.get("sort") || "Popularity";
      let res = this.movies.filter((m) => (!q || m.title.toLowerCase().includes(q) || m.genres.toLowerCase().includes(q) || m.keywords.toLowerCase().includes(q)));
      if (g !== "All") res = res.filter((m) => m.genre_list.some((x) => x.toLowerCase() === g.toLowerCase()));
      if (y !== "All") res = res.filter((m) => m.release_year === parseInt(y, 10));
      if (sort === "Rating") res.sort((a, b) => (b.imdb_rating || 0) - (a.imdb_rating || 0));
      else if (sort === "Newest") res.sort((a, b) => (b.release_year || 0) - (a.release_year || 0));
      else if (sort === "Title (A-Z)") res.sort((a, b) => a.title.localeCompare(b.title));
      else res.sort((a, b) => b.popularity - a.popularity);
      return { movies: res };
    }

    if (p === "/api/recommend/genres") {
      const target = new Set((body.genres || []).map((g) => g.toLowerCase()));
      const minR = Number(body.min_rating) || 0;
      const res = this.movies
        .filter((m) => (m.imdb_rating || 0) >= minR && (!target.size || m.genre_list.some((g) => target.has(g.toLowerCase()))))
        .sort((a, b) => (b.imdb_rating || 0) - (a.imdb_rating || 0))
        .slice(0, 18);
      return { movies: res };
    }

    if (p === "/api/blend") {
      const idA = parseInt(body.movieA, 10), idB = parseInt(body.movieB, 10);
      if (Number.isNaN(idA) || Number.isNaN(idB) || idA === idB) throw new Error("Please choose two different movies to blend.");
      const idxA = this.idToIndex.get(idA), idxB = this.idToIndex.get(idB);
      const mA = this.movies[idxA], mB = this.movies[idxB];
      const wA = Number(body.weightA) || 0.5, wB = 1 - wA;
      const results = this.movies
        .map((m, i) => {
          if (i === idxA || i === idxB) return null;
          const sA = this.dot(this.vectors[idxA], this.vectors[i]);
          const sB = this.dot(this.vectors[idxB], this.vectors[i]);
          const sum = sA + sB;
          const pctA = sum > 0.001 ? Math.round((sA / sum) * 100) : Math.round(wA * 100);
          return { movie: m, total: wA * sA + wB * sB + 0.06 * ((m.imdb_rating || 0) / 10), reason: `${pctA}% ${mA.title} • ${100 - pctA}% ${mB.title}` };
        })
        .filter(Boolean)
        .sort((a, b) => b.total - a.total)
        .slice(0, 8)
        .map(({ movie, reason }) => ({ movie, reason }));
      return { results };
    }
    return {};
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
async function api(url, options = {}) {
  if (state.staticMode) return StaticEngine.handle(url, options);
  try {
    const res = await fetch(url, {
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
      ...options,
    });
    const ct = res.headers.get("content-type") || "";
    if (!ct.includes("application/json")) {
      state.staticMode = true;
      return StaticEngine.handle(url, options);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || "Request failed");
    }
    return data;
  } catch (err) {
    if (url === "/api/bootstrap") {
      state.staticMode = true;
      return StaticEngine.handle(url, options);
    }
    throw err;
  }
}

function genreStyle(idx) {
  return GENRE_PALETTE[idx % GENRE_PALETTE.length];
}

function posterUrl(movie) {
  if (movie.poster_path) {
    return "/" + movie.poster_path.replace(/^\/+/, "");
  }
  return "/assets/logo.png";
}

function formatRuntime(mins) {
  if (!mins) return "N/A";
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function showToast(message, type = "info") {
  const container = document.getElementById("toastContainer");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 3000);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ---------------------------------------------------------------------------
// Navigation & Views
// ---------------------------------------------------------------------------
function switchView(viewName) {
  state.currentView = viewName;
  document.body.className =
    viewName === "landing" ? "mode-landing" : viewName === "login" ? "mode-login" : "mode-app";

  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  const target = document.getElementById(`view-${viewName}`);
  if (target) target.classList.add("active");

  document.querySelectorAll(".nav-link").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === viewName);
  });

  if (viewName === "explore") runExplore();
  if (viewName === "recommendations") renderRecommendationsView();
  if (viewName === "watchlist") renderLibraryView();
  if (viewName === "profile") renderProfileView();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// ---------------------------------------------------------------------------
// Movie Card Rendering
// ---------------------------------------------------------------------------
function createMovieCard(movie, reason = "", rank = null) {
  const isFav = state.userData.favourites.includes(movie.movie_id);
  const isWatch = state.userData.watchlist.includes(movie.movie_id);
  const ratingText = movie.imdb_rating !== null ? `★ ${movie.imdb_rating.toFixed(1)}` : "N/A";
  const userRating = state.userData.ratings[movie.movie_id];

  const card = document.createElement("article");
  card.className = "movie-card";
  card.innerHTML = `
    ${rank !== null ? `<span class="rank-badge">${rank}</span>` : ""}
    <div class="poster-wrap">
      <img src="${escapeHtml(posterUrl(movie))}" alt="${escapeHtml(movie.title)}" loading="lazy" />
      <span class="rating-badge">${ratingText}</span>
      <div class="quick-actions">
        <button class="icon-pill ${isWatch ? "active-watch" : ""}" data-action="watchlist" title="${isWatch ? "Remove from Watchlist" : "Add to Watchlist"}" type="button">
          ${isWatch ? "✓" : "+"}
        </button>
        <button class="icon-pill ${isFav ? "active-fav" : ""}" data-action="favourite" title="${isFav ? "Remove from Favourites" : "Add to Favourites"}" type="button">
          ♥
        </button>
      </div>
      ${movie.overview ? `<div class="poster-hover-info">${escapeHtml(movie.overview)}</div>` : ""}
    </div>
    <div class="card-body">
      <div class="card-title" title="${escapeHtml(movie.title)}">${escapeHtml(movie.title)}</div>
      <div class="card-meta">
        <span>${movie.release_year || "N/A"}</span>
        <span>${escapeHtml(movie.genre_list.slice(0, 2).join(" • "))}</span>
      </div>
      ${userRating ? `<span class="reason-tag">Your rating: ★ ${userRating}</span>` : ""}
      ${reason ? `<span class="reason-tag">${escapeHtml(reason)}</span>` : ""}
    </div>
  `;

  card.addEventListener("click", (e) => {
    const actionBtn = e.target.closest("[data-action]");
    if (actionBtn) {
      e.stopPropagation();
      const action = actionBtn.dataset.action;
      if (action === "watchlist") toggleWatchlist(movie.movie_id);
      if (action === "favourite") toggleFavourite(movie.movie_id);
      return;
    }
    openMovieModal(movie.movie_id);
  });

  return card;
}

function renderMovieList(containerId, items, withReasons = false, showRank = false) {
  const el = document.getElementById(containerId);
  if (!el) return;
  el.innerHTML = "";
  if (!items || items.length === 0) {
    el.innerHTML = `<div class="empty-state"><h3>No movies found</h3><p>Try adjusting your filters or search query.</p></div>`;
    return;
  }
  items.forEach((item, idx) => {
    const movie = withReasons ? item.movie : item;
    const reason = withReasons ? item.reason : "";
    el.appendChild(createMovieCard(movie, reason, showRank ? idx + 1 : null));
  });
}

// ---------------------------------------------------------------------------
// Auth UI & Actions
// ---------------------------------------------------------------------------
function renderNavAuth() {
  const navAuth = document.getElementById("navAuth");
  if (state.user) {
    const initial = state.user.username.charAt(0).toUpperCase();
    navAuth.innerHTML = `
      <button class="user-chip" id="navProfileChip" type="button">
        <span class="user-avatar">${escapeHtml(initial)}</span>
        <span>${escapeHtml(state.user.username)}</span>
      </button>
      <button class="btn btn-ghost btn-sm" id="logoutBtn" type="button">Sign Out</button>
    `;
    document.getElementById("navProfileChip").addEventListener("click", () => switchView("profile"));
    document.getElementById("logoutBtn").addEventListener("click", handleLogout);
  } else {
    navAuth.innerHTML = `
      <button class="btn btn-ghost btn-sm" id="openLoginBtn" type="button">Sign In</button>
      <button class="btn btn-primary btn-sm" id="openRegisterBtn" type="button">Sign Up</button>
    `;
    document.getElementById("openLoginBtn").addEventListener("click", () => openAuthModal("login"));
    document.getElementById("openRegisterBtn").addEventListener("click", () => openAuthModal("register"));
  }
}

function openAuthModal(tab = "login") {
  const modal = document.getElementById("authModal");
  modal.classList.add("open");
  modal.setAttribute("aria-hidden", "false");
  switchAuthTab(tab);
}

function closeAuthModal() {
  const modal = document.getElementById("authModal");
  modal.classList.remove("open");
  modal.setAttribute("aria-hidden", "true");
}

function switchAuthTab(tab) {
  document.querySelectorAll(".auth-tab").forEach((t) => {
    t.classList.toggle("active", t.dataset.authTab === tab);
  });
  document.getElementById("loginForm").style.display = tab === "login" ? "flex" : "none";
  document.getElementById("registerForm").style.display = tab === "register" ? "flex" : "none";
  document.getElementById("loginError").textContent = "";
  document.getElementById("registerError").textContent = "";
}

async function handleLogin(identifier, password) {
  const data = await api("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ identifier, password }),
  });
  state.user = data.user;
  state.userData = data.userData;
  state.dashboard.recommended = data.recommended;
  closeAuthModal();
  refreshAllUI();
  showToast(data.message, "success");
}

async function handleLogout() {
  const data = await api("/api/auth/logout", { method: "POST" });
  state.user = null;
  state.userData = { ratings: {}, watchlist: [], favourites: [] };
  state.dashboard.recommended = data.recommended;
  refreshAllUI();
  showToast("Signed out successfully.");
}

// ---------------------------------------------------------------------------
// Home View
// ---------------------------------------------------------------------------
const MOOD_PRESETS = [
  {
    id: "mindbend",
    emoji: "🤯",
    title: "Mind-Bending",
    sub: "Twists, sci-fi & deep mysteries",
    keywords: ["dream", "time", "twist", "illusion", "simulation", "multiverse", "psychological", "alien", "wormhole"],
    genres: ["Sci-Fi", "Mystery"],
  },
  {
    id: "adrenaline",
    emoji: "🔥",
    title: "High Adrenaline",
    sub: "Epic action & intense thrills",
    keywords: ["action", "battle", "revenge", "warrior", "assassin", "heist", "jets", "revolution"],
    genres: ["Action", "Thriller"],
  },
  {
    id: "heartfelt",
    emoji: "❤️",
    title: "Heartfelt & Inspiring",
    sub: "Emotional journeys & true grit",
    keywords: ["friendship", "family", "inspiration", "education", "empathy", "love", "music", "hope"],
    genres: ["Drama", "Family", "Romance"],
  },
  {
    id: "dark",
    emoji: "🕵️",
    title: "Edge of Seat",
    sub: "Crime, suspense & dark folklore",
    keywords: ["crime", "detective", "suspense", "horror", "folklore", "alibi", "haunted", "blind"],
    genres: ["Crime", "Horror", "Thriller"],
  },
  {
    id: "feelgood",
    emoji: "😂",
    title: "Feel-Good Vibes",
    sub: "Comedy, animation & road trips",
    keywords: ["comedy", "road trip", "toys", "pixar", "whimsical", "friendship", "party", "balloons"],
    genres: ["Comedy", "Animation"],
  },
  {
    id: "desi",
    emoji: "🇮🇳",
    title: "Desi Blockbusters",
    sub: "Iconic Indian cinema picks",
    keywords: ["indian", "bollywood", "telugu", "kannada", "marathi", "india", "cricket"],
    genres: [],
  },
];

let heroSlideIdx = 0;
let heroSlideTimer = null;

function getHeroSlides() {
  const preferredIds = [1, 46, 2, 53, 3]; // Inception, RRR, Interstellar, 12th Fail, The Dark Knight
  const slides = preferredIds.map((id) => state.moviesById.get(id)).filter(Boolean);
  return slides.length ? slides : state.dashboard.popular.slice(0, 5);
}

function updateHeroSlide(idx) {
  const slides = getHeroSlides();
  if (!slides.length) return;
  heroSlideIdx = (idx + slides.length) % slides.length;
  const featured = slides[heroSlideIdx];
  const backdrop = document.getElementById("heroBackdrop");
  const metaLine = document.getElementById("heroMetaLine");
  const dotsWrap = document.getElementById("heroDots");

  if (backdrop) {
    backdrop.style.backgroundImage = `url("${posterUrl(featured)}")`;
  }
  if (metaLine) {
    metaLine.textContent = `Now Highlighting: ${featured.title} (${featured.release_year || ""}) • ★ ${featured.imdb_rating ? featured.imdb_rating.toFixed(1) : "N/A"}`;
  }
  if (dotsWrap) {
    dotsWrap.innerHTML = slides
      .map(
        (s, i) =>
          `<button class="hero-dot ${i === heroSlideIdx ? "active" : ""}" data-slide="${i}" type="button" title="${escapeHtml(s.title)}"></button>`
      )
      .join("");
    dotsWrap.querySelectorAll(".hero-dot").forEach((dot) => {
      dot.addEventListener("click", () => {
        updateHeroSlide(Number(dot.dataset.slide));
        resetHeroTimer();
      });
    });
  }
}

function resetHeroTimer() {
  if (heroSlideTimer) clearInterval(heroSlideTimer);
  heroSlideTimer = setInterval(() => updateHeroSlide(heroSlideIdx + 1), 6500);
}

function renderMoodMatcher() {
  const grid = document.getElementById("moodGrid");
  if (!grid) return;
  grid.innerHTML = MOOD_PRESETS.map(
    (m) => `
    <button class="mood-card" data-mood="${m.id}" type="button">
      <span class="mood-emoji">${m.emoji}</span>
      <span class="mood-title">${escapeHtml(m.title)}</span>
      <span class="mood-sub">${escapeHtml(m.sub)}</span>
    </button>`
  ).join("");

  grid.querySelectorAll(".mood-card").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mood = MOOD_PRESETS.find((x) => x.id === btn.dataset.mood);
      if (!mood) return;
      grid.querySelectorAll(".mood-card").forEach((c) => c.classList.remove("active"));
      btn.classList.add("active");

      const scored = state.movies
        .map((movie) => {
          const kwText = `${movie.keywords || ""} ${movie.overview || ""}`.toLowerCase();
          let score = 0;
          mood.keywords.forEach((k) => {
            if (kwText.includes(k)) score += 2;
          });
          mood.genres.forEach((g) => {
            if ((movie.genre_list || []).includes(g)) score += 1.5;
          });
          return { movie, score: score + (movie.imdb_rating || 0) * 0.15, rawMatch: score };
        })
        .filter((x) => x.rawMatch > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 10)
        .map((x) => ({
          movie: x.movie,
          reason: `${mood.emoji} ${Math.min(99, Math.round(72 + x.rawMatch * 5))}% ${mood.title} Match`,
        }));

      const wrap = document.getElementById("moodResultsWrap");
      const title = document.getElementById("moodResultsTitle");
      wrap.hidden = false;
      title.textContent = `${mood.emoji} ${mood.title} Lineup (${scored.length} matches)`;
      renderMovieList("moodResultsRow", scored, true);
    });
  });
}

function renderHomeView() {
  // Hero Banner
  const heroTitle = document.getElementById("heroTitle");
  const heroSubtitle = document.getElementById("heroSubtitle");
  const heroActions = document.getElementById("heroActions");

  if (state.user) {
    heroTitle.textContent = `Welcome back, ${state.user.username}!`;
    heroSubtitle.textContent = `You have ${state.userData.watchlist.length} watchlist items, ${state.userData.favourites.length} favourites, and ${Object.keys(state.userData.ratings).length} rated films shaping your recommendations.`;
    heroActions.innerHTML = `
      <button class="btn btn-primary" id="heroForYouBtn" type="button">View Personalized Picks</button>
      <button class="btn btn-surprise" id="heroSurpriseBtn" type="button">🎲 Surprise Me</button>
      <button class="btn btn-secondary" id="heroExploreBtn2" type="button">Explore Catalog</button>
    `;
    document.getElementById("heroForYouBtn").addEventListener("click", () => switchView("recommendations"));
    document.getElementById("heroSurpriseBtn").addEventListener("click", openSurpriseMovie);
    document.getElementById("heroExploreBtn2").addEventListener("click", () => switchView("explore"));
  } else {
    heroTitle.textContent = "Discover Movies Tailored to Your Taste";
    heroSubtitle.textContent = `Explore ${state.movies.length} curated films, rate your favorites, build your watchlist, and get instant personalized recommendations powered by TF-IDF content-based filtering.`;
    heroActions.innerHTML = `
      <button class="btn btn-primary" id="heroExploreBtn" type="button">Explore Catalog</button>
      <button class="btn btn-surprise" id="heroSurpriseBtn" type="button">🎲 Surprise Me</button>
      <button class="btn btn-secondary" id="heroDemoBtn" type="button">Try Demo Account</button>
    `;
    document.getElementById("heroExploreBtn").addEventListener("click", () => switchView("explore"));
    document.getElementById("heroSurpriseBtn").addEventListener("click", openSurpriseMovie);
    document.getElementById("heroDemoBtn").addEventListener("click", async () => {
      try {
        await handleLogin("demo", "demo1234");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
  }

  // Hero Visual (Top 3 spotlight posters)
  const heroVisual = document.getElementById("heroVisual");
  heroVisual.innerHTML = "";
  getHeroSlides()
    .slice(0, 3)
    .forEach((m) => {
      const img = document.createElement("img");
      img.src = posterUrl(m);
      img.alt = m.title;
      img.className = "hero-poster";
      img.title = `${m.title} (${m.release_year || ""})`;
      img.addEventListener("click", () => openMovieModal(m.movie_id));
      heroVisual.appendChild(img);
    });
  updateHeroSlide(heroSlideIdx);
  resetHeroTimer();
  renderMoodMatcher();

  // Genre Pills
  const pillsEl = document.getElementById("homeGenrePills");
  pillsEl.innerHTML = "";
  state.genres.forEach((g, idx) => {
    const { fg, bg } = genreStyle(idx);
    const btn = document.createElement("button");
    btn.className = "genre-pill";
    btn.type = "button";
    btn.textContent = g;
    btn.style.color = fg;
    btn.style.background = bg;
    btn.addEventListener("click", () => {
      document.getElementById("exploreGenre").value = g;
      switchView("explore");
    });
    pillsEl.appendChild(btn);
  });

  renderMovieList("homeRecommendedRow", state.dashboard.recommended, true);
  renderMovieList("homeIndianRow", state.dashboard.indianCinema || [], false);
  renderMovieList("homePopularRow", state.dashboard.popular, false);
  renderMovieList("homeTopRatedRow", state.dashboard.topRated.slice(0, 10), false, true);
  renderMovieList("homeRecentRow", state.dashboard.recentlyAdded, false);
}

// ---------------------------------------------------------------------------
// Explore View
// ---------------------------------------------------------------------------
function populateExploreFilters() {
  const genreSel = document.getElementById("exploreGenre");
  const yearSel = document.getElementById("exploreYear");
  genreSel.innerHTML = `<option value="All">All Genres</option>` + state.genres.map((g) => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`).join("");
  yearSel.innerHTML = `<option value="All">All Years</option>` + state.years.map((y) => `<option value="${y}">${y}</option>`).join("");
}

async function runExplore() {
  const q = document.getElementById("exploreQuery").value.trim();
  const genre = document.getElementById("exploreGenre").value;
  const year = document.getElementById("exploreYear").value;
  const sort = document.getElementById("exploreSort").value;
  const params = new URLSearchParams({ q, genre, year, sort });
  try {
    const data = await api(`/api/explore?${params.toString()}`);
    document.getElementById("exploreCount").textContent = `${data.movies.length} movies`;
    renderMovieList("exploreGrid", data.movies, false);
  } catch (err) {
    showToast(err.message, "error");
  }
}

// ---------------------------------------------------------------------------
// Recommendations View
// ---------------------------------------------------------------------------
function populateDnaMixer() {
  const selA = document.getElementById("dnaMovieA");
  const selB = document.getElementById("dnaMovieB");
  if (!selA || !selB || selA.options.length > 0) return;
  const sorted = [...state.movies].sort((a, b) => a.title.localeCompare(b.title));
  sorted.forEach((m) => {
    selA.add(new Option(`${m.title} (${m.release_year || ""})`, m.movie_id));
    selB.add(new Option(`${m.title} (${m.release_year || ""})`, m.movie_id));
  });
  selA.value = state.moviesById.has(1) ? "1" : String(sorted[0]?.movie_id || "");
  selB.value = state.moviesById.has(52) ? "52" : String(sorted[1]?.movie_id || "");
}

async function runDnaBlend() {
  const movieA = document.getElementById("dnaMovieA").value;
  const movieB = document.getElementById("dnaMovieB").value;
  const weightA = Number(document.getElementById("dnaWeight").value) / 100;
  try {
    const data = await api("/api/blend", {
      method: "POST",
      body: JSON.stringify({ movieA, movieB, weightA }),
    });
    const block = document.getElementById("dnaResultsBlock");
    block.hidden = false;
    renderMovieList("dnaResultsGrid", data.results || [], true);
  } catch (err) {
    showToast(err.message, "error");
  }
}

function renderRecommendationsView() {
  populateDnaMixer();
  const pickerEl = document.getElementById("pickerGenres");
  pickerEl.innerHTML = "";
  state.genres.forEach((g, idx) => {
    const { fg, bg } = genreStyle(idx);
    const btn = document.createElement("button");
    btn.className = "genre-pill" + (state.pickerSelectedGenres.has(g) ? " selected" : "");
    btn.type = "button";
    btn.textContent = g;
    btn.style.color = fg;
    btn.style.background = bg;
    btn.addEventListener("click", () => {
      if (state.pickerSelectedGenres.has(g)) state.pickerSelectedGenres.delete(g);
      else state.pickerSelectedGenres.add(g);
      btn.classList.toggle("selected");
    });
    pickerEl.appendChild(btn);
  });

  renderMovieList("personalRecGrid", state.dashboard.recommended, true);
}

async function runGenrePicker() {
  const genres = Array.from(state.pickerSelectedGenres);
  const minRating = parseFloat(document.getElementById("minRatingRange").value) || 0;
  try {
    const data = await api("/api/recommend/genres", {
      method: "POST",
      body: JSON.stringify({ genres, min_rating: minRating }),
    });
    const block = document.getElementById("genrePickerResultsBlock");
    block.style.display = "block";
    document.getElementById("genrePickerSub").textContent =
      genres.length > 0
        ? `Matching ${genres.join(", ")} with IMDb ≥ ${minRating.toFixed(1)}`
        : `Top rated movies with IMDb ≥ ${minRating.toFixed(1)}`;
    renderMovieList("genrePickerGrid", data.movies, false);
  } catch (err) {
    showToast(err.message, "error");
  }
}

// ---------------------------------------------------------------------------
// Library View (Watchlist, Favourites, Rated)
// ---------------------------------------------------------------------------
function renderLibraryView() {
  const watchMovies = state.userData.watchlist.map((id) => state.moviesById.get(id)).filter(Boolean);
  const favMovies = state.userData.favourites.map((id) => state.moviesById.get(id)).filter(Boolean);
  const ratedMovies = Object.keys(state.userData.ratings)
    .map((id) => state.moviesById.get(Number(id)))
    .filter(Boolean)
    .sort((a, b) => (state.userData.ratings[b.movie_id] || 0) - (state.userData.ratings[a.movie_id] || 0));

  document.getElementById("countWatchlist").textContent = watchMovies.length;
  document.getElementById("countFavourites").textContent = favMovies.length;
  document.getElementById("countRated").textContent = ratedMovies.length;

  const container = document.getElementById("libraryContent");
  if (!state.user) {
    container.innerHTML = `
      <div class="empty-state">
        <h3>Sign in to access your Library</h3>
        <p>Save movies to your Watchlist, mark Favourites, and track your Ratings.</p>
        <button class="btn btn-primary" id="libSignInBtn" type="button">Sign In / Create Account</button>
      </div>
    `;
    document.getElementById("libSignInBtn").addEventListener("click", () => openAuthModal("login"));
    return;
  }

  let list = watchMovies;
  let emptyTitle = "Your Watchlist is empty";
  let emptyMsg = "Click the + button on any movie card to save it for later.";

  if (state.libraryTab === "favourites") {
    list = favMovies;
    emptyTitle = "No Favourites yet";
    emptyMsg = "Click the ♥ button on movies you love to improve your AI recommendations.";
  } else if (state.libraryTab === "rated") {
    list = ratedMovies;
    emptyTitle = "No Rated Movies yet";
    emptyMsg = "Open any movie and rate it 1–5 stars to personalize your CineMatch feed.";
  }

  if (list.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <h3>${emptyTitle}</h3>
        <p>${emptyMsg}</p>
        <button class="btn btn-primary" id="libExploreBtn" type="button">Browse Movies</button>
      </div>
    `;
    document.getElementById("libExploreBtn").addEventListener("click", () => switchView("explore"));
    return;
  }

  container.innerHTML = `<div class="movie-grid" id="libraryGrid"></div>`;
  renderMovieList("libraryGrid", list, false);
}

// ---------------------------------------------------------------------------
// Profile View
// ---------------------------------------------------------------------------
function renderProfileView() {
  const container = document.getElementById("profileContent");
  if (!state.user) {
    container.innerHTML = `
      <div class="empty-state">
        <h3>You are browsing as a Guest</h3>
        <p>Sign in or create an account to customize your preferred genres and persist your activity.</p>
        <button class="btn btn-primary" id="profSignInBtn" type="button">Sign In</button>
      </div>
    `;
    document.getElementById("profSignInBtn").addEventListener("click", () => openAuthModal("login"));
    return;
  }

  state.profileSelectedGenres = new Set(state.user.preferred_genres || []);
  const ratingsVals = Object.values(state.userData.ratings);
  const avgRating = ratingsVals.length
    ? (ratingsVals.reduce((a, b) => a + b, 0) / ratingsVals.length).toFixed(1)
    : "—";

  const genreCounts = new Map();
  const engagedIds = new Set([
    ...state.userData.watchlist,
    ...state.userData.favourites,
    ...Object.keys(state.userData.ratings).map(Number),
  ]);
  engagedIds.forEach((id) => {
    const m = state.moviesById.get(id);
    if (!m) return;
    (m.genre_list || []).forEach((g) => genreCounts.set(g, (genreCounts.get(g) || 0) + 1));
  });
  const topTasteGenres = Array.from(genreCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5);
  const maxGenreCount = topTasteGenres.length ? topTasteGenres[0][1] : 1;
  const tasteHtml = topTasteGenres.length
    ? `<div class="taste-breakdown">
        <div style="font-size:0.8rem;font-weight:700;color:var(--text-muted);letter-spacing:0.04em;text-transform:uppercase;margin-top:4px;">Your Top Genres</div>
        ${topTasteGenres
          .map(
            ([g, c]) => `
          <div class="taste-bar-row">
            <span class="taste-bar-label">${escapeHtml(g)}</span>
            <div class="taste-bar-track"><div class="taste-bar-fill" style="width:${Math.round((c / maxGenreCount) * 100)}%"></div></div>
            <span class="taste-bar-count">${c}</span>
          </div>`
          )
          .join("")}
      </div>`
    : `<p class="section-sub" style="margin-top:14px;">Rate or save a few movies to see your genre taste breakdown.</p>`;

  container.innerHTML = `
    <div class="profile-grid">
      <div class="panel-card">
        <div style="display:flex;align-items:center;gap:14px;margin-bottom:14px;">
          <div class="user-avatar" style="width:52px;height:52px;font-size:1.3rem;">${escapeHtml(state.user.username.charAt(0).toUpperCase())}</div>
          <div>
            <h2>${escapeHtml(state.user.username)}</h2>
            <p class="section-sub">${escapeHtml(state.user.email)}</p>
            <p class="section-sub">Member since ${escapeHtml(state.user.created_at || "2026")}</p>
          </div>
        </div>
        <div class="stat-grid">
          <div class="stat-box"><div class="stat-val">${ratingsVals.length}</div><div class="stat-label">Rated</div></div>
          <div class="stat-box"><div class="stat-val">${avgRating}</div><div class="stat-label">Avg Rating</div></div>
          <div class="stat-box"><div class="stat-val">${state.userData.watchlist.length}</div><div class="stat-label">Watchlist</div></div>
          <div class="stat-box"><div class="stat-val">${state.userData.favourites.length}</div><div class="stat-label">Favourites</div></div>
        </div>
        ${tasteHtml}
      </div>

      <div class="panel-card">
        <h2>Preferred Genres</h2>
        <p class="section-sub" style="margin-bottom:16px;">Select the genres you enjoy most. CineMatch uses these in your recommendation profile.</p>
        <div class="genre-pills selectable" id="profileGenrePills"></div>
        <div style="margin-top:20px;">
          <button class="btn btn-primary" id="saveProfileGenresBtn" type="button">Save Preferences</button>
        </div>
      </div>
    </div>
  `;

  const pillsEl = document.getElementById("profileGenrePills");
  state.genres.forEach((g, idx) => {
    const { fg, bg } = genreStyle(idx);
    const btn = document.createElement("button");
    btn.className = "genre-pill" + (state.profileSelectedGenres.has(g) ? " selected" : "");
    btn.type = "button";
    btn.textContent = g;
    btn.style.color = fg;
    btn.style.background = bg;
    btn.addEventListener("click", () => {
      if (state.profileSelectedGenres.has(g)) state.profileSelectedGenres.delete(g);
      else state.profileSelectedGenres.add(g);
      btn.classList.toggle("selected");
    });
    pillsEl.appendChild(btn);
  });

  document.getElementById("saveProfileGenresBtn").addEventListener("click", async () => {
    try {
      const data = await api("/api/user/genres", {
        method: "POST",
        body: JSON.stringify({ genres: Array.from(state.profileSelectedGenres) }),
      });
      state.user = data.user;
      state.dashboard.recommended = data.recommended;
      refreshAllUI();
      showToast("Preferences saved! Recommendations updated.", "success");
    } catch (err) {
      showToast(err.message, "error");
    }
  });
}

// ---------------------------------------------------------------------------
// User Interactions (Rate, Watchlist, Favourite)
// ---------------------------------------------------------------------------
async function toggleWatchlist(movieId) {
  if (!state.user) {
    openAuthModal("login");
    showToast("Please sign in to save to your Watchlist.");
    return;
  }
  try {
    const data = await api("/api/user/watchlist", {
      method: "POST",
      body: JSON.stringify({ movie_id: movieId }),
    });
    state.userData.watchlist = data.watchlist;
    state.dashboard.recommended = data.recommended;
    refreshAllUI();
    showToast(data.active ? "Added to Watchlist" : "Removed from Watchlist", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function toggleFavourite(movieId) {
  if (!state.user) {
    openAuthModal("login");
    showToast("Please sign in to save Favourites.");
    return;
  }
  try {
    const data = await api("/api/user/favourite", {
      method: "POST",
      body: JSON.stringify({ movie_id: movieId }),
    });
    state.userData.favourites = data.favourites;
    state.dashboard.recommended = data.recommended;
    refreshAllUI();
    showToast(data.active ? "Added to Favourites" : "Removed from Favourites", "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

async function rateMovie(movieId, rating) {
  if (!state.user) {
    openAuthModal("login");
    showToast("Please sign in to rate movies.");
    return;
  }
  try {
    const data = await api("/api/user/rate", {
      method: "POST",
      body: JSON.stringify({ movie_id: movieId, rating }),
    });
    state.userData.ratings = data.ratings;
    state.dashboard.recommended = data.recommended;
    refreshAllUI();
    openMovieModal(movieId);
    showToast(`Rated ${rating} ★`, "success");
  } catch (err) {
    showToast(err.message, "error");
  }
}

// ---------------------------------------------------------------------------
// Movie Detail Modal
// ---------------------------------------------------------------------------
async function openMovieModal(movieId) {
  const modal = document.getElementById("movieModal");
  const body = document.getElementById("movieModalBody");
  modal.classList.add("open");
  modal.setAttribute("aria-hidden", "false");
  body.innerHTML = `<p style="padding:24px;text-align:center;color:var(--text-muted);">Loading movie details...</p>`;

  try {
    const { movie, similar } = await api(`/api/movies/${movieId}`);
    const isFav = state.userData.favourites.includes(movie.movie_id);
    const isWatch = state.userData.watchlist.includes(movie.movie_id);
    const userRating = state.userData.ratings[movie.movie_id] || 0;

    const genreBadges = movie.genre_list
      .map((g, i) => {
        const { fg, bg } = genreStyle(i);
        return `<span class="genre-pill" style="color:${fg};background:${bg};cursor:default;">${escapeHtml(g)}</span>`;
      })
      .join("");

    const starsHtml = [1, 2, 3, 4, 5]
      .map(
        (n) =>
          `<button class="star-btn ${n <= Math.round(userRating) ? "filled" : ""}" data-star="${n}" type="button" title="Rate ${n} stars">★</button>`
      )
      .join("");

    const keywordsList = (movie.keywords || "")
      .split(/\s+/)
      .map((k) => k.trim())
      .filter(Boolean)
      .slice(0, 8);
    const keywordsHtml = keywordsList.length
      ? `<div class="keyword-tags">${keywordsList
          .map((kw) => `<button class="keyword-tag" data-kw="${escapeHtml(kw)}" type="button">#${escapeHtml(kw)}</button>`)
          .join("")}</div>`
      : "";
    const trailerQuery = encodeURIComponent(`${movie.title} ${movie.release_year || ""} official trailer`);

    body.innerHTML = `
      <div class="movie-detail-layout">
        <img class="detail-poster" src="${escapeHtml(posterUrl(movie))}" alt="${escapeHtml(movie.title)}" />
        <div class="detail-info">
          <h2>${escapeHtml(movie.title)}</h2>
          <div class="detail-meta-row">
            <span><strong>${movie.release_year || "N/A"}</strong></span>
            <span>•</span>
            <span>${formatRuntime(movie.runtime)}</span>
            <span>•</span>
            <span>IMDb <strong>★ ${movie.imdb_rating !== null ? movie.imdb_rating.toFixed(1) : "N/A"}</strong></span>
          </div>
          <div class="genre-pills compact">${genreBadges}</div>
          <p class="detail-overview">${escapeHtml(movie.overview)}</p>
          ${keywordsHtml}

          <div>
            <div style="font-size:0.82rem;font-weight:700;color:var(--text-muted);margin-bottom:6px;">YOUR RATING</div>
            <div class="star-rating">
              ${starsHtml}
              <span style="font-size:0.85rem;font-weight:600;color:var(--text-secondary);margin-left:6px;">
                ${userRating ? `${userRating} / 5` : "Not rated"}
              </span>
              ${userRating ? `<button class="btn-clear-rating" id="clearRatingBtn" type="button">Clear</button>` : ""}
            </div>
          </div>

          <div class="detail-actions">
            <button class="btn ${isWatch ? "btn-primary" : "btn-soft"}" id="modalWatchBtn" type="button">
              ${isWatch ? "✓ In Watchlist" : "+ Add to Watchlist"}
            </button>
            <button class="btn ${isFav ? "btn-primary" : "btn-ghost"}" id="modalFavBtn" type="button">
              ${isFav ? "♥ Favourited" : "♡ Favourite"}
            </button>
            <a class="btn btn-ghost" href="https://www.youtube.com/results?search_query=${trailerQuery}" target="_blank" rel="noopener noreferrer">
              ▶ Watch Trailer ↗
            </a>
          </div>
        </div>
      </div>

      <div>
        <h3>Similar Movies (TF-IDF Content Match)</h3>
        <div class="similar-grid" id="modalSimilarGrid"></div>
      </div>
    `;

    body.querySelectorAll(".star-btn").forEach((btn) => {
      btn.addEventListener("click", () => rateMovie(movie.movie_id, Number(btn.dataset.star)));
    });

    const clearRatingBtn = document.getElementById("clearRatingBtn");
    if (clearRatingBtn) {
      clearRatingBtn.addEventListener("click", () => rateMovie(movie.movie_id, 0));
    }

    body.querySelectorAll(".keyword-tag").forEach((tag) => {
      tag.addEventListener("click", () => {
        closeMovieModal();
        document.getElementById("exploreQuery").value = tag.dataset.kw;
        switchView("explore");
      });
    });

    document.getElementById("modalWatchBtn").addEventListener("click", async () => {
      await toggleWatchlist(movie.movie_id);
      openMovieModal(movie.movie_id);
    });

    document.getElementById("modalFavBtn").addEventListener("click", async () => {
      await toggleFavourite(movie.movie_id);
      openMovieModal(movie.movie_id);
    });

    const simGrid = document.getElementById("modalSimilarGrid");
    similar.forEach((s) => simGrid.appendChild(createMovieCard(s)));
  } catch (err) {
    body.innerHTML = `<p class="form-error">${escapeHtml(err.message)}</p>`;
  }
}

function closeMovieModal() {
  const modal = document.getElementById("movieModal");
  modal.classList.remove("open");
  modal.setAttribute("aria-hidden", "true");
}

// ---------------------------------------------------------------------------
// Refresh & Init
// ---------------------------------------------------------------------------
const CINEMA_FRAME_COUNT = 91;
const cinemaEngine = {
  initialized: false,
  frames: new Array(CINEMA_FRAME_COUNT),
  currentFrame: 0,
  autoPlay: true,
  lastTick: 0,
  dragging: false,
  dragStartX: 0,
  dragStartFrame: 0,
};

function frameUrl(index) {
  const num = String(index + 1).padStart(3, "0");
  return `/assets/frames/ezgif-frame-${num}.jpg`;
}

function drawCinemaFrame(idx) {
  const canvas = document.getElementById("landingCanvas");
  if (!canvas) return;
  const clamped = Math.max(0, Math.min(CINEMA_FRAME_COUNT - 1, Math.round(idx)));
  cinemaEngine.currentFrame = clamped;

  const img = cinemaEngine.frames[clamped];
  if (img && img.complete && img.naturalWidth > 0) {
    if (canvas.width !== img.naturalWidth || canvas.height !== img.naturalHeight) {
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
    }
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  }

  const scrubber = document.getElementById("cinemaScrubber");
  const counter = document.getElementById("cinemaFrameCounter");
  if (scrubber) scrubber.value = String(clamped);
  if (counter) counter.textContent = `${String(clamped + 1).padStart(2, "0")} / ${CINEMA_FRAME_COUNT}`;

  const slideIdx = clamped < 31 ? 0 : clamped < 62 ? 1 : 2;
  document.querySelectorAll(".cinema-slide").forEach((el) => {
    el.classList.toggle("active", Number(el.dataset.slide) === slideIdx);
  });
}

function renderLandingView() {
  if (cinemaEngine.initialized) return;
  const canvas = document.getElementById("landingCanvas");
  if (!canvas) return;
  cinemaEngine.initialized = true;

  for (let i = 0; i < CINEMA_FRAME_COUNT; i++) {
    const img = new Image();
    img.src = frameUrl(i);
    if (i === 0) {
      img.onload = () => drawCinemaFrame(0);
    }
    cinemaEngine.frames[i] = img;
  }

  const scrubber = document.getElementById("cinemaScrubber");
  const playBtn = document.getElementById("cinemaPlayBtn");
  const stage = document.getElementById("cinemaStickyStage");
  const track = document.getElementById("cinemaScrollTrack");

  if (scrubber) {
    scrubber.addEventListener("input", (e) => {
      cinemaEngine.autoPlay = false;
      if (playBtn) playBtn.textContent = "▶";
      drawCinemaFrame(Number(e.target.value));
    });
  }

  if (playBtn) {
    playBtn.addEventListener("click", () => {
      cinemaEngine.autoPlay = !cinemaEngine.autoPlay;
      playBtn.textContent = cinemaEngine.autoPlay ? "⏸" : "▶";
    });
  }

  if (stage) {
    stage.addEventListener("pointerdown", (e) => {
      if (e.target.closest("button, input, a")) return;
      cinemaEngine.dragging = true;
      cinemaEngine.dragStartX = e.clientX;
      cinemaEngine.dragStartFrame = cinemaEngine.currentFrame;
      cinemaEngine.autoPlay = false;
      if (playBtn) playBtn.textContent = "▶";
    });

    window.addEventListener("pointermove", (e) => {
      if (cinemaEngine.dragging) {
        const dx = e.clientX - cinemaEngine.dragStartX;
        const deltaFrames = Math.round(dx / 8);
        drawCinemaFrame(cinemaEngine.dragStartFrame + deltaFrames);
      }
      if (state.currentView === "landing") {
        const rect = stage.getBoundingClientRect();
        const nx = (e.clientX - rect.left) / (rect.width || 1) - 0.5;
        const ny = (e.clientY - rect.top) / (rect.height || 1) - 0.5;
        canvas.style.transform = `scale(1.04) translate(${(-nx * 14).toFixed(1)}px, ${(-ny * 10).toFixed(1)}px)`;
      }
    });

    window.addEventListener("pointerup", () => {
      cinemaEngine.dragging = false;
    });
  }

  window.addEventListener("scroll", () => {
    if (state.currentView !== "landing" || !track) return;
    const rect = track.getBoundingClientRect();
    const scrollable = Math.max(1, track.offsetHeight - window.innerHeight * 0.7);
    const scrolled = Math.min(scrollable, Math.max(0, -rect.top));
    if (scrolled > 8) {
      cinemaEngine.autoPlay = false;
      if (playBtn) playBtn.textContent = "▶";
      const targetFrame = Math.round((scrolled / scrollable) * (CINEMA_FRAME_COUNT - 1));
      drawCinemaFrame(targetFrame);
    }
  });

  function animateLoop(ts) {
    if (state.currentView === "landing" && cinemaEngine.autoPlay && ts - cinemaEngine.lastTick > 48) {
      cinemaEngine.lastTick = ts;
      drawCinemaFrame((cinemaEngine.currentFrame + 1) % CINEMA_FRAME_COUNT);
    }
    requestAnimationFrame(animateLoop);
  }
  requestAnimationFrame(animateLoop);
}

function refreshAllUI() {
  renderNavAuth();
  renderLandingView();
  renderHomeView();
  if (state.currentView === "explore") runExplore();
  if (state.currentView === "recommendations") renderRecommendationsView();
  if (state.currentView === "watchlist") renderLibraryView();
  if (state.currentView === "profile") renderProfileView();
}

function populateRegisterGenres() {
  const el = document.getElementById("regGenrePills");
  el.innerHTML = "";
  state.genres.forEach((g, idx) => {
    const { fg, bg } = genreStyle(idx);
    const btn = document.createElement("button");
    btn.className = "genre-pill";
    btn.type = "button";
    btn.textContent = g;
    btn.style.color = fg;
    btn.style.background = bg;
    btn.addEventListener("click", () => {
      if (state.regSelectedGenres.has(g)) state.regSelectedGenres.delete(g);
      else state.regSelectedGenres.add(g);
      btn.classList.toggle("selected");
    });
    el.appendChild(btn);
  });
}

async function init() {
  try {
    const data = await api("/api/bootstrap");
    state.user = data.user;
    state.movies = data.movies;
    state.moviesById = new Map(data.movies.map((m) => [m.movie_id, m]));
    state.genres = data.genres;
    state.years = data.years;
    state.userData = data.userData;
    state.dashboard = data.dashboard;

    populateExploreFilters();
    populateRegisterGenres();
    refreshAllUI();
  } catch (err) {
    showToast("Failed to load CineMatch data: " + err.message, "error");
  }
}

// Event Listeners
document.getElementById("brandBtn").addEventListener("click", () => switchView("landing"));

function enterPortalOrLogin() {
  if (state.user) {
    switchView("home");
  } else {
    switchView("login");
  }
}

["landingTopLoginBtn", "landingStartBtn", "landingStartBtn2", "landingStartBtn3", "landingBottomLoginBtn"].forEach((id) => {
  const el = document.getElementById(id);
  if (el) el.addEventListener("click", enterPortalOrLogin);
});

const landingBrandBtn = document.getElementById("landingBrandBtn");
if (landingBrandBtn) landingBrandBtn.addEventListener("click", () => switchView("landing"));

const backToShowcaseBtn = document.getElementById("backToShowcaseBtn");
if (backToShowcaseBtn) backToShowcaseBtn.addEventListener("click", () => switchView("landing"));

const splitGuestBtn = document.getElementById("splitGuestBtn");
if (splitGuestBtn) splitGuestBtn.addEventListener("click", () => switchView("home"));

document.querySelectorAll(".split-role-tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    const mode = tab.dataset.splitTab;
    document.querySelectorAll(".split-role-tab").forEach((t) => t.classList.toggle("active", t === tab));
    document.getElementById("splitLoginForm").style.display = mode === "login" ? "flex" : "none";
    document.getElementById("splitRegisterForm").style.display = mode === "register" ? "flex" : "none";
  });
});

const splitDemoBtn = document.getElementById("splitDemoBtn");
if (splitDemoBtn) {
  splitDemoBtn.addEventListener("click", async () => {
    try {
      await handleLogin("demo", "demo1234");
      switchView("home");
    } catch (err) {
      document.getElementById("splitLoginError").textContent = err.message;
    }
  });
}

const splitLoginForm = document.getElementById("splitLoginForm");
if (splitLoginForm) {
  splitLoginForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    document.getElementById("splitLoginError").textContent = "";
    try {
      await handleLogin(
        document.getElementById("splitLoginId").value,
        document.getElementById("splitLoginPass").value
      );
      switchView("home");
    } catch (err) {
      document.getElementById("splitLoginError").textContent = err.message;
    }
  });
}

const splitRegisterForm = document.getElementById("splitRegisterForm");
if (splitRegisterForm) {
  splitRegisterForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    document.getElementById("splitRegisterError").textContent = "";
    try {
      const data = await api("/api/auth/register", {
        method: "POST",
        body: JSON.stringify({
          username: document.getElementById("splitRegUser").value,
          email: document.getElementById("splitRegEmail").value,
          password: document.getElementById("splitRegPass").value,
          preferred_genres: [],
        }),
      });
      state.user = data.user;
      state.userData = data.userData;
      state.dashboard.recommended = data.recommended;
      refreshAllUI();
      showToast(data.message, "success");
      switchView("home");
    } catch (err) {
      document.getElementById("splitRegisterError").textContent = err.message;
    }
  });
}

document.querySelectorAll(".nav-link").forEach((btn) => {
  btn.addEventListener("click", () => switchView(btn.dataset.view));
});

document.querySelectorAll("[data-jump]").forEach((btn) => {
  btn.addEventListener("click", () => switchView(btn.dataset.jump));
});

const globalSearchInput = document.getElementById("globalSearch");
const searchDropdown = document.getElementById("searchDropdown");

function renderSearchDropdown(query) {
  const q = query.trim().toLowerCase();
  if (!q) {
    searchDropdown.hidden = true;
    searchDropdown.innerHTML = "";
    return;
  }
  const matches = state.movies
    .filter(
      (m) =>
        m.title.toLowerCase().includes(q) ||
        m.genres.toLowerCase().includes(q) ||
        (m.keywords || "").toLowerCase().includes(q)
    )
    .slice(0, 6);

  searchDropdown.hidden = false;
  if (!matches.length) {
    searchDropdown.innerHTML = `<div class="search-empty">No movies matching "${escapeHtml(query)}"</div>`;
    return;
  }

  searchDropdown.innerHTML = matches
    .map(
      (m) => `
      <button class="search-item" data-mid="${m.movie_id}" type="button">
        <img src="${escapeHtml(posterUrl(m))}" alt="${escapeHtml(m.title)}" />
        <div class="search-item-info">
          <div class="search-item-title">${escapeHtml(m.title)}</div>
          <div class="search-item-meta">${m.release_year || ""} • ${escapeHtml(m.genres.replace(/\|/g, ", "))} • ★ ${m.imdb_rating !== null ? m.imdb_rating.toFixed(1) : "N/A"}</div>
        </div>
      </button>`
    )
    .join("");

  searchDropdown.querySelectorAll(".search-item").forEach((item) => {
    item.addEventListener("click", () => {
      searchDropdown.hidden = true;
      openMovieModal(Number(item.dataset.mid));
    });
  });
}

globalSearchInput.addEventListener("input", (e) => renderSearchDropdown(e.target.value));
globalSearchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    searchDropdown.hidden = true;
    document.getElementById("exploreQuery").value = e.target.value;
    switchView("explore");
  }
});
document.addEventListener("click", (e) => {
  if (!e.target.closest(".nav-search")) {
    searchDropdown.hidden = true;
  }
});

// Keyboard Shortcuts (/ for search, Escape to close modals)
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    closeMovieModal();
    closeAuthModal();
    searchDropdown.hidden = true;
  } else if (e.key === "/" && !["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName)) {
    e.preventDefault();
    globalSearchInput.focus();
  }
});

// Carousel Navigation Buttons
document.querySelectorAll(".carousel-wrap").forEach((wrap) => {
  const row = wrap.querySelector(".movie-row");
  const prev = wrap.querySelector(".carousel-btn.prev");
  const next = wrap.querySelector(".carousel-btn.next");
  if (prev && row) {
    prev.addEventListener("click", () => row.scrollBy({ left: -520, behavior: "smooth" }));
  }
  if (next && row) {
    next.addEventListener("click", () => row.scrollBy({ left: 520, behavior: "smooth" }));
  }
});

// Surprise Me
async function openSurpriseMovie() {
  try {
    const data = await api("/api/surprise");
    if (data.movie) {
      showToast(`🎲 Surprise pick: ${data.movie.title}!`, "info");
      openMovieModal(data.movie.movie_id);
    }
  } catch (err) {
    showToast(err.message, "error");
  }
}

document.getElementById("seeIndianBtn").addEventListener("click", () => {
  document.getElementById("exploreQuery").value = "indian";
  switchView("explore");
});

document.getElementById("footerSurpriseBtn").addEventListener("click", openSurpriseMovie);

// Export Library CSV
document.getElementById("exportLibraryBtn").addEventListener("click", () => {
  if (!state.user) {
    openAuthModal("login");
    return showToast("Sign in to export your library.", "info");
  }
  const rows = [["Title", "Year", "Genres", "IMDb", "In_Watchlist", "In_Favourites", "Your_Rating"]];
  const ids = new Set([
    ...state.userData.watchlist,
    ...state.userData.favourites,
    ...Object.keys(state.userData.ratings).map(Number),
  ]);
  if (!ids.size) {
    return showToast("Your library is empty.", "info");
  }
  ids.forEach((id) => {
    const m = state.moviesById.get(id);
    if (!m) return;
    rows.push([
      `"${m.title.replace(/"/g, '""')}"`,
      m.release_year || "",
      `"${m.genres}"`,
      m.imdb_rating ?? "",
      state.userData.watchlist.includes(id) ? "Yes" : "No",
      state.userData.favourites.includes(id) ? "Yes" : "No",
      state.userData.ratings[id] || "",
    ]);
  });
  const blob = new Blob([rows.map((r) => r.join(",")).join("\n")], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `cinematch_${state.user.username}_library.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast("Library exported as CSV!", "success");
});

// Back to Top
const backToTopBtn = document.getElementById("backToTopBtn");
window.addEventListener("scroll", () => {
  backToTopBtn.classList.toggle("visible", window.scrollY > 360);
});
backToTopBtn.addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));

// Explore filters
["exploreQuery", "exploreGenre", "exploreYear", "exploreSort"].forEach((id) => {
  const el = document.getElementById(id);
  el.addEventListener(id === "exploreQuery" ? "input" : "change", runExplore);
});

document.getElementById("exploreResetBtn").addEventListener("click", () => {
  document.getElementById("exploreQuery").value = "";
  document.getElementById("exploreGenre").value = "All";
  document.getElementById("exploreYear").value = "All";
  document.getElementById("exploreSort").value = "Popularity";
  runExplore();
});

// Recommendations picker
document.getElementById("minRatingRange").addEventListener("input", (e) => {
  document.getElementById("minRatingLabel").textContent = parseFloat(e.target.value).toFixed(1);
});
document.getElementById("runGenrePickerBtn").addEventListener("click", runGenrePicker);
document.getElementById("clearGenrePickerBtn").addEventListener("click", () => {
  state.pickerSelectedGenres.clear();
  document.querySelectorAll("#pickerGenres .genre-pill").forEach((p) => p.classList.remove("selected"));
  document.getElementById("genrePickerResultsBlock").style.display = "none";
});

// Library tabs
document.querySelectorAll("#libraryTabs .sub-tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    state.libraryTab = tab.dataset.tab;
    document.querySelectorAll("#libraryTabs .sub-tab").forEach((t) => t.classList.remove("active"));
    tab.classList.add("active");
    renderLibraryView();
  });
});

// Modals
document.getElementById("closeMovieModal").addEventListener("click", closeMovieModal);
document.getElementById("movieModal").addEventListener("click", (e) => {
  if (e.target.id === "movieModal") closeMovieModal();
});

document.getElementById("closeAuthModal").addEventListener("click", closeAuthModal);
document.getElementById("authModal").addEventListener("click", (e) => {
  if (e.target.id === "authModal") closeAuthModal();
});

document.querySelectorAll(".auth-tab").forEach((tab) => {
  tab.addEventListener("click", () => switchAuthTab(tab.dataset.authTab));
});

document.getElementById("fillDemoBtn").addEventListener("click", async () => {
  try {
    await handleLogin("demo", "demo1234");
  } catch (err) {
    document.getElementById("loginError").textContent = err.message;
  }
});

document.getElementById("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  document.getElementById("loginError").textContent = "";
  const identifier = document.getElementById("loginIdentifier").value;
  const password = document.getElementById("loginPassword").value;
  try {
    await handleLogin(identifier, password);
  } catch (err) {
    document.getElementById("loginError").textContent = err.message;
  }
});

document.getElementById("registerForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  document.getElementById("registerError").textContent = "";
  const username = document.getElementById("regUsername").value;
  const email = document.getElementById("regEmail").value;
  const password = document.getElementById("regPassword").value;
  try {
    const data = await api("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        username,
        email,
        password,
        preferred_genres: Array.from(state.regSelectedGenres),
      }),
    });
    state.user = data.user;
    state.userData = data.userData;
    state.dashboard.recommended = data.recommended;
    closeAuthModal();
    refreshAllUI();
    showToast(data.message, "success");
  } catch (err) {
    document.getElementById("registerError").textContent = err.message;
  }
});

const closeMoodBtn = document.getElementById("closeMoodBtn");
if (closeMoodBtn) {
  closeMoodBtn.addEventListener("click", () => {
    document.getElementById("moodResultsWrap").hidden = true;
    document.querySelectorAll(".mood-card").forEach((c) => c.classList.remove("active"));
  });
}

const dnaWeightInput = document.getElementById("dnaWeight");
if (dnaWeightInput) {
  dnaWeightInput.addEventListener("input", (e) => {
    const a = Number(e.target.value);
    document.getElementById("dnaBalanceLabel").textContent = `${a}% / ${100 - a}%`;
  });
}

const runDnaBlendBtn = document.getElementById("runDnaBlendBtn");
if (runDnaBlendBtn) {
  runDnaBlendBtn.addEventListener("click", runDnaBlend);
}

init();
