/**
 * server.js - CineMatch Web Server & TF-IDF Recommendation Engine
 * Zero-dependency Node.js server backed by the existing data/*.csv and assets/ directories.
 */

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { URL } = require("url");

const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const BASE_DIR = __dirname;
const DATA_DIR = path.join(BASE_DIR, "data");
const ASSETS_DIR = path.join(BASE_DIR, "assets");
const WEB_DIR = path.join(BASE_DIR, "web");

// ---------------------------------------------------------------------------
// CSV Utilities (RFC-4180 compliant)
// ---------------------------------------------------------------------------
function parseCSV(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  const clean = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field);
        field = "";
      } else if (ch === "\n") {
        row.push(field);
        if (row.length > 1 || row[0] !== "") {
          rows.push(row);
        }
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== "") {
      rows.push(row);
    }
  }
  if (rows.length === 0) return [];
  const headers = rows[0].map((h) => h.trim());
  return rows.slice(1).map((r) => {
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = r[idx] !== undefined ? r[idx] : "";
    });
    return obj;
  });
}

function escapeCSVField(val) {
  const str = val === null || val === undefined ? "" : String(val);
  if (str.includes(",") || str.includes('"') || str.includes("\n")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function serializeCSV(headers, records) {
  const lines = [headers.join(",")];
  for (const rec of records) {
    lines.push(headers.map((h) => escapeCSVField(rec[h])).join(","));
  }
  return lines.join("\n") + "\n";
}

function readCSVFile(filePath, defaultHeaders) {
  if (!fs.existsSync(filePath)) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, defaultHeaders.join(",") + "\n", "utf8");
    return [];
  }
  const content = fs.readFileSync(filePath, "utf8");
  return parseCSV(content);
}

function writeCSVFile(filePath, headers, records) {
  fs.writeFileSync(filePath, serializeCSV(headers, records), "utf8");
}

// ---------------------------------------------------------------------------
// Data Storage Layer
// ---------------------------------------------------------------------------
const FILES = {
  movies: path.join(DATA_DIR, "movies.csv"),
  users: path.join(DATA_DIR, "users.csv"),
  ratings: path.join(DATA_DIR, "ratings.csv"),
  watchlist: path.join(DATA_DIR, "watchlist.csv"),
  favourites: path.join(DATA_DIR, "favourites.csv"),
};

const SCHEMAS = {
  movies: [
    "movie_id", "title", "release_year", "genres", "imdb_rating",
    "popularity", "runtime", "overview", "keywords", "poster_path", "added_date",
  ],
  users: ["user_id", "username", "email", "password_hash", "preferred_genres", "created_at"],
  ratings: ["user_id", "movie_id", "rating", "timestamp"],
  watchlist: ["user_id", "movie_id", "added_at"],
  favourites: ["user_id", "movie_id", "added_at"],
};

function nowTimestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function todayDate() {
  return nowTimestamp().slice(0, 10);
}

function loadMovies() {
  const rows = readCSVFile(FILES.movies, SCHEMAS.movies);
  return rows
    .map((r) => {
      const movieId = parseInt(r.movie_id, 10);
      if (Number.isNaN(movieId)) return null;
      const ratingNum = parseFloat(r.imdb_rating);
      const imdbRating = !Number.isNaN(ratingNum) && ratingNum >= 0 && ratingNum <= 10 ? Math.round(ratingNum * 10) / 10 : null;
      const runtimeNum = parseInt(r.runtime, 10);
      const runtime = !Number.isNaN(runtimeNum) && runtimeNum > 0 ? runtimeNum : null;
      const genresStr = (r.genres || "General").trim();
      return {
        movie_id: movieId,
        title: (r.title || "Untitled").trim(),
        release_year: parseInt(r.release_year, 10) || 0,
        genres: genresStr,
        genre_list: genresStr.split("|").map((g) => g.trim()).filter(Boolean),
        imdb_rating: imdbRating,
        popularity: parseFloat(r.popularity) || 0.0,
        runtime,
        overview: (r.overview || "No description available.").trim(),
        keywords: (r.keywords || "").trim(),
        poster_path: (r.poster_path || "").trim(),
        added_date: (r.added_date || "").trim(),
      };
    })
    .filter(Boolean);
}

function loadUsers() {
  return readCSVFile(FILES.users, SCHEMAS.users).map((u) => ({
    user_id: parseInt(u.user_id, 10),
    username: (u.username || "").trim(),
    email: (u.email || "").trim().toLowerCase(),
    password_hash: (u.password_hash || "").trim(),
    preferred_genres: (u.preferred_genres || "").trim(),
    created_at: (u.created_at || "").trim(),
  }));
}

function hashPassword(password) {
  return crypto.createHash("sha256").update(password, "utf8").digest("hex");
}

function getUserRatings(userId) {
  const rows = readCSVFile(FILES.ratings, SCHEMAS.ratings);
  const map = {};
  for (const r of rows) {
    if (parseInt(r.user_id, 10) === userId) {
      map[parseInt(r.movie_id, 10)] = parseFloat(r.rating) || 0;
    }
  }
  return map;
}

function saveUserRating(userId, movieId, rating) {
  const rows = readCSVFile(FILES.ratings, SCHEMAS.ratings);
  const ts = nowTimestamp();
  const idx = rows.findIndex(
    (r) => parseInt(r.user_id, 10) === userId && parseInt(r.movie_id, 10) === movieId
  );
  if (rating === 0) {
    if (idx >= 0) {
      rows.splice(idx, 1);
      writeCSVFile(FILES.ratings, SCHEMAS.ratings, rows);
    }
    return;
  }
  if (idx >= 0) {
    rows[idx].rating = String(rating);
    rows[idx].timestamp = ts;
  } else {
    rows.push({
      user_id: String(userId),
      movie_id: String(movieId),
      rating: String(rating),
      timestamp: ts,
    });
  }
  writeCSVFile(FILES.ratings, SCHEMAS.ratings, rows);
}

function getUserMovieSet(filePath, schema, userId) {
  const rows = readCSVFile(filePath, schema);
  const set = new Set();
  for (const r of rows) {
    if (parseInt(r.user_id, 10) === userId) {
      set.add(parseInt(r.movie_id, 10));
    }
  }
  return set;
}

function toggleUserMovie(filePath, schema, userId, movieId) {
  const rows = readCSVFile(filePath, schema);
  const idx = rows.findIndex(
    (r) => parseInt(r.user_id, 10) === userId && parseInt(r.movie_id, 10) === movieId
  );
  let active = false;
  if (idx >= 0) {
    rows.splice(idx, 1);
    active = false;
  } else {
    rows.push({
      user_id: String(userId),
      movie_id: String(movieId),
      added_at: nowTimestamp(),
    });
    active = true;
  }
  writeCSVFile(filePath, schema, rows);
  return active;
}

// ---------------------------------------------------------------------------
// TF-IDF + Cosine Similarity Recommendation Engine
// ---------------------------------------------------------------------------
const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has", "he",
  "in", "is", "it", "its", "of", "on", "that", "the", "to", "was", "were",
  "will", "with", "into", "their", "they", "this", "who", "when", "where",
  "which", "while", "his", "her", "she", "him", "them", "or", "but", "not",
  "about", "after", "before", "over", "under", "between", "through", "up",
  "out", "off", "all", "can", "had", "have", "been", "being", "more", "most",
  "other", "some", "such", "no", "nor", "only", "own", "same", "so", "than",
  "too", "very", "just", "one", "two", "new", "must", "life", "world",
]);

class MovieRecommender {
  constructor(movies) {
    this.movies = movies;
    this.idToIndex = new Map();
    this.idToMovie = new Map();
    movies.forEach((m, idx) => {
      this.idToIndex.set(m.movie_id, idx);
      this.idToMovie.set(m.movie_id, m);
    });
    this.vocab = new Map();
    this.tfidfVectors = []; // Array of sparse Maps (termIndex -> L2-normalized tfidf)
    this._buildModel();
  }

  _tokenize(text) {
    const words = (text.toLowerCase().match(/[a-z0-9]+/g) || []).filter(
      (w) => w.length > 1 && !STOP_WORDS.has(w)
    );
    const tokens = [...words];
    for (let i = 0; i < words.length - 1; i++) {
      tokens.push(`${words[i]} ${words[i + 1]}`);
    }
    return tokens;
  }

  _buildModel() {
    const N = this.movies.length;
    if (N === 0) return;

    const docTokens = this.movies.map((m) => {
      const genresSpaced = m.genre_list.join(" ");
      const text = `${genresSpaced} ${genresSpaced} ${m.keywords} ${m.overview}`;
      return this._tokenize(text);
    });

    const df = new Map();
    for (const tokens of docTokens) {
      const unique = new Set(tokens);
      for (const t of unique) {
        df.set(t, (df.get(t) || 0) + 1);
      }
    }

    let termIdx = 0;
    for (const term of df.keys()) {
      this.vocab.set(term, termIdx++);
    }

    this.tfidfVectors = docTokens.map((tokens) => {
      const tf = new Map();
      for (const t of tokens) {
        tf.set(t, (tf.get(t) || 0) + 1);
      }
      const vec = new Map();
      let normSq = 0;
      for (const [term, count] of tf.entries()) {
        const idx = this.vocab.get(term);
        const idf = Math.log((1 + N) / (1 + df.get(term))) + 1;
        const val = count * idf;
        vec.set(idx, val);
        normSq += val * val;
      }
      const norm = Math.sqrt(normSq) || 1;
      for (const [idx, val] of vec.entries()) {
        vec.set(idx, val / norm);
      }
      return vec;
    });
  }

  _dot(vecA, vecB) {
    let sum = 0;
    const [smaller, larger] = vecA.size <= vecB.size ? [vecA, vecB] : [vecB, vecA];
    for (const [idx, val] of smaller.entries()) {
      const bVal = larger.get(idx);
      if (bVal !== undefined) sum += val * bVal;
    }
    return sum;
  }

  getAllGenres() {
    const set = new Set();
    for (const m of this.movies) {
      for (const g of m.genre_list) set.add(g);
    }
    return Array.from(set).sort();
  }

  getAllYears() {
    const set = new Set();
    for (const m of this.movies) {
      if (m.release_year > 0) set.add(m.release_year);
    }
    return Array.from(set).sort((a, b) => b - a);
  }

  getPopularMovies(topN = 12) {
    return [...this.movies]
      .sort((a, b) => b.popularity - a.popularity || (b.imdb_rating || 0) - (a.imdb_rating || 0))
      .slice(0, topN);
  }

  getTopRatedMovies(topN = 12) {
    return this.movies
      .filter((m) => m.imdb_rating !== null)
      .sort((a, b) => (b.imdb_rating || 0) - (a.imdb_rating || 0) || b.popularity - a.popularity)
      .slice(0, topN);
  }

  getRecentlyAddedMovies(topN = 12) {
    return [...this.movies]
      .sort(
        (a, b) =>
          b.added_date.localeCompare(a.added_date) ||
          b.release_year - a.release_year ||
          b.movie_id - a.movie_id
      )
      .slice(0, topN);
  }

  getSimilarMovies(movieId, topN = 6) {
    const idx = this.idToIndex.get(movieId);
    if (idx === undefined) return [];
    const targetVec = this.tfidfVectors[idx];
    const scored = [];
    for (let i = 0; i < this.movies.length; i++) {
      if (i === idx) continue;
      scored.push({ movie: this.movies[i], sim: this._dot(targetVec, this.tfidfVectors[i]) });
    }
    scored.sort((a, b) => b.sim - a.sim);
    return scored.slice(0, topN).map((s) => s.movie);
  }

  blendMovies(movieIdA, movieIdB, weightA = 0.5, topN = 8) {
    const idxA = this.idToIndex.get(movieIdA);
    const idxB = this.idToIndex.get(movieIdB);
    if (idxA === undefined || idxB === undefined) return [];
    const vecA = this.tfidfVectors[idxA];
    const vecB = this.tfidfVectors[idxB];
    const movieA = this.movies[idxA];
    const movieB = this.movies[idxB];
    const wA = Math.min(0.9, Math.max(0.1, Number(weightA) || 0.5));
    const wB = 1 - wA;

    const scored = [];
    for (let i = 0; i < this.movies.length; i++) {
      if (i === idxA || i === idxB) continue;
      const simA = this._dot(vecA, this.tfidfVectors[i]);
      const simB = this._dot(vecB, this.tfidfVectors[i]);
      const blended = wA * simA + wB * simB;
      const m = this.movies[i];
      const totalScore = blended + 0.06 * ((m.imdb_rating || 0) / 10);
      const sumSim = simA + simB;
      const pctA = sumSim > 0.001 ? Math.round((simA / sumSim) * 100) : Math.round(wA * 100);
      const pctB = 100 - pctA;
      const matchPct = Math.min(99, Math.max(58, Math.round(58 + blended * 150)));
      scored.push({
        totalScore,
        movie: m,
        matchPct,
        reason: `${pctA}% ${movieA.title} • ${pctB}% ${movieB.title}`,
      });
    }
    scored.sort((a, b) => b.totalScore - a.totalScore);
    return scored.slice(0, topN).map(({ movie, matchPct, reason }) => ({ movie, matchPct, reason }));
  }

  recommendByGenres(selectedGenres, minRating = 0.0, topN = 12, excludeIds = new Set()) {
    if (!selectedGenres || selectedGenres.length === 0) {
      return this.getTopRatedMovies(topN);
    }
    const target = new Set(selectedGenres.map((g) => g.trim().toLowerCase()).filter(Boolean));
    const scored = [];
    for (const m of this.movies) {
      if (excludeIds.has(m.movie_id)) continue;
      const rating = m.imdb_rating || 0;
      if (rating < minRating) continue;
      const movieGenres = new Set(m.genre_list.map((g) => g.toLowerCase()));
      let overlap = 0;
      for (const g of target) {
        if (movieGenres.has(g)) overlap++;
      }
      if (overlap === 0) continue;
      const genreScore = overlap / target.size;
      const ratingScore = rating / 10.0;
      const popScore = Math.min(m.popularity / 100.0, 1.0);
      const total = 0.55 * genreScore + 0.3 * ratingScore + 0.15 * popScore;
      scored.push({ total, movie: m });
    }
    scored.sort((a, b) => b.total - a.total);
    return scored.slice(0, topN).map((s) => s.movie);
  }

  recommendWithReasons({
    userRatings = {},
    favouriteIds = new Set(),
    watchlistIds = new Set(),
    preferredGenres = [],
    topN = 12,
  }) {
    const seedWeights = new Map();
    for (const [midStr, score] of Object.entries(userRatings)) {
      const mid = parseInt(midStr, 10);
      if (score >= 3.5 && this.idToIndex.has(mid)) {
        seedWeights.set(mid, (seedWeights.get(mid) || 0) + (score - 2.5));
      }
    }
    for (const mid of favouriteIds) {
      if (this.idToIndex.has(mid)) {
        seedWeights.set(mid, (seedWeights.get(mid) || 0) + 2.0);
      }
    }
    for (const mid of watchlistIds) {
      if (this.idToIndex.has(mid)) {
        seedWeights.set(mid, (seedWeights.get(mid) || 0) + 0.8);
      }
    }

    const seenOrRated = new Set([
      ...Object.keys(userRatings).map((k) => parseInt(k, 10)),
      ...favouriteIds,
    ]);
    const cleanPrefs = preferredGenres.map((g) => g.trim()).filter(Boolean);

    if (seedWeights.size === 0) {
      if (cleanPrefs.length > 0) {
        const picks = this.recommendByGenres(cleanPrefs, 0, topN, seenOrRated);
        return picks.map((m) => ({
          movie: m,
          reason: `Matches your interest in ${cleanPrefs.slice(0, 2).join(", ")}`,
        }));
      }
      const picks = this.getTopRatedMovies(topN + 5)
        .filter((m) => !seenOrRated.has(m.movie_id))
        .slice(0, topN);
      return picks.map((m) => ({ movie: m, reason: "Highly rated by viewers" }));
    }

    // Weighted TF-IDF user profile vector
    const profileVec = new Map();
    let totalWeight = 0;
    for (const [mid, weight] of seedWeights.entries()) {
      const vec = this.tfidfVectors[this.idToIndex.get(mid)];
      for (const [termIdx, val] of vec.entries()) {
        profileVec.set(termIdx, (profileVec.get(termIdx) || 0) + weight * val);
      }
      totalWeight += weight;
    }
    if (totalWeight > 0) {
      let normSq = 0;
      for (const [termIdx, val] of profileVec.entries()) {
        const scaled = val / totalWeight;
        profileVec.set(termIdx, scaled);
        normSq += scaled * scaled;
      }
      const norm = Math.sqrt(normSq) || 1;
      for (const [termIdx, val] of profileVec.entries()) {
        profileVec.set(termIdx, val / norm);
      }
    }

    const prefSet = new Set(cleanPrefs.map((g) => g.toLowerCase()));
    const topSeeds = [...seedWeights.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([mid]) => ({ movie: this.idToMovie.get(mid), idx: this.idToIndex.get(mid) }));

    const candidates = [];
    for (let idx = 0; idx < this.movies.length; idx++) {
      const movie = this.movies[idx];
      if (seenOrRated.has(movie.movie_id)) continue;

      const simScore = this._dot(profileVec, this.tfidfVectors[idx]);
      const ratingScore = (movie.imdb_rating || 6.5) / 10.0;
      const movieGenres = new Set(movie.genre_list.map((g) => g.toLowerCase()));
      let prefMatches = 0;
      for (const g of movieGenres) {
        if (prefSet.has(g)) prefMatches++;
      }
      const genreBonus = prefSet.size > 0 ? prefMatches / prefSet.size : 0;
      const finalScore = 0.65 * simScore + 0.2 * genreBonus + 0.15 * ratingScore;

      let bestSeedMovie = null;
      let bestSeedSim = -1;
      for (const seed of topSeeds) {
        const s = this._dot(this.tfidfVectors[idx], this.tfidfVectors[seed.idx]);
        if (s > bestSeedSim) {
          bestSeedSim = s;
          bestSeedMovie = seed.movie;
        }
      }

      let reason;
      if (bestSeedMovie && bestSeedSim > 0.05) {
        reason = `Because you liked ${bestSeedMovie.title}`;
      } else if (prefMatches > 0) {
        const matched = movie.genre_list.filter((g) => prefSet.has(g.toLowerCase()));
        reason = `Matches your ${matched.slice(0, 2).join(", ")} taste`;
      } else {
        const rStr = movie.imdb_rating !== null ? movie.imdb_rating.toFixed(1) : "N/A";
        reason = `Top pick • ★ ${rStr}`;
      }
      candidates.push({ finalScore, movie, reason });
    }

    candidates.sort((a, b) => b.finalScore - a.finalScore);
    return candidates.slice(0, topN).map(({ movie, reason }) => ({ movie, reason }));
  }

  searchAndFilter({ query = "", genre = "All", year = "All", sortBy = "Popularity" }) {
    const q = query.trim().toLowerCase();
    let results = this.movies.filter((m) => {
      if (!q) return true;
      return (
        m.title.toLowerCase().includes(q) ||
        m.genres.toLowerCase().includes(q) ||
        m.keywords.toLowerCase().includes(q)
      );
    });

    if (genre && genre !== "All") {
      const gLower = genre.trim().toLowerCase();
      results = results.filter((m) => m.genre_list.some((g) => g.toLowerCase() === gLower));
    }

    if (year && year !== "All") {
      const yInt = parseInt(year, 10);
      if (!Number.isNaN(yInt)) {
        results = results.filter((m) => m.release_year === yInt);
      }
    }

    if (sortBy === "Rating") {
      results.sort((a, b) => (b.imdb_rating || 0) - (a.imdb_rating || 0) || b.popularity - a.popularity);
    } else if (sortBy === "Popularity") {
      results.sort((a, b) => b.popularity - a.popularity || (b.imdb_rating || 0) - (a.imdb_rating || 0));
    } else if (sortBy === "Newest") {
      results.sort((a, b) => b.release_year - a.release_year || (b.imdb_rating || 0) - (a.imdb_rating || 0));
    } else if (sortBy === "Title (A-Z)") {
      results.sort((a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()));
    }

    return results;
  }
}

// ---------------------------------------------------------------------------
// App State & Sessions
// ---------------------------------------------------------------------------
const movies = loadMovies();
const recommender = new MovieRecommender(movies);
const sessions = new Map(); // token -> user_id

function parseCookies(req) {
  const header = req.headers.cookie || "";
  const out = {};
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      out[key] = decodeURIComponent(val);
    }
  }
  return out;
}

function getSessionUser(req) {
  const cookies = parseCookies(req);
  const token = cookies.cinematch_session || req.headers["x-session-token"];
  if (!token || !sessions.has(token)) return null;
  const userId = sessions.get(token);
  const users = loadUsers();
  return users.find((u) => u.user_id === userId) || null;
}

function sanitizeUser(u) {
  if (!u) return null;
  return {
    user_id: u.user_id,
    username: u.username,
    email: u.email,
    preferred_genres: u.preferred_genres
      ? u.preferred_genres.split("|").map((g) => g.trim()).filter(Boolean)
      : [],
    created_at: u.created_at,
  };
}

function getUserPayload(user) {
  if (!user) {
    return {
      ratings: {},
      watchlist: [],
      favourites: [],
      recommended: recommender.recommendWithReasons({ topN: 12 }),
    };
  }
  const ratings = getUserRatings(user.user_id);
  const watchlistSet = getUserMovieSet(FILES.watchlist, SCHEMAS.watchlist, user.user_id);
  const favSet = getUserMovieSet(FILES.favourites, SCHEMAS.favourites, user.user_id);
  const prefs = user.preferred_genres
    ? user.preferred_genres.split("|").map((g) => g.trim()).filter(Boolean)
    : [];
  const recommended = recommender.recommendWithReasons({
    userRatings: ratings,
    favouriteIds: favSet,
    watchlistIds: watchlistSet,
    preferredGenres: prefs,
    topN: 12,
  });
  return {
    ratings,
    watchlist: Array.from(watchlistSet),
    favourites: Array.from(favSet),
    recommended,
  };
}

// ---------------------------------------------------------------------------
// HTTP Helpers
// ---------------------------------------------------------------------------
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function sendJSON(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function readJSONBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 1e6) {
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function serveStatic(res, filePath) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_TYPES[ext] || "application/octet-stream";
  res.writeHead(200, { "Content-Type": mime });
  fs.createReadStream(filePath).pipe(res);
}

// ---------------------------------------------------------------------------
// Request Router
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = parsedUrl.pathname;

  try {
    // API Routes
    if (pathname === "/api/bootstrap" && req.method === "GET") {
      const user = getSessionUser(req);
      const userData = getUserPayload(user);
      return sendJSON(res, 200, {
        user: sanitizeUser(user),
        movies,
        genres: recommender.getAllGenres(),
        years: recommender.getAllYears(),
        userData: {
          ratings: userData.ratings,
          watchlist: userData.watchlist,
          favourites: userData.favourites,
        },
        dashboard: {
          popular: recommender.getPopularMovies(12),
          topRated: recommender.getTopRatedMovies(12),
          recentlyAdded: recommender.getRecentlyAddedMovies(12),
          indianCinema: movies
            .filter((m) => {
              const kw = (m.keywords || "").toLowerCase();
              return kw.includes("indian") || kw.includes("bollywood") || kw.includes("telugu") || kw.includes("kannada") || kw.includes("marathi");
            })
            .sort((a, b) => (b.imdb_rating || 0) - (a.imdb_rating || 0)),
          recommended: userData.recommended,
        },
      });
    }

    if (pathname === "/api/auth/login" && req.method === "POST") {
      const { identifier = "", password = "" } = await readJSONBody(req);
      const idClean = String(identifier).trim().toLowerCase();
      if (!idClean || !password) {
        return sendJSON(res, 400, { error: "Please enter both username/email and password." });
      }
      const users = loadUsers();
      const user = users.find((u) => u.username.toLowerCase() === idClean || u.email.toLowerCase() === idClean);
      if (!user) {
        return sendJSON(res, 401, { error: "No account found with that username or email." });
      }
      if (user.password_hash !== hashPassword(String(password))) {
        return sendJSON(res, 401, { error: "Incorrect password. Please try again." });
      }
      const token = crypto.randomBytes(24).toString("hex");
      sessions.set(token, user.user_id);
      const userData = getUserPayload(user);
      return sendJSON(
        res,
        200,
        {
          message: `Welcome back, ${user.username}!`,
          user: sanitizeUser(user),
          userData: {
            ratings: userData.ratings,
            watchlist: userData.watchlist,
            favourites: userData.favourites,
          },
          recommended: userData.recommended,
        },
        { "Set-Cookie": `cinematch_session=${token}; Path=/; HttpOnly; SameSite=Lax` }
      );
    }

    if (pathname === "/api/auth/register" && req.method === "POST") {
      const { username = "", email = "", password = "", preferred_genres = [] } = await readJSONBody(req);
      const uname = String(username).trim();
      const mail = String(email).trim().toLowerCase();
      const pwd = String(password);

      if (uname.length < 3) {
        return sendJSON(res, 400, { error: "Username must be at least 3 characters long." });
      }
      if (!/^[a-zA-Z0-9_]+$/.test(uname)) {
        return sendJSON(res, 400, { error: "Username can only contain letters, numbers, and underscores." });
      }
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mail)) {
        return sendJSON(res, 400, { error: "Please enter a valid email address." });
      }
      if (pwd.length < 4) {
        return sendJSON(res, 400, { error: "Password must be at least 4 characters long." });
      }

      const users = loadUsers();
      if (users.some((u) => u.username.toLowerCase() === uname.toLowerCase())) {
        return sendJSON(res, 409, { error: "That username is already taken." });
      }
      if (users.some((u) => u.email.toLowerCase() === mail)) {
        return sendJSON(res, 409, { error: "An account with this email already exists." });
      }

      const nextId = users.reduce((max, u) => Math.max(max, u.user_id), 0) + 1;
      const genresStr = Array.isArray(preferred_genres) ? preferred_genres.join("|") : "";
      const newUser = {
        user_id: nextId,
        username: uname,
        email: mail,
        password_hash: hashPassword(pwd),
        preferred_genres: genresStr,
        created_at: todayDate(),
      };
      users.push(newUser);
      writeCSVFile(FILES.users, SCHEMAS.users, users);

      const token = crypto.randomBytes(24).toString("hex");
      sessions.set(token, newUser.user_id);
      const userData = getUserPayload(newUser);
      return sendJSON(
        res,
        201,
        {
          message: `Welcome aboard, ${newUser.username}!`,
          user: sanitizeUser(newUser),
          userData: {
            ratings: userData.ratings,
            watchlist: userData.watchlist,
            favourites: userData.favourites,
          },
          recommended: userData.recommended,
        },
        { "Set-Cookie": `cinematch_session=${token}; Path=/; HttpOnly; SameSite=Lax` }
      );
    }

    if (pathname === "/api/auth/logout" && req.method === "POST") {
      const cookies = parseCookies(req);
      if (cookies.cinematch_session) {
        sessions.delete(cookies.cinematch_session);
      }
      return sendJSON(
        res,
        200,
        { ok: true, recommended: recommender.recommendWithReasons({ topN: 12 }) },
        { "Set-Cookie": "cinematch_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax" }
      );
    }

    if (pathname === "/api/user/genres" && req.method === "POST") {
      const user = getSessionUser(req);
      if (!user) return sendJSON(res, 401, { error: "Sign in required." });
      const { genres = [] } = await readJSONBody(req);
      const clean = Array.from(new Set(genres.map((g) => String(g).trim()).filter(Boolean))).sort();
      const users = loadUsers();
      const target = users.find((u) => u.user_id === user.user_id);
      if (!target) return sendJSON(res, 404, { error: "User not found." });
      target.preferred_genres = clean.join("|");
      writeCSVFile(FILES.users, SCHEMAS.users, users);
      const userData = getUserPayload(target);
      return sendJSON(res, 200, {
        user: sanitizeUser(target),
        recommended: userData.recommended,
      });
    }

    if (pathname === "/api/user/rate" && req.method === "POST") {
      const user = getSessionUser(req);
      if (!user) return sendJSON(res, 401, { error: "Please sign in to rate movies." });
      const { movie_id, rating } = await readJSONBody(req);
      const mid = parseInt(movie_id, 10);
      const rVal = parseFloat(rating);
      if (Number.isNaN(mid) || Number.isNaN(rVal) || (rVal !== 0 && (rVal < 1 || rVal > 5))) {
        return sendJSON(res, 400, { error: "Rating must be between 1 and 5 (or 0 to clear)." });
      }
      saveUserRating(user.user_id, mid, rVal);
      const userData = getUserPayload(user);
      return sendJSON(res, 200, {
        ratings: userData.ratings,
        recommended: userData.recommended,
      });
    }

    if (pathname === "/api/user/watchlist" && req.method === "POST") {
      const user = getSessionUser(req);
      if (!user) return sendJSON(res, 401, { error: "Please sign in to manage your watchlist." });
      const { movie_id } = await readJSONBody(req);
      const mid = parseInt(movie_id, 10);
      const active = toggleUserMovie(FILES.watchlist, SCHEMAS.watchlist, user.user_id, mid);
      const userData = getUserPayload(user);
      return sendJSON(res, 200, {
        active,
        watchlist: userData.watchlist,
        recommended: userData.recommended,
      });
    }

    if (pathname === "/api/user/favourite" && req.method === "POST") {
      const user = getSessionUser(req);
      if (!user) return sendJSON(res, 401, { error: "Please sign in to manage favourites." });
      const { movie_id } = await readJSONBody(req);
      const mid = parseInt(movie_id, 10);
      const active = toggleUserMovie(FILES.favourites, SCHEMAS.favourites, user.user_id, mid);
      const userData = getUserPayload(user);
      return sendJSON(res, 200, {
        active,
        favourites: userData.favourites,
        recommended: userData.recommended,
      });
    }

    if (pathname === "/api/surprise" && req.method === "GET") {
      const user = getSessionUser(req);
      const userData = getUserPayload(user);
      const pool = (userData.recommended && userData.recommended.length > 0)
        ? userData.recommended.map((item) => item.movie)
        : recommender.getTopRatedMovies(20);
      const pick = pool[Math.floor(Math.random() * pool.length)] || movies[0];
      const similar = recommender.getSimilarMovies(pick.movie_id, 6);
      return sendJSON(res, 200, { movie: pick, similar });
    }

    if (pathname.startsWith("/api/movies/") && req.method === "GET") {
      const id = parseInt(pathname.split("/").pop(), 10);
      const movie = recommender.idToMovie.get(id);
      if (!movie) return sendJSON(res, 404, { error: "Movie not found." });
      const similar = recommender.getSimilarMovies(id, 6);
      return sendJSON(res, 200, { movie, similar });
    }

    if (pathname === "/api/explore" && req.method === "GET") {
      const query = parsedUrl.searchParams.get("q") || "";
      const genre = parsedUrl.searchParams.get("genre") || "All";
      const year = parsedUrl.searchParams.get("year") || "All";
      const sortBy = parsedUrl.searchParams.get("sort") || "Popularity";
      const results = recommender.searchAndFilter({ query, genre, year, sortBy });
      return sendJSON(res, 200, { movies: results });
    }

    if (pathname === "/api/recommend/genres" && req.method === "POST") {
      const { genres = [], min_rating = 0 } = await readJSONBody(req);
      const picks = recommender.recommendByGenres(genres, Number(min_rating) || 0, 18);
      return sendJSON(res, 200, { movies: picks });
    }

    if (pathname === "/api/blend" && req.method === "POST") {
      const { movieA, movieB, weightA = 0.5 } = await readJSONBody(req);
      const idA = parseInt(movieA, 10);
      const idB = parseInt(movieB, 10);
      if (Number.isNaN(idA) || Number.isNaN(idB) || idA === idB) {
        return sendJSON(res, 400, { error: "Please choose two different movies to blend." });
      }
      const results = recommender.blendMovies(idA, idB, weightA, 8);
      return sendJSON(res, 200, { results });
    }

    // Static assets: /assets/...
    if (pathname.startsWith("/assets/")) {
      const rel = pathname.replace(/^\/assets\//, "");
      const safePath = path.normalize(path.join(ASSETS_DIR, rel));
      if (!safePath.startsWith(ASSETS_DIR)) {
        res.writeHead(403);
        return res.end("Forbidden");
      }
      return serveStatic(res, safePath);
    }

    // Web Frontend: /
    const targetFile = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const webFilePath = path.normalize(path.join(WEB_DIR, targetFile));
    if (webFilePath.startsWith(WEB_DIR) && fs.existsSync(webFilePath) && !fs.statSync(webFilePath).isDirectory()) {
      return serveStatic(res, webFilePath);
    }

    // SPA fallback
    return serveStatic(res, path.join(WEB_DIR, "index.html"));
  } catch (err) {
    console.error("Server error:", err);
    return sendJSON(res, 500, { error: "Internal server error." });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`CineMatch web server running at http://127.0.0.1:${PORT}`);
});
