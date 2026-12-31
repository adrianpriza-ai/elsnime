package com.elsnime;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.IOException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.concurrent.Callable;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Java port of the Miruro provider used by ani-cli 5.2+. */
public final class MiruroScraper {
    private static final String BASE = "https://miruro.cx";
    static final String PREFIX = "miruro:";
    private static final long TTL_DAY = 86400L, TTL_HOUR = 3600L;

    static boolean owns(String showId) { return showId != null && showId.startsWith(PREFIX); }
    static String bareId(String showId) {
        return owns(showId) ? showId.substring(PREFIX.length()) : (showId == null ? "" : showId);
    }

    private static final Pattern SEARCH_ITEM = Pattern.compile("\\{id:\"([^\"]+)\",external_ids:\\{");
    private static final Pattern EP_NUMBER = Pattern.compile("[,{;]number:([0-9]+(?:\\.[0-9]+)?)");
    private static final Pattern EP_ASSIGN = Pattern.compile("\\.number=([0-9]+(?:\\.[0-9]+)?)");
    private static final Pattern TRACK_START = Pattern.compile("\\{track:\"([^\"]+)\",providers:\\[");
    private static final Pattern PROVIDER_START = Pattern.compile("\\{provider:\"([^\"]+)\"");
    private static final Pattern SERVER_START = Pattern.compile("\\{server:\"([^\"]+)\",headers:");
    private static final Pattern VAR_SUBTITLES = Pattern.compile("(?:^|[;,\\n])([A-Za-z_$][A-Za-z0-9_$]*)\\[(\\d+)\\]=\\{([^{}]*)\\}");
    private static final Pattern STREAM_INF = Pattern.compile("#EXT-X-STREAM-INF");
    private static final Pattern RESOLUTION = Pattern.compile("RESOLUTION=\\d+x(\\d+)");
    private static final Pattern ABSOLUTE_URI = Pattern.compile("https?://[^\\s\"'#]+");
    private static final Pattern MEDIA_TAG = Pattern.compile("#EXT-X-MEDIA:([^#]*)");
    private static final Pattern AUDIO_URI = Pattern.compile("(?:^|,)\\s*URI=(?:\"([^\"]+)\"|([^,\\s]+))", Pattern.CASE_INSENSITIVE);
    private static final Pattern AUDIO_DEFAULT = Pattern.compile("(?:^|,)\\s*DEFAULT=YES(?:,|$)", Pattern.CASE_INSENSITIVE);
    private static final Pattern HOIST_REF = Pattern.compile("(?:^|[,\\[])\\s*([A-Za-z_$][A-Za-z0-9_$]*)\\s*(?=[,\\]])");

    private volatile AniDbScraper.CacheStore cache;
    private volatile AniDbScraper.HttpTransport transport = AniDbScraper.HttpUrlConnectionTransport.INSTANCE;

    public void setCache(AniDbScraper.CacheStore value) { cache = value; }
    public void setTransport(AniDbScraper.HttpTransport value) { if (value != null) transport = value; }

    public JSONArray search(String query, String ignoredMode) throws Exception {
        String q = query == null ? "" : query.trim();
        if (q.isEmpty()) throw new IOException("Empty search query");
        return cachedArray("miruro-search|" + q.toLowerCase(Locale.US), TTL_DAY, () -> searchUncached(q));
    }

    private JSONArray searchUncached(String query) throws Exception {
        String page = request("GET", BASE + "/search?q=" + URLEncoder.encode(query, "UTF-8"), BASE + "/", null);
        int itemsKey = page.indexOf("items:[");
        int itemsEnd = itemsKey < 0 ? -1 : page.indexOf("],entityItems:", itemsKey);
        if (itemsKey < 0 || itemsEnd < 0) throw new IOException("Miruro search returned no results");
        String block = page.substring(itemsKey + "items:[".length(), itemsEnd);
        List<Integer> starts = new ArrayList<>();
        Matcher itemMatcher = SEARCH_ITEM.matcher(block);
        while (itemMatcher.find()) starts.add(itemMatcher.start());
        JSONArray out = new JSONArray();
        Set<String> seen = new HashSet<>();
        for (int i = 0; i < starts.size() && out.length() < 40; i++) {
            int start = starts.get(i);
            int end = i + 1 < starts.size() ? starts.get(i + 1) : block.length();
            JSONObject card = searchCard(block.substring(start, end));
            if (card == null) continue;
            String id = card.optString("id");
            if (seen.add(id)) out.put(card);
        }
        return out;
    }

    private JSONObject searchCard(String item) throws Exception {
        String showId = field(item, "id");
        if (showId.isEmpty()) return null;
        String external = "";
        int externalKey = item.indexOf("external_ids:{");
        if (externalKey >= 0) external = block(item, item.indexOf('{', externalKey));
        String titleBlock = "";
        int titleKey = item.indexOf("title:{");
        if (titleKey >= 0) titleBlock = block(item, item.indexOf('{', titleKey));
        String anilistId = firstMatch(external, "anilist:\\[\"([^\"]+)\"\\]");
        String malId = firstMatch(external, "mal:\\[\"([^\"]+)\"\\]");
        String romaji = field(titleBlock, "romaji");
        String english = field(titleBlock, "english");
        String nativeTitle = field(titleBlock, "native");
        String title = firstNonEmpty(english, romaji, nativeTitle);
        if (title.isEmpty()) title = "Miruro " + showId;

        String cover = field(item, "cover_url");
        String banner = firstNonEmpty(field(item, "banner_url"), field(item, "background_url"));
        String description = field(item, "description");
        String format = field(item, "format");
        String status = field(item, "status");
        String coverColor = field(item, "cover_color");
        double score = number(item, "average_score", 0);
        double seasonYear = number(item, "season_year", 0);
        String counts = between(item, "episode_counts:{", "}");
        double episodes = number(counts, "sub", 0);
        if (episodes <= 0) episodes = number(counts, "raw", 0);
        if (episodes <= 0) episodes = number(item, "episode_count", 0);

        JSONObject al = new JSONObject();
        long aid = longValue(anilistId);
        if (aid > 0) al.put("id", aid);
        long mid = longValue(malId);
        if (mid > 0) al.put("idMal", mid);
        JSONObject titles = new JSONObject();
        if (!romaji.isEmpty()) titles.put("romaji", romaji);
        if (!english.isEmpty()) titles.put("english", english);
        if (!nativeTitle.isEmpty()) titles.put("native", nativeTitle);
        if (titles.length() > 0) al.put("title", titles);
        if (!cover.isEmpty()) {
            JSONObject coverImage = new JSONObject();
            coverImage.put("extraLarge", cover).put("large", cover).put("medium", cover);
            if (!coverColor.isEmpty()) coverImage.put("color", coverColor);
            al.put("coverImage", coverImage);
        }
        if (!banner.isEmpty()) al.put("bannerImage", banner);
        if (score > 0) al.put("averageScore", (int) score);
        if (seasonYear > 0) al.put("seasonYear", (int) seasonYear);
        if (episodes > 0) al.put("episodes", (int) episodes);
        if (!status.isEmpty()) al.put("status", status);
        if (!format.isEmpty()) al.put("format", format);
        if (!description.isEmpty()) al.put("description", description);
        if (bool(item, "is_adult")) al.put("isAdult", true);

        JSONObject card = new JSONObject()
            .put("id", PREFIX + showId)
            .put("title", title)
            .put("raw_title", title)
            .put("anilist", al);
        if (!cover.isEmpty()) card.put("thumbnail", cover);
        if (episodes > 0) card.put("episodes", (int) episodes);
        return card;
    }

    public JSONArray trending() throws Exception {
        return cachedArray("miruro-trending", TTL_HOUR,
            () -> parseItemBlocks(request("GET", BASE + "/trending", BASE + "/", null)));
    }

    public JSONArray popular() throws Exception {
        return cachedArray("miruro-popular", TTL_HOUR,
            () -> parseItemBlocks(request("GET", BASE + "/search?q=", BASE + "/", null)));
    }

    private JSONArray parseItemBlocks(String page) throws Exception {
        int key = page.indexOf("items:[");
        if (key < 0) throw new IOException("Miruro returned no results");
        int start = page.indexOf('[', key);
        String array = block(page, start);
        if (array.isEmpty()) throw new IOException("Miruro returned no results");
        JSONArray out = new JSONArray();
        Set<String> seen = new HashSet<>();
        for (String item : objectBlocks(array)) {
            JSONObject card = searchCard(item);
            if (card == null) continue;
            if (seen.add(card.optString("id"))) out.put(card);
        }
        return out;
    }

    public JSONArray episodes(String animeId, String ignoredMode) throws Exception {
        final String showId = bareId(animeId);
        if (showId.isEmpty()) throw new IOException("Invalid Miruro show ID");
        return cachedArray("miruro-episodes|" + showId, TTL_HOUR, () -> {
            String page = request("GET", BASE + "/watch/" + encodePath(showId) + "/x?ep=1", BASE + "/", null);
            TreeSet<Double> numbers = new TreeSet<>();
            boolean scoped = false;
            int from = 0;
            while (true) {
                int key = page.indexOf("episodes:[", from);
                if (key < 0) break;
                scoped = true;
                from = key + "episodes:".length();
                int bracket = page.indexOf('[', from);
                String array = block(page, bracket);
                if (array.isEmpty()) continue;
                Matcher m = EP_NUMBER.matcher(array);
                while (m.find()) {
                    try { numbers.add(Double.parseDouble(m.group(1))); } catch (Exception ignored) {}
                }
                // Hoisted episode objects (e.g. `a.number=1` before the array)
                // are referenced by name inside the array.
                Matcher refs = HOIST_REF.matcher(array);
                Set<String> names = new HashSet<>();
                while (refs.find()) names.add(refs.group(1));
                for (String name : names) {
                    Matcher assign = Pattern.compile("\\b" + Pattern.quote(name) + "\\.number=([0-9]+(?:\\.[0-9]+)?)").matcher(page);
                    while (assign.find()) {
                        try { numbers.add(Double.parseDouble(assign.group(1))); } catch (Exception ignored) {}
                    }
                }
            }
            if (!scoped) {
                Matcher m = EP_NUMBER.matcher(page);
                while (m.find()) {
                    try { numbers.add(Double.parseDouble(m.group(1))); } catch (Exception ignored) {}
                }
                m = EP_ASSIGN.matcher(page);
                while (m.find()) {
                    try { numbers.add(Double.parseDouble(m.group(1))); } catch (Exception ignored) {}
                }
            }
            JSONArray out = new JSONArray();
            for (Double n : numbers) out.put(episodeText(n));
            return out;
        });
    }

    public JSONObject stream(String animeId, String episode, String mode) throws Exception {
        String showId = bareId(animeId);
        if (showId.isEmpty()) return error("Invalid Miruro show ID");
        String wanted = "dub".equalsIgnoreCase(mode == null ? "" : mode.trim()) ? "dub" : "sub";
        String ep = episode == null ? "1" : episode.trim();
        if (ep.isEmpty()) ep = "1";
        String page = request("GET", BASE + "/watch/" + encodePath(showId) + "/x?ep=" + URLEncoder.encode(ep, "UTF-8"), BASE + "/", null);
        int tracksKey = page.indexOf("tracks:[");
        if (tracksKey < 0) return error("No " + wanted + " source found");
        int tracksStart = page.indexOf('[', tracksKey);
        String tracks = block(page, tracksStart);
        if (tracks.isEmpty()) return error("No " + wanted + " source found");
        Map<String, Map<Integer, JSONObject>> variables = parseHoistedSubtitles(page.substring(0, tracksKey));

        boolean isDub = "dub".equals(wanted);
        List<String> kinds = isDub ? Arrays.asList("dub") : Arrays.asList("ssub", "sub");
        for (String kind : kinds) {
            for (TrackBlock track : trackBlocks(tracks)) {
                if (!kind.equals(track.name)) continue;
                Candidate best = null;
                for (ProviderBlock provider : providerBlocks(track.body)) {
                    String subtitle = isDub ? "" : pickEnglishSubtitle(provider, variables);
                    Candidate providerBest = null;
                    for (ServerBlock server : serverBlocks(provider.body)) {
                        for (StreamInfo info : streamInfos(server.body)) {
                            Candidate candidate;
                            if ("hls".equalsIgnoreCase(info.format) || isHlsUrl(info.url)) {
                                candidate = hlsCandidate(info, server, subtitle);
                            } else {
                                candidate = directCandidate(info, server, subtitle);
                            }
                            if (candidate == null) continue;
                            if (providerBest == null || candidate.betterThan(providerBest)) providerBest = candidate;
                        }
                        // First working server wins; don't probe later servers.
                        if (providerBest != null) break;
                    }
                    if (providerBest != null) {
                        best = providerBest;
                        break;
                    }
                }
                if (best != null) return streamResult(best);
            }
        }
        return error("No " + wanted + " source found");
    }

    private Candidate hlsCandidate(StreamInfo info, ServerBlock server, String subtitle) {
        String headersReferer = server.referer.isEmpty() ? BASE + "/" : server.referer;
        String origin = server.origin;
        if (origin.isEmpty()) origin = originOf(headersReferer);
        String master = info.url;
        String url = info.url;
        String audio = "";
        int height = 0;
        try {
            String manifest = request("GET", info.url, headersReferer, origin);
            if (!manifest.contains("#EXTM3U")) return null;
            String variant = bestVariant(info.url, manifest);
            if (!variant.isEmpty()) {
                url = variant;
                height = heightOf(info.url, manifest);
            }
            audio = defaultAudio(info.url, manifest);
        } catch (Exception ignored) {
            return null; // Try the next server/stream.
        }
        return new Candidate(true, url, master, "hls", headersReferer, origin, audio, subtitle, height, 0);
    }

    private Candidate directCandidate(StreamInfo info, ServerBlock server, String subtitle) {
        if (info.url.isEmpty()) return null;
        String headersReferer = server.referer.isEmpty() ? BASE + "/" : server.referer;
        String origin = server.origin;
        if (origin.isEmpty()) origin = originOf(headersReferer);
        return new Candidate(false, info.url, info.url, "video/mp4", headersReferer, origin, "", subtitle, 0, qualityRank(info.quality));
    }

    private JSONObject streamResult(Candidate best) throws Exception {
        JSONObject out = new JSONObject()
            .put("url", best.url).put("raw", best.url).put("master", best.master)
            .put("type", best.type).put("referer", best.referer);
        if (!best.origin.isEmpty()) out.put("origin", best.origin);
        if (!best.audio.isEmpty()) out.put("audio", best.audio);
        out.put("proxy", LocalFileServer.get().registerHlsProxy(best.master, best.referer, best.origin));
        if (!best.subtitle.isEmpty()) {
            out.put("subtitle", best.subtitle);
            out.put("subtitleProxy", LocalFileServer.get().registerSubtitleProxy(best.subtitle, best.referer, best.origin));
        }
        return out;
    }

    private static final class TrackBlock {
        final String name, body;
        TrackBlock(String name, String body) { this.name = name; this.body = body; }
    }

    private static final class ProviderBlock {
        final String body;
        ProviderBlock(String body) { this.body = body; }
    }

    private static final class ServerBlock {
        final String body, referer, origin;
        ServerBlock(String body, String referer, String origin) {
            this.body = body; this.referer = referer; this.origin = origin;
        }
    }

    private static final class StreamInfo {
        final String url, format, quality;
        StreamInfo(String url, String format, String quality) { this.url = url; this.format = format; this.quality = quality; }
    }

    private static final class Candidate {
        final boolean hls;
        final String url, master, type, referer, origin, audio, subtitle;
        final int height, quality;
        Candidate(boolean hls, String url, String master, String type, String referer, String origin,
                  String audio, String subtitle, int height, int quality) {
            this.hls = hls; this.url = url; this.master = master; this.type = type;
            this.referer = referer; this.origin = origin; this.audio = audio;
            this.subtitle = subtitle; this.height = height; this.quality = quality;
        }
        boolean betterThan(Candidate other) {
            if (other == null) return true;
            if (hls != other.hls) return hls;
            if (hls) return height > other.height;
            return quality > other.quality;
        }
    }

    private static List<TrackBlock> trackBlocks(String tracks) {
        List<int[]> spans = spans(tracks, TRACK_START);
        List<TrackBlock> out = new ArrayList<>();
        for (int i = 0; i < spans.size(); i++) {
            Matcher m = TRACK_START.matcher(tracks);
            if (!m.find(spans.get(i)[0])) continue;
            int end = i + 1 < spans.size() ? spans.get(i + 1)[0] : tracks.length();
            out.add(new TrackBlock(m.group(1), tracks.substring(spans.get(i)[0], end)));
        }
        return out;
    }

    private static List<ProviderBlock> providerBlocks(String trackBody) {
        List<int[]> spans = spans(trackBody, PROVIDER_START);
        List<ProviderBlock> out = new ArrayList<>();
        for (int i = 0; i < spans.size(); i++) {
            int start = spans.get(i)[0];
            int end = i + 1 < spans.size() ? spans.get(i + 1)[0] : trackBody.length();
            out.add(new ProviderBlock(trackBody.substring(start, end)));
        }
        return out;
    }

    private static List<ServerBlock> serverBlocks(String providerBody) {
        List<int[]> spans = spans(providerBody, SERVER_START);
        List<ServerBlock> out = new ArrayList<>();
        for (int i = 0; i < spans.size(); i++) {
            int start = spans.get(i)[0];
            int end = i + 1 < spans.size() ? spans.get(i + 1)[0] : providerBody.length();
            String body = providerBody.substring(start, end);
            String headers = between(body, "headers:", ",embed:");
            String referer = field(headers, "Referer");
            String origin = field(headers, "Origin");
            out.add(new ServerBlock(body, referer, origin));
        }
        return out;
    }

    private static List<StreamInfo> streamInfos(String serverBody) {
        List<StreamInfo> out = new ArrayList<>();
        int key = serverBody.indexOf("streams:[");
        if (key < 0) return out;
        int start = serverBody.indexOf('[', key);
        String streams = block(serverBody, start);
        for (String item : objectBlocks(streams)) {
            String url = field(item, "url");
            if (url.isEmpty()) continue;
            out.add(new StreamInfo(url, field(item, "format"), field(item, "quality")));
        }
        return out;
    }

    private static String pickEnglishSubtitle(ProviderBlock provider, Map<String, Map<Integer, JSONObject>> variables) {
        int key = provider.body.indexOf("subtitles:");
        if (key < 0) return "";
        int p = key + "subtitles:".length();
        while (p < provider.body.length() && Character.isWhitespace(provider.body.charAt(p))) p++;
        if (p >= provider.body.length()) return "";
        List<JSONObject> items = new ArrayList<>();
        char c = provider.body.charAt(p);
        if (c == '[') {
            String array = block(provider.body, p);
            for (String obj : objectBlocks(array)) items.add(subtitleObject(obj));
        } else if (Character.isLetter(c) || c == '_' || c == '$') {
            int e = p;
            while (e < provider.body.length()) {
                char ch = provider.body.charAt(e);
                if (!Character.isLetterOrDigit(ch) && ch != '_' && ch != '$') break;
                e++;
            }
            String name = provider.body.substring(p, e);
            Map<Integer, JSONObject> values = variables.get(name);
            if (values != null) {
                List<Integer> keys = new ArrayList<>(values.keySet());
                keys.sort(Comparator.naturalOrder());
                for (Integer k : keys) items.add(values.get(k));
            }
        }
        JSONObject defaultEnglish = null, english = null, defaultAny = null, first = null;
        for (JSONObject s : items) {
            if (s == null || s.optString("file").isEmpty()) continue;
            if (first == null) first = s;
            boolean isDefault = s.optBoolean("default", false);
            if (isDefault && defaultAny == null) defaultAny = s;
            if (isEnglish(s)) {
                if (english == null) english = s;
                if (isDefault && defaultEnglish == null) defaultEnglish = s;
            }
        }
        JSONObject chosen = defaultEnglish != null ? defaultEnglish
            : (english != null ? english : (defaultAny != null ? defaultAny : first));
        return chosen == null ? "" : chosen.optString("file");
    }

    private static boolean isEnglish(JSONObject s) {
        String lang = s.optString("language").toLowerCase(Locale.US);
        String label = s.optString("label").toLowerCase(Locale.US);
        return lang.equals("en") || lang.equals("eng") || lang.equals("english")
            || lang.startsWith("en-") || label.startsWith("english");
    }

    private static JSONObject subtitleObject(String body) {
        try {
            return new JSONObject()
                .put("language", field(body, "language"))
                .put("label", field(body, "label"))
                .put("file", field(body, "file"))
                .put("format", field(body, "format"))
                .put("default", body.matches("(?s).*\\bdefault\\s*:\\s*true\\b.*"));
        } catch (Exception e) { return null; }
    }

    private static Map<String, Map<Integer, JSONObject>> parseHoistedSubtitles(String hoisted) {
        Map<String, Map<Integer, JSONObject>> out = new HashMap<>();
        Matcher m = VAR_SUBTITLES.matcher(hoisted);
        while (m.find()) {
            JSONObject obj = subtitleObject(m.group(3));
            if (obj == null || obj.optString("file").isEmpty()) continue;
            String name = m.group(1);
            int index;
            try { index = Integer.parseInt(m.group(2)); } catch (Exception ignored) { continue; }
            Map<Integer, JSONObject> values = out.get(name);
            if (values == null) { values = new LinkedHashMap<>(); out.put(name, values); }
            values.put(index, obj);
        }
        return out;
    }

    private static final Pattern RELATIVE_TAIL = Pattern.compile(
        "(?:NAME=\"[^\"]*\"|RESOLUTION=\\d+x\\d+|BANDWIDTH=\\d+)\\s*([^\\s#\"\\\\]+)$");

    private static final class Variant {
        final String url;
        final int height;
        Variant(String url, int height) { this.url = url; this.height = height; }
    }

    private static List<Variant> variants(String master, String manifest) {
        List<Variant> out = new ArrayList<>();
        int from = 0;
        while (true) {
            int tag = manifest.indexOf("#EXT-X-STREAM-INF", from);
            if (tag < 0) break;
            int tagEnd = tag + "#EXT-X-STREAM-INF".length();
            int next = manifest.indexOf('#', tagEnd);
            String chunk = next < 0 ? manifest.substring(tagEnd) : manifest.substring(tagEnd, next);
            from = next < 0 ? manifest.length() : next;
            String uri = "";
            Matcher abs = ABSOLUTE_URI.matcher(chunk);
            if (abs.find()) uri = abs.group();
            else {
                Matcher tail = RELATIVE_TAIL.matcher(chunk.trim());
                if (tail.find()) {
                    String candidate = tail.group(1);
                    if (candidate.indexOf('=') < 0 && candidate.indexOf(',') < 0) uri = candidate;
                }
                if (uri.isEmpty()) {
                    String[] tokens = chunk.trim().split("\\s+");
                    if (tokens.length > 0) {
                        String candidate = tokens[tokens.length - 1];
                        if (candidate.indexOf('=') < 0 && candidate.indexOf(',') < 0) uri = candidate;
                    }
                }
            }
            if (uri.isEmpty()) continue;
            int uriStart = chunk.indexOf(uri);
            Matcher res = RESOLUTION.matcher(chunk.substring(0, uriStart < 0 ? chunk.length() : uriStart));
            int h = 0;
            if (res.find()) try { h = Integer.parseInt(res.group(1)); } catch (Exception ignored) {}
            out.add(new Variant(resolveUrl(master, uri), h));
        }
        return out;
    }

    private static String bestVariant(String master, String manifest) {
        String best = "";
        int bestHeight = -1;
        for (Variant v : variants(master, manifest)) {
            if (v.height > bestHeight) { bestHeight = v.height; best = v.url; }
        }
        return best;
    }

    private static int heightOf(String master, String manifest) {
        int bestHeight = -1;
        for (Variant v : variants(master, manifest)) if (v.height > bestHeight) bestHeight = v.height;
        return Math.max(0, bestHeight);
    }

    private static String defaultAudio(String master, String manifest) {
        String first = "";
        Matcher m = MEDIA_TAG.matcher(manifest);
        while (m.find()) {
            String attrs = m.group(1);
            if (!attrs.contains("TYPE=AUDIO")) continue;
            Matcher uriMatcher = AUDIO_URI.matcher(attrs);
            if (!uriMatcher.find()) continue;
            String uri = uriMatcher.group(1) != null ? uriMatcher.group(1) : uriMatcher.group(2);
            if (uri == null || uri.isEmpty()) continue;
            if (first.isEmpty()) first = uri;
            if (AUDIO_DEFAULT.matcher(attrs).find()) return resolveUrl(master, uri);
        }
        return first.isEmpty() ? first : resolveUrl(master, first);
    }

    private static String resolveUrl(String base, String ref) {
        if (ref == null || ref.isEmpty()) return "";
        if (ref.matches("(?i)^https?://.*")) return ref;
        try { return new java.net.URL(new java.net.URL(base), ref).toString(); }
        catch (Exception e) { return ref; }
    }

    private String request(String method, String url, String referer, String origin) throws Exception {
        String body;
        try {
            body = transport.request(method, url, null, referer, origin);
        } catch (IOException e) {
            String message = e.getMessage();
            String detail = message != null && message.matches(".*HTTP [1-5][0-9][0-9].*")
                ? message.replaceFirst(".*(HTTP [1-5][0-9][0-9]).*", "$1")
                : "no HTTP response";
            throw new IOException("Connection error: could not fetch " + url + " (" + detail + ")", e);
        }
        if (body == null || body.isEmpty()) throw new IOException("Connection error: no response from " + BASE);
        if (body.contains("<title>Just a moment")) throw new IOException("Cloudflare challenge from " + BASE);
        return body;
    }

    private JSONArray cachedArray(String key, long ttl, Callable<JSONArray> load) throws Exception {
        AniDbScraper.CacheStore c = cache;
        if (c != null) {
            String hit = c.get(key);
            if (hit != null) try {
                JSONArray cached = new JSONArray(hit);
                if (cached.length() > 0) return cached;
            } catch (Exception ignored) {}
        }
        JSONArray value = load.call();
        if (c != null && value.length() > 0) c.put(key, value.toString(), ttl);
        return value;
    }

    private static List<int[]> spans(String text, Pattern pattern) {
        List<int[]> out = new ArrayList<>();
        Matcher m = pattern.matcher(text);
        while (m.find()) out.add(new int[]{m.start(), m.end()});
        return out;
    }

    private static List<String> objectBlocks(String array) {
        List<String> out = new ArrayList<>();
        int p = 0;
        while (p < array.length()) {
            int start = array.indexOf('{', p);
            if (start < 0) break;
            String b = block(array, start);
            if (b.isEmpty()) break;
            out.add(b);
            p = start + b.length();
        }
        return out;
    }

    /** Returns the bracket-balanced block starting at {@code start}, including its delimiters. */
    private static String block(String text, int start) {
        if (start < 0 || start >= text.length()) return "";
        char open = text.charAt(start);
        char close = open == '[' ? ']' : (open == '{' ? '}' : 0);
        if (close == 0) return "";
        int depth = 0;
        boolean inString = false, escaped = false;
        for (int i = start; i < text.length(); i++) {
            char c = text.charAt(i);
            if (inString) {
                if (escaped) escaped = false;
                else if (c == '\\') escaped = true;
                else if (c == '"') inString = false;
                continue;
            }
            if (c == '"') { inString = true; continue; }
            if (c == open) depth++;
            else if (c == close) {
                depth--;
                if (depth == 0) return text.substring(start, i + 1);
            }
        }
        return "";
    }

    private static String between(String text, String start, String end) {
        int a = text.indexOf(start);
        if (a < 0) return "";
        a += start.length();
        int b = text.indexOf(end, a);
        return b < 0 ? text.substring(a) : text.substring(a, b);
    }

    private static String field(String text, String key) {
        if (text == null || key == null || key.isEmpty()) return "";
        int from = 0;
        while (true) {
            int i = text.indexOf(key, from);
            if (i < 0) return "";
            from = i + key.length();
            if (i > 0) {
                char before = text.charAt(i - 1);
                if (Character.isLetterOrDigit(before) || before == '_' || before == '$') continue;
            }
            int p = i + key.length();
            while (p < text.length() && Character.isWhitespace(text.charAt(p))) p++;
            if (p >= text.length() || text.charAt(p) != ':') continue;
            p++;
            while (p < text.length() && Character.isWhitespace(text.charAt(p))) p++;
            if (p >= text.length() || text.charAt(p) != '"') continue;
            p++;
            StringBuilder out = new StringBuilder();
            boolean closed = false;
            while (p < text.length()) {
                char c = text.charAt(p++);
                if (c == '"') { closed = true; break; }
                if (c != '\\' || p >= text.length()) { out.append(c); continue; }
                char e = text.charAt(p++);
                switch (e) {
                    case 'n': out.append('\n'); break;
                    case 'r': out.append('\r'); break;
                    case 't': out.append('\t'); break;
                    case 'b': out.append('\b'); break;
                    case 'f': out.append('\f'); break;
                    case 'u':
                        if (p + 4 <= text.length()) {
                            try { out.append((char) Integer.parseInt(text.substring(p, p + 4), 16)); p += 4; }
                            catch (Exception ex) { out.append("\\u"); }
                        } else out.append("\\u");
                        break;
                    default: out.append(e);
                }
            }
            if (closed) return out.toString();
        }
    }

    private static String firstMatch(String text, String regex) {
        Matcher m = Pattern.compile(regex).matcher(text);
        return m.find() ? unescape(m.group(1)) : "";
    }

    private static boolean bool(String text, String key) {
        Matcher m = Pattern.compile("\\b" + Pattern.quote(key) + "\\s*:\\s*(true|false)\\b").matcher(text);
        return m.find() && "true".equals(m.group(1));
    }

    private static double number(String text, String key, double fallback) {
        Matcher m = Pattern.compile("\\b" + Pattern.quote(key) + "\\s*:\\s*(-?[0-9]+(?:\\.[0-9]+)?)").matcher(text);
        if (!m.find()) return fallback;
        try { return Double.parseDouble(m.group(1)); } catch (Exception e) { return fallback; }
    }

    private static long longValue(String value) {
        try { return Long.parseLong(value.trim()); } catch (Exception e) { return 0; }
    }

    private static String firstNonEmpty(String... values) {
        for (String v : values) {
            if (v == null) continue;
            String s = v.trim();
            if (!s.isEmpty() && !s.equalsIgnoreCase("null") && !s.equalsIgnoreCase("undefined")) return s;
        }
        return "";
    }

    private static String unescape(String value) {
        return value.replace("\\/", "/").replace("\\\"", "\"").replace("\\n", "\n")
            .replace("\\r", "\r").replace("\\t", "\t").replace("\\\\", "\\")
            .replace("\\u0026", "&");
    }

    private static String episodeText(Double value) {
        if (value == null) return "";
        if (value == Math.rint(value)) return String.valueOf(value.longValue());
        String s = String.valueOf(value);
        if (s.endsWith(".0")) s = s.substring(0, s.length() - 2);
        return s;
    }

    private static String encodePath(String value) {
        try { return URLEncoder.encode(value, "UTF-8").replace("+", "%20"); }
        catch (Exception e) { return value; }
    }

    private static String originOf(String url) {
        try {
            java.net.URL u = new java.net.URL(url);
            if (u.getProtocol() == null || u.getHost() == null) return "";
            return u.getProtocol() + "://" + u.getHost() + (u.getPort() > 0 ? ":" + u.getPort() : "");
        } catch (Exception e) { return ""; }
    }

    private static boolean isHlsUrl(String url) {
        return url != null && url.toLowerCase(Locale.US).contains(".m3u8");
    }

    private static int qualityRank(String quality) {
        String q = quality == null ? "" : quality.toLowerCase(Locale.US);
        if (q.contains("2160") || q.contains("4k")) return 2160;
        if (q.contains("1440")) return 1440;
        if (q.contains("1080") || q.contains("fhd")) return 1080;
        if (q.contains("720") || q.contains("hd")) return 720;
        if (q.contains("480") || q.contains("hq")) return 480;
        if (q.contains("360") || q.contains("sd")) return 360;
        return 1;
    }

    private static JSONObject error(String message) throws Exception {
        return new JSONObject().put("error", message);
    }
}
