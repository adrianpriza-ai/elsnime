//  Search: comix-style instant suggestions, full filter grid, results and paging
let searchTimer;
let queryReloadTimer = null;
let searchInput = null;
let searchFilterTimer = null;
let searchFiltersOpen = true;
let browseSeq = 0;
let browseResults = [];
let browseTotal = 0;
let browseLastPage = 1;
let browseHasNext = false;
let browseLoaded = false;

// Suggestion popup state.
let searchPopOpen = false;
let searchPopQuery = '';
let searchPopItems = [];
let searchPopLoading = false;
let searchPopError = '';
let searchPopSeq = 0;

// Search results view mode (list like comix's default, or poster grid).
let searchViewMode = 'list';
try {
  if (window.localStorage.getItem('elsnime_search_view') === 'grid') searchViewMode = 'grid';
  if (window.localStorage.getItem('elsnime_search_filters_open') === '0') searchFiltersOpen = false;
} catch (_) {}

// Response cache so typing suggestions and pressing Enter reuse the same
// result instead of firing the request twice. It is also saved to
// localStorage so the last results appear fast on a slow connection.
const SEARCH_CACHE_TTL = 10 * 60 * 1000;
const SEARCH_CACHE_STORAGE_KEY = 'elsnime_search_cache_v1';
const searchCache = new Map();

// Persistent filter/tag cache: genres, demographics and themes load instantly
// from the last good response instead of waiting on the network every launch.
const TAGS_CACHE_KEY = 'elsnime_cache_tags_v1';
const TAGS_CACHE_TTL = 24 * 60 * 60 * 1000;
let tagsCacheFresh = false;

function readCachedTags() {
  try {
    const o = JSON.parse(window.localStorage.getItem(TAGS_CACHE_KEY) || 'null');
    if (o && Array.isArray(o.tags) && o.tags.length) return o;
  } catch (_) {}
  return null;
}
function storageRemove(key) {
  try { window.localStorage.removeItem(key); } catch (_) {}
}

// Remove the oldest entry from a stored cache object. Returns false when no
// entry can be dropped. If the smaller rewrite still fails, remove the key so
// the app keeps working and the space is freed.
function pruneOldestStoredEntry(key) {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return false;
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') {
      storageRemove(key);
      return true;
    }
    const keys = Object.keys(obj);
    if (!keys.length) {
      storageRemove(key);
      return true;
    }
    keys.sort((a, b) => ((obj[a] && obj[a].at) || 0) - ((obj[b] && obj[b].at) || 0));
    delete obj[keys[0]];
    if (Object.keys(obj).length) window.localStorage.setItem(key, JSON.stringify(obj));
    else storageRemove(key);
    return true;
  } catch (_) {
    storageRemove(key);
    return true;
  }
}

function writeCachedTags(tags) {
  const value = JSON.stringify({ at: Date.now(), tags });
  let removedOwn = false;
  for (let i = 0; i < 64; i++) {
    try {
      window.localStorage.setItem(TAGS_CACHE_KEY, value);
      return;
    } catch (_) {
      if (removedOwn) break;
      if (pruneOldestStoredEntry(BROWSE_CACHE_KEY) || pruneOldestStoredEntry(SEARCH_CACHE_STORAGE_KEY)) continue;
      storageRemove(TAGS_CACHE_KEY);
      removedOwn = true;
    }
  }
  storageRemove(TAGS_CACHE_KEY);
}

// Persistent browse/search result cache (10 min fresh, also a fallback when
// the network fails).
const BROWSE_CACHE_KEY = 'elsnime_cache_browse_v1';
const BROWSE_CACHE_TTL = 10 * 60 * 1000;
const BROWSE_CACHE_MAX = 30;

function readBrowseCache() {
  try {
    const o = JSON.parse(window.localStorage.getItem(BROWSE_CACHE_KEY) || '{}');
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch (_) { return {}; }
}
// Cache keys include the active anime source, so switching source never shows
// the previous provider's saved results.
function browseCacheKey(path) {
  const source = S.settings.source || DEFAULT_SETTINGS.source || 'miruro';
  return source + '|' + path;
}
function getCachedBrowse(path) {
  const hit = readBrowseCache()[browseCacheKey(path)];
  if (!hit || !hit.data || !Array.isArray(hit.data.results)) return null;
  return { data: hit.data, fresh: Date.now() - (hit.at || 0) < BROWSE_CACHE_TTL };
}
function setCachedBrowse(path, data) {
  if (!data || data.error || !Array.isArray(data.results)) return;
  const key = browseCacheKey(path);
  const map = readBrowseCache();
  map[key] = { at: Date.now(), data };
  const keys = Object.keys(map);
  if (keys.length > BROWSE_CACHE_MAX) {
    keys.sort((a, b) => ((map[a] && map[a].at) || 0) - ((map[b] && map[b].at) || 0));
    for (let i = 0; i < keys.length - BROWSE_CACHE_MAX; i++) delete map[keys[i]];
  }
  let cleared = false;
  while (Object.keys(map).length) {
    try {
      window.localStorage.setItem(BROWSE_CACHE_KEY, JSON.stringify(map));
      return;
    } catch (_) {
      const entries = Object.keys(map);
      if (entries.length > 1) {
        entries.sort((a, b) => ((map[a] && map[a].at) || 0) - ((map[b] && map[b].at) || 0));
        delete map[entries.find(k => k !== key) || entries[0]];
        continue;
      }
      if (cleared) break;
      storageRemove(BROWSE_CACHE_KEY);
      cleared = true;
    }
  }
  storageRemove(BROWSE_CACHE_KEY);
}

const DEFAULT_SEARCH_FILTERS = {
  sort: 'relevance',
  rating: 'safe',
  format: 'any',
  genres: [],
  demographics: [],
  themes: [],
  status: 'any',
  minEp: '',
  maxEp: '',
  yearFrom: '',
  yearTo: '',
  season: 'any',
  page: 1,
};
let searchFilters = cloneSearchFilters(DEFAULT_SEARCH_FILTERS);

function cloneSearchFilters(f) {
  return {
    ...f,
    genres: [...(f.genres || [])],
    demographics: [...(f.demographics || [])],
    themes: [...(f.themes || [])],
  };
}

// Show/hide the in-field × button based on whether the box has text.
function updateSearchClear() {
  const wrap = document.getElementById('search-bar-wrap');
  if (wrap && searchInput) wrap.classList.toggle('has-text', !!searchInput.value.trim());
}

//  Recent searches: persisted locally so the user can re-run past queries.
const MAX_RECENT_SEARCHES = 5;
const RECENT_SEARCHES_KEY = 'elsnime_recent_searches';

function loadRecentSearches() {
  try {
    const raw = window.localStorage.getItem(RECENT_SEARCHES_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr)
      ? arr.filter(v => typeof v === 'string' && v.trim())
      : [];
  } catch (_) {
    return [];
  }
}

function saveRecentSearches(list) {
  try {
    window.localStorage.setItem(
      RECENT_SEARCHES_KEY,
      JSON.stringify(list.slice(0, MAX_RECENT_SEARCHES))
    );
  } catch (_) {}
}

function addRecentSearch(q) {
  q = String(q == null ? '' : q).trim();
  if (!q) return;
  const lower = q.toLowerCase();
  // Drop exact duplicates and older queries that are prefixes of this one
  // (debounce fires mid-typing, so "nar" should be replaced by "naruto").
  const recents = loadRecentSearches().filter(r => {
    const rl = r.toLowerCase();
    return rl !== lower && !lower.startsWith(rl);
  });
  recents.unshift(q);
  saveRecentSearches(recents);
  renderRecentSearches();
}

function removeRecentSearch(q) {
  const lower = String(q || '').toLowerCase();
  saveRecentSearches(loadRecentSearches().filter(r => r.toLowerCase() !== lower));
  renderRecentSearches();
}

function runRecentSearch(q) {
  if (!q) return;
  closeSearchPop();
  if (searchInput) searchInput.value = q;
  updateSearchClear();
  searchFilters.page = 1;
  loadBrowse();
}

function clearRecentSearches() {
  saveRecentSearches([]);
  renderRecentSearches();
}

function renderRecentSearches() {
  renderSearchPop();
}

// Returns the Search tab to the default browse view and forgets any in-flight
// or pending search so stale responses cannot render over fresh state.
function resetSearchState() {
  clearTimeout(searchTimer);
  clearTimeout(queryReloadTimer);
  clearTimeout(searchFilterTimer);
  searchPopSeq++;
  searchFilters = cloneSearchFilters(DEFAULT_SEARCH_FILTERS);
  searchPopOpen = false;
  searchPopQuery = '';
  searchPopItems = [];
  searchPopLoading = false;
  searchPopError = '';
  if (searchInput) searchInput.value = '';
  closeAllFilterPopovers();
  syncSearchFilterControls();
  closeSearchPop();
  updateSearchClear();
  renderRecentSearches();
}

// Clears the text box, every filter and page, then reloads the default browse.
function clearAllFilters() {
  resetSearchState();
  loadBrowse();
}

function showRecentSearchPop() {
  searchPopOpen = true;
  searchPopQuery = '';
  searchPopLoading = false;
  searchPopItems = [];
  searchPopError = '';
  renderSearchPop();
}

// The in-field × button: clears text and keeps the box focused for another
// query; filters stay selected.
function clearSearchInput() {
  if (!searchInput) return;
  searchInput.value = '';
  clearTimeout(searchTimer);
  queryReloadTimer = null;
  searchPopSeq++;
  updateSearchClear();
  searchFilters.page = 1;
  closeSearchPop();
  loadBrowse();
  showRecentSearchPop();
  searchInput.focus();
}

//  Result metadata helpers 

function searchCardTitle(r) {
  const al = r && r.anilist ? r.anilist : {};
  const t = al.title || {};
  return cleanTitle(t.english) || cleanTitle(t.romaji) || cleanTitle(t.native) || cleanTitle(r && r.title) || cleanTitle(r && r.raw_title) || 'Unknown';
}

function plainText(value) {
  return String(value == null ? '' : value)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&#x27;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatLabel(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return '';
  const key = raw.toUpperCase().replace(/[\s-]+/g, '_');
  const labels = {
    TV: 'TV',
    TV_SHORT: 'TV Short',
    MOVIE: 'Movie',
    OVA: 'OVA',
    OAD: 'OVA',
    ONA: 'ONA',
    SPECIAL: 'Special',
    MUSIC: 'Music',
    UNKNOWN: '',
  };
  if (Object.prototype.hasOwnProperty.call(labels, key)) return labels[key];
  return raw.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, m => m.toUpperCase());
}

function formatCategory(value) {
  const key = String(value == null ? '' : value).toUpperCase().replace(/[\s-]+/g, '_');
  if (key === 'TV_SHORT') return 'TV_SHORT';
  if (key === 'TV') return 'TV';
  if (key === 'MOVIE' || key === 'FILM') return 'MOVIE';
  if (key === 'OVA' || key === 'OAD') return 'OVA';
  if (key === 'ONA') return 'ONA';
  if (key === 'SPECIAL') return 'SPECIAL';
  if (key === 'MUSIC') return 'MUSIC';
  return key;
}

function statusCategory(value) {
  const key = String(value == null ? '' : value).toUpperCase().replace(/[\s-]+/g, '_');
  if (!key) return '';
  if (key === 'RELEASING' || key === 'CURRENTLY_AIRING') return 'releasing';
  if (key === 'FINISHED' || key === 'COMPLETED') return 'finished';
  if (key === 'NOT_YET_RELEASED' || key === 'UPCOMING') return 'upcoming';
  if (key === 'HIATUS' || key === 'ON_HIATUS') return 'hiatus';
  if (key === 'CANCELLED' || key === 'CANCELED' || key === 'DISCONTINUED') return 'cancelled';
  return '';
}

function statusFilterKey(value) {
  const key = String(value == null ? '' : value).trim();
  if (key === 'NOT_YET_RELEASED' || key === 'UPCOMING') return 'upcoming';
  return key.toLowerCase();
}

function statusLabel(value) {
  return ({
    releasing: 'Releasing',
    finished: 'Finished',
    upcoming: 'Upcoming',
    hiatus: 'On hiatus',
    cancelled: 'Cancelled',
  })[statusCategory(value)] || '';
}

function yearOf(r) {
  const al = r && r.anilist ? r.anilist : {};
  const start = al.startDate || {};
  const year = Number(al.seasonYear || start.year || (r && (r.seasonYear || r.year)) || 0);
  return Number.isFinite(year) && year > 0 ? year : 0;
}

function episodesOf(r) {
  const al = r && r.anilist ? r.anilist : {};
  const eps = Number(al.episodes || (r && r.episodes) || 0);
  return Number.isFinite(eps) && eps > 0 ? eps : 0;
}

function scoreOf(r) {
  const al = r && r.anilist ? r.anilist : {};
  let score = Number(al.averageScore || 0);
  if (!(score > 0)) {
    const raw = Number((r && r.score) || 0);
    if (raw > 0) score = raw <= 10 ? raw * 10 : raw;
  }
  return score > 0 ? score : 0;
}

function cardGenres(r) {
  const al = r && r.anilist ? r.anilist : {};
  const out = [];
  const push = value => {
    if (typeof value === 'string' && value.trim()) out.push(value.trim());
    else if (value && typeof value.name === 'string' && value.name.trim()) out.push(value.name.trim());
  };
  if (Array.isArray(al.genres)) al.genres.forEach(push);
  if (Array.isArray(al.tags)) al.tags.forEach(push);
  if (Array.isArray(r && r.genres)) r.genres.forEach(push);
  return out.filter((v, i) => out.indexOf(v) === i);
}

function searchItemMeta(r) {
  const al = r && r.anilist ? r.anilist : {};
  const format = formatLabel(al.format || (r && (r.format || r.type)) || '');
  const year = yearOf(r);
  const statusKey = statusCategory(al.status || (r && r.status) || '');
  const status = statusLabel(statusKey);
  const eps = episodesOf(r);
  const score = scoreOf(r);
  return { format, year, status, statusKey, eps, score };
}

function registerSearchCard(r) {
  const cardId = 'catalog-' + (++catalogCardId);
  S.catalogCards[cardId] = r;
  return cardId;
}

function openSearchCard(r) {
  if (!r) return;
  const cardId = registerSearchCard(r);
  if (r.id) openCatalogCard(cardId);
  else openByTitle(cardId);
}

//  Suggestion popup 

function isSearchPopOpen() {
  return searchPopOpen;
}

function closeSearchPop() {
  searchPopOpen = false;
  const pop = document.getElementById('search-pop');
  if (pop) pop.hidden = true;
}

function searchPopItemHTML(r, index) {
  const title = searchCardTitle(r);
  const img = escapeHTML(lowPosterUrl(r.anilist, r.thumbnail, true));
  const meta = searchItemMeta(r);
  const sub = [
    meta.format ? meta.format.toUpperCase() : '',
    meta.eps ? `${meta.eps} eps` : '',
  ].filter(Boolean).join(' · ');
  const rating = meta.score
    ? `<span class="search-pop__rating">★ ${escapeHTML((meta.score / 10).toFixed(1))}</span>`
    : '';
  const thumb = img
    ? `<span class="search-pop__thumb"><img src="${img}" alt="" loading="lazy" decoding="async" onerror="posterFallback(this)"></span>`
    : '<span class="search-pop__thumb"></span>';
  return `<li><button type="button" class="search-pop__item" onclick="openSearchSuggestion(${index})">
    ${thumb}
    <span class="search-pop__item-body">
      <span class="search-pop__item-title">${escapeHTML(title)}</span>
      ${sub ? `<span class="search-pop__item-sub">${escapeHTML(sub)}</span>` : ''}
    </span>
    ${rating}
  </button></li>`;
}

function recentSearchItemsHTML() {
  const recents = loadRecentSearches();
  if (!recents.length) return '';
  return `<div class="search-pop__section">
    <div class="search-pop__label">
      <span>Recent searches</span>
      <button type="button" class="search-pop__clear" onclick="clearRecentSearches()">Clear all</button>
    </div>
    <ul class="search-pop__list">
      ${recents.map(q => `<li class="search-pop__item search-pop__item--history">
        <button type="button" class="search-pop__item-link" data-query="${escapeHTML(q)}" onclick="runRecentSearch(this.dataset.query)">
          <span class="search-pop__history-icon" aria-hidden="true">
            <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"></circle><path d="M12 7v5l3 2"></path></svg>
          </span>
          <span class="search-pop__item-title">${escapeHTML(q)}</span>
        </button>
        <button type="button" class="search-pop__remove" data-query="${escapeHTML(q)}" onclick="removeRecentSearch(this.dataset.query)" aria-label="Remove ${escapeHTML(q)} from history" title="Remove">×</button>
      </li>`).join('')}
    </ul>
  </div>`;
}

function renderSearchPop() {
  const pop = document.getElementById('search-pop');
  if (!pop) return;
  const q = searchPopQuery.trim();
  let html = '';
  if (!q) {
    html = recentSearchItemsHTML();
  } else {
    html = '<div class="search-pop__section">';
    if (searchPopLoading && !searchPopItems.length) {
      html += '<div class="search-pop__status"><span class="searching-dot"></span>Searching…</div>';
    } else if (searchPopItems.length) {
      html += '<ul class="search-pop__list">' + searchPopItems.slice(0, 6).map(searchPopItemHTML).join('') + '</ul>';
    } else if (searchPopError) {
      html += `<div class="search-pop__empty">
        <div class="search-pop__empty-title">Search failed</div>
        <div class="search-pop__empty-sub">${escapeHTML(searchPopError)}</div>
      </div>`;
    } else {
      html += `<div class="search-pop__empty">
        <div class="search-pop__empty-title">No matches for "${escapeHTML(q)}"</div>
        <div class="search-pop__empty-sub">Try a different title, or press Enter to search all results.</div>
      </div>`;
    }
    if (searchPopItems.length) {
      html += `<button type="button" class="search-pop__more" onclick="viewAllSearchResults()">
        <span>View all results for <strong>"${escapeHTML(q)}"</strong></span>
        <svg viewBox="0 0 24 24" aria-hidden="true"><polyline points="9 18 15 12 9 6"></polyline></svg>
      </button>`;
    }
    html += '</div>';
  }
  if (!searchPopOpen || !html.trim()) {
    pop.hidden = true;
    pop.innerHTML = '';
    if (!html.trim()) searchPopOpen = false;
    return;
  }
  pop.innerHTML = html;
  pop.hidden = false;
}

function openSearchSuggestion(index) {
  const r = searchPopItems[index];
  if (!r) return;
  closeSearchPop();
  openSearchCard(r);
}

function viewAllSearchResults() {
  const q = (searchPopQuery || (searchInput && searchInput.value) || '').trim();
  if (!q) return;
  closeSearchPop();
  if (searchInput) searchInput.value = q;
  updateSearchClear();
  searchFilters.page = 1;
  loadBrowse();
}

function searchCacheKey(q) {
  const lang = S.settings.sub_lang || 'sub';
  const source = S.settings.source || DEFAULT_SETTINGS.source || 'miruro';
  return 'q:' + String(q || '').trim().toLowerCase() + '|' + lang + '|' + source;
}

function getSearchCache(key) {
  const hit = searchCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at >= SEARCH_CACHE_TTL) {
    searchCache.delete(key);
    return null;
  }
  return hit.data;
}

function setSearchCache(key, data) {
  if (!data || data.failed) return;
  searchCache.set(key, { at: Date.now(), data });
  if (searchCache.size > 30) {
    const oldest = searchCache.keys().next().value;
    searchCache.delete(oldest);
  }
  saveSearchCache();
}

function loadSearchCache() {
  try {
    const raw = JSON.parse(window.localStorage.getItem(SEARCH_CACHE_STORAGE_KEY) || '{}');
    if (!raw || typeof raw !== 'object') return;
    for (const [k, v] of Object.entries(raw)) {
      if (!v || !v.at || !v.data || Date.now() - v.at >= SEARCH_CACHE_TTL) continue;
      searchCache.set(k, v);
    }
  } catch (_) {}
}

function saveSearchCache() {
  let entries = Array.from(searchCache.entries()).slice(-20);
  let cleared = false;
  while (entries.length) {
    try {
      const obj = {};
      for (const [k, v] of entries) obj[k] = v;
      window.localStorage.setItem(SEARCH_CACHE_STORAGE_KEY, JSON.stringify(obj));
      return;
    } catch (_) {
      if (entries.length > 1) {
        entries = entries.slice(1);
        continue;
      }
      if (cleared) break;
      storageRemove(SEARCH_CACHE_STORAGE_KEY);
      cleared = true;
    }
  }
  storageRemove(SEARCH_CACHE_STORAGE_KEY);
}

// Merge local-index matches with fresh network results. Duplicates (same
// AniList id, provider id, or title) keep the local position but use the
// fresh network card, so the list does not jump around and stale saved
// metadata is replaced. Distinct AniList entries that share a title (remakes)
// stay separate. A minimal network card keeps the local AniList metadata.
function mergeSearchResults(local, remote) {
  const out = [];
  const byAnilist = new Map();
  const byId = new Map();
  const byTitle = new Map();
  const readKeys = r => {
    if (!r) return null;
    const al = r.anilist || {};
    const alId = al.id != null && String(al.id) !== '' && String(al.id) !== '0' ? String(al.id) : '';
    const id = r.id != null && String(r.id) !== 'null' && String(r.id) !== '' ? String(r.id) : '';
    const title = (al.title && (cleanTitle(al.title.english) || cleanTitle(al.title.romaji))) || cleanTitle(r.title) || cleanTitle(r.raw_title);
    const norm = normalizeTitle(title);
    if (!alId && !id && !norm) return null;
    return { alId, id, title: norm };
  };
  const indexCard = (r, pos) => {
    const k = readKeys(r);
    if (!k) return;
    if (k.alId) byAnilist.set(k.alId, pos);
    if (k.id) byId.set(k.id, pos);
    if (k.title) byTitle.set(k.title, pos);
  };
  const addList = (list, source) => {
    (Array.isArray(list) ? list : []).forEach(item => {
      let r = item;
      const k = readKeys(r);
      if (!k) return;
      let pos;
      if (k.alId && byAnilist.has(k.alId)) pos = byAnilist.get(k.alId);
      else if (k.id && byId.has(k.id)) pos = byId.get(k.id);
      else if (k.title && byTitle.has(k.title)) {
        const existing = readKeys(out[byTitle.get(k.title)]);
        if (!k.alId || !existing || !existing.alId) pos = byTitle.get(k.title);
      }
      if (pos != null) {
        if (source === 1) {
          const old = out[pos];
          if (!r.anilist && old && old.anilist) r = { ...r, anilist: old.anilist };
          out[pos] = r;
          indexCard(r, pos);
        }
        return;
      }
      pos = out.length;
      out.push(r);
      indexCard(r, pos);
    });
  };
  addList(local, 0);
  addList(remote, 1);
  return out;
}

// One shared suggestion fetch path: local SQLite hits render first through
// onLocal; the network response then replaces/merges them when it arrives.
async function fetchSearchData(q, opts = {}) {
  const force = !!opts.force;
  const isCurrent = typeof opts.isCurrent === 'function' ? opts.isCurrent : () => true;
  const onLocal = typeof opts.onLocal === 'function' ? opts.onLocal : null;
  const key = searchCacheKey(q);
  if (!force) {
    const hit = getSearchCache(key);
    if (hit) return hit;
  }
  const query = `q=${encodeURIComponent(q)}&type=${S.settings.sub_lang || 'sub'}`;
  // Start the network request now so it runs in parallel with the local index
  // lookup; saved results render without waiting for the network.
  const networkPromise = api.get(`/api/search?${query}`).catch(() => null);
  let local = [];
  if (q) {
    const cached = await api.get(`/api/search/local?q=${encodeURIComponent(q)}`).catch(() => null);
    if (Array.isArray(cached) && cached.length) {
      local = cached;
      if (onLocal && isCurrent()) onLocal(local);
    }
  }
  const network = await networkPromise;
  // The backend returns an array on success and an error object on failure.
  const failed = !Array.isArray(network);
  const remote = failed ? [] : network;
  const results = mergeSearchResults(local, remote);
  const data = {
    results,
    failed,
    error: failed && network && network.error ? String(network.error) : (failed ? 'network request failed' : ''),
    hasLocal: local.length > 0,
  };
  if (!failed) setSearchCache(key, data);
  return data;
}

function loadSearchSuggestions(q) {
  const seq = ++searchPopSeq;
  return fetchSearchData(q, {
    isCurrent: () => seq === searchPopSeq && searchPopOpen && searchPopQuery === q,
    onLocal: local => {
      if (seq !== searchPopSeq || searchPopQuery !== q) return;
      searchPopItems = filterAdultItems(local).slice(0, 6);
      searchPopError = '';
      searchPopLoading = true;
      renderSearchPop();
    },
  }).then(data => {
    if (seq !== searchPopSeq || searchPopQuery !== q) return;
    searchPopLoading = false;
    searchPopItems = filterAdultItems(data.results || []).slice(0, 6);
    searchPopError = data.failed && !searchPopItems.length ? (data.error || 'network request failed') : '';
    renderSearchPop();
  }).catch(() => {
    if (seq !== searchPopSeq || searchPopQuery !== q) return;
    searchPopLoading = false;
    searchPopItems = [];
    searchPopError = 'network request failed';
    renderSearchPop();
  });
}

function startSearchSuggestions(q, immediate) {
  clearTimeout(searchTimer);
  searchPopSeq++;
  searchPopQuery = q;
  const cached = getSearchCache(searchCacheKey(q));
  if (cached) {
    searchPopLoading = false;
    searchPopItems = filterAdultItems(cached.results || []).slice(0, 6);
    searchPopError = '';
    renderSearchPop();
    return;
  }
  searchPopItems = [];
  searchPopLoading = true;
  searchPopError = '';
  renderSearchPop();
  searchTimer = setTimeout(() => loadSearchSuggestions(q), immediate ? 0 : 180);
}

//  Full filter grid: tags come from /api/tags and group into three multi-selects
const MULTI_FILTERS = {
  genres: 'genre',
  demographics: 'demographic',
  themes: 'theme',
};
// MAL genre ids that are inherently adult (Hentai, Erotica). Their options are
// hidden while "Show 18+ content" is off.
const ADULT_GENRE_IDS = new Set([12, 49]);
const FALLBACK_TAGS = [
  { id: 1, name: 'Action', category: 'genre' },
  { id: 2, name: 'Adventure', category: 'genre' },
  { id: 4, name: 'Comedy', category: 'genre' },
  { id: 8, name: 'Drama', category: 'genre' },
  { id: 10, name: 'Fantasy', category: 'genre' },
  { id: 14, name: 'Horror', category: 'genre' },
  { id: 7, name: 'Mystery', category: 'genre' },
  { id: 22, name: 'Romance', category: 'genre' },
  { id: 24, name: 'Sci-Fi', category: 'genre' },
  { id: 36, name: 'Slice of Life', category: 'genre' },
  { id: 30, name: 'Sports', category: 'genre' },
  { id: 37, name: 'Supernatural', category: 'genre' },
  { id: 41, name: 'Suspense', category: 'genre' },
  { id: 43, name: 'Josei', category: 'demographic' },
  { id: 42, name: 'Seinen', category: 'demographic' },
  { id: 25, name: 'Shoujo', category: 'demographic' },
  { id: 27, name: 'Shounen', category: 'demographic' },
  { id: 9, name: 'Ecchi', category: 'genre' },
  { id: 62, name: 'Isekai', category: 'theme' },
  { id: 35, name: 'Harem', category: 'theme' },
  { id: 58, name: 'Magic', category: 'theme' },
  { id: 23, name: 'School', category: 'theme' },
];
const ANILIST_TAG_ALIASES = {
  suspense: 'Thriller',
  'boys love': "Boys' Love",
  'girls love': 'Yuri',
  'adult cast': 'Primarily Adult Cast',
  anthropomorphic: 'Anthropomorphism',
  cgdct: 'Cute Girls Doing Cute Things',
  childcare: 'Parenthood',
  gourmet: 'Food',
  harem: 'Female Harem',
  'idols female': 'Idol',
  'idols male': 'Idol',
  'magical sex shift': 'Gender Bending',
  medical: 'Medicine',
  'organized crime': 'Criminal Organization',
  'reverse harem': 'Male Harem',
  'time travel': 'Time Manipulation',
  'video game': 'Video Games',
  workplace: 'Work',
};
let genreTags = [];
let unsupportedTagNames = new Set();
let tagsLoaded = false;
let tagsLoading = false;

function anilistTagAlias(name) {
  const key = String(name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return ANILIST_TAG_ALIASES[key] || name;
}

function refreshUnsupportedTagNames() {
  unsupportedTagNames = new Set(
    genreTags
      .filter(t => t && t.supported === false)
      .map(t => String(t.name || '').trim())
      .filter(Boolean)
  );
}

function isUnsupportedTag(name) {
  return unsupportedTagNames.has(name);
}

function pruneUnsupportedSelections() {
  if (!unsupportedTagNames.size) return false;
  let changed = false;
  ['genres', 'demographics', 'themes'].forEach(kind => {
    const before = searchFilters[kind].length;
    searchFilters[kind] = searchFilters[kind].filter(name => !unsupportedTagNames.has(name));
    if (before !== searchFilters[kind].length) changed = true;
  });
  if (changed) {
    searchFilters.page = 1;
    syncSearchFilterControls();
  }
  return changed;
}

function tagsForMulti(kind) {
  const category = MULTI_FILTERS[kind];
  const adult = showAdultContent();
  return genreTags
    .filter(t => t && t.category === category && (adult || !ADULT_GENRE_IDS.has(Number(t.id))))
    .map(t => String(t.name || '').trim())
    .filter(Boolean)
    .filter((v, i, arr) => arr.indexOf(v) === i)
    .sort((a, b) => a.localeCompare(b));
}

function multiOptionHTML(kind, name) {
  const on = searchFilters[kind].includes(name);
  const disabled = isUnsupportedTag(name);
  const action = disabled ? '' : ` onclick="toggleMultiFilter('${kind}', this.dataset.value)"`;
  return `<button type="button" class="fdrop-item${on ? ' is-active' : ''}${disabled ? ' is-disabled' : ''}" role="option" aria-selected="${on}" aria-disabled="${disabled}"${disabled ? ' disabled title="No matching AniList tag"' : ''} data-value="${escapeHTML(name)}"${action}>
    <span class="fdrop-check" aria-hidden="true">${on ? '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"></polyline></svg>' : ''}</span>
    <span class="fdrop-item-label">${escapeHTML(name)}</span>${disabled ? '<span class="fdrop-note">Not supported</span>' : ''}
  </button>`;
}

function renderMultiFilterOptions(kind) {
  const list = document.getElementById('sf-' + kind + '-list');
  if (!list) return;
  const names = tagsForMulti(kind);
  list.innerHTML = names.length
    ? names.map(name => multiOptionHTML(kind, name)).join('')
    : '<div class="fdrop-empty">No options yet</div>';
  updateMultiFilterButton(kind);
}

function updateMultiFilterButton(kind) {
  const arr = searchFilters[kind] || [];
  const valueEl = document.getElementById('sf-' + kind + '-value');
  const badge = document.getElementById('sf-' + kind + '-badge');
  const btn = document.getElementById('sf-' + kind + '-btn');
  if (valueEl) {
    valueEl.textContent = arr.length === 0 ? 'Any' : (arr.length === 1 ? arr[0] : `${arr.length} selected`);
  }
  if (badge) {
    badge.hidden = arr.length === 0;
    badge.textContent = String(arr.length);
  }
  if (btn) {
    const wrap = btn.closest('.fdrop');
    if (wrap) wrap.classList.toggle('is-filtered', arr.length > 0);
  }
}

function updateMultiOptionStates(kind) {
  const list = document.getElementById('sf-' + kind + '-list');
  if (!list) return;
  list.querySelectorAll('.fdrop-item').forEach(item => {
    const on = searchFilters[kind].includes(item.dataset.value);
    item.classList.toggle('is-active', on);
    item.setAttribute('aria-selected', String(on));
    const check = item.querySelector('.fdrop-check');
    if (check) check.innerHTML = on ? '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"></polyline></svg>' : '';
  });
}

function filterMultiOptions(kind, query) {
  const q = String(query || '').trim().toLowerCase();
  const list = document.getElementById('sf-' + kind + '-list');
  if (!list) return;
  list.querySelectorAll('.fdrop-item').forEach(item => {
    item.hidden = !!q && !String(item.dataset.value || '').toLowerCase().includes(q);
  });
}

function closeAllFilterPopovers() {
  document.querySelectorAll('.fdrop.is-open').forEach(wrap => {
    wrap.classList.remove('is-open');
    const pop = wrap.querySelector('.fdrop-pop');
    if (pop) pop.hidden = true;
    const btn = wrap.querySelector('.fdrop-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  });
}

function buildCustomFilterMenus() {
  document.querySelectorAll('#search-filters .fdrop-select').forEach(select => {
    if (select.dataset.customMenu === 'true') return;
    select.dataset.customMenu = 'true';
    select.tabIndex = -1;
    select.setAttribute('aria-hidden', 'true');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'fdrop-btn fdrop-select-btn';
    button.setAttribute('aria-haspopup', 'listbox');
    button.setAttribute('aria-expanded', 'false');
    button.setAttribute('aria-label', select.labels && select.labels[0] ? select.labels[0].textContent : 'Filter');
    button.innerHTML = '<span class="fdrop-value"></span><svg class="fdrop-caret" viewBox="0 0 24 24" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>';
    const pop = document.createElement('div');
    pop.className = 'fdrop-pop fdrop-select-pop';
    pop.hidden = true;
    pop.setAttribute('role', 'listbox');
    select.querySelectorAll('option').forEach(option => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'fdrop-item';
      item.textContent = option.textContent;
      item.disabled = option.disabled;
      item.dataset.value = option.value;
      item.setAttribute('role', 'option');
      item.addEventListener('click', () => {
        select.value = option.value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        closeAllFilterPopovers();
      });
      pop.appendChild(item);
    });
    button.addEventListener('click', () => {
      const wrap = select.closest('.fdrop');
      const wasOpen = wrap.classList.contains('is-open');
      closeAllFilterPopovers();
      if (wasOpen) return;
      wrap.classList.add('is-open');
      pop.hidden = false;
      button.setAttribute('aria-expanded', 'true');
    });
    select.insertAdjacentElement('afterend', button);
    button.insertAdjacentElement('afterend', pop);
    select.addEventListener('change', () => syncCustomFilterMenu(select));
    syncCustomFilterMenu(select);
  });
}

function syncCustomFilterMenu(select) {
  const wrap = select.closest('.fdrop');
  const button = wrap && wrap.querySelector('.fdrop-select-btn');
  if (!button) return;
  const option = select.options[select.selectedIndex];
  button.querySelector('.fdrop-value').textContent = option ? option.textContent : '';
  wrap.querySelectorAll('.fdrop-select-pop [role="option"]').forEach((item, index) => {
    const sourceOption = select.options[index];
    if (sourceOption) item.disabled = sourceOption.disabled;
    const active = item.dataset.value === select.value;
    item.classList.toggle('is-active', active);
    item.setAttribute('aria-selected', String(active));
  });
}

function toggleFilterPopover(kind) {
  const pop = document.getElementById('sf-' + kind + '-pop');
  if (!pop) return;
  const wasOpen = !pop.hidden;
  closeAllFilterPopovers();
  if (wasOpen) return;
  const wrap = pop.closest('.fdrop');
  if (wrap) wrap.classList.add('is-open');
  pop.hidden = false;
  const btn = document.getElementById('sf-' + kind + '-btn');
  if (btn) btn.setAttribute('aria-expanded', 'true');
  const search = document.getElementById('sf-' + kind + '-search');
  if (search) {
    search.value = '';
    filterMultiOptions(kind, '');
    search.focus();
  }
}

function toggleMultiFilter(kind, value) {
  if (!MULTI_FILTERS[kind] || !value || isUnsupportedTag(value)) return;
  const arr = searchFilters[kind];
  const idx = arr.indexOf(value);
  if (idx >= 0) arr.splice(idx, 1);
  else arr.push(value);
  updateMultiOptionStates(kind);
  updateMultiFilterButton(kind);
  searchFilters.page = 1;
  loadBrowse();
}

function populateFilterOptions() {
  ['genres', 'demographics', 'themes'].forEach(kind => {
    renderMultiFilterOptions(kind);
  });
}

async function loadTags(force = false) {
  if (tagsLoading) return;
  if (tagsLoaded && !force && tagsCacheFresh) {
    populateFilterOptions();
    return;
  }
  tagsLoading = true;
  const tags = await api.get('/api/tags').catch(() => null);
  tagsLoading = false;
  if (Array.isArray(tags) && tags.length) {
    genreTags = tags;
    tagsLoaded = true;
    tagsCacheFresh = true;
    writeCachedTags(tags);
  } else if (!genreTags.length) {
    genreTags = FALLBACK_TAGS;
  }
  refreshUnsupportedTagNames();
  pruneUnsupportedSelections();
  populateFilterOptions();
}

function syncRatingOptions() {
  const sel = document.getElementById('sf-rating');
  if (!sel) return;
  const allOpt = sel.querySelector('option[value="all"]');
  const adult = showAdultContent();
  if (allOpt) allOpt.disabled = !adult;
  if (!adult && searchFilters.rating === 'all') searchFilters.rating = 'safe';
  sel.value = searchFilters.rating;
  syncCustomFilterMenu(sel);
}

function pruneAdultTagSelections() {
  if (showAdultContent() || !genreTags.length) return false;
  const adultNames = new Set(
    genreTags
      .filter(t => t && ADULT_GENRE_IDS.has(Number(t.id)))
      .map(t => String(t.name || '').trim())
      .filter(Boolean)
  );
  if (!adultNames.size) return false;
  let changed = false;
  ['genres', 'demographics', 'themes'].forEach(kind => {
    const before = searchFilters[kind].length;
    searchFilters[kind] = searchFilters[kind].filter(name => !adultNames.has(name));
    if (before !== searchFilters[kind].length) changed = true;
  });
  return changed;
}

// Settings > Mature content changes what the Search tab may show. Rebuild the
// filter options and re-filter open results when the user returns to Search.
window.__syncSearchContent = function syncSearchContent() {
  const prevRating = searchFilters.rating;
  syncRatingOptions();
  const removed = pruneAdultTagSelections();
  populateFilterOptions();
  const ratingChanged = prevRating !== searchFilters.rating;
  if ((ratingChanged || removed) && browseLoaded) {
    searchFilters.page = 1;
    loadBrowse();
  }
};

//  Advanced filters + results 

function syncSearchFilterControls() {
  const set = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.value = value == null ? '' : value;
  };
  syncRatingOptions();
  set('sf-sort', searchFilters.sort);
  set('sf-rating', searchFilters.rating);
  set('sf-format', searchFilters.format);
  set('sf-status', searchFilters.status);
  set('sf-min-ep', searchFilters.minEp);
  set('sf-max-ep', searchFilters.maxEp);
  set('sf-year-from', searchFilters.yearFrom);
  set('sf-year-to', searchFilters.yearTo);
  set('sf-season', searchFilters.season);
  document.querySelectorAll('#search-filters .fdrop-select').forEach(syncCustomFilterMenu);
  ['genres', 'demographics', 'themes'].forEach(kind => updateMultiFilterButton(kind));
  const panel = document.getElementById('search-filters');
  if (panel) panel.hidden = !searchFiltersOpen;
  const btn = document.getElementById('search-adv-toggle');
  if (btn) {
    btn.setAttribute('aria-expanded', String(searchFiltersOpen));
    btn.classList.toggle('is-open', searchFiltersOpen);
  }
}

function readSearchFilterControls() {
  const get = id => {
    const el = document.getElementById(id);
    return el ? String(el.value || '') : '';
  };
  searchFilters.sort = get('sf-sort') || 'relevance';
  searchFilters.rating = showAdultContent() ? (get('sf-rating') || 'safe') : 'safe';
  searchFilters.format = get('sf-format') || 'any';
  searchFilters.status = get('sf-status') || 'any';
  searchFilters.minEp = get('sf-min-ep').trim();
  searchFilters.maxEp = get('sf-max-ep').trim();
  searchFilters.yearFrom = get('sf-year-from').trim();
  searchFilters.yearTo = get('sf-year-to').trim();
  searchFilters.season = get('sf-season') || 'any';
}

function hasActiveSearchFilters() {
  const d = DEFAULT_SEARCH_FILTERS;
  return (
    searchFilters.sort !== d.sort ||
    searchFilters.rating !== d.rating ||
    searchFilters.format !== d.format ||
    searchFilters.status !== d.status ||
    searchFilters.minEp !== d.minEp ||
    searchFilters.maxEp !== d.maxEp ||
    searchFilters.yearFrom !== d.yearFrom ||
    searchFilters.yearTo !== d.yearTo ||
    searchFilters.season !== d.season ||
    searchFilters.genres.length > 0 ||
    searchFilters.demographics.length > 0 ||
    searchFilters.themes.length > 0
  );
}

window.__hasActiveSearchState = function hasActiveSearchState() {
  return !!(
    (searchInput && searchInput.value.trim()) ||
    hasActiveSearchFilters() ||
    searchFilters.page > 1
  );
};

function setSearchFiltersOpen(open) {
  searchFiltersOpen = !!open;
  const panel = document.getElementById('search-filters');
  if (panel) panel.hidden = !searchFiltersOpen;
  const btn = document.getElementById('search-adv-toggle');
  if (btn) {
    btn.setAttribute('aria-expanded', String(searchFiltersOpen));
    btn.classList.toggle('is-open', searchFiltersOpen);
  }
}

function toggleSearchFilters() {
  setSearchFiltersOpen(!searchFiltersOpen);
  try {
    window.localStorage.setItem('elsnime_search_filters_open', searchFiltersOpen ? '1' : '0');
  } catch (_) {}
}

function onSearchFilterChange(event) {
  readSearchFilterControls();
  clearTimeout(searchFilterTimer);
  const target = event && event.target;
  if (target && target.tagName === 'SELECT') {
    searchFilters.page = 1;
    loadBrowse();
  } else {
    searchFilterTimer = setTimeout(() => {
      searchFilters.page = 1;
      loadBrowse();
    }, 220);
  }
}

function resetSearchFilters() {
  clearTimeout(searchFilterTimer);
  const q = searchInput ? searchInput.value.trim() : '';
  // Filter reset keeps the text query, like resetting filters on a search page.
  searchFilters = cloneSearchFilters(DEFAULT_SEARCH_FILTERS);
  if (q) searchInput.value = q;
  updateSearchClear();
  syncSearchFilterControls();
  loadBrowse();
}

function readPositiveInt(value) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function hasInvalidFilterRange() {
  const minEp = readPositiveInt(searchFilters.minEp);
  const maxEp = readPositiveInt(searchFilters.maxEp);
  if (minEp && maxEp && minEp > maxEp) return true;
  const fromYear = readPositiveInt(searchFilters.yearFrom);
  const toYear = readPositiveInt(searchFilters.yearTo);
  if (fromYear && toYear && fromYear > toYear) return true;
  return false;
}

function buildBrowsePath() {
  const parts = [];
  const add = (key, value) => {
    if (value === '' || value == null) return;
    parts.push(key + '=' + encodeURIComponent(String(value)));
  };
  const q = searchInput ? searchInput.value.trim() : '';
  const selected = searchFilters.genres.concat(searchFilters.demographics, searchFilters.themes);
  if (q) add('q', q);
  if (selected.length) add('tags', selected.join(','));
  if (searchFilters.format !== 'any') add('format', searchFilters.format);
  if (searchFilters.status !== 'any') add('status', searchFilters.status);
  const minEp = readPositiveInt(searchFilters.minEp);
  const maxEp = readPositiveInt(searchFilters.maxEp);
  const fromYear = readPositiveInt(searchFilters.yearFrom);
  const toYear = readPositiveInt(searchFilters.yearTo);
  if (minEp) add('min_ep', minEp);
  if (maxEp) add('max_ep', maxEp);
  if (fromYear) add('year_from', fromYear);
  if (toYear) add('year_to', toYear);
  if (searchFilters.season !== 'any') add('season', searchFilters.season);
  add('sort', searchFilters.sort);
  add('page', searchFilters.page);
  if (searchFilters.rating === 'all' && showAdultContent()) add('adult', 'on');
  return '/api/browse?' + parts.join('&');
}

// True when any filter beyond a plain text query is active. A plain query is
// sent to the active source's own search; filtered browsing uses AniList.
function hasActiveBrowseFilters() {
  const f = searchFilters;
  return f.genres.length > 0 || f.demographics.length > 0 || f.themes.length > 0 ||
    f.format !== 'any' || f.status !== 'any' || f.season !== 'any' ||
    f.sort !== 'relevance' || f.page > 1 ||
    !!readPositiveInt(f.minEp) || !!readPositiveInt(f.maxEp) ||
    !!readPositiveInt(f.yearFrom) || !!readPositiveInt(f.yearTo);
}

function searchRowHTML(r, highlight) {
  const al = r.anilist || {};
  const title = searchCardTitle(r);
  const img = escapeHTML(lowPosterUrl(r.anilist, r.thumbnail, true));
  const meta = searchItemMeta(r);
  const parts = [];
  if (meta.format) parts.push(`<span>${escapeHTML(meta.format.toUpperCase())}</span>`);
  if (meta.year) parts.push(`<span>${escapeHTML(String(meta.year))}</span>`);
  if (meta.status) {
    parts.push(`<span class="srow-status srow-status--${meta.statusKey}">${escapeHTML(meta.status)}</span>`);
  }
  if (meta.eps) parts.push(`<span>${escapeHTML(String(meta.eps))} EP</span>`);
  if (meta.score) parts.push(`<span class="srow-rating">★ ${escapeHTML((meta.score / 10).toFixed(1))}</span>`);
  const metaHTML = parts.join('<span class="srow-dot" aria-hidden="true"></span>');
  const description = plainText(al.description || r.description || r.synopsis || '');
  const genres = cardGenres(r);
  const cardId = registerSearchCard(r);
  const action = r.id ? `openCatalogCard('${cardId}')` : `openByTitle('${cardId}')`;
  return `<div class="srow" role="button" tabindex="0" onclick="${action}" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();this.click();}">
    <div class="srow-poster">${img ? `<img src="${img}" alt="${escapeHTML(title)}" loading="lazy" decoding="async" onerror="posterFallback(this)">` : ''}</div>
    <div class="srow-body">
      <div class="srow-title">${highlightTitle(title, highlight)}</div>
      ${metaHTML ? `<div class="srow-meta">${metaHTML}</div>` : ''}
      ${description ? `<p class="srow-desc">${escapeHTML(description)}</p>` : ''}
      ${genres.length ? `<div class="srow-foot">${escapeHTML(genres.slice(0, 4).join(' · '))}</div>` : ''}
    </div>
  </div>`;
}

function searchSkeletonHTML() {
  if (searchViewMode === 'grid') return skeletonGridHTML(8);
  const rows = Array(6).fill(
    '<div class="srow srow--skeleton">' +
      '<div class="srow-poster skeleton"></div>' +
      '<div class="srow-body">' +
        '<div class="skeleton skeleton-line" style="width:45%"></div>' +
        '<div class="skeleton skeleton-line" style="width:65%"></div>' +
        '<div class="skeleton skeleton-line" style="width:92%"></div>' +
        '<div class="skeleton skeleton-line" style="width:78%"></div>' +
      '</div>' +
    '</div>'
  ).join('');
  return '<div class="search-list">' + rows + '</div>';
}

function updateSearchViewToggle() {
  const listBtn = document.getElementById('search-view-list');
  const gridBtn = document.getElementById('search-view-grid');
  if (listBtn) {
    const on = searchViewMode === 'list';
    listBtn.classList.toggle('is-active', on);
    listBtn.setAttribute('aria-pressed', String(on));
  }
  if (gridBtn) {
    const on = searchViewMode === 'grid';
    gridBtn.classList.toggle('is-active', on);
    gridBtn.setAttribute('aria-pressed', String(on));
  }
}

function setSearchViewMode(mode) {
  searchViewMode = mode === 'grid' ? 'grid' : 'list';
  try { window.localStorage.setItem('elsnime_search_view', searchViewMode); } catch (_) {}
  updateSearchViewToggle();
  if (browseLoaded) renderSearchResults();
}

function setResultsNote(text, show) {
  const note = document.getElementById('search-results-note');
  if (!note) return;
  note.textContent = show ? text : '';
  note.hidden = !show;
}

function renderSearchEmpty(title, hint, actionLabel, actionCall) {
  const el = document.getElementById('search-results');
  if (!el) return;
  el.innerHTML =
    '<div class="empty"><div class="empty-icon">' +
    '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>' +
    '</div>' + title +
    `<div class="empty-hint">${hint}</div>` +
    `<button type="button" class="empty-action" onclick="${actionCall}">${actionLabel}</button></div>`;
}

function renderSearchFailure(message) {
  const el = document.getElementById('search-results');
  if (!el) return;
  const count = document.getElementById('results-count');
  if (count) count.textContent = '0 items';
  const pager = document.getElementById('search-pager');
  if (pager) { pager.hidden = true; pager.innerHTML = ''; }
  updateSearchViewToggle();
  const text = escapeHTML(message || 'network request failed');
  el.innerHTML =
    `<div class="empty"><div class="empty-icon">!</div>Search failed: ${text}` +
    '<div class="empty-hint">Check your connection and try again.</div>' +
    '<button type="button" class="empty-action" onclick="retrySearch()">Try again</button></div>';
}

function retrySearch() {
  loadBrowse(true);
}

function renderSearchPager() {
  const el = document.getElementById('search-pager');
  if (!el) return;
  const last = Math.max(1, browseLastPage);
  if (!browseResults.length || last <= 1) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  const cur = Math.min(last, Math.max(1, searchFilters.page));
  const pageWindow = window.matchMedia('(max-width: 420px)').matches ? 3 : 7;
  const before = Math.floor(pageWindow / 2);
  let start = Math.max(1, cur - before);
  let end = Math.min(last, start + pageWindow - 1);
  start = Math.max(1, end - pageWindow + 1);
  let html = `<button type="button" class="npager__btn" onclick="goToSearchPage(${cur - 1})" aria-label="Previous page"${cur <= 1 ? ' disabled' : ''}>‹</button>`;
  for (let p = start; p <= end; p++) {
    html += `<button type="button" class="npager__num${p === cur ? ' is-active' : ''}" onclick="goToSearchPage(${p})"${p === cur ? ' aria-current="page"' : ''}>${p}</button>`;
  }
  html += `<button type="button" class="npager__btn" onclick="goToSearchPage(${cur + 1})" aria-label="Next page"${(!browseHasNext && cur >= last) ? ' disabled' : ''}>›</button>`;
  el.innerHTML = html;
  el.hidden = false;
}

function goToSearchPage(page) {
  const last = Math.max(1, browseLastPage);
  const next = Math.min(last, Math.max(1, Number(page) || 1));
  if (next === searchFilters.page) return;
  searchFilters.page = next;
  const main = document.getElementById('main');
  if (main) main.scrollTop = 0;
  loadBrowse();
}

function renderSearchResults() {
  updateSearchViewToggle();
  const count = document.getElementById('results-count');
  if (count) count.textContent = `${browseTotal.toLocaleString()} ${browseTotal === 1 ? 'item' : 'items'}`;
  const el = document.getElementById('search-results');
  if (!el) return;
  if (!browseResults.length) {
    const filtersActive = hasActiveSearchFilters() || searchFilters.page > 1;
    const query = searchInput ? searchInput.value.trim() : '';
    if (filtersActive) {
      renderSearchEmpty('No results match these filters.', 'Try removing a filter or resetting them.', 'Reset filters', 'resetSearchFilters()');
    } else if (query) {
      renderSearchEmpty('No results found.', 'Try a different spelling or search term.', 'Clear search', 'clearAllFilters()');
    } else {
      renderSearchEmpty('No results found.', 'Try changing the filters or search another title.', 'Reset filters', 'resetSearchFilters()');
    }
    return;
  }
  const highlight = searchInput ? searchInput.value.trim() : '';
  if (searchViewMode === 'grid') {
    el.innerHTML = animeGridHTML(browseResults, '', highlight);
  } else {
    el.innerHTML = '<div class="search-list">' + browseResults.map(r => searchRowHTML(r, highlight)).join('') + '</div>';
  }
}

function matchesLocalFilters(r) {
  const al = r && r.anilist ? r.anilist : {};
  if (searchFilters.format !== 'any' && formatCategory(al.format || r.format || r.type || '') !== searchFilters.format) return false;
  if (searchFilters.status !== 'any' && statusCategory(al.status || r.status || '') !== statusFilterKey(searchFilters.status)) return false;
  if (searchFilters.season !== 'any' && String(al.season || '').toUpperCase() !== searchFilters.season) return false;
  const minEp = readPositiveInt(searchFilters.minEp);
  const maxEp = readPositiveInt(searchFilters.maxEp);
  if (minEp && episodesOf(r) && episodesOf(r) < minEp) return false;
  if (maxEp && (!episodesOf(r) || episodesOf(r) > maxEp)) return false;
  const fromYear = readPositiveInt(searchFilters.yearFrom);
  const toYear = readPositiveInt(searchFilters.yearTo);
  if (fromYear && yearOf(r) && yearOf(r) < fromYear) return false;
  if (toYear && (!yearOf(r) || yearOf(r) > toYear)) return false;
  const selected = searchFilters.genres.concat(searchFilters.demographics, searchFilters.themes).map(anilistTagAlias);
  if (selected.length) {
    const tags = cardGenres(r).map(v => v.toLowerCase());
    if (!selected.every(name => tags.includes(String(name).toLowerCase()))) return false;
  }
  return true;
}

function sortLocalResults(list) {
  const out = list.slice();
  switch (searchFilters.sort) {
    case 'score':
      out.sort((a, b) => scoreOf(b) - scoreOf(a));
      break;
    case 'newest':
      out.sort((a, b) => yearOf(b) - yearOf(a));
      break;
    case 'oldest':
      out.sort((a, b) => (yearOf(a) || Infinity) - (yearOf(b) || Infinity));
      break;
    case 'title':
      out.sort((a, b) => searchCardTitle(a).localeCompare(searchCardTitle(b), undefined, { sensitivity: 'base' }));
      break;
    case 'title_desc':
      out.sort((a, b) => searchCardTitle(b).localeCompare(searchCardTitle(a), undefined, { sensitivity: 'base' }));
      break;
    default:
      break;
  }
  return out;
}

async function loadBrowse(force = false) {
  clearTimeout(queryReloadTimer);
  queryReloadTimer = null;
  const seq = ++browseSeq;
  browseLoaded = true;
  const count = document.getElementById('results-count');
  const el = document.getElementById('search-results');
  const pager = document.getElementById('search-pager');
  if (pager) { pager.hidden = true; pager.innerHTML = ''; }
  setResultsNote('', false);
  updateSearchViewToggle();
  if (hasInvalidFilterRange()) {
    browseResults = [];
    browseTotal = 0;
    browseLastPage = 1;
    browseHasNext = false;
    renderSearchResults();
    renderSearchPager();
    return;
  }
  const path = buildBrowsePath();
  const q = searchInput ? searchInput.value.trim() : '';
  const simpleQuery = !!q && !hasActiveBrowseFilters();
  const cached = force ? null : getCachedBrowse(path);
  if (cached && cached.fresh) {
    if (seq !== browseSeq) return;
    browseResults = filterAdultItems(cached.data.results);
    browseTotal = Number(cached.data.total) || browseResults.length;
    browseLastPage = Math.max(searchFilters.page, Number(cached.data.lastPage) || Math.max(1, Math.ceil(browseTotal / (Number(cached.data.perPage) || 24))));
    browseHasNext = !!cached.data.hasNext;
    if (searchInput && searchInput.value.trim() && browseResults.length) {
      addRecentSearch(searchInput.value.trim());
    }
    renderSearchResults();
    renderSearchPager();
    return;
  }
  if (count) count.textContent = 'Searching…';
  if (el) el.innerHTML = '<div class="section-title searching"><span class="searching-dot"></span>Searching…</div>' + searchSkeletonHTML();
  let data;
  if (simpleQuery) {
    const raw = await api.get(`/api/search?q=${encodeURIComponent(q)}&type=${S.settings.sub_lang || 'sub'}`).catch(() => null);
    // Provider search has no adult query filter, so apply the Safe rating here.
    const results = Array.isArray(raw) && searchFilters.rating === 'safe'
      ? raw.filter(r => !(r && r.anilist && r.anilist.isAdult))
      : raw;
    data = Array.isArray(raw)
      ? { results, total: results.length, page: 1, perPage: results.length || 24, lastPage: 1, hasNext: false }
      : raw;
  } else {
    data = await api.get(path).catch(() => null);
  }
  if (seq !== browseSeq) return;
  if (!data || data.error || !Array.isArray(data.results)) {
    if (cached && cached.data && Array.isArray(cached.data.results)) {
      browseResults = filterAdultItems(cached.data.results);
      browseTotal = Number(cached.data.total) || browseResults.length;
      browseLastPage = Math.max(searchFilters.page, Number(cached.data.lastPage) || 1);
      browseHasNext = !!cached.data.hasNext;
      setResultsNote('Showing saved results — the network request failed.', true);
      renderSearchResults();
      renderSearchPager();
      return;
    }
    let local = null;
    if (q) {
      local = await api.get('/api/search/local?q=' + encodeURIComponent(q) + '&limit=40').catch(() => null);
      if (seq !== browseSeq) return;
    }
    if (Array.isArray(local) && local.length) {
      const filtered = sortLocalResults(filterAdultItems(local).filter(matchesLocalFilters));
      browseResults = filtered;
      browseTotal = filtered.length;
      browseLastPage = 1;
      browseHasNext = false;
      setResultsNote('Saved results only — the network search failed.', true);
      renderSearchResults();
      renderSearchPager();
      return;
    }
    renderSearchFailure(data && data.error ? String(data.error) : 'network request failed');
    return;
  }
  setCachedBrowse(path, data);
  browseResults = filterAdultItems(data.results);
  browseTotal = Number(data.total) || browseResults.length;
  browseLastPage = Math.max(searchFilters.page, Number(data.lastPage) || Math.max(1, Math.ceil(browseTotal / (Number(data.perPage) || 24))));
  browseHasNext = !!data.hasNext;
  if (searchInput && searchInput.value.trim() && browseResults.length) {
    addRecentSearch(searchInput.value.trim());
  }
  renderSearchResults();
  renderSearchPager();
}

// Pick a random, less-known title that still obeys the current search text
// and every active filter (genre, 18+, format, year, status, ...). It looks at
// the tail pages of the filtered result set instead of page 1 (the popular
// titles), so it finds obscure shows rather than the highest rated ones.
let luckyBusy = false;
async function feelingLucky() {
  if (luckyBusy) return;
  if (hasInvalidFilterRange()) {
    showToast('Check the filter ranges first', 'info');
    return;
  }
  luckyBusy = true;
  const btn = document.querySelector('.filter-action[onclick="feelingLucky()"]');
  if (btn) btn.disabled = true;
  const prevPage = searchFilters.page;
  try {
    readSearchFilterControls();
    searchFilters.page = 1;
    const first = await api.get(buildBrowsePath()).catch(() => null);
    if (!first || first.error || !Array.isArray(first.results)) {
      showToast('Could not load results for these filters', 'error');
      return;
    }
    const lastPage = Math.max(1, Number(first.lastPage) || 1);
    // Prefer the last 40% of pages: older / less popular titles.
    const startPage = lastPage > 2 ? Math.max(1, Math.ceil(lastPage * 0.6)) : 1;
    const pickPage = startPage + Math.floor(Math.random() * (lastPage - startPage + 1));
    let pool = filterAdultItems(first.results || []);
    if (pickPage !== 1) {
      searchFilters.page = pickPage;
      const pageData = await api.get(buildBrowsePath()).catch(() => null);
      if (pageData && !pageData.error && Array.isArray(pageData.results)) {
        const pagePool = filterAdultItems(pageData.results);
        if (pagePool.length) pool = pagePool;
      }
    }
    if (!pool.length) {
      showToast('No results match these filters', 'info');
      return;
    }
    const pick = pool[Math.floor(Math.random() * pool.length)];
    openSearchCard(pick);
  } finally {
    searchFilters.page = prevPage;
    luckyBusy = false;
    if (btn) btn.disabled = false;
  }
}

//  Wiring 

window.__ensureSearchResults = function ensureSearchResults() {
  if (!browseLoaded) loadBrowse();
};

// Called when the anime source setting changes: drop source-specific cached
// results and make the Search tab load fresh results for the new source.
window.__onSourceChanged = function onSourceChanged() {
  searchCache.clear();
  browseLoaded = false;
  searchPopSeq++;
  closeSearchPop();
  try {
    window.localStorage.removeItem(SEARCH_CACHE_STORAGE_KEY);
    window.localStorage.removeItem(BROWSE_CACHE_KEY);
  } catch (_) {}
  const active = document.querySelector('.view.active');
  if (active && active.id === 'view-search') loadBrowse(true);
};

window.__refreshSearch = async function refreshSearch() {
  searchCache.clear();
  tagsCacheFresh = false;
  try {
    window.localStorage.removeItem(SEARCH_CACHE_STORAGE_KEY);
    window.localStorage.removeItem(BROWSE_CACHE_KEY);
    window.localStorage.removeItem(TAGS_CACHE_KEY);
  } catch (_) {}
  clearTimeout(searchTimer);
  clearTimeout(queryReloadTimer);
  clearTimeout(searchFilterTimer);
  searchPopSeq++;
  closeSearchPop();
  await loadTags(true);
  await loadBrowse(true);
};

window.__closeSearchFilterPopover = function closeSearchFilterPopover() {
  if (!document.querySelector('.fdrop.is-open')) return false;
  closeAllFilterPopovers();
  return true;
};

window.__initSearch = function initSearch() {
  searchInput = document.getElementById('search-input');
  if (!searchInput) return;
  loadSearchCache();
  const cachedTags = readCachedTags();
  if (cachedTags) {
    genreTags = cachedTags.tags;
    tagsLoaded = true;
    tagsCacheFresh = Date.now() - (cachedTags.at || 0) < TAGS_CACHE_TTL;
    refreshUnsupportedTagNames();
  }
  buildCustomFilterMenus();
  try {
    if (window.localStorage.getItem('elsnime_search_filters_open') === '0') searchFiltersOpen = false;
  } catch (_) {}
  syncSearchFilterControls();
  updateSearchViewToggle();
  renderRecentSearches();
  populateFilterOptions();
  loadTags(false);

  searchInput.addEventListener('input', e => {
    clearTimeout(searchTimer);
    updateSearchClear();
    const q = e.target.value.trim();
    if (!q) {
      searchPopSeq++;
      showRecentSearchPop();
      clearTimeout(queryReloadTimer);
      queryReloadTimer = setTimeout(() => {
        if (!searchInput.value.trim()) {
          searchFilters.page = 1;
          loadBrowse();
        }
      }, 350);
      return;
    }
    searchPopOpen = true;
    startSearchSuggestions(q, false);
  });

  searchInput.addEventListener('focus', () => {
    searchPopOpen = true;
    const q = searchInput.value.trim();
    if (!q) {
      showRecentSearchPop();
      return;
    }
    if (searchPopQuery === q && (searchPopItems.length || searchPopLoading)) {
      renderSearchPop();
      return;
    }
    startSearchSuggestions(q, true);
  });

  searchInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(searchTimer);
      clearTimeout(queryReloadTimer);
      closeSearchPop();
      searchFilters.page = 1;
      loadBrowse();
    } else if (e.key === 'Escape' && isSearchPopOpen()) {
      closeSearchPop();
      e.stopPropagation();
    }
  });

  document.addEventListener('pointerdown', e => {
    if (searchPopOpen) {
      const shell = document.getElementById('search-shell');
      if (shell && !shell.contains(e.target)) closeSearchPop();
    }
    const openWrap = document.querySelector('.fdrop.is-open');
    if (openWrap && !openWrap.contains(e.target)) closeAllFilterPopovers();
  });
};
