//  Core: Toast system, app state, navigation, API bridge, settings 
// Settings persist through /api/settings (SQLite on Android);
// the old localStorage mirror layer was dropped — Java owns the data.

//  Toast System 
function showToast(message, type = 'info', duration = 3000) {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  let iconSvg = '';
  if (type === 'success') {
    iconSvg = '<svg class="toast-icon" viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"></polyline></svg>';
  } else if (type === 'error') {
    iconSvg = '<svg class="toast-icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"></circle><line x1="15" y1="9" x2="9" y2="15"></line><line x1="9" y1="9" x2="15" y2="15"></line></svg>';
  } else {
    iconSvg = '<svg class="toast-icon" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>';
  }
  toast.innerHTML = `${iconSvg}<span>${message}</span>`;
	container.appendChild(toast);
	// Toasts overlap in one spot, so keep only the three newest on screen.
	while (container.children.length > 3) {
	  container.firstElementChild.remove();
	}
	setTimeout(() => {
		toast.classList.add('out');
		setTimeout(() => toast.remove(), 300);
	}, duration);
}

//  Confirmation dialog 
// window.confirm() is a silent no-op inside the Android WebView (the app's
// WebChromeClient cancels JS dialogs, so the call just returns false), which
// made the settings Clear-history / Reset buttons do nothing. Destructive
// actions now use this in-app dialog instead — it works identically in the
// WebView and in dev.
let confirmResolve = null;
let confirmPrevFocus = null;
const CONFIRM_ICONS = {
	danger: '<svg viewBox="0 0 24 24"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>',
	action: '<svg viewBox="0 0 24 24"><polyline points="20 6 9 17 4 12"></polyline></svg>',
};

function showConfirm({ title = 'Are you sure?', message = '', confirmLabel = 'Confirm', danger = false } = {}) {
	const modal = document.getElementById('confirm-modal');
	if (!modal) return Promise.resolve(false);
	document.getElementById('confirm-title').textContent = title;
	document.getElementById('confirm-message').textContent = message;
	const ok = document.getElementById('confirm-ok');
	ok.classList.toggle('danger-btn', danger);
	ok.classList.toggle('confirm-btn', !danger);
	document.getElementById('confirm-ok-label').textContent = confirmLabel;
	document.querySelector('.confirm-ok-icon').innerHTML = danger ? CONFIRM_ICONS.danger : CONFIRM_ICONS.action;
	confirmPrevFocus = document.activeElement;
	modal.hidden = false;
	// Focus the least destructive choice: Cancel for destructive actions, the
	// confirm button otherwise, so Enter never trips a destructive action.
	(danger ? document.getElementById('confirm-cancel') : ok).focus();
	return new Promise(resolve => { confirmResolve = resolve; });
}

function closeConfirm(result) {
	const modal = document.getElementById('confirm-modal');
	if (!modal || modal.hidden) return;
	modal.hidden = true;
	if (confirmResolve) {
		const settle = confirmResolve;
		confirmResolve = null;
		settle(!!result);
	}
	// Return focus to the button that opened the dialog (a11y).
	if (confirmPrevFocus && typeof confirmPrevFocus.focus === 'function') {
		confirmPrevFocus.focus();
	}
	confirmPrevFocus = null;
}

//  Mature content consent  
// Enabling Settings > Content > Mature content is gated behind an explicit
// acknowledgement popup: the user confirms they take responsibility (the
// disclaimer text lives in overlays.html) or the toggle reverts without
// saving. Same in-app modal mechanics as showConfirm/closeConfirm.
let adultWarningResolve = null;
let adultWarningPrevFocus = null;

function showAdultWarning() {
	const modal = document.getElementById('adult-warning-modal');
	if (!modal) return Promise.resolve(false);
	adultWarningPrevFocus = document.activeElement;
	modal.hidden = false;
	// Focus the least destructive choice so Enter never trips the consent.
	document.getElementById('adult-warning-cancel').focus();
	return new Promise(resolve => { adultWarningResolve = resolve; });
}

function closeAdultWarning(result) {
	const modal = document.getElementById('adult-warning-modal');
	if (!modal || modal.hidden) return;
	modal.hidden = true;
	if (adultWarningResolve) {
		const settle = adultWarningResolve;
		adultWarningResolve = null;
		settle(!!result);
	}
	// Return focus to the toggle that opened the dialog (a11y).
	if (adultWarningPrevFocus && typeof adultWarningPrevFocus.focus === 'function') {
		adultWarningPrevFocus.focus();
	}
	adultWarningPrevFocus = null;
}

//  State  
const S = {
  anime:       null,
  episodes:    [],
  translation: 'sub',
  currentEp:   null,
  mpv:         { available: false, cli: false, app: false },
  settings:    {},
  history:     [],
  catalogCards: {},
};
let catalogCardId = 0;
let progressSaveState = { at: 0, progress: 0 };
const systemThemeQuery = window.matchMedia('(prefers-color-scheme: dark)');

//  Navigation 
const viewStack = [];
// Active You-page destination: the hub (default, History shown inline) or one
// of the sub-pages (downloads | watchlater | history | settings)
let librarySection = 'hub';

function showView(name) {
  const prevActive = document.querySelector('.view.active');
  const prevName = prevActive ? prevActive.id.replace('view-', '') : '';
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
  const targetView = document.getElementById('view-' + name);
  if (targetView) targetView.classList.add('active');
  const navBtn = document.getElementById('nav-' + name);
  if (navBtn) navBtn.classList.add('active');
  // Leaving the player tears the stream down so it stops downloading data.
  if (prevName === 'player' && name !== 'player') stopPlayback();
  if (name === 'library') renderLibrarySection(librarySection);
  if (name === 'home') loadHome();
  if (name === 'search') {
    if (window.__syncSearchContent) window.__syncSearchContent();
    renderRecentSearches();
    if (window.__ensureSearchResults) window.__ensureSearchResults();
  }
}

// Switch the active You-page destination (hub or a sub-page). Navigates to
// the You view when called from elsewhere (Home's See all, the bottom nav,
// keyboard shortcuts). When already on the You view, render directly;
// otherwise navigate (whose showView('library') renders the section) so the
// section never fires twice (e.g. two concurrent loadHistory fetches).
function openLibrarySection(name) {
  librarySection = name;
  if (document.querySelector('.view.active') === document.getElementById('view-library')) {
    renderLibrarySection(name);
  } else {
    navigate('library');
  }
}

// Render the You page: the hub (History inline, 1-1 copy of Home's Continue
// Watching, plus shortcut rows) or one of the sub-pages (Downloads / Saved
// for later / History / Settings), which open with a back arrow. Each
// destination opens at the top, like YouTube's tab navigations.
function renderLibrarySection(name) {
  const main = document.getElementById('main');
  if (main) main.scrollTop = 0;
  const hub = document.getElementById('you-hub');
  if (hub) hub.hidden = name !== 'hub';
  ['downloads', 'watchlater', 'following', 'history', 'settings'].forEach(s => {
    const page = document.getElementById('you-page-' + s);
    if (page) page.hidden = s !== name;
  });
  if (name === 'hub') loadContinueWatching(document.getElementById('you-history-section'));
  else if (name === 'downloads') renderDownloads();
  else if (name === 'watchlater') renderWatchLater();
  else if (name === 'following') renderFollowing();
  else if (name === 'history') loadHistory();
  else if (name === 'settings') refreshPillSliders();
}

// Back arrow on a You sub-page: return to the hub (History + shortcuts).
function youBack() {
  librarySection = 'hub';
  renderLibrarySection('hub');
}

//  Following: anime followed for episode notifications
async function renderFollowing() {
  const el = document.getElementById('following-list');
  if (!el) return;
  el.innerHTML = '<div style="color:var(--text-secondary);font-size:14px;padding:20px 0">Loading…</div>';
  try {
    const follows = await api.get('/api/follows');
    if (!Array.isArray(follows) || !follows.length) {
      el.innerHTML = '<div class="empty"><div class="empty-icon"><svg viewBox="0 0 24 24"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path></svg></div>No followed anime yet.<div class="empty-hint">Tap Follow on a series page to get notified when new episodes drop.</div></div>';
      return;
    }
    el.innerHTML = '<div class="watchlater-grid">' + follows.map(f => {
      const aid = String(f.anime_id || '').replace(/'/g, '');
      const eps = f.last_known_eps || '?';
      return `<div class="watchlater-card" onclick="openFollowedAnime('${aid}')">
        <img src="${escapeHTML(shrinkPosterUrl(f.thumbnail, false))}" alt="" loading="lazy" decoding="async" onerror="this.style.background='var(--surface-2)'">
        <button class="watchlater-remove" onclick="event.stopPropagation();unfollowFromList('${aid}')" title="Unfollow" aria-label="Unfollow">
          <svg viewBox="0 0 24 24"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
        </button>
        <div class="watchlater-card-info">
          <div class="watchlater-card-title">${escapeHTML(f.anime_title || 'Unknown')}</div>
          <div style="font-size:11px;color:var(--text-muted);margin-top:2px">${eps} episodes</div>
        </div>
      </div>`;
    }).join('') + '</div>';
  } catch (_) {
    el.innerHTML = '<div class="empty"><div class="empty-icon">!</div>Failed to load followed anime.</div>';
  }
}

async function openFollowedAnime(animeId) {
  const follows = await api.get('/api/follows').catch(() => []);
  const f = Array.isArray(follows) ? follows.find(x => String(x.anime_id) === String(animeId)) : null;
  if (f) {
    let al = null;
    if (f.anilist_json) {
      try { al = JSON.parse(f.anilist_json) || {}; } catch (_) {}
    }
    // Use the saved id (old bare Hianime/AniDB ids route by provider) even
    // when no cached AniList details were stored with the follow.
    const hasPlayableId = animeId && !String(animeId).startsWith('al-');
    if (hasPlayableId || al) {
      openAnime({ id: animeId, title: f.anime_title, thumbnail: f.thumbnail, anilist: al || {} });
      return;
    }
  }
  // No cached details: open instantly with what we have (static skeleton) and
  // search for a playable entry in the background.
  const title = f ? f.anime_title : animeId;
  openAnime({ id: null, title, thumbnail: f ? f.thumbnail : '', anilist: {} });
  const token = openAnimeToken;
  const results = await api.get('/api/search?q=' + encodeURIComponent(title) + '&type=' + (S.settings.sub_lang || 'sub')).catch(() => []);
  if (token !== openAnimeToken || !document.getElementById('view-detail').classList.contains('active')) return;
  if (Array.isArray(results) && results.length) {
    openAnime(results[0]);
  } else {
    showEpisodeError('No AniDB entry could be matched for this title. Try searching for it manually.');
    showToast('Could not find this title on AniDB', 'error');
  }
}

async function unfollowFromList(animeId) {
  try {
    await api.del('/api/follow/' + encodeURIComponent(animeId));
    showToast('Unfollowed', 'success');
    renderFollowing();
  } catch (_) {
    showToast('Failed to unfollow', 'error');
  }
}

// Bottom-nav tabs: jump to a root view and reset the back stack
function navigate(name) {
  viewStack.length = 0;
  showView(name);
}

function pushView(name) {
  const current = document.querySelector('.view.active');
  const curId = current ? current.id.replace('view-', '') : null;
  // Never push the view that is already active (e.g. Next/Previous re-enters player)
  if (curId === name) return;
  if (current) viewStack.push(curId);
  showView(name);
}

function popView() {
  const prev = viewStack.pop() || 'home';
  showView(prev);
}

//  API helpers 
// Android uses the native scraper/database bridge. The browser path remains
// available so this same UI can still be run during development.
let androidRequestId = 0;
const androidRequests = new Map();
window.__androidResponse = (id, payload) => {
  const pending = androidRequests.get(id);
  if (!pending) return;
  androidRequests.delete(id);
  try { pending(JSON.parse(payload)); } catch (_) { pending({}); }
};
function androidRequest(method, path, body) {
  return new Promise(resolve => {
    const id = String(++androidRequestId);
    androidRequests.set(id, resolve);
    window.AndroidApi.request(id, method, path, body ? JSON.stringify(body) : '');
  });
}
const api = {
  get: path => window.AndroidApi ? androidRequest('GET', path) : fetch(path).then(r => r.json()),
  post: (path, body) => window.AndroidApi ? androidRequest('POST', path, body) : fetch(path, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) }).then(r => r.json()),
  del: path => window.AndroidApi ? androidRequest('DELETE', path) : fetch(path, { method:'DELETE' }),
};

// MPV: native AndroidApi call on device (stream fetch + launch in one go);
// dev-mode browsers fall back to /api/stream + /api/mpv endpoints.
// Resolves to { ok, url, raw, type } or { error, url?, raw?, type? } so the
// caller can still fall back to the web player when only MPV fails.
// The stream CDN expects a real browser UA + the embed page as referrer. MPV
// is a separate process that inherits neither the WebView's UA nor any
// referer, so both are passed explicitly here (the scraper stamps the embed
// referrer onto the stream result; see AniDbScraper.stream()).
// Same UA the scraper uses, so the CDN sees an identical fingerprint.
const MPV_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36';
function playInMpvNative(animeId, episode, type) {
  const referer = 'https://anidb.app';
  const title = (S.anime?.anilist?.title?.english || S.anime?.title || 'Anime') + ' - Episode ' + episode;
  if (window.AndroidApi) {
    return new Promise(resolve => {
      const id = String(++androidRequestId);
      androidRequests.set(id, resolve);
      window.AndroidApi.playInMpv(id, String(animeId), title, String(episode), type, referer, MPV_UA);
    });
  }
  return api.get(`/api/stream?id=${encodeURIComponent(animeId)}&episode=${encodeURIComponent(episode)}&type=${type}`)
    .then(stream => {
      if (!stream || !stream.url) return { error: 'No stream available' };
      return api.post('/api/mpv', { url: stream.raw || stream.url, referer: stream.referer || referer, user_agent: MPV_UA, subtitle: stream.subtitleProxy || stream.subtitle || '' })
        .then(res => ({ url: stream.url, raw: stream.raw || stream.url, type: stream.type, ...res }));
    })
    .catch(() => ({ error: 'Failed to launch MPV' }));
}

// Launch mpv with a direct URL — used for downloaded files, which the app
// already serves over the loopback file server, so no stream scraping is
// involved. The referer/UA flags are irrelevant for the local server. mime is
// the container type (video/mp4 or video/mp2t): mpv-android's intent filter
// requires a video/* type when the URL has no file extension.
function playInMpvUrlNative(url, title, mime, subtitle) {
  if (window.AndroidApi) {
    return new Promise(resolve => {
      const id = String(++androidRequestId);
      androidRequests.set(id, resolve);
      window.AndroidApi.playInMpvUrl(id, url, title, mime || 'video/mp4', subtitle || '');
    });
  }
  return api.post('/api/mpv', { url, referer: '', user_agent: '', subtitle: subtitle || '' })
    .then(res => ({ ...(res || {}) }))
    .catch(() => ({ error: 'Failed to launch MPV' }));
}

// Detect mpv on the device: CLI binary (Termux/root) and/or the mpv-android app
function getMpvStatus() {
  if (window.AndroidApi) {
    return new Promise(resolve => {
      const id = String(++androidRequestId);
      androidRequests.set(id, resolve);
      window.AndroidApi.mpvStatus(id);
    });
  }
  // Dev mode: treat mpv as available
  return Promise.resolve({ available: true, cli: true, app: false });
}

//  Shared rendering helpers 

// Treat the literal strings "null" and "undefined" (from stale cache or
// Java optString on JSON null) as no title.
function cleanTitle(value) {
  const s = String(value == null ? '' : value).trim();
  return /^(null|undefined)$/i.test(s) ? '' : s;
}

// Low-data posters: AniList serves covers in sizes — /large/ (~460px, the API's
// extraLarge), /medium/ (~230px, the API's large) and /small/ (~100px, the
// API's medium). Prefer the smaller variants everywhere and shrink old stored
// URLs so saved history/watch-later entries also stop fetching big covers.
function shrinkPosterUrl(url, small) {
  let u = String(url == null ? '' : url);
  if (u.indexOf('/anilistcdn/') === -1) return u;
  if (small) {
    return u.replace('/cover/large/', '/cover/small/').replace('/cover/medium/', '/cover/small/');
  }
  return u.replace('/cover/large/', '/cover/medium/');
}

// A shrunken cover can 404 while the bigger file exists (AniList generates the
// smaller sizes with a delay after a show is added), so a poster can vanish for
// one show only. Step up small -> medium -> large, one try each. Large has no
// bigger file, so a failed large falls through to hiding.
// hide picks what happens then: visibility (default), display, opacity or
// background.
function posterFallback(el, hide) {
  const src = String(el.getAttribute('src') || '');
  if (src.indexOf('/cover/small/') !== -1) {
    el.src = src.replace('/cover/small/', '/cover/medium/');
    return;
  }
  if (src.indexOf('/cover/medium/') !== -1) {
    el.src = src.replace('/cover/medium/', '/cover/large/');
    return;
  }
  if (hide === 'display') el.style.display = 'none';
  else if (hide === 'opacity') el.style.opacity = 0;
  else if (hide === 'background') el.style.background = 'var(--bg-secondary)';
  else el.style.visibility = 'hidden';
}

// Pick the best low-data cover from an AniList object with a fallback URL.
// small = true targets tiny row/list thumbs (~100px), false targets cards and
// detail art (~230px). Never selects extraLarge.
function lowPosterUrl(anilist, fallback, small) {
  const cover = (anilist && anilist.coverImage) || {};
  const url = small
    ? (cover.medium || cover.large || fallback || '')
    : (cover.large || cover.medium || fallback || '');
  return shrinkPosterUrl(url, small);
}

// Escapes text for innerHTML and, when a search term is given, wraps the first
// case-insensitive match in <mark> so search results show why they matched.
function highlightTitle(title, term) {
  const esc = v => String(v == null ? '' : v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const raw = String(title == null ? '' : title);
  if (!term) return esc(raw);
  const idx = raw.toLowerCase().indexOf(String(term).toLowerCase());
  if (idx < 0) return esc(raw);
  return esc(raw.slice(0, idx)) +
    '<mark>' + esc(raw.slice(idx, idx + term.length)) + '</mark>' +
    esc(raw.slice(idx + term.length));
}

function animeCardHTML(r, highlight, rank) {
  const al = r.anilist || {};
  const img = escapeHTML(lowPosterUrl(r.anilist, r.thumbnail));
  const title = al.title?.english || al.title?.romaji || r.title || 'Unknown';
  const metaLeft = al.episodes ? `${al.episodes} eps` : (al.format || '');
  const score = al.averageScore ? `${al.averageScore/10}/10` : '';
  const meta = [metaLeft, score].filter(Boolean).map(escapeHTML);
  // encodeURIComponent intentionally leaves apostrophes untouched; escape
  // them because this value is passed through a single-quoted onclick arg.
  const cardId = 'catalog-' + (++catalogCardId);
  S.catalogCards[cardId] = r;
  // Cards with a playable AniDB id open directly; everything else is resolved
  // by title+format through openByTitle, which keeps the full anilist context.
  const action = r.id ? `openCatalogCard('${cardId}')` : `openByTitle('${cardId}')`;
  const badge = rank ? `<span class="card-rank">#${rank}</span>` : '';
  // No poster URL means no <img>: an empty src would request the page itself
  // and fail, and the card box already has a background colour.
  const poster = img
    ? `<img src="${img}" alt="${escapeHTML(title)}" loading="lazy" decoding="async" onerror="posterFallback(this)">`
    : '';
  return `<div class="anime-card" onclick="${action}">
    <div class="card-poster-wrap">
      ${poster}
      ${badge}
    </div>
    <div class="card-info">
      ${meta.length ? `<div class="card-meta">${meta.join(' · ')}</div>` : ''}
      <div class="card-title">${highlightTitle(title, highlight)}</div>
    </div>
  </div>`;
}

function animeGridHTML(items, title, highlight) {
  const visible = filterAdultItems(items);
  if (!visible.length) return '';
  const head = title ? `<div class="section-head"><div class="section-title">${title}</div></div>` : '';
  return head + '<div class="anime-grid">' +
    visible.map(r => animeCardHTML(r, highlight, 0)).join('') + '</div>';
}

// "Mature content" gate: off by default (Settings > Content). When off,
// results carrying an AniList isAdult flag are dropped from every grid
// (home, search, genre browse). The flag travels on the payload's anilist
// object — added by the scraper to all AniList/Jikan result shapes.
function showAdultContent() {
  return (S.settings.show_adult || DEFAULT_SETTINGS.show_adult) === 'on';
}

function filterAdultItems(items) {
  const list = items || [];
  return showAdultContent() ? list : list.filter(r => !(r.anilist && r.anilist.isAdult));
}

// Discovery feeds (Home rows + the Search tab's default Popular feed) NEVER
// show mature titles, even with "Mature content" enabled: a child opening the
// app lands on these, so they must stay clean regardless of the setting. The
// toggle only widens explicit search/genre browsing. Watch history is
// deliberately exempt — it reflects what the user already chose to watch.
function filterDiscoveryItems(items) {
  const list = items || [];
  return list.filter(r => !(r.anilist && r.anilist.isAdult));
}

// Best available persistent ID for follow/save-for-later. AniDB IDs are
// preferred because the episode-check backend needs them to query AniDB;
// AniList IDs are used as a fallback so titles without an AniDB entry can
// still be saved and followed (notifications are skipped for those).
function bestAnimeId(anime) {
  if (!anime) return null;
  return anime.id || (anime.anilist && anime.anilist.id ? 'al-' + anime.anilist.id : null);
}

function isAnidbId(id) {
  return id && !String(id).startsWith('al-');
}

function skeletonCardsHTML(count) {
  return Array(count).fill('<div class="skeleton skeleton-card"></div>').join('');
}

function skeletonGridHTML(count) {
  return '<div class="anime-grid">' + skeletonCardsHTML(count) + '</div>';
}

function skeletonRailHTML(count) {
  return '<div class="anime-rail">' + skeletonCardsHTML(count) + '</div>';
}

function railNavHTML() {
  return '<div class="rail-nav">' +
    '<button type="button" class="rail-btn" aria-label="Scroll left" disabled onclick="scrollRail(this,-1)">' +
    '<svg viewBox="0 0 24 24"><polyline points="15 18 9 12 15 6"></polyline></svg></button>' +
    '<button type="button" class="rail-btn" aria-label="Scroll right" onclick="scrollRail(this,1)">' +
    '<svg viewBox="0 0 24 24"><polyline points="9 18 15 12 9 6"></polyline></svg></button>' +
    '</div>';
}

// Horizontal poster rails (comix-style): arrows scroll one page at a time and
// turn off at each end.
function scrollRail(btn, dir) {
  const rail = btn.closest('.home-section, #trending-section')?.querySelector('.anime-rail');
  if (rail) rail.scrollBy({ left: dir * rail.clientWidth * 0.8, behavior: 'smooth' });
}

function attachRailNav(rail) {
  if (!rail) return;
  const nav = rail.closest('.home-section, #trending-section')?.querySelector('.rail-nav');
  if (!nav) return;
  const update = () => {
    const btns = nav.querySelectorAll('.rail-btn');
    if (btns[0]) btns[0].disabled = rail.scrollLeft <= 4;
    if (btns[1]) btns[1].disabled = rail.scrollLeft + rail.clientWidth >= rail.scrollWidth - 4;
  };
  rail.addEventListener('scroll', update, { passive: true });
  update();
}

//  Settings 
const DEFAULT_SETTINGS = {
  theme: 'auto',
  source: 'miruro',
  player: 'web',
  sub_lang: 'sub',
  aniskip: 'on',
  show_adult: 'off', // mature content hidden unless the user opts in
  performance_mode: 'auto',
  hw_accel: false,
  quality: '480', // Default playback quality ('auto' lets hls.js pick by bandwidth)
  separate_quality: 'off', // 'on' → independent stream/download quality settings
  stream_quality: '480',
  download_quality: '480',
};

// Effective quality for streaming (hls.js starting level). With "Separate
// stream & download quality" off, both stream and download share 'quality'.
function streamQuality() {
  return (S.settings.separate_quality === 'on' ? S.settings.stream_quality : S.settings.quality)
    || DEFAULT_SETTINGS.stream_quality;
}

// Effective quality for downloads (passed to AndroidApi.startDownload).
// 'auto' means "best available rendition", which the download picker labels
// "Best".
function downloadQuality() {
  return (S.settings.separate_quality === 'on' ? S.settings.download_quality : S.settings.quality)
    || DEFAULT_SETTINGS.download_quality;
}

async function loadSettings() {
  // /api/settings (SQLite on Android) is authoritative — no localStorage layer.
  try {
    const remote = await api.get('/api/settings');
    S.settings = { ...DEFAULT_SETTINGS, ...remote };
  } catch(_) {
    S.settings = { ...DEFAULT_SETTINGS };
  }
  // SQLite stores numeric-looking values as JSON numbers when settings are
  // loaded again. The pill buttons use string data-value attributes, so keep
  // quality values string-normalized for both display and comparisons.
  ['quality', 'stream_quality', 'download_quality'].forEach(key => {
    if (S.settings[key] != null) S.settings[key] = String(S.settings[key]);
  });

  setPillValue('pill-theme',  S.settings.theme    || DEFAULT_SETTINGS.theme);
  setPillValue('pill-source', S.settings.source  || DEFAULT_SETTINGS.source);
  setPillValue('pill-player', S.settings.player   || DEFAULT_SETTINGS.player);
  setPillValue('pill-lang',   S.settings.sub_lang || DEFAULT_SETTINGS.sub_lang);
  setPillValue('pill-aniskip', S.settings.aniskip || DEFAULT_SETTINGS.aniskip);
  setPillValue('pill-adult',  S.settings.show_adult || DEFAULT_SETTINGS.show_adult);
  setPillValue('pill-quality', S.settings.quality || DEFAULT_SETTINGS.quality);
  setPillValue('pill-sep-quality',    S.settings.separate_quality || DEFAULT_SETTINGS.separate_quality);
  setPillValue('pill-stream-quality', S.settings.stream_quality || DEFAULT_SETTINGS.stream_quality);
  setPillValue('pill-download-quality', S.settings.download_quality || DEFAULT_SETTINGS.download_quality);

  applyTheme(S.settings.theme || DEFAULT_SETTINGS.theme);
  syncQualityRows();
  initPillSliders();
}

// Native system theme detection: the Android WebView can't always report
// prefers-color-scheme, so read it straight from Java when available.
function systemIsDark() {
  if (window.AndroidApi && typeof window.AndroidApi.systemTheme === 'function') {
    try { return window.AndroidApi.systemTheme() === 'dark'; } catch (_) {}
  }
  return systemThemeQuery.matches;
}

// Called by Java when the system theme changes (uiMode config change).
window.__systemThemeChanged = () => {
  if ((S.settings.theme || DEFAULT_SETTINGS.theme) === 'auto') applyTheme('auto');
};

function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === 'light') {
    root.style.colorScheme = 'light';
    root.style.setProperty('--bg-primary', '#f2f3f7');
    root.style.setProperty('--surface', '#ffffff');
    root.style.setProperty('--surface-2', '#e9ebf1');
    root.style.setProperty('--bg-hover', 'rgba(0,0,0,0.05)');
    root.style.setProperty('--border', 'rgba(0,0,0,0.1)');
    root.style.setProperty('--track-bg', 'rgba(0,0,0,0.12)');
    root.style.setProperty('--text-primary', '#111318');
    root.style.setProperty('--text-secondary', '#4c5464');
    root.style.setProperty('--text-muted', '#8a93a3');
  } else if (theme === 'auto') {
    applyTheme(systemIsDark() ? 'dark' : 'light');
  } else {
    root.style.colorScheme = 'dark';
    // YouTube-dark palette: neutral blacks/grays, no blue tint.
    root.style.setProperty('--bg-primary', '#0f0f0f');
    root.style.setProperty('--surface', '#212121');
    root.style.setProperty('--surface-2', '#272727');
    root.style.setProperty('--bg-hover', 'rgba(255,255,255,0.1)');
    root.style.setProperty('--border', 'rgba(255,255,255,0.1)');
    root.style.setProperty('--track-bg', 'rgba(255,255,255,0.12)');
    root.style.setProperty('--text-primary', '#f1f1f1');
    root.style.setProperty('--text-secondary', '#aaaaaa');
    root.style.setProperty('--text-muted', '#717171');
  }
}

async function saveSetting(key, value) {
  S.settings[key] = value;
  api.post('/api/settings', { [key]: value }).catch(() => {});
  if (key === 'theme') applyTheme(value);
  showToast('Setting saved', 'success');
}

// Segmented option controls
function initPillSliders() {
  document.querySelectorAll('.pill-slider').forEach(slider => {
    const highlight = slider.querySelector('.pill-highlight');
    const active = slider.querySelector('.pill-option.active');
    if (active) movePillHighlight(highlight, active);
  });
}

async function selectPillOption(btn) {
  const slider = btn.closest('.pill-slider');
  if (!slider) return;
  const setting = slider.dataset.setting;
  const value = btn.dataset.value;
  const buttons = slider.querySelectorAll('.pill-option');
  const highlight = slider.querySelector('.pill-highlight');

  // Enabling mature content requires an explicit consent acknowledgement;
  // cancelling reverts the pill and skips saving.
  if (setting === 'show_adult' && value === 'on') {
    const ok = await showAdultWarning();
    if (!ok) {
      const prev = (S.settings.show_adult || DEFAULT_SETTINGS.show_adult) === 'on' ? 'on' : 'off';
      setPillValue('pill-adult', prev);
      return;
    }
  }

  const prev = S.settings[setting];
  buttons.forEach(b => b.classList.remove('active'));
  btn.classList.add('active');
  movePillHighlight(highlight, btn);
  if (setting === 'theme') applyTheme(value);
  saveSetting(setting, value);
  if (setting === 'source' && prev !== value && window.__onSourceChanged) window.__onSourceChanged();
  syncQualityRows(); // show/hide Default vs Stream/Download quality rows
}

function movePillHighlight(highlight, btn) {
  highlight.style.width = btn.offsetWidth + 'px';
  highlight.style.left = btn.offsetLeft + 'px';
}

function setPillValue(sliderId, value) {
  const slider = document.getElementById(sliderId);
  if (!slider) return;
  const buttons = slider.querySelectorAll('.pill-option');
  const highlight = slider.querySelector('.pill-highlight');
  buttons.forEach(b => {
    const selected = String(b.dataset.value) === String(value);
    b.classList.toggle('active', selected);
    if (selected) movePillHighlight(highlight, b);
  });
}

function refreshPillSliders() {
  document.querySelectorAll('.pill-slider').forEach(slider => {
    const active = slider.querySelector('.pill-option.active');
    const highlight = slider.querySelector('.pill-highlight');
    if (active && highlight) movePillHighlight(highlight, active);
  });
}

// The "Separate stream & download quality" toggle swaps the single Default
// Quality row for the independent Stream/Download Quality rows.
function syncQualityRows() {
  const separate = (S.settings.separate_quality || DEFAULT_SETTINGS.separate_quality) === 'on';
  const map = [
    ['row-default-quality', separate],
    ['row-stream-quality', !separate],
    ['row-download-quality', !separate],
  ];
  map.forEach(([id, hide]) => {
    const el = document.getElementById(id);
    if (el) el.hidden = hide;
  });
  refreshPillSliders(); // unhidden rows need their highlight repositioned
}

async function resetSettings() {
  const ok = await showConfirm({
    title: 'Reset settings?',
    message: 'All settings will be restored to their defaults.',
    confirmLabel: 'Reset',
  });
  if (!ok) return;

  const sourceChanged = (S.settings.source || DEFAULT_SETTINGS.source) !== DEFAULT_SETTINGS.source;
  S.settings = { ...DEFAULT_SETTINGS };
  try {
    await api.post('/api/settings', DEFAULT_SETTINGS);
  } catch(_) {}

  setPillValue('pill-theme',  DEFAULT_SETTINGS.theme);
  setPillValue('pill-source', DEFAULT_SETTINGS.source);
  setPillValue('pill-player', DEFAULT_SETTINGS.player);
  setPillValue('pill-lang',   DEFAULT_SETTINGS.sub_lang);
  setPillValue('pill-aniskip', DEFAULT_SETTINGS.aniskip);
  setPillValue('pill-adult',  DEFAULT_SETTINGS.show_adult);
  setPillValue('pill-quality', DEFAULT_SETTINGS.quality);
  setPillValue('pill-sep-quality',    DEFAULT_SETTINGS.separate_quality);
  setPillValue('pill-stream-quality', DEFAULT_SETTINGS.stream_quality);
  setPillValue('pill-download-quality', DEFAULT_SETTINGS.download_quality);
  applyTheme(DEFAULT_SETTINGS.theme);
  if (sourceChanged && window.__onSourceChanged) window.__onSourceChanged();
  syncQualityRows();
  refreshPillSliders();
  showToast('Settings reset', 'success');
}
