package com.elsnime;

import org.json.*;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.Callable;
import java.util.regex.*;

/** AniDB-backed port of ani-cli v5.0.4's (ani-cli.4) search, episode, and HLS playback flow. */
public final class AniDbScraper {
    // anidb.app was retired: the domain now 302s every request to an Anilab2
    // APK landing page, so its browse/search HTML stopped existing. The same
    // backend still serves the episode/language/embed API (and the embed hosts
    // its own playlists) on anidb.to, so episodes and streams keep working for
    // ids this app already minted; title discovery is gone and is served by the
    // fallback providers in MainActivity.searchResults().
    private static final String ANIDB = "https://anidb.to";
    private static final String JIKAN = "https://api.jikan.moe/v4";
    private static final String ANILIST = "https://graphql.anilist.co";
    // AniList media fields shared by the poster lookups below.
    private static final String MEDIA_FIELDS = "id idMal format isAdult synonyms title{romaji english native} coverImage{medium large extraLarge} bannerImage averageScore episodes status seasonYear description(asHtml:false) genres";
    // Package-visible so the WebView can present the same browser fingerprint
    // the scraper uses (CDN media requests are gated on it).
    static final String UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36";
    private static final long TTL_DAY = 86400L, TTL_HOUR = 3600L;

    public interface CacheStore { String get(String key); void put(String key,String value,long ttlSeconds); void clear(); void clearPrefix(String prefix); }
    private volatile CacheStore cache;
    public void setCache(CacheStore store){cache=store;}
    public void clearCache(){CacheStore c=cache;if(c!=null)c.clear();}
    public void clearCachePrefix(String prefix){CacheStore c=cache;if(c!=null)c.clearPrefix(prefix);}

    /** Pluggable HTTP layer so the app can swap in Cronet (Chrome TLS fingerprint) while the default stays plain HttpURLConnection. */
    public interface HttpTransport {
        String request(String method,String url,String body,String referer,String origin)throws IOException;
        /** request() plus caller-supplied extra headers layered over the default
         *  fingerprint set — e.g. megaplay's getSources endpoint only answers
         *  AJAX-style calls (X-Requested-With: XMLHttpRequest). Implementations
         *  that don't need extras keep the default behaviour. */
        default String request(String method,String url,String body,String referer,String origin,Map<String,String> extra)throws IOException{
            return request(method,url,body,referer,origin);
        }
    }
    private volatile HttpTransport transport=HttpUrlConnectionTransport.INSTANCE;
    public void setTransport(HttpTransport t){if(t!=null)transport=t;}

    public JSONArray search(String query,String ignoredMode) throws Exception {
        // Genre/tag words ("yaoi", "yuri", "action", ...) don't match anime
        // titles on anidb.app's browse page, so route them to the tag search.
        String tag=matchTag(query);
        if(tag!=null)return searchTag(tag);
        return cachedArray("anidb-search|"+query,TTL_DAY,()->enrich(aniDbSearch(query),12));
    }

    /** If the query names a known genre/tag (or an alias like yaoi/yuri),
     *  return its canonical chip name so search() can route to searchTag();
     *  otherwise null. Never throws — a tags() failure just skips routing. */
    private String matchTag(String query){
        String q=normalize(query);if(q.length()<2)return null;
        // MAL renamed these in 2021 and anidb.app can't match them as titles.
        if(q.equals("yaoi")||q.equals("shounen ai"))return "Boys Love";
        if(q.equals("yuri")||q.equals("shoujo ai"))return "Girls Love";
        try{JSONArray tags=tags();for(int i=0;i<tags.length();i++){JSONObject t=tags.optJSONObject(i);if(t!=null&&q.equals(normalize(t.optString("name"))))return t.optString("name");}}catch(Exception ignored){}
        return null;
    }

    private JSONArray aniDbSearch(String query) throws Exception {
        // The browse page is gone with anidb.app; the API host answers 404 for
        // it. Treat that as "no results" (the caller falls back to a live
        // provider) instead of surfacing a connection error on every search.
        String page;
        try{page=anidbGet(ANIDB+"/browse?q="+URLEncoder.encode(query,"UTF-8"));}
        catch(IOException e){if(String.valueOf(e.getMessage()).contains("HTTP 404"))return new JSONArray();throw e;}
        // Some pages embed the markup JSON-escaped (\"); normalize so one pattern fits.
        page=page.replace("\\\"","\"");
        JSONArray out=new JSONArray(); Set<String> seen=new HashSet<>();
        Matcher m=Pattern.compile("anime/([a-z0-9-]+-\\d+)\"[^>]*title=\"([^\"]+)\"",Pattern.CASE_INSENSITIVE).matcher(page);
        while(m.find()&&out.length()<40){
            String id=m.group(1); if(!seen.add(id))continue;
            String title=html(m.group(2));
            out.put(new JSONObject().put("id",id).put("title",title).put("raw_title",title));
        }
        return out;
    }

    public JSONObject resolve(JSONObject body) throws Exception {
        return cachedObject("anidb-resolve|"+body.toString(),TTL_DAY,()->resolveUncached(body));
    }

    private JSONObject resolveUncached(JSONObject body) throws Exception {
        JSONArray titles=body.optJSONArray("titles");
        Map<String,JSONObject> matches=new LinkedHashMap<>();
        if(titles!=null) for(int i=0;i<titles.length()&&i<6;i++){
            String title=cleanText(titles.opt(i));
            String wanted=normalize(title); if(wanted.length()<2)continue;
            JSONArray results=aniDbSearch(title);
            for(int j=0;j<results.length();j++){
                JSONObject r=results.optJSONObject(j); if(r==null)continue;
                int score=scoreName(r.optString("title"),wanted); if(score==0)continue;
                JSONObject old=matches.get(r.optString("id"));
                if(old==null||score>old.optInt("match_score"))r.put("match_score",score); else continue;
                matches.put(r.optString("id"),r);
            }
        }
        List<JSONObject> ranked=new ArrayList<>(matches.values());
        ranked.sort((a,b)->Integer.compare(b.optInt("match_score"),a.optInt("match_score")));
        JSONArray alternatives=new JSONArray();
        for(int i=0;i<ranked.size()&&i<8;i++){JSONObject r=ranked.get(i);try{r.put("anilist",aniList(r.optString("title")));}catch(Exception ignored){}alternatives.put(r);}
        Object best=ranked.isEmpty()||ranked.get(0).optInt("match_score")<500?JSONObject.NULL:ranked.get(0);
        return new JSONObject().put("best",best).put("alternatives",alternatives);
    }

    public JSONArray episodes(String animeId,String ignoredMode) throws Exception {
        return cachedArray("anidb-episodes|"+animeId,TTL_HOUR,()->{
            JSONObject root=json(anidbGet(ANIDB+"/api/frontend/anime/"+numericId(animeId)+"/episodes"));
            List<String> list=new ArrayList<>(); collectEpisodeNumbers(root,list);
            Set<String> unique=new LinkedHashSet<>(list); list=new ArrayList<>(unique);
            list.sort(Comparator.comparingDouble(AniDbScraper::number));
            JSONArray out=new JSONArray();for(String episode:list)out.put(episode);return out;
        });
    }

    public JSONObject stream(String animeId,String episode,String mode) throws Exception {
        JSONObject episodes=json(anidbGet(ANIDB+"/api/frontend/anime/"+numericId(animeId)+"/episodes"));
        // v5.0.3: episode "0" maps to the first episode (specials boundary)
        if("0".equals(episode)){
            List<String> nums=new ArrayList<>(); collectEpisodeNumbers(episodes,nums);
            if(!nums.isEmpty())episode=nums.get(0);
        }
        String episodeId=findEpisodeId(episodes,episode);
        if(episodeId.isEmpty())return error("Episode not found");
        String languages=get(ANIDB+"/api/frontend/episode/"+episodeId+"/languages",ANIDB,ANIDB);
        rejectCloudflare(languages);
        String embed=findEmbed(json(languages),"dub".equalsIgnoreCase(mode)?"eng":"jpn",false);
        if(embed.isEmpty())return error("No "+mode+" source found");
        String page=get(embed,ANIDB,ANIDB); rejectCloudflare(page);
        Matcher file=Pattern.compile("file\\s*:\\s*['\"]([^'\"]+)['\"]").matcher(page);
        if(!file.find())return error("HLS playlist not found");
        String master=absoluteUrl(embed,file.group(1));
        String manifest=get(master,embed,ANIDB);
        String url=bestVariant(master,manifest);
        if(url.isEmpty())return error("No video quality found");
        // "referer" is the embed page the manifest was fetched with; mpv needs
        // it (plus a browser UA) to load the CDN playlist outside the WebView.
        // "master" is the full multi-quality master playlist: the web player
        // hands it to hls.js so the settings > quality menu lists every
        // rendition (mpv keeps the pre-resolved best-variant "url").
        return new JSONObject().put("url",url).put("raw",url).put("master",master).put("type","hls").put("referer",embed);
    }

    public JSONArray trending() throws Exception { return cachedArray("trending",TTL_DAY,this::trendingUncached); }
    private JSONArray trendingUncached() throws Exception {
        String gql="query{Page(page:1,perPage:24){media(type:ANIME,sort:TRENDING_DESC,status_not:NOT_YET_RELEASED){id idMal format isAdult synonyms title{romaji english native} coverImage{medium large extraLarge} bannerImage averageScore episodes status seasonYear countryOfOrigin description(asHtml:false) genres}}}";
        return anilistToCards(postJson(ANILIST,new JSONObject().put("query",gql)));
    }

    /** All-time most popular anime on AniList. */
    public JSONArray allTimePopular() throws Exception {
        return cachedArray("alltime",TTL_DAY,()->{
            String gql="query{Page(page:1,perPage:24){media(type:ANIME,sort:POPULARITY_DESC){id idMal format isAdult synonyms title{romaji english native} coverImage{medium large extraLarge} bannerImage averageScore episodes status seasonYear countryOfOrigin description(asHtml:false) genres}}}";
            return anilistToCards(postJson(ANILIST,new JSONObject().put("query",gql)));
        });
    }

    /** Upcoming / not-yet-released anime sorted by popularity. */
    public JSONArray upcoming() throws Exception {
        return cachedArray("upcoming",TTL_DAY,()->{
            String gql="query{Page(page:1,perPage:24){media(type:ANIME,status:NOT_YET_RELEASED,sort:POPULARITY_DESC){id idMal format isAdult synonyms title{romaji english native} coverImage{medium large extraLarge} bannerImage averageScore episodes status seasonYear nextAiringEpisode{episode airingAt} countryOfOrigin description(asHtml:false) genres}}}";
            return anilistToCards(postJson(ANILIST,new JSONObject().put("query",gql)));
        });
    }

    /** Recently-updated airing anime (new episodes). */
    public JSONArray newEpisodes() throws Exception {
        return cachedArray("newepisodes",TTL_HOUR,()->{
            String gql="query{Page(page:1,perPage:24){media(type:ANIME,status:RELEASING,sort:UPDATED_AT_DESC){id idMal format isAdult synonyms title{romaji english native} coverImage{medium large extraLarge} bannerImage averageScore episodes status seasonYear nextAiringEpisode{episode airingAt} countryOfOrigin description(asHtml:false) genres}}}";
            return anilistToCards(postJson(ANILIST,new JSONObject().put("query",gql)));
        });
    }

    /** Read a string field while treating JSON null and the literal "null"
     *  that org.json optString() returns for null values as empty. */
    private static String cleanOptString(JSONObject o,String key){
        return o==null?"":cleanText(o.opt(key));
    }

    /** Trim a value and treat JSON null and the literal "null"/"undefined"
     *  that org.json optString() returns for null values as empty. */
    private static String cleanText(Object v){
        if(v==null||v==JSONObject.NULL)return "";
        String s=String.valueOf(v).trim();
        return s.equalsIgnoreCase("null")||s.equalsIgnoreCase("undefined")?"":s;
    }

    /** Pick a real title from an AniList media object: english, then romaji,
     *  then native. Never returns the string "null". */
    private static String anilistTitle(JSONObject media){
        JSONObject t=media==null?null:media.optJSONObject("title");
        if(t==null)return "";
        for(String key:new String[]{"english","romaji","native"}){
            String value=cleanOptString(t,key);
            if(!value.isEmpty())return value;
        }
        return "";
    }

    /** Shared: extract a card array from an AniList Page response. */
    private JSONArray anilistToCards(JSONObject root) throws Exception {
        JSONArray media=root.optJSONObject("data").optJSONObject("Page").optJSONArray("media");
        JSONArray out=new JSONArray();if(media==null)return out;
        for(int i=0;i<media.length();i++){JSONObject m=media.optJSONObject(i);if(m==null)continue;String co=m.optString("countryOfOrigin","");if("CN".equals(co))continue;String title=anilistTitle(m);out.put(new JSONObject().put("id",JSONObject.NULL).put("title",title).put("thumbnail",m.optJSONObject("coverImage").optString("large")).put("score",m.opt("averageScore")).put("anilist",m));}
        return out;
    }

    public JSONObject anime(String jikanId,String ignoredMode) throws Exception {
        return cachedObject("anime|"+jikanId,TTL_DAY,()->{
            JSONObject result=normalizeJikan(jikan("/anime/"+URLEncoder.encode(jikanId,"UTF-8")+"/full"));
            JSONArray matches=aniDbSearch(result.optString("title"));
            if(matches.length()>0){JSONObject first=matches.optJSONObject(0);result.put("id",first.optString("id"));}
            return result;
        });
    }

    public JSONArray searchTag(String tag) throws Exception {
        JSONObject r=searchTags(new String[]{tag},"",sort("POPULARITY_DESC"),1,false);
        return r!=null?r.optJSONArray("results"):new JSONArray();
    }
    /** Tag search, upgraded: one AniList query that ANDs every selected tag,
     *  optional text query, sort, and page, with mature content filtered at the
     *  query level (isAdult:false) so the reported count equals the visible
     *  count — a page can never come back half-empty. Tags are resolved
     *  against AniList's live taxonomy (cached) before the query, so MAL-only
     *  tags route through the MAL fallback instead of an empty tier. */
    public JSONObject searchTags(String[] tags,String query,String sort,int page,boolean adult) throws Exception {
        return cachedObject("browse|"+(tags==null?"":String.join(",",tags))+"|"+query+"|"+sort+"|"+page+"|"+adult,TTL_DAY,()->{
            // Split the user's tags into AniList genres vs AniList tags (both
            // ANDed in a single query). Anything matching neither is MAL-only
            // (Avant Garde, Gourmet, CGDCT, ...) and served by Jikan.
            List<String> genres=new ArrayList<>(),alTags=new ArrayList<>(),mal=new ArrayList<>();
            JSONObject resolved=anilistTaxonomy();
            for(String raw:tags){
                if(raw==null||raw.trim().isEmpty())continue;
                String key=normalize(raw);
                String hit=resolved.has(key)?resolved.getString(key):null;
                if(hit==null){String alias=normalize(anilistGenreAlias(raw));hit=resolved.has(alias)?resolved.getString(alias):null;}
                if(hit!=null){
                    if(anilistGenres.contains(hit))genres.add(hit);
                    else alTags.add(hit);
                }else mal.add(raw);
            }
            JSONArray media=null;
            if(genres.size()>0||alTags.size()>0||query.length()>0){
                media=anilistTagQuery(genres,alTags,query,sort,page,adult);
            }
            // Merge MAL-only tags into the same page so the row has no gaps.
            if(media==null||media.length()<PER_PAGE){
                JSONArray j=malMultiTag(mal,page);
                if(j!=null&&j.length()>0)media=merge(media==null?new JSONArray():media,j);
            }
            JSONArray out=new JSONArray();
            if(media!=null)for(int k=0;k<media.length();k++){
                JSONObject item=media.optJSONObject(k);if(item==null)continue;
                // MAL fallback items are already normalized search results.
                if(item.has("anilist")){out.put(item);continue;}
                String title=anilistTitle(item);
                out.put(new JSONObject().put("id",JSONObject.NULL).put("title",title).put("thumbnail",item.optJSONObject("coverImage").optString("large")).put("score",item.opt("averageScore")).put("anilist",item));
            }
            JSONObject paging=new JSONObject().put("results",out).put("page",page).put("perPage",PER_PAGE).put("hasNext",media!=null&&media.length()>=PER_PAGE);
            return paging;
        });
    }


    /** Full browse/search used by the comix-style Search page. Applies filters
     *  at the AniList query level so totals and paging stay accurate.
     *  Options: q, tags (JSONArray of names), format, status, min_ep, max_ep,
     *  year_from, year_to, season, sort, page, adult. */
    public JSONObject browse(JSONObject f) throws Exception {
        final String query=f.optString("q","").trim();
        final List<String> rawTags=new ArrayList<>();
        JSONArray tagArray=f.optJSONArray("tags");
        if(tagArray!=null)for(int i=0;i<tagArray.length();i++){
            String t=tagArray.optString(i,"").trim();
            if(!t.isEmpty()&&!rawTags.contains(t))rawTags.add(t);
        }
        final String format=enumValue(f.optString("format"),"TV","TV_SHORT","MOVIE","OVA","ONA","SPECIAL","MUSIC");
        final String status=enumValue(f.optString("status"),"RELEASING","FINISHED","NOT_YET_RELEASED","HIATUS","CANCELLED");
        final String season=enumValue(f.optString("season"),"WINTER","SPRING","SUMMER","FALL");
        final String sortKey=f.optString("sort","relevance").trim().toLowerCase(Locale.US);
        final String sort=browseSort(sortKey,query);
        final int page=Math.max(1,f.optInt("page",1));
        final int minEp=Math.max(0,f.optInt("min_ep",0));
        final int maxEp=Math.max(0,f.optInt("max_ep",0));
        final int yearFrom=Math.max(0,f.optInt("year_from",0));
        final int yearTo=Math.max(0,f.optInt("year_to",0));
        final boolean adult=f.optBoolean("adult",false);
        String key="browse|"+String.join(",",rawTags)+"|"+query+"|"+sortKey+"|"+page+"|"+adult+"|"+format+"|"+status+"|"+minEp+"|"+maxEp+"|"+yearFrom+"|"+yearTo+"|"+season;
        return cachedObject(key,TTL_DAY,()->{
            List<String> genres=new ArrayList<>(),alTags=new ArrayList<>(),unsupported=new ArrayList<>();
            JSONObject resolved=anilistTaxonomy();
            for(String raw:rawTags){
                JSONObject hit=resolveAniListTag(raw,resolved);
                if(hit==null){unsupported.add(raw);continue;}
                if(hit.optBoolean("genre"))genres.add(hit.optString("name"));
                else alTags.add(hit.optString("name"));
            }
            final boolean otherFilters=!query.isEmpty()||format!=null||status!=null||season!=null||minEp>0||maxEp>0||yearFrom>0||yearTo>0;
            JSONArray out=new JSONArray();
            int total=0,lastPage=1;
            boolean hasNext=false;
            if(!unsupported.isEmpty()){
                if(!otherFilters){
                    // Some selected tags have no AniList match: use the full MAL
                    // tag set through Jikan only when no AniList-only filter is set.
                    JSONObject malPage=malMultiTagPage(rawTags,page,adult);
                    if(malPage!=null){
                        JSONArray j=malPage.optJSONArray("results");
                        if(j!=null)for(int i=0;i<j.length();i++){JSONObject item=j.optJSONObject(i);if(item!=null)out.put(item);}
                        total=malPage.optInt("total",out.length());
                        lastPage=Math.max(page,malPage.optInt("lastPage",page));
                        hasNext=malPage.optBoolean("hasNext",false);
                    }
                }
                return new JSONObject().put("results",out).put("page",page).put("perPage",PER_PAGE).put("total",total).put("lastPage",lastPage).put("hasNext",hasNext).put("unsupported",new JSONArray(unsupported));
            }
            {
                List<String> defs=new ArrayList<>(),args=new ArrayList<>();
                JSONObject vars=new JSONObject();
                defs.add("$page:Int");defs.add("$perPage:Int");defs.add("$sort:[MediaSort]");
                args.add("type:ANIME");args.add("sort:$sort");
                vars.put("page",page);vars.put("perPage",PER_PAGE);vars.put("sort",new JSONArray().put(sort));
                if(!query.isEmpty()){defs.add("$q:String");args.add("search:$q");vars.put("q",query);}
                if(!genres.isEmpty()){defs.add("$g:[String]");args.add("genre_in:$g");vars.put("g",new JSONArray(genres));}
                if(!alTags.isEmpty()){defs.add("$t:[String]");args.add("tag_in:$t");vars.put("t",new JSONArray(alTags));}
                if(format!=null){defs.add("$format:MediaFormat");args.add("format:$format");vars.put("format",format);}
                if(status!=null){defs.add("$status:MediaStatus");args.add("status:$status");vars.put("status",status);}
                if(minEp>1){defs.add("$minEp:Int");args.add("episodes_greater:$minEp");vars.put("minEp",minEp-1);}
                if(maxEp>0){defs.add("$maxEp:Int");args.add("episodes_lesser:$maxEp");vars.put("maxEp",maxEp+1);}
                if(yearFrom>0){defs.add("$yearFrom:FuzzyDateInt");args.add("startDate_greater:$yearFrom");vars.put("yearFrom",(yearFrom-1)*10000+1231);}
                if(yearTo>0){defs.add("$yearTo:FuzzyDateInt");args.add("startDate_lesser:$yearTo");vars.put("yearTo",(yearTo+1)*10000+101);}
                else if(sortKey.equals("oldest")&&yearFrom==0){args.add("startDate_greater:19000101");}
                if(season!=null){defs.add("$season:MediaSeason");args.add("season:$season");vars.put("season",season);}
                if(!adult)args.add("isAdult:false");
                String fields="id idMal format isAdult synonyms title{romaji english native} coverImage{medium large extraLarge} bannerImage averageScore episodes status season seasonYear description(asHtml:false) genres tags{name}";
                String gql="query("+String.join(",",defs)+"){Page(page:$page,perPage:$perPage){pageInfo{total currentPage lastPage hasNextPage}media("+String.join(",",args)+"){"+fields+"}}}";
                JSONObject data=postJson(ANILIST,new JSONObject().put("query",gql).put("variables",vars)).optJSONObject("data");
                JSONObject pageObj=data==null?null:data.optJSONObject("Page");
                JSONArray media=pageObj==null?null:pageObj.optJSONArray("media");
                JSONObject info=pageObj==null?null:pageObj.optJSONObject("pageInfo");
                if(media!=null)for(int i=0;i<media.length();i++){
                    JSONObject item=media.optJSONObject(i);if(item==null)continue;
                    String title=anilistTitle(item);
                    JSONObject cover=item.optJSONObject("coverImage");
                    out.put(new JSONObject().put("id",JSONObject.NULL).put("title",title).put("thumbnail",cover==null?"":cover.optString("large")).put("score",item.opt("averageScore")).put("anilist",item));
                }
                if(info!=null){total=info.optInt("total",out.length());lastPage=Math.max(page,info.optInt("lastPage",page));hasNext=info.optBoolean("hasNextPage",false);}
                else {total=out.length();lastPage=page;hasNext=false;}
            }
            return new JSONObject().put("results",out).put("page",page).put("perPage",PER_PAGE).put("total",total).put("lastPage",lastPage).put("hasNext",hasNext);
        });
    }

    private static String browseSort(String key,String query){
        switch(key==null?"":key){
            case "updated":return "UPDATED_AT_DESC";
            case "newest":return "START_DATE_DESC";
            case "oldest":return "START_DATE";
            case "title":case "title_asc":return "TITLE_ENGLISH_ASC";
            case "title_desc":return "TITLE_ENGLISH_DESC";
            case "score":return "SCORE_DESC";
            case "popularity":return "POPULARITY_DESC";
            case "favorites":return "FAVOURITES_DESC";
            case "trending":return "TRENDING_DESC";
            default:return query==null||query.isEmpty()?"POPULARITY_DESC":"SEARCH_MATCH";
        }
    }

    private static String enumValue(String value,String... allowed){
        String v=value==null?"":value.trim().toUpperCase(Locale.US);
        for(String a:allowed)if(a.equals(v))return v;
        return null;
    }

    /** Translate MAL tag names to the exact AniList genre or tag name. Names
     *  with no AniList equivalent return unchanged and resolveAniListTag()
     *  reports them as unsupported. */
    private static String anilistGenreAlias(String tag){
        switch(normalize(tag)){
            case "suspense":return "Thriller";
            case "boys love":return "Boys' Love";
            case "girls love":return "Yuri";
            case "adult cast":return "Primarily Adult Cast";
            case "anthropomorphic":return "Anthropomorphism";
            case "cgdct":return "Cute Girls Doing Cute Things";
            case "childcare":return "Parenthood";
            case "gourmet":return "Food";
            case "harem":return "Female Harem";
            case "idols female":return "Idol";
            case "idols male":return "Idol";
            case "magical sex shift":return "Gender Bending";
            case "medical":return "Medicine";
            case "organized crime":return "Criminal Organization";
            case "reverse harem":return "Male Harem";
            case "time travel":return "Time Manipulation";
            case "video game":return "Video Games";
            case "workplace":return "Work";
            default:return tag;
        }
    }

    /** Resolve one MAL tag against AniList's taxonomy, or null when AniList
     *  has no matching genre or tag. */
    private static JSONObject resolveAniListTag(String raw,JSONObject taxonomy) throws Exception{
        if(raw==null||taxonomy==null)return null;
        String key=normalize(raw);
        String hit=taxonomy.has(key)?taxonomy.optString(key):null;
        if(hit==null||hit.isEmpty()){
            String alias=normalize(anilistGenreAlias(raw));
            hit=taxonomy.has(alias)?taxonomy.optString(alias):null;
        }
        if(hit==null||hit.isEmpty())return null;
        return new JSONObject().put("name",hit).put("genre",anilistGenres.contains(hit));
    }
    /** One page of AniList media filtered by ANDed genres, ANDed tags, an
     *  optional title search, a sort, and a page number. Returns the raw media
     *  array, or null if the request failed. Mature content is excluded at the
     *  query level when the caller asks for it. */
    private JSONArray anilistTagQuery(List<String> genres,List<String> alTags,String query,String sort,int page,boolean adult) throws Exception {
        boolean isTag=alTags.size()>0;
        String fields="id idMal format isAdult synonyms title{romaji english native} coverImage{medium large extraLarge} bannerImage averageScore episodes status seasonYear description(asHtml:false) genres";
        String gql=isTag
            ?"query($g:[String],$t:[String],$q:String,$s:[MediaSort],$p:Int){Page(page:$p,perPage:24){media(type:ANIME,genre_in:$g,tag_in:$t,search:$q,sort:$s,isAdult:false){"+fields+"}}}"
            :"query($g:[String],$q:String,$s:[MediaSort],$p:Int){Page(page:$p,perPage:24){media(type:ANIME,genre_in:$g,search:$q,sort:$s,isAdult:false){"+fields+"}}}";
        JSONObject vars=new JSONObject();
        vars.put("g",new JSONArray(genres));
        if(isTag)vars.put("t",new JSONArray(alTags));
        vars.put("q",query.length()>0?query:JSONObject.NULL);
        vars.put("s",new JSONArray().put(sort));
        vars.put("p",page);
        JSONObject pageObj=postJson(ANILIST,new JSONObject().put("query",gql).put("variables",vars)).optJSONObject("data");
        return pageObj==null?null:pageObj.optJSONObject("Page").optJSONArray("media");
    }

    /** AniList's genre + tag taxonomy, cached: a normalized user name ->
     *  exact AniList name. Fetched once per day so MAL-only tags can be
     *  routed to the MAL fallback rather than an empty tier. */
    private static final Set<String> anilistGenres=new HashSet<>(Arrays.asList(
        "Action","Adventure","Comedy","Drama","Ecchi","Fantasy","Hentai","Horror",
        "Mahou Shoujo","Mecha","Music","Mystery","Psychological","Romance","Sci-Fi",
        "Slice of Life","Sports","Supernatural","Thriller"));
    private JSONObject anilistTaxonomy() throws Exception {
        return cachedObject("al-taxonomy",TTL_DAY,()->{
            JSONObject out=new JSONObject();
            String gql="{GenreCollection MediaTagCollection{name category}}";
            JSONObject root=postJson(ANILIST,new JSONObject().put("query",gql)).optJSONObject("data");
            if(root!=null){
                JSONArray ga=root.optJSONArray("GenreCollection");
                if(ga!=null)for(int i=0;i<ga.length();i++)out.put(normalize(ga.getString(i)),ga.getString(i));
                JSONArray ta=root.optJSONArray("MediaTagCollection");
                if(ta!=null)for(int i=0;i<ta.length();i++){JSONObject t=ta.optJSONObject(i);if(t!=null)out.put(normalize(t.getString("name")),t.getString("name"));}
            }
            return out;
        });
    }
    /** MAL-only tags (Avant Garde, Gourmet, CGDCT, ...): fetch through Jikan and
     *  intersect by genre id so AND semantics hold. Returns null (never
     *  throws) when Jikan is unavailable or a tag has no MAL genre. */
    private JSONArray malMultiTag(List<String> tags,int page) throws Exception {
        JSONObject malPage=malMultiTagPage(tags,page,true);
        return malPage==null?null:malPage.optJSONArray("results");
    }
    private JSONObject malMultiTagPage(List<String> tags,int page,boolean adult) throws Exception {
        try{
            JSONArray tags2=tags();
            List<Integer> ids=new ArrayList<>();
            for(String name:tags){
                for(int i=0;i<tags2.length();i++){JSONObject t=tags2.optJSONObject(i);if(t!=null&&name!=null&&name.equalsIgnoreCase(t.optString("name"))){ids.add(t.optInt("id"));break;}}
            }
            if(ids.isEmpty())return null;
            StringBuilder g=new StringBuilder();
            for(int i=0;i<ids.size();i++){if(i>0)g.append(",");g.append(ids.get(i));}
            JSONObject root=jikan("/anime?genres="+g.toString()+"&page="+page+"&order_by=members&sort=desc&sfw="+(adult?"false":"true"));
            JSONArray data=root.optJSONArray("data");
            JSONArray out=new JSONArray();if(data!=null)for(int i=0;i<data.length();i++){JSONObject e=data.optJSONObject(i);if(e!=null)out.put(normalizeJikan(e));}
            if(out.length()==0)return null;
            JSONObject pageInfo=root.optJSONObject("pagination");
            JSONObject items=pageInfo==null?null:pageInfo.optJSONObject("items");
            int total=items==null?out.length():items.optInt("total",out.length());
            int lastPage=pageInfo==null?Math.max(page,(int)Math.ceil(total/(double)out.length())):Math.max(page,pageInfo.optInt("last_visible_page",page));
            boolean hasNext=pageInfo==null?page<lastPage:pageInfo.optBoolean("has_next_page",page<lastPage);
            return new JSONObject().put("results",out).put("total",total).put("lastPage",lastPage).put("hasNext",hasNext);
        }catch(Exception e){return null;}
    }
    private JSONArray merge(JSONArray a,JSONArray b) throws Exception {
        JSONArray out=new JSONArray();
        Set<String> seen=new HashSet<>();
        for(int i=0;i<a.length();i++){String k=String.valueOf(a.opt(i));if(seen.add(k))out.put(a.opt(i));}
        for(int i=0;i<b.length();i++){String k=String.valueOf(b.opt(i));if(seen.add(k))out.put(b.opt(i));}
        return out;
    }
    private static final int PER_PAGE=24;
    private static String sort(String key){
        switch(key==null?"":key){
            case "score":return "SCORE_DESC";
            case "score_asc":return "SCORE_ASC";
            case "newest":return "START_DATE_DESC";
            case "title":return "TITLE_ENGLISH_ASC";
            default:return "POPULARITY_DESC";
        }
    }

    /** MAL-only genre fallback (Avant Garde, Award Winning, Gourmet, ...):
     *  resolve the MAL genre id from the cached tag list the chips are built
     *  from, then search Jikan by that id. Returns null (never throws) when
     *  Jikan is unavailable or the tag has no MAL genre. */
    private JSONArray malGenreSearch(String tag){
        try{
            int malId=0;JSONArray tags=tags();
            for(int i=0;i<tags.length();i++){JSONObject t=tags.optJSONObject(i);if(t!=null&&tag.equalsIgnoreCase(t.optString("name"))){malId=t.optInt("id");break;}}
            if(malId<=0)return null;
            JSONArray data=jikan("/anime?genres="+malId+"&order_by=members&sort=desc&sfw=false").optJSONArray("data");
            JSONArray out=new JSONArray();if(data!=null)for(int i=0;i<data.length();i++){JSONObject e=data.optJSONObject(i);if(e!=null)out.put(normalizeJikan(e));}
            return out.length()==0?null:out;
        }catch(Exception e){return null;}
    }

    /** All browsable categories in one list. Jikan's /genres/anime returns all
     *  four MAL categories together; split them by id so the UI can group
     *  genres, demographics and themes without relying on missing endpoints.
     *  Each tag also carries its AniList match (or supported=false) so the UI
     *  can disable filters that cannot run against AniList. Key bumped to
     *  tags3 so stale tag caches without support metadata are dropped. */
    private static final Set<Integer> MAL_GENRE_IDS=new HashSet<>(Arrays.asList(1,2,4,5,7,8,10,14,22,24,26,28,30,36,37,41,46,47));
    private static final Set<Integer> MAL_EXPLICIT_GENRE_IDS=new HashSet<>(Arrays.asList(9,12,49));
    private static final Set<Integer> MAL_DEMOGRAPHIC_IDS=new HashSet<>(Arrays.asList(15,25,27,42,43));
    private static String malTagCategory(int id){
        if(MAL_DEMOGRAPHIC_IDS.contains(id))return "demographic";
        if(MAL_GENRE_IDS.contains(id)||MAL_EXPLICIT_GENRE_IDS.contains(id))return "genre";
        return "theme";
    }
    public JSONArray tags() throws Exception { return cachedArray("tags3",TTL_DAY,()->{
        JSONObject root=null;
        try{root=jikan("/genres/anime");}catch(Exception ignored){}
        JSONObject taxonomy=null;
        try{taxonomy=anilistTaxonomy();}catch(Exception ignored){}
        JSONArray out=new JSONArray();
        JSONArray data=root==null?null:root.optJSONArray("data");
        if(data!=null)for(int i=0;i<data.length();i++){
            JSONObject x=data.optJSONObject(i);if(x==null)continue;
            String name=x.optString("name","").trim();if(name.isEmpty())continue;
            int id=x.optInt("mal_id",0);
            JSONObject item=new JSONObject().put("id",id).put("name",name).put("count",x.optInt("count",0)).put("category",malTagCategory(id));
            if(taxonomy!=null){
                JSONObject hit=resolveAniListTag(name,taxonomy);
                item.put("supported",hit!=null);
                if(hit!=null)item.put("anilist",hit.optString("name"));
            }
            out.put(item);
        }
        return out;
    }); }

    /** AniSkip: resolve the show's MAL id (via AniList, cached) and fetch the
     *  community skip times for an episode over the app's own transport, so
     *  the player never depends on a WebView fetch or on the search-time
     *  enrichment having attached anilist.idMal. Episodes with a resolved MAL
     *  id but no community data are cached so they aren't re-queried; a failed
     *  lookup (mal_id 0) is returned as an error so cachedObject never caches
     *  it — a transient AniList failure must not lock the episode into
     *  emptiness for an hour. */
    public JSONObject skipTimes(String title, String episode) throws Exception {
        return cachedObject("aniskip|"+title+"|"+episode,TTL_HOUR,()->{
            int malId=0;
            try{JSONObject media=aniList(title);malId=media==null?0:media.optInt("idMal",0);}catch(Exception ignored){}
            JSONObject out=new JSONObject().put("mal_id",malId);
            if(malId<=0)return out.put("error","could not resolve MAL id").put("results",new JSONArray());
            String url="https://api.aniskip.com/v2/skip-times/"+malId+"/"+URLEncoder.encode(episode,"UTF-8")
                +"?types=op&types=ed&types=mixed-op&types=mixed-ed&types=recap&episodeLength=0";
            try{JSONObject data=json(get(url,"https://api.aniskip.com","https://api.aniskip.com"));
                out.put("results",data.optJSONArray("results")==null?new JSONArray():data.optJSONArray("results"));}
            catch(Exception ignored){out.put("results",new JSONArray());}
            return out;
        });
    }

    private JSONArray enrich(JSONArray input,int limit) throws Exception { JSONArray out=new JSONArray();for(int i=0;i<input.length()&&i<limit;i++){JSONObject item=input.optJSONObject(i);if(item==null)continue;try{item.put("anilist",aniList(item.optString("title")));}catch(Exception ignored){}out.put(item);}return out; }
    private JSONObject aniList(String title) throws Exception {String q="query($search:String){Media(search:$search,type:ANIME){"+MEDIA_FIELDS+"}}";return postJson(ANILIST,new JSONObject().put("query",q).put("variables",new JSONObject().put("search",title))).optJSONObject("data").optJSONObject("Media");}
    private JSONObject jikan(String path) throws Exception{return json(get(JIKAN+path,"https://jikan.moe/","https://jikan.moe"));}

    /** A card with no id can only be found by one title search each, so a
     *  response runs at most this many of them. Id lookups are batched and are
     *  not capped. */
    private static final int TITLE_BUDGET = 12;
    /** Jikan can be slow, so only the first few failures of a feed reach it. */
    private static final int MAL_TRIES = 3;

    /** Live providers such as Hianime return only a title, and older cached
     *  cards can predate a show's AniList entry, so search rows render with no
     *  poster. Fill the missing covers before the cards leave the app: AniList
     *  first (by id, then MAL id, then title), then MAL through Jikan. Only
     *  cards without a cover are looked up, and all the ids of a feed go out in
     *  one AniList request — a Home line can miss 20 covers, and one round trip
     *  replaces 20. Every result is cached for a day. */
    public JSONArray fillCovers(JSONArray cards){
        if(cards==null||cards.length()==0)return cards;
        List<JSONObject> pending=new ArrayList<>();
        List<String> keys=new ArrayList<>(), titles=new ArrayList<>();
        List<Integer> aniIds=new ArrayList<>(), malIds=new ArrayList<>();
        for(int i=0;i<cards.length();i++){
            JSONObject card=cards.optJSONObject(i);
            if(card==null||hasCover(card))continue;
            JSONObject al=card.optJSONObject("anilist");
            String title=cleanText(card.opt("title"));
            if(title.isEmpty())title=cleanText(card.opt("raw_title"));
            int ani=idValue(al==null?"":al.optString("id",""));
            int mal=idValue(al==null?"":al.optString("idMal",""));
            if(ani==0&&mal==0&&title.isEmpty())continue;
            String key="cover|"+(ani>0?"ani"+ani:mal>0?"mal"+mal:normalize(title));
            // An empty cached object means "nothing found": applyCover skips it
            // and the card is not looked up again until the entry expires.
            JSONObject hit=cachedCover(key);
            if(hit!=null){try{applyCover(card,hit);}catch(Exception ignored){}continue;}
            pending.add(card);keys.add(key);titles.add(title);
            aniIds.add(ani);malIds.add(mal);
        }
        if(pending.isEmpty())return cards;
        Map<Integer,JSONObject> byAni=aniListBatch("id_in","id",aniIds),byMal=aniListBatch("idMal_in","idMal",malIds);
        int titleTries=0,malTries=0;
        for(int i=0;i<pending.size();i++){
            JSONObject card=pending.get(i);
            String title=titles.get(i);
            JSONObject media=byAni.get(aniIds.get(i));
            if(!hasCoverImage(media))media=byMal.get(malIds.get(i));
            // The batch missed or the card had no id, so the title is the only
            // route left. The budget stops a feed of id-less cards (Hianime
            // search) from costing one search each; those cards stay uncached
            // so a later feed can still fill them.
            if(!hasCoverImage(media)){
                if(title.isEmpty()||titleTries>=TITLE_BUDGET)continue;
                titleTries++;
                try{media=aniList(title);}catch(Exception ignored){}
            }
            // Last resort: MAL through Jikan, which is slow, so only the first
            // few misses of a feed reach it.
            if(!hasCoverImage(media)&&!title.isEmpty()&&malTries<MAL_TRIES){
                malTries++;
                try{media=malCover(title);}catch(Exception ignored){}
            }
            if(!hasCoverImage(media))media=new JSONObject();
            storeCover(keys.get(i),media);
            try{applyCover(card,media);}catch(Exception ignored){}
        }
        return cards;
    }

    private static boolean hasCover(JSONObject card){
        if(!card.optString("thumbnail","").isEmpty())return true;
        return hasCoverImage(card.optJSONObject("anilist"));
    }
    private static boolean hasCoverImage(JSONObject media){
        if(media==null)return false;
        JSONObject cover=media.optJSONObject("coverImage");
        if(cover==null)return false;
        return !cover.optString("medium","").isEmpty()||!cover.optString("large","").isEmpty()||!cover.optString("extraLarge","").isEmpty();
    }
    /** Many covers in one AniList request: Page{media(<field>:[ids])} for the
     *  whole feed, chunked at the 50-per-page API limit. Keyed by the id asked
     *  for (id or idMal), so the caller can pick its result without a scan. */
    private Map<Integer,JSONObject> aniListBatch(String field,String keyField,List<Integer> ids){
        Map<Integer,JSONObject> out=new HashMap<>();
        List<Integer> wanted=new ArrayList<>();
        for(Integer id:ids)if(id!=null&&id>0&&!wanted.contains(id))wanted.add(id);
        for(int start=0;start<wanted.size();start+=50){
            JSONArray list=new JSONArray();
            for(Integer id:wanted.subList(start,Math.min(wanted.size(),start+50)))list.put(id.intValue());
            String q="query($ids:[Int]){Page(page:1,perPage:50){media("+field+":$ids,type:ANIME){"+MEDIA_FIELDS+"}}}";
            try{
                JSONObject page=postJson(ANILIST,new JSONObject().put("query",q).put("variables",new JSONObject().put("ids",list)))
                    .optJSONObject("data").optJSONObject("Page");
                JSONArray media=page==null?null:page.optJSONArray("media");
                for(int i=0;media!=null&&i<media.length();i++){
                    JSONObject m=media.optJSONObject(i);
                    if(m!=null)out.put(m.optInt(keyField,0),m);
                }
            }catch(Exception ignored){}
        }
        return out;
    }
    private static int idValue(String id){
        if(id==null||id.isEmpty()||id.equals("null"))return 0;
        try{int value=Integer.parseInt(id.trim());return value>0?value:0;}catch(Exception ignored){return 0;}
    }
    private JSONObject cachedCover(String key){
        CacheStore c=cache;
        if(c==null)return null;
        String hit=c.get(key);
        if(hit==null)return null;
        try{return new JSONObject(hit);}catch(Exception ignored){return null;}
    }
    private void storeCover(String key,JSONObject value){
        CacheStore c=cache;
        if(c==null||value==null)return;
        try{c.put(key,value.toString(),TTL_DAY);}catch(Exception ignored){}
    }
    /** MAL poster fallback: Jikan search, converted to the AniList shape. */
    private JSONObject malCover(String title)throws Exception{
        JSONObject root=jikan("/anime?q="+URLEncoder.encode(title,"UTF-8")+"&limit=1&sfw=true");
        JSONArray data=root.optJSONArray("data");
        JSONObject first=data==null||data.length()==0?null:data.optJSONObject(0);
        if(first==null)return null;
        JSONObject al=normalizeJikan(first).optJSONObject("anilist");
        return hasCoverImage(al)?al:null;
    }
    /** Copy the looked-up art (and any missing metadata) onto the provider card. */
    private void applyCover(JSONObject card,JSONObject media)throws Exception{
        JSONObject cover=media.optJSONObject("coverImage");
        if(cover==null)return;
        JSONObject al=card.optJSONObject("anilist");
        if(al==null){
            card.put("anilist",media);
        }else{
            if(!hasCoverImage(al))al.put("coverImage",cover);
            if(al.optString("bannerImage","").isEmpty()&&!media.optString("bannerImage","").isEmpty())al.put("bannerImage",media.optString("bannerImage"));
            if(al.optJSONObject("title")==null&&media.optJSONObject("title")!=null)al.put("title",media.optJSONObject("title"));
            if(al.opt("episodes")==null&&media.opt("episodes")!=null)al.put("episodes",media.opt("episodes"));
            if(al.opt("averageScore")==null&&media.opt("averageScore")!=null)al.put("averageScore",media.opt("averageScore"));
            if(al.opt("seasonYear")==null&&media.opt("seasonYear")!=null)al.put("seasonYear",media.opt("seasonYear"));
        }
        if(card.optString("thumbnail","").isEmpty()){
            String thumb=cover.optString("large",cover.optString("medium",cover.optString("extraLarge","")));
            if(!thumb.isEmpty())card.put("thumbnail",thumb);
        }
    }
    private JSONObject normalizeJikan(JSONObject entry)throws Exception{JSONObject d=entry.optJSONObject("data");if(d==null)d=entry;JSONObject images=d.optJSONObject("images"),jpg=images==null?null:images.optJSONObject("jpg"),webp=images==null?null:images.optJSONObject("webp");String title=cleanOptString(d,"title");if(title.isEmpty())title=cleanOptString(d,"title_english");if(title.isEmpty())title=cleanOptString(d,"title_japanese");String eng=cleanOptString(d,"title_english");JSONObject titles=new JSONObject().put("english",eng.isEmpty()?title:eng).put("romaji",title);String jSmall=jpg==null?"":jpg.optString("small_image_url",jpg.optString("image_url"));String jMid=jpg==null?"":jpg.optString("image_url",jSmall);String jLarge=jpg==null?"":jpg.optString("large_image_url",jMid);String wSmall=webp==null?"":webp.optString("small_image_url",webp.optString("image_url"));String wMid=webp==null?"":webp.optString("image_url",wSmall);String wLarge=webp==null?"":webp.optString("large_image_url",wMid);JSONObject cover=new JSONObject().put("medium",wSmall.isEmpty()?jSmall:wSmall).put("large",wMid.isEmpty()?jMid:wMid).put("extraLarge",wLarge.isEmpty()?jLarge:wLarge);JSONArray genres=new JSONArray(),gs=d.optJSONArray("genres");if(gs!=null)for(int i=0;i<gs.length();i++)genres.put(gs.optJSONObject(i).optString("name"));JSONObject al=new JSONObject().put("title",titles).put("coverImage",cover).put("averageScore",d.optDouble("score")*10).put("episodes",d.opt("episodes")).put("status",d.optString("status")).put("seasonYear",d.opt("year")).put("description",d.optString("synopsis")).put("genres",genres).put("isAdult",d.optString("rating").toLowerCase().startsWith("rx"));return new JSONObject().put("id",JSONObject.NULL).put("jikan_id",d.optInt("mal_id")).put("title",title).put("thumbnail",wMid.isEmpty()?jMid:wMid).put("score",d.opt("score")).put("anilist",al);}

    private String findEpisodeId(Object value,String wanted){if(value instanceof JSONObject){JSONObject o=(JSONObject)value;if(o.has("id")&&wanted.equals(o.optString("number")))return o.optString("id");for(Iterator<String> it=o.keys();it.hasNext();){String found=findEpisodeId(o.opt(it.next()),wanted);if(!found.isEmpty())return found;}}else if(value instanceof JSONArray){JSONArray a=(JSONArray)value;for(int i=0;i<a.length();i++){String found=findEpisodeId(a.opt(i),wanted);if(!found.isEmpty())return found;}}return "";}
    private void collectEpisodeNumbers(Object value,List<String> out){if(value instanceof JSONObject){JSONObject o=(JSONObject)value;if(o.has("id")&&o.has("number")){String n=o.optString("number");if(!n.isEmpty())out.add(n);}for(Iterator<String> it=o.keys();it.hasNext();)collectEpisodeNumbers(o.opt(it.next()),out);}else if(value instanceof JSONArray){JSONArray a=(JSONArray)value;for(int i=0;i<a.length();i++)collectEpisodeNumbers(a.opt(i),out);}}
    private String findEmbed(Object value,String language,boolean inherited){if(value instanceof JSONObject){JSONObject o=(JSONObject)value;boolean matched=inherited||language.equalsIgnoreCase(o.optString("code"))||language.equalsIgnoreCase(o.optString("language"));String embed=o.optString("embed_url");if(matched&&!embed.isEmpty())return unescapeUrl(embed);for(Iterator<String> it=o.keys();it.hasNext();){String key=it.next();String found=findEmbed(o.opt(key),language,matched||language.equalsIgnoreCase(key));if(!found.isEmpty())return found;}}else if(value instanceof JSONArray){JSONArray a=(JSONArray)value;for(int i=0;i<a.length();i++){String found=findEmbed(a.opt(i),language,inherited);if(!found.isEmpty())return found;}}return "";}
    private String bestVariant(String master,String manifest){return pickVariant(master,manifest,0);}
    /** Pick a variant playlist from a master manifest: the highest rendition when
     *  targetHeight<=0, otherwise the closest at-or-below the requested height
     *  (falling back to the smallest above it). Shared by the web player (best
     *  quality) and the native downloader (user-chosen Default Quality). */
    static String pickVariant(String master,String manifest,int targetHeight){
        List<String[]> links=new ArrayList<>();
        for(String part:manifest.split("#EXT-X-STREAM-INF")){
            part=part.split("#EXT-X-I-FRAME")[0];
            Matcher rm=Pattern.compile("RESOLUTION=\\d+x(\\d+)").matcher(part);
            if(!rm.find())continue;
            Matcher um=Pattern.compile("https?://[^\\s#\\\"]+").matcher(part);
            String uri=um.find()?um.group():null;
            if(uri==null){
                // The transports return manifests with every \r\n stripped, so a
                // relative variant URI is glued onto the STREAM-INF line
                // (e.g. NAME="720p"index-f1.m3u8). Recover it by looking for the
                // trailing attribute the URI follows, rather than relying on the
                // whitespace split that works only for untouched manifests.
                Matcher vm=Pattern.compile("(?:NAME=\"[^\"]*\"|RESOLUTION=\\d+x\\d+|BANDWIDTH=\\d+)\\s*([^\\s#\"\\\\]+)$").matcher(part.trim());
                if(vm.find()){
                    String candidate=vm.group(1);
                    // A mis-segment leaves attribute glue (commas/equals) in the
                    // "URI" — only accept a clean trailing token.
                    if(candidate.indexOf('=')<0&&candidate.indexOf(',')<0)uri=candidate;
                }
            }
            if(uri==null){String[] toks=part.trim().split("\\s+");if(toks.length>0)uri=toks[toks.length-1];}
            if(uri==null||uri.isEmpty())continue;
            links.add(new String[]{rm.group(1),absoluteUrl(master,uri)});
        }
        if(links.isEmpty())return "";
        int target=targetHeight>0?targetHeight:Integer.MAX_VALUE;
        String best=null,above=null;int bestH=-1,aboveH=Integer.MAX_VALUE;
        for(String[] l:links){
            int h=quality(l[0]);
            if(h<=target&&h>bestH){bestH=h;best=l[1];}
            else if(h>target&&h<aboveH){aboveH=h;above=l[1];}
        }
        return best!=null?best:(above!=null?above:links.get(0)[1]);
    }
    private static int scoreName(String title,String wanted){String n=normalize(title);if(n.equals(wanted))return 1000;if(n.startsWith(wanted))return 700;if(n.contains(wanted))return 500;return 0;}
    private static String normalize(String s){return java.text.Normalizer.normalize(s==null?"":s.toLowerCase(Locale.US),java.text.Normalizer.Form.NFD).replaceAll("\\p{M}+","").replaceAll("[^\\p{L}\\p{N}]+"," ").trim();}
    private static String numericId(String slug){int p=slug.lastIndexOf('-');return p<0?slug:slug.substring(p+1);}
    private static double number(String s){try{return Double.parseDouble(s);}catch(Exception e){return 0;}}
    private static int quality(String s){Matcher m=Pattern.compile("^(\\d+)").matcher(s);return m.find()?Integer.parseInt(m.group(1)):0;}
    private static String html(String s){return s.replace("&#039;","'").replace("&quot;","\"").replace("&amp;","&");}
    private static String unescapeUrl(String s){return s.replace("\\/","/").replace("\\u0026","&");}
    private static String absoluteUrl(String base,String value){try{return new URL(new URL(base),unescapeUrl(value)).toString();}catch(Exception e){return unescapeUrl(value);}}
    private static JSONObject error(String message)throws Exception{return new JSONObject().put("error",message);}
    private static JSONObject json(String body)throws Exception{rejectCloudflare(body);return new JSONObject(body);}
    static void rejectCloudflare(String body)throws IOException{if(body!=null&&body.contains("Just a moment"))throw new IOException("AniDB blocked this request (Cloudflare challenge). Try again in a moment.");}
    private JSONArray cachedArray(String key,long ttl,Callable<JSONArray> load)throws Exception{
        CacheStore c=cache;
        if(c!=null){
            String hit=c.get(key);
            // Empty results are treated as a miss: a transient failure or a stale
            // "no results" page must not lock a query into emptiness for its TTL.
            if(hit!=null)try{JSONArray cached=new JSONArray(hit);if(cached.length()>0)return cached;}catch(Exception ignored){}
        }
        JSONArray value=load.call();
        if(c!=null&&value.length()>0)c.put(key,value.toString(),ttl);
        return value;
    }
    private JSONObject cachedObject(String key,long ttl,Callable<JSONObject> load)throws Exception{CacheStore c=cache;if(c!=null){String hit=c.get(key);if(hit!=null)try{return new JSONObject(hit);}catch(Exception ignored){}}JSONObject value=load.call();// Never cache error payloads — a transient failure shouldn't poison the cache.
        if(c!=null&&!value.has("error"))c.put(key,value.toString(),ttl);return value;}
    private JSONObject postJson(String url,JSONObject body)throws Exception{return json(request("POST",url,body.toString(),ANIDB,ANIDB));}
    private String get(String url,String referer,String origin)throws Exception{return request("GET",url,null,referer,origin);}
    /** GET an anidb.app URL and fail fast on an empty body, mirroring ani-cli
     *  v5.0.4's anidb_curl status check and the empty-response guards in
     *  anidb_search/anidb_episodes ("Connection error: no response from $base_api"). */
    private String anidbGet(String url) throws Exception {
        String body=get(url,ANIDB,ANIDB);
        rejectCloudflare(body);
        if(body.isEmpty())throw new IOException("Connection error: no response from "+ANIDB);
        return body;
    }
    private String request(String method,String url,String body,String referer,String origin)throws Exception{
        IOException lastChallenge=null;
        for(int attempt=0;attempt<3;attempt++){
            try{return transport.request(method,url,body,referer,origin);}
            catch(IOException e){
                if(e.getMessage()!=null&&e.getMessage().contains("Cloudflare")){
                    lastChallenge=e;
                    try{Thread.sleep(10000L*(attempt+1));}catch(InterruptedException ie){Thread.currentThread().interrupt();break;}
                }else throw e;
            }
        }
        throw lastChallenge!=null?lastChallenge:new IOException("Request failed");
    }

    /** Default transport: plain HttpURLConnection (also the JVM/test fallback when Cronet is unavailable). */
    public static final class HttpUrlConnectionTransport implements HttpTransport {
        public static final HttpUrlConnectionTransport INSTANCE=new HttpUrlConnectionTransport();
        @Override
        public String request(String method,String url,String body,String referer,String origin)throws IOException{
            return request(method,url,body,referer,origin,null);
        }
        @Override
        public String request(String method,String url,String body,String referer,String origin,Map<String,String> extra)throws IOException{
            URL parsed=new URL(url);
            if(!"http".equalsIgnoreCase(parsed.getProtocol())&&!"https".equalsIgnoreCase(parsed.getProtocol()))
                throw new IOException("Unsupported protocol: "+parsed.getProtocol());
            HttpURLConnection c=(HttpURLConnection)parsed.openConnection();
            c.setRequestMethod(method);
            c.setConnectTimeout(12000);c.setReadTimeout(15000);
            c.setRequestProperty("User-Agent",UA);
            c.setRequestProperty("Accept","text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8");
            c.setRequestProperty("Accept-Language","en-US,en;q=0.9");
            if(referer!=null&&!referer.isEmpty())c.setRequestProperty("Referer",referer);
            if(origin!=null)c.setRequestProperty("Origin",origin);
            if(extra!=null)for(Map.Entry<String,String> e:extra.entrySet())c.setRequestProperty(e.getKey(),e.getValue());
            if(body!=null){c.setDoOutput(true);c.setRequestProperty("Content-Type","application/json");try(OutputStream o=c.getOutputStream()){o.write(body.getBytes(StandardCharsets.UTF_8));}}
            int code=c.getResponseCode();
            InputStream in=code>=400?c.getErrorStream():c.getInputStream();
            if(in==null)throw new IOException("Request failed: HTTP "+code+" from "+url);
            try(BufferedReader r=new BufferedReader(new InputStreamReader(in,StandardCharsets.UTF_8))){StringBuilder out=new StringBuilder();String line;while((line=r.readLine())!=null)out.append(line);String result=out.toString();rejectCloudflare(result);if(code<200||code>=300)throw new IOException("Request failed: HTTP "+code+" from "+url);return result;}
        }
    }
}
