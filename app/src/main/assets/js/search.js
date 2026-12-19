//  Search: comix-style instant suggestions, browse grid, and rich results
let searchTimer;
let searchSeq = 0; // bumped on every new search/clear so stale responses are ignored
let searchInput = null;
let searchMode = 'browse'; // 'browse' | 'results'
let currentSearchQuery = '';
let currentSearchTag = '';
let searchRawResults = [];
let searchFilterTimer = null;
let searchFilterOpen = false;
let searchLoading = false;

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
} catch (_) {}

// Short-lived response cache so typing suggestions and pressing Enter reuse the
// same network result instead of firing the request twice.
const SEARCH_CACHE_TTL = 60000;
const searchCache = new Map();

const DEFAULT_SEARCH_FILTERS = {
  sort: 'match',
  format: 'any',
  genre: 'any',
  status: 'any',
  minEp: '',
  maxEp: '',
  yearFrom: '',
  yearTo: '',
};
let searchFilters = { ...DEFAULT_SEARCH_FILTERS };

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
  searchInput.value = q;
  updateSearchClear();
  document.querySelectorAll('.chip.active').forEach(chip => chip.classList.remove('active'));
  closeSearchPop();
  doSearch(q, '', { keepFilters: false });
}

function clearRecentSearches() {
  saveRecentSearches([]);
  renderRecentSearches();
}

function renderRecentSearches() {
  renderSearchPop();
}

// The currently-selected genre chip, if any (used across files so the empty
// search box doesn't lose the active genre filter on navigation/refresh).
function activeGenreChip() {
  return document.querySelector('.chip.active');
}

// Flat 'Genre: X ×' tag above the results, shown for genre-chip searches.
function renderActiveFilter() {
  const el = document.getElementById('active-filter');
  if (!el) return;
  const chip = activeGenreChip();
  const tag = chip ? chip.dataset.genre : (currentSearchTag || '');
  if (tag) {
    el.innerHTML =
      `<span class="active-filter-label">Genre: <strong>${escapeHTML(tag)}</strong></span>` +
      `<button type="button" class="active-filter-clear" onclick="clearGenreFilter()" aria-label="Clear genre filter" title="Clear">×</button>`;
    el.hidden = false;
    return;
  }
  el.hidden = true;
}

function showSearchResultsView(show) {
  const browse = document.getElementById('search-browse-view');
  const results = document.getElementById('search-results-view');
  const top = document.getElementById('search-top');
  const adv = document.getElementById('search-adv-toggle');
  if (browse) browse.hidden = !!show;
  if (results) results.hidden = !show;
  if (top) top.classList.toggle('is-results', !!show);
  if (adv) adv.hidden = !show;
}

// Returns the Search tab to the browse/trending view and forgets any in-flight
// or pending search so a stale response can't render over the fresh state.
function resetSearchToTrending() {
  clearTimeout(searchTimer);
  clearTimeout(searchFilterTimer);
  searchSeq++;
  searchPopSeq++;
  searchMode = 'browse';
  currentSearchQuery = '';
  currentSearchTag = '';
  searchRawResults = [];
  searchLoading = false;
  searchFilters = { ...DEFAULT_SEARCH_FILTERS };
  searchPopOpen = false;
  searchPopQuery = '';
  searchPopItems = [];
  searchPopLoading = false;
  searchPopError = '';
  if (searchInput) searchInput.value = '';
  document.querySelectorAll('.chip.active').forEach(chip => chip.classList.remove('active'));
  syncSearchFilterControls();
  setSearchFiltersOpen(false);
  closeSearchPop();
  updateSearchClear();
  renderRecentSearches();
  const results = document.getElementById('search-results');
  if (results) results.innerHTML = '';
  setResultsNote('', false);
  const count = document.getElementById('results-count');
  if (count) count.textContent = '0 items';
  showSearchResultsView(false);
  const trending = document.getElementById('trending-section');
  if (trending) trending.style.display = 'block';
  loadTrending();
  renderActiveFilter();
}

// Drops the genre filter: un-highlights the chip, hides the tag, and returns
// the Search tab to the browse view. Shared by the × button, chip re-tap,
// and the system back button.
function clearGenreFilter() {
  resetSearchToTrending();
}

// Clears every active filter at once: the text box and any selected genre chip.
function clearAllFilters() {
  resetSearchToTrending();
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
// query in browse mode; in results/genre mode it returns to the browse view.
function clearSearchInput() {
  if (!searchInput) return;
  searchInput.value = '';
  if (searchMode === 'results' || activeGenreChip()) {
    resetSearchToTrending();
  } else {
    clearTimeout(searchTimer);
    searchPopSeq++;
    updateSearchClear();
  }
  // Stay in the box and show recent searches, like comix's clear button.
  showRecentSearchPop();
  searchInput.focus();
}

//  Result metadata helpers 

function searchCardTitle(r) {
  const al = r && r.anilist ? r.anilist : {};
  const t = al.title || {};
  return t.english || t.romaji || t.native || (r && (r.title || r.raw_title)) || 'Unknown';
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
  if (key === 'TV' || key === 'TV_SHORT') return 'TV';
  if (key === 'MOVIE' || key === 'FILM') return 'MOVIE';
  if (key === 'OVA' || key === 'OAD') return 'OVA';
  if (key === 'ONA') return 'ONA';
  if (key === 'SPECIAL') return 'SPECIAL';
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

function statusLabel(value) {
  return ({
    releasing: 'Releasing',
    finished: 'Finished',
    upcoming: 'Upcoming',
    hiatus: 'Hiatus',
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
  const al = r && r.anilist ? r.anilist : {};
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
    ? `<span class="search-pop__thumb"><img src="${img}" alt="" loading="lazy" onerror="this.style.visibility='hidden'"></span>`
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
  doSearch(q, '', { keepFilters: false });
}

function searchCacheKey(q, tag) {
  if (tag) return 'tag:' + String(tag).trim().toLowerCase();
  const lang = S.settings.sub_lang || 'sub';
  return 'q:' + String(q || '').trim().toLowerCase() + '|' + lang;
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
    const title = (al.title && (al.title.english || al.title.romaji)) || r.title || r.raw_title || '';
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

// One shared fetch path for both the instant popup and the results page.
// Local SQLite hits render first through onLocal; the network response then
// replaces/merges them when it arrives.
async function fetchSearchData(q, tag, opts = {}) {
  const force = !!opts.force;
  const isCurrent = typeof opts.isCurrent === 'function' ? opts.isCurrent : () => true;
  const onLocal = typeof opts.onLocal === 'function' ? opts.onLocal : null;
  const key = searchCacheKey(q, tag);
  if (!force) {
    const hit = getSearchCache(key);
    if (hit) return hit;
  }
  const query = tag
    ? `tag=${encodeURIComponent(tag)}`
    : `q=${encodeURIComponent(q)}&type=${S.settings.sub_lang || 'sub'}`;
  // Start the network request now so it runs in parallel with the local index
  // lookup; saved results render without waiting for the network.
  const networkPromise = api.get(`/api/search?${query}`).catch(() => null);
  let local = [];
  if (q && !tag) {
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
  return fetchSearchData(q, '', {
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
  const cached = getSearchCache(searchCacheKey(q, ''));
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

//  Browse by genre: a 2-column grid of genre cards (name + anime count)
const GENRE_CATEGORIES = ['genre', 'demographic', 'theme'];
const GENRE_CATEGORY_LABELS = { genre: 'Genres', demographic: 'Demographics', theme: 'Themes' };
const GENRE_PREVIEW_COUNT = 8;
// MAL genre ids that are inherently adult (Hentai, Erotica). Their cards are
// hidden from the browse grid while "Show 18+ content" is off.
const ADULT_GENRE_IDS = new Set([12, 49]);
let genreTags = [];
let genreBrowseExpanded = false;
let genreAdultState = null;

function genreCardHTML(tag) {
  const count = tag.count > 0 ? `<span class="genre-count">${tag.count}</span>` : '';
  return `<button type="button" class="chip genre-card" data-genre="${escapeHTML(tag.name)}">` +
    `<span class="genre-name">${escapeHTML(tag.name)}</span>${count}</button>`;
}

function renderGenreGrid() {
  const grid = document.getElementById('genre-grid');
  if (!grid) return;
  // Keep the active filter across re-renders (the toggle rebuilds the grid).
  const activeChip = activeGenreChip();
  const prevActive = activeChip ? activeChip.dataset.genre : null;
  const adult = showAdultContent();
  genreAdultState = adult;
  const tags = adult
    ? genreTags
    : genreTags.filter(t => !ADULT_GENRE_IDS.has(Number(t.id)));
  const byCat = {};
  GENRE_CATEGORIES.forEach(cat => (byCat[cat] = []));
  tags.forEach(tag => {
    const cat = GENRE_CATEGORIES.includes(tag.category) ? tag.category : 'genre';
    byCat[cat].push(tag);
  });
  GENRE_CATEGORIES.forEach(cat => byCat[cat].sort((a, b) => (b.count || 0) - (a.count || 0)));
  // No point in a "Show all" toggle when there's nothing beyond the preview.
  const toggle = document.getElementById('browse-toggle');
  if (toggle) {
    toggle.hidden = tags.length <= GENRE_PREVIEW_COUNT;
    toggle.textContent = genreBrowseExpanded ? 'Show less' : 'Show all';
  }
  let html;
  if (genreBrowseExpanded) {
    html = GENRE_CATEGORIES
      .filter(cat => byCat[cat].length)
      .map(cat =>
        `<div class="genre-group-label">${GENRE_CATEGORY_LABELS[cat]}</div>` + byCat[cat].map(genreCardHTML).join('')
      )
      .join('');
  } else {
    html = byCat.genre.slice(0, GENRE_PREVIEW_COUNT).map(genreCardHTML).join('');
  }
  grid.innerHTML = html;
  grid.querySelectorAll('.chip').forEach(chip => {
    bindGenreChip(chip);
    if (chip.dataset.genre === prevActive) chip.classList.add('active');
  });
}

// Settings > Mature content changes what the Search tab may show. Rebuild the
// genre list and re-filter open results when the user returns to Search.
window.__syncSearchContent = function syncSearchContent() {
  const adult = showAdultContent();
  if (genreAdultState === adult) return;
  genreAdultState = adult;
  if (genreTags.length) {
    renderGenreGrid();
    populateFilterGenres();
  }
  if (searchMode === 'results' && searchRawResults.length) applySearchFiltersAndRender();
};

// "Show all" toggles between just the main genres and the full grouped list
// (genres + demographics + themes).
function toggleGenreBrowse() {
  genreBrowseExpanded = !genreBrowseExpanded;
  renderGenreGrid();
}

function populateFilterGenres() {
  const sel = document.getElementById('sf-genre');
  if (!sel) return;
  const tags = showAdultContent()
    ? genreTags
    : genreTags.filter(t => !ADULT_GENRE_IDS.has(Number(t.id)));
  const names = [...new Set(tags.map(t => t.name).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
  const previous = searchFilters.genre || 'any';
  sel.innerHTML = '<option value="any">Any</option>' +
    names.map(name => `<option value="${escapeHTML(name)}">${escapeHTML(name)}</option>`).join('');
  sel.value = [...sel.options].some(o => o.value === previous) ? previous : 'any';
  searchFilters.genre = sel.value;
}

async function loadTags(force = false) {
  const grid = document.getElementById('genre-grid');
  if (!grid || (!force && grid.dataset.loaded)) return;
  const tags = await api.get('/api/tags').catch(() => []);
  if (!Array.isArray(tags) || !tags.length) return;
  genreTags = tags;
  grid.dataset.loaded = 'true';
  const section = document.getElementById('browse-section');
  if (section) section.hidden = false;
  renderGenreGrid();
  populateFilterGenres();
}

//  Advanced filters + results 

function syncSearchFilterControls() {
  const set = (id, value) => {
    const el = document.getElementById(id);
    if (el) el.value = value == null ? '' : value;
  };
  set('sf-sort', searchFilters.sort);
  set('sf-format', searchFilters.format);
  set('sf-genre', searchFilters.genre);
  set('sf-status', searchFilters.status);
  set('sf-min-ep', searchFilters.minEp);
  set('sf-max-ep', searchFilters.maxEp);
  set('sf-year-from', searchFilters.yearFrom);
  set('sf-year-to', searchFilters.yearTo);
}

function readSearchFilterControls() {
  const get = id => {
    const el = document.getElementById(id);
    return el ? String(el.value || '') : '';
  };
  searchFilters.sort = get('sf-sort') || 'match';
  searchFilters.format = get('sf-format') || 'any';
  searchFilters.genre = get('sf-genre') || 'any';
  searchFilters.status = get('sf-status') || 'any';
  searchFilters.minEp = get('sf-min-ep').trim();
  searchFilters.maxEp = get('sf-max-ep').trim();
  searchFilters.yearFrom = get('sf-year-from').trim();
  searchFilters.yearTo = get('sf-year-to').trim();
}

function hasActiveSearchFilters() {
  return Object.keys(DEFAULT_SEARCH_FILTERS).some(key => searchFilters[key] !== DEFAULT_SEARCH_FILTERS[key]);
}

function setSearchFiltersOpen(open) {
  searchFilterOpen = !!open;
  const panel = document.getElementById('search-filters');
  if (panel) panel.hidden = !searchFilterOpen;
  const btn = document.getElementById('search-adv-toggle');
  if (btn) {
    btn.setAttribute('aria-expanded', String(searchFilterOpen));
    btn.classList.toggle('is-open', searchFilterOpen);
  }
}

function toggleSearchFilters() {
  setSearchFiltersOpen(!searchFilterOpen);
}

function onSearchFilterChange(event) {
  readSearchFilterControls();
  clearTimeout(searchFilterTimer);
  const target = event && event.target;
  if (target && target.tagName === 'SELECT') {
    applySearchFiltersAndRender();
  } else {
    searchFilterTimer = setTimeout(applySearchFiltersAndRender, 180);
  }
}

function resetSearchFilters() {
  clearTimeout(searchFilterTimer);
  searchFilters = { ...DEFAULT_SEARCH_FILTERS };
  syncSearchFilterControls();
  applySearchFiltersAndRender();
}

function filterAndSortSearchResults(base) {
  let list = base.slice();
  const f = searchFilters;
  if (f.format !== 'any') {
    list = list.filter(r => {
      const al = r.anilist || {};
      return formatCategory(al.format || r.format || r.type || '') === f.format;
    });
  }
  if (f.status !== 'any') {
    list = list.filter(r => {
      const al = r.anilist || {};
      return statusCategory(al.status || r.status || '') === f.status;
    });
  }
  if (f.genre !== 'any') {
    const wanted = f.genre.toLowerCase();
    list = list.filter(r => cardGenres(r).some(n => n.toLowerCase() === wanted));
  }
  const minEp = parseInt(f.minEp, 10);
  if (Number.isFinite(minEp) && minEp > 0) list = list.filter(r => episodesOf(r) >= minEp);
  const maxEp = parseInt(f.maxEp, 10);
  if (Number.isFinite(maxEp) && maxEp > 0) list = list.filter(r => episodesOf(r) > 0 && episodesOf(r) <= maxEp);
  const fromYear = parseInt(f.yearFrom, 10);
  if (Number.isFinite(fromYear) && fromYear > 0) list = list.filter(r => yearOf(r) >= fromYear);
  const toYear = parseInt(f.yearTo, 10);
  if (Number.isFinite(toYear) && toYear > 0) list = list.filter(r => yearOf(r) > 0 && yearOf(r) <= toYear);

  switch (f.sort) {
    case 'score':
      list.sort((a, b) => scoreOf(b) - scoreOf(a));
      break;
    case 'newest':
      list.sort((a, b) => yearOf(b) - yearOf(a));
      break;
    case 'oldest':
      list.sort((a, b) => {
        const ya = yearOf(a) || Infinity;
        const yb = yearOf(b) || Infinity;
        return ya - yb;
      });
      break;
    case 'title':
      list.sort((a, b) => searchCardTitle(a).localeCompare(searchCardTitle(b), undefined, { sensitivity: 'base' }));
      break;
    case 'episodes':
      list.sort((a, b) => episodesOf(b) - episodesOf(a));
      break;
    default:
      break;
  }
  return list;
}

function searchRowHTML(r, highlight) {
  const al = r.anilist || {};
  const title = searchCardTitle(r);
  const img = escapeHTML(lowPosterUrl(r.anilist, r.thumbnail));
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
    <div class="srow-poster">${img ? `<img src="${img}" alt="${escapeHTML(title)}" loading="lazy" onerror="this.style.visibility='hidden'">` : ''}</div>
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
  if (searchMode === 'results' && searchRawResults.length) applySearchFiltersAndRender();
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
  updateSearchViewToggle();
  const text = escapeHTML(message || 'network request failed');
  el.innerHTML =
    `<div class="empty"><div class="empty-icon">!</div>Search failed: ${text}` +
    '<div class="empty-hint">Check your connection and try again.</div>' +
    '<button type="button" class="empty-action" onclick="retrySearch()">Try again</button></div>';
}

function retrySearch() {
  if (currentSearchTag) {
    doSearch('', currentSearchTag, { keepFilters: true, force: true });
  } else if (currentSearchQuery) {
    doSearch(currentSearchQuery, '', { keepFilters: true, force: true });
  }
}

function applySearchFiltersAndRender() {
  const el = document.getElementById('search-results');
  if (!el) return;
  updateSearchViewToggle();
  // Keep the loading skeleton and "Searching…" count while the request is
  // in flight (e.g. a filter change before the first results arrive).
  if (searchLoading && !searchRawResults.length) return;
  const count = document.getElementById('results-count');
  const base = filterAdultItems(searchRawResults);
  const visible = filterAndSortSearchResults(base);
  if (count) count.textContent = `${visible.length.toLocaleString()} ${visible.length === 1 ? 'item' : 'items'}`;

  if (!searchRawResults.length) {
    renderSearchEmpty('No results found.', 'Try a different spelling, or browse by genre below.', 'Clear search', 'clearAllFilters()');
    return;
  }
  if (!visible.length) {
    if (hasActiveSearchFilters()) {
      renderSearchEmpty('No results match these filters.', 'Try removing a filter or resetting them.', 'Reset filters', 'resetSearchFilters()');
    } else {
      renderSearchEmpty('No results found.', 'Try a different spelling, or browse by genre below.', 'Clear search', 'clearAllFilters()');
    }
    return;
  }
  const highlight = currentSearchTag ? '' : currentSearchQuery;
  if (searchViewMode === 'grid') {
    el.innerHTML = animeGridHTML(visible, '', highlight);
  } else {
    el.innerHTML = '<div class="search-list">' + visible.map(r => searchRowHTML(r, highlight)).join('') + '</div>';
  }
}

async function doSearch(q, tag = '', opts = {}) {
  q = String(q == null ? '' : q).trim();
  tag = String(tag == null ? '' : tag).trim();
  if (!q && !tag) return;
  clearTimeout(searchTimer);
  clearTimeout(searchFilterTimer);
  closeSearchPop();
  const seq = ++searchSeq;
  searchLoading = true;
  searchMode = 'results';
  currentSearchQuery = q;
  currentSearchTag = tag;
  if (!tag) document.querySelectorAll('.chip.active').forEach(chip => chip.classList.remove('active'));
  if (!opts.keepFilters) {
    searchFilters = { ...DEFAULT_SEARCH_FILTERS };
    syncSearchFilterControls();
    setSearchFiltersOpen(false);
  }
  if (searchInput) searchInput.value = tag ? '' : q;
  updateSearchClear();
  showSearchResultsView(true);
  renderActiveFilter();
  setResultsNote('', false);
  searchRawResults = [];
  const resultsEl = document.getElementById('search-results');
  if (resultsEl) {
    resultsEl.innerHTML =
      '<div class="section-title searching"><span class="searching-dot"></span>Searching…</div>' +
      searchSkeletonHTML();
  }
  const count = document.getElementById('results-count');
  if (count) count.textContent = 'Searching…';
  updateSearchViewToggle();

  const data = await fetchSearchData(q, tag, {
    force: !!opts.force,
    isCurrent: () => seq === searchSeq,
    onLocal: local => {
      if (seq !== searchSeq) return;
      searchRawResults = local;
      applySearchFiltersAndRender();
    },
  });
  if (seq !== searchSeq) return;
  searchLoading = false;
  searchRawResults = data.results;
  // Only record queries that actually matched something.
  if (q && data.results.length) addRecentSearch(q);
  if (data.failed && !data.results.length) {
    renderSearchFailure(data.error);
    return;
  }
  setResultsNote(data.failed && data.hasLocal ? 'Saved results only — the network search failed.' : '', !!(data.failed && data.hasLocal));
  applySearchFiltersAndRender();
}

//  Wiring 

function bindGenreChip(chip) {
  chip.addEventListener('click', () => {
    const genre = chip.dataset.genre;
    const wasActive = chip.classList.contains('active');
    document.querySelectorAll('.chip.active').forEach(active => active.classList.remove('active'));
    if (wasActive) {
      clearGenreFilter();
      return;
    }
    chip.classList.add('active');
    clearTimeout(searchTimer);
    closeSearchPop();
    if (searchInput) searchInput.value = '';
    updateSearchClear();
    renderActiveFilter();
    const trending = document.getElementById('trending-section');
    if (trending) trending.style.display = 'none';
    doSearch('', genre, { keepFilters: false });
  });
}

// Wire the search box, suggestions, filter controls and genre chips. Runs from
// boot() once the UI partials are injected, so the elements exist.
window.__initSearch = function initSearch() {
  searchInput = document.getElementById('search-input');
  if (!searchInput) return;
  updateSearchViewToggle();
  syncSearchFilterControls();
  renderRecentSearches();

  searchInput.addEventListener('input', e => {
    clearTimeout(searchTimer);
    updateSearchClear();
    const q = e.target.value.trim();
    if (!q) {
      if (searchMode === 'results' || activeGenreChip()) resetSearchToTrending();
      else searchPopSeq++;
      showRecentSearchPop();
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
      const q = e.target.value.trim();
      if (q) doSearch(q, '', { keepFilters: false });
    } else if (e.key === 'Escape' && isSearchPopOpen()) {
      closeSearchPop();
      e.stopPropagation();
    }
  });

  document.addEventListener('pointerdown', e => {
    if (!searchPopOpen) return;
    const shell = document.getElementById('search-shell');
    if (shell && !shell.contains(e.target)) closeSearchPop();
  });

  document.querySelectorAll('.chip').forEach(bindGenreChip);
};
