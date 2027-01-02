package com.elsnime;

import android.util.Base64;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.IOException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Java port of the hianime provider used by ani-cli.2. */
public final class HianimeScraper {
    private static final String BASE = "https://hianime.at";
    /** Marks a show id minted by this provider, so results handed out as an
     *  AniDB-source fallback route back here for episodes/streams instead of
     *  being treated as anidb slugs (mirrors AnikotoScraper.PREFIX). */
    static final String PREFIX = "hianime:";
    static boolean owns(String showId) { return showId != null && showId.startsWith(PREFIX); }
    static String bareId(String showId) {
        return owns(showId) ? showId.substring(PREFIX.length()) : (showId == null ? "" : showId);
    }
    /** Old saved ids had no provider prefix and look like slug-123. AniDB
     *  used the same shape, so the provider is checked against the live
     *  HiAnime slug before a bare id is sent there. */
    private static final Pattern LEGACY_ID = Pattern.compile("[a-z0-9]+(?:-[a-z0-9]+)*-[0-9]+");
    static boolean isLegacyId(String showId) {
        return showId != null && !showId.startsWith("al-") && LEGACY_ID.matcher(showId).matches();
    }
    boolean legacyOwns(String showId) throws Exception {
        String slug = bareId(showId);
        if (!isLegacyId(slug)) return false;
        AniDbScraper.CacheStore store = cache;
        String key = "hianime-legacy|" + slug;
        if (store != null) {
            String hit = store.get(key);
            if ("1".equals(hit)) return true;
            if ("0".equals(hit)) return false;
        }
        // A network error must not look like "not HiAnime": that would send
        // an old HiAnime id to AniDB with the wrong numeric id.
        String page = request("GET", BASE + "/api/theme/episode/list/" + slug.replaceFirst("^.*-", ""), null);
        page = page.replace("\\", "").replace("ep-item", "\nep-item");
        Matcher m = EPISODE_ITEM.matcher(page);
        boolean owns = false;
        while (m.find()) {
            if (slug.equals(m.group(3))) { owns = true; break; }
        }
        if (store != null) store.put(key, owns ? "1" : "0", TTL_DAY);
        return owns;
    }
    private static final String EMBED_KEY = "otaku-embed-v1";
    private static final long TTL_DAY = 86400L, TTL_HOUR = 3600L;
    /** Heights the CDN names its rendition directories after (see relativeRendition). */
    private static final Set<String> KNOWN_HEIGHTS = new HashSet<>(Arrays.asList(
        "144", "240", "360", "426", "480", "540", "576", "720", "800", "1080", "1440", "2160", "4320"));
    /** One search card: the cover image, the slug and the title sit in the same
     *  block, so the poster comes from the page and needs no AniList lookup.
     *  The gap stops at the next poster, so a card without a film-name anchor
     *  is dropped instead of taking its neighbour's title. */
    private static final Pattern SEARCH_ITEM = Pattern.compile("<img src=\\\"([^\\\"]+)\\\"\\s+class=\\\"film-poster-img\\\"(?:(?!film-poster-img).)*?<a href=\\\"[^\\\"]*/([^/\\\"]+)\\\"[^>]*title=\\\"([^\\\"]*)\\\"[^>]*class=\\\"dynamic-name\\\"", Pattern.CASE_INSENSITIVE | Pattern.DOTALL);
    private static final Pattern EPISODE_ITEM = Pattern.compile("data-number=\\\"([^\\\"]+)\\\".*?data-id=\\\"(\\d+)\\\".*?/watch/([^?\\\"]+)[?]ep=", Pattern.CASE_INSENSITIVE);
    private static final Pattern SERVER_TYPE = Pattern.compile("data-type=\\\"([^\\\"]+)\\\"", Pattern.CASE_INSENSITIVE);
    private static final Pattern SERVER_ZOKO = Pattern.compile("data-server-name=\\\"ZokoAnime\\\"", Pattern.CASE_INSENSITIVE);
    private static final Pattern SERVER_HASH = Pattern.compile("data-hash=\\\"([^\\\"]+)\\\"", Pattern.CASE_INSENSITIVE);
    private static final Pattern PAYLOAD = Pattern.compile("window\\.__P\\s*=\\s*\\\"([^\\\"]+)\\\"");
    private static final Pattern SOURCE = Pattern.compile("\\\"src\\\":\\\"([^\\\"]+\\.m3u8[^\\\"]*)\\\"");
    private static final Pattern RESOLUTION = Pattern.compile("RESOLUTION=\\d+x(\\d+)");
    private static final Pattern ABSOLUTE_URI = Pattern.compile("https?://[^\\s\\\"'#]+");
    private static final Pattern AUDIO_MEDIA = Pattern.compile("#EXT-X-MEDIA:TYPE=AUDIO,([^#\\r\\n]*)", Pattern.CASE_INSENSITIVE);
    private static final Pattern AUDIO_DEFAULT = Pattern.compile("(?:^|,)\\s*DEFAULT=YES(?:,|$)", Pattern.CASE_INSENSITIVE);
    private static final Pattern AUDIO_URI = Pattern.compile("(?:^|,)\\s*URI=\\\"([^\\\"]+)\\\"", Pattern.CASE_INSENSITIVE);
    private static final Pattern SUBTITLES = Pattern.compile("\\\"subtitles\\\":\\[([^\\]]*)\\]");
    private static final Pattern SUBTITLE_OBJECT = Pattern.compile("\\{([^{}]*)\\}");
    private static final Pattern SUBTITLE_DEFAULT = Pattern.compile("\\\"default\\\"\\s*:\\s*true");
    private static final Pattern SUBTITLE_SOURCE = Pattern.compile("\\\"src\\\":\\\"([^\\\"]+)\\\"");

    private volatile AniDbScraper.CacheStore cache;
    private volatile AniDbScraper.HttpTransport transport = AniDbScraper.HttpUrlConnectionTransport.INSTANCE;

    public void setCache(AniDbScraper.CacheStore value) { cache = value; }
    public void setTransport(AniDbScraper.HttpTransport value) { if (value != null) transport = value; }

    public JSONArray search(String query, String ignoredMode) throws Exception {
        String q = query == null ? "" : query.trim();
        if (q.isEmpty()) throw new IOException("Empty search query");
        // v2: rows without a thumbnail came from the old search parser.
        return cachedArray("hianime-search|v2|" + q.toLowerCase(Locale.US), TTL_DAY, () -> {
            String page = request("GET", BASE + "/search?keyword=" + URLEncoder.encode(q, "UTF-8"), BASE + "/");
            return parseCards(page);
        });
    }

    /** Top airing catalog for the Home feed when HiAnime is the active source. */
    public JSONArray trending() throws Exception {
        return cachedArray("hianime-trending", TTL_HOUR, () -> parseCards(request("GET", BASE + "/top-airing", BASE + "/")));
    }

    /** All-time popular catalog for the Home feed when HiAnime is the active source. */
    public JSONArray popular() throws Exception {
        return cachedArray("hianime-popular", TTL_HOUR, () -> parseCards(request("GET", BASE + "/most-popular", BASE + "/")));
    }

    /** Parse poster/title blocks shared by search and catalog pages. The
     *  top-10 sidebar repeats the result markup, so it is cut off first. */
    private JSONArray parseCards(String page) throws Exception {
        page = page.replace("\\\"", "\"");
        JSONArray out = new JSONArray();
        Set<String> seen = new HashSet<>();
        int sidebar = page.indexOf("id=\"main-sidebar\"");
        Matcher m = SEARCH_ITEM.matcher(sidebar < 0 ? page : page.substring(0, sidebar));
        while (m.find() && out.length() < 40) {
            String poster = posterUrl(m.group(1));
            String id = html(m.group(2));
            if (!seen.add(id)) continue;
            String title = html(m.group(3));
            JSONObject card = new JSONObject().put("id", PREFIX + id).put("title", title).put("raw_title", title);
            if (!poster.isEmpty()) card.put("thumbnail", poster);
            out.put(card);
        }
        return out;
    }

    public JSONArray episodes(String animeId, String ignoredMode) throws Exception {
        JSONObject map = episodeMap(animeId);
        List<String> numbers = new ArrayList<>();
        for (Iterator<String> keys = map.keys(); keys.hasNext();) numbers.add(keys.next());
        numbers.sort(Comparator.comparingDouble(HianimeScraper::episodeNumber));
        JSONArray out = new JSONArray();
        for (String number : numbers) out.put(number);
        return out;
    }

    public JSONObject stream(String animeId, String episode, String mode) throws Exception {
        String slug = bareId(animeId);
        // ani-cli's default mode; an unknown mode must not silently fall back to
        // whichever server happens to come first on the page.
        String wanted = mode == null || mode.trim().isEmpty() ? "sub" : mode.trim().toLowerCase(Locale.US);
        String episodeId = episodeMap(slug).optString(episode, "");
        if (episodeId.isEmpty()) return error("Episode not found");

        String servers = request("GET", BASE + "/api/theme/episode/servers?episodeId=" + episodeId, null);
        String embed = zokoEmbed(servers, wanted);
        if (embed.isEmpty()) return error("No " + wanted + " source found");
        String referer = origin(embed);
        String embedPage = request("GET", embed, null);
        Matcher payload = PAYLOAD.matcher(embedPage);
        if (!payload.find()) return error("Embed payload not found");
        String config = xor(Base64.decode(payload.group(1), Base64.DEFAULT));
        Matcher source = SOURCE.matcher(config);
        if (!source.find()) return error("HLS playlist not found");
        String master = unescape(source.group(1));
        String manifest = request("GET", master, referer);
        String url = bestVariant(master, manifest);
        if (url.isEmpty()) return error("No video quality found");
        JSONObject out = new JSONObject().put("url", url).put("raw", url).put("master", master)
            .put("type", "hls").put("referer", referer);
        out.put("proxy", LocalFileServer.get().registerHlsProxy(master, referer));
        Matcher audio = AUDIO_MEDIA.matcher(manifest);
        while (audio.find()) {
            String attributes = audio.group(1);
            Matcher uri = AUDIO_URI.matcher(attributes);
            if (AUDIO_DEFAULT.matcher(attributes).find() && uri.find()) {
                out.put("audio", absolute(master, uri.group(1)));
                break;
            }
        }
        Matcher subtitles = SUBTITLES.matcher(config);
        if (subtitles.find()) {
            String first = "";
            Matcher subtitleObject = SUBTITLE_OBJECT.matcher(subtitles.group(1));
            while (subtitleObject.find()) {
                String item = subtitleObject.group(1);
                Matcher subtitleSource = SUBTITLE_SOURCE.matcher(item);
                if (!subtitleSource.find()) continue;
                if (first.isEmpty()) first = unescape(subtitleSource.group(1));
                if (SUBTITLE_DEFAULT.matcher(item).find()) { first = unescape(subtitleSource.group(1)); break; }
            }
            if (!first.isEmpty()) {
                out.put("subtitle", first);
                out.put("subtitleProxy", LocalFileServer.get().registerSubtitleProxy(first, referer));
            }
        }
        return out;
    }

    /**
     * Episode number to provider episode id. Cached like the episode list, so
     * playing an episode right after opening the series reuses it instead of
     * downloading the (large) list again.
     */
    private JSONObject episodeMap(String animeId) throws Exception {
        final String slug = bareId(animeId);
        String key = "hianime-episodes|" + slug;
        AniDbScraper.CacheStore store = cache;
        if (store != null) {
            String hit = store.get(key);
            if (hit != null) try {
                JSONObject cached = new JSONObject(hit);
                if (cached.length() > 0) return cached;
            } catch (Exception ignored) {}
        }
        String page = request("GET", BASE + "/api/theme/episode/list/" + slug.replaceFirst("^.*-", ""), null);
        page = page.replace("\\", "").replace("ep-item", "\nep-item");
        Matcher m = EPISODE_ITEM.matcher(page);
        JSONObject matched = new JSONObject(), other = new JSONObject();
        while (m.find()) {
            // Ids from the v5.0 provider have the same shape, so the slug in the
            // episode links is checked too. A page that links a bare slug is
            // still accepted when no link carries the full id.
            (slug.equals(m.group(3)) ? matched : other).put(m.group(1), m.group(2));
        }
        JSONObject out = matched.length() > 0 ? matched : other;
        if (store != null && out.length() > 0) store.put(key, out.toString(), TTL_HOUR);
        return out;
    }

    /**
     * First ZokoAnime server of {@code mode} on the servers page. Items are
     * matched one at a time (ani-cli splits on "server-item" the same way): a
     * page-wide match pairs one item's data-type with the next item's
     * data-hash, which reported every dub entry as a sub one.
     */
    private static String zokoEmbed(String page, String mode) {
        for (String item : page.replace("\\\"", "\"").split("server-item")) {
            Matcher type = SERVER_TYPE.matcher(item);
            if (!type.find() || !mode.equalsIgnoreCase(type.group(1).trim())) continue;
            if (!SERVER_ZOKO.matcher(item).find()) continue;
            Matcher hash = SERVER_HASH.matcher(item);
            if (!hash.find()) continue;
            String embed = decodeBase64(hash.group(1).trim());
            if (!embed.isEmpty()) return embed;
        }
        return "";
    }

    /**
     * Highest rendition of a master playlist. The transports strip CR/LF from
     * responses, so a relative rendition URI is glued onto the attributes of the
     * {@code #EXT-X-STREAM-INF} line above it; when no rendition can be read the
     * master itself is returned, which hls.js, mpv and the downloader all follow.
     */
    private static String bestVariant(String master, String manifest) {
        String best = "";
        int bestHeight = -1;
        for (String chunk : manifest.split("#EXT-X-STREAM-INF")) {
            int nextTag = chunk.indexOf('#');
            if (nextTag >= 0) chunk = chunk.substring(0, nextTag);
            String[] rendition = rendition(chunk);
            if (rendition == null) continue;
            int height = parseHeight(rendition[0]);
            if (height <= bestHeight) continue;
            bestHeight = height;
            best = absolute(master, rendition[1]);
        }
        if (!best.isEmpty()) return best;
        return manifest.contains("#EXTM3U") ? master : "";
    }

    /** {height, uri} of one {@code #EXT-X-STREAM-INF} chunk, or null without one. */
    private static String[] rendition(String chunk) {
        Matcher absoluteUri = ABSOLUTE_URI.matcher(chunk);
        if (absoluteUri.find()) {
            Matcher resolution = RESOLUTION.matcher(chunk.substring(0, absoluteUri.start()));
            return resolution.find() ? new String[]{resolution.group(1), absoluteUri.group()} : null;
        }
        Matcher resolution = RESOLUTION.matcher(chunk);
        if (!resolution.find()) return null;
        return relativeRendition(resolution.group(1), chunk.substring(resolution.end()));
    }

    /**
     * Splits a line-stripped RESOLUTION height from the rendition URI glued onto
     * it. {@code digits} holds the height plus whatever numeric path prefix the
     * URI began with — "RESOLUTION=640x360" followed by "360/index.m3u8" reads as
     * "360360" and "/index.m3u8" — so the boundary is recovered rather than read.
     */
    private static String[] relativeRendition(String digits, String tail) {
        // The usual shape: the height is followed by the rendition directory of
        // the same name. Trying this before the list below matters because a
        // height can start with another one ("1440" + "1440/.." reads as
        // "14401440", which would otherwise split at "144").
        for (int split = 1; split < digits.length(); split++) {
            String height = digits.substring(0, split);
            String uri = digits.substring(split) + tail;
            if (height.equals(digits.substring(split)) && isUri(uri)) return new String[]{height, uri};
        }
        for (int split = 1; split <= digits.length(); split++) {
            String height = digits.substring(0, split);
            String uri = digits.substring(split) + tail;
            if (KNOWN_HEIGHTS.contains(height) && isUri(uri)) return new String[]{height, uri};
        }
        // Nothing glued: the URI starts right after the height ("index-f1.m3u8").
        return isUri(tail) ? new String[]{digits, tail} : null;
    }

    private static boolean isUri(String value) { return value.contains("/") || value.contains(".m3u8"); }

    private String request(String method, String url, String referer) throws Exception {
        String body;
        try {
            body = transport.request(method, url, null, referer, null);
        } catch (IOException e) {
            String message = e.getMessage();
            String detail = message != null && message.matches(".*HTTP [1-5][0-9][0-9].*")
                ? message.replaceFirst(".*(HTTP [1-5][0-9][0-9]).*", "$1")
                : "no HTTP response";
            throw new IOException("Connection error: could not fetch " + url + " (" + detail + ")", e);
        }
        if (body == null || body.isEmpty()) throw new IOException("Connection error: no response from " + BASE);
        if (body.contains("Just a moment")) throw new IOException("Cloudflare challenge from " + BASE);
        return body;
    }

    private JSONArray cachedArray(String key, long ttl, java.util.concurrent.Callable<JSONArray> load) throws Exception {
        AniDbScraper.CacheStore c = cache;
        if (c != null) { String hit = c.get(key); if (hit != null) try { return new JSONArray(hit); } catch (Exception ignored) {} }
        JSONArray value = load.call();
        if (c != null && value.length() > 0) c.put(key, value.toString(), ttl);
        return value;
    }

    private static String decodeBase64(String value) {
        try { return new String(Base64.decode(value, Base64.DEFAULT), StandardCharsets.UTF_8); }
        catch (Exception e) { return ""; }
    }
    private static String xor(byte[] bytes) {
        byte[] key = EMBED_KEY.getBytes(StandardCharsets.UTF_8);
        for (int i = 0; i < bytes.length; i++) bytes[i] = (byte) (bytes[i] ^ key[i % key.length]);
        return new String(bytes, StandardCharsets.UTF_8);
    }
    private static String absolute(String base, String value) {
        try { return new java.net.URL(new java.net.URL(base), value).toString(); } catch (Exception e) { return value; }
    }
    private static String origin(String url) { try { java.net.URL u = new java.net.URL(url); return u.getProtocol() + "://" + u.getHost() + "/"; } catch (Exception e) { return BASE + "/"; } }
    private static String html(String value) { return value.replace("&#039;", "'").replace("&quot;", "\"").replace("&amp;", "&"); }
    private static String unescape(String value) { return value.replace("\\/", "/").replace("\\u0026", "&"); }
    /** A poster URL the WebView can load, or "" so the card is left to
     *  fillCovers instead of getting an empty or relative src. */
    private static String posterUrl(String value) {
        String url = unescape(html(value == null ? "" : value)).trim();
        if (url.startsWith("//")) url = "https:" + url;
        return url.startsWith("https://") || url.startsWith("http://") ? url : "";
    }
    private static double episodeNumber(String value) { try { return Double.parseDouble(value); } catch (Exception e) { return Double.MAX_VALUE; } }
    private static int parseHeight(String value) { try { return Integer.parseInt(value); } catch (Exception e) { return 0; } }
    private static JSONObject error(String message) throws Exception { return new JSONObject().put("error", message); }
}
