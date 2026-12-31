package com.elsnime;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** Converts Miruro subtitle files (ASS/SSA or SRT, sometimes served with a
 *  .vtt label) into WebVTT so the WebView &lt;track&gt; can display them. */
final class SubtitleConverter {
    private SubtitleConverter() {}

    static String toVtt(String raw) {
        if (raw == null || raw.isEmpty()) return "WEBVTT\n\n";
        String text = raw.charAt(0) == '\uFEFF' ? raw.substring(1) : raw;
        String trimmed = text.trim();
        if (trimmed.startsWith("WEBVTT")) return text;
        if (trimmed.startsWith("[Script Info]") || trimmed.contains("[Events]")) return assToVtt(text);
        if (trimmed.contains("-->")) return srtToVtt(text);
        return text;
    }

    private static String assToVtt(String text) {
        List<String> out = new ArrayList<>();
        boolean inEvents = false;
        String[] fields = {"layer", "start", "end", "style", "name", "marginl", "marginr", "marginv", "effect", "text"};
        int startIdx = 1, endIdx = 2, textIdx = 9;
        for (String rawLine : text.split("\\r?\\n")) {
            String line = rawLine.trim();
            if (line.startsWith("[") && line.endsWith("]")) {
                inEvents = line.equalsIgnoreCase("[Events]");
                continue;
            }
            if (!inEvents) continue;
            if (line.regionMatches(true, 0, "Format:", 0, 7)) {
                String[] parts = line.substring(7).split(",");
                fields = new String[parts.length];
                for (int i = 0; i < parts.length; i++) fields[i] = parts[i].trim().toLowerCase(Locale.US);
                startIdx = endIdx = textIdx = -1;
                for (int i = 0; i < fields.length; i++) {
                    if (fields[i].equals("start")) startIdx = i;
                    else if (fields[i].equals("end")) endIdx = i;
                    else if (fields[i].equals("text")) textIdx = i;
                }
                continue;
            }
            if (!line.regionMatches(true, 0, "Dialogue:", 0, 9)) continue;
            if (startIdx < 0 || endIdx < 0 || textIdx < 0) continue;
            String rest = line.substring(9).trim();
            String[] cols = new String[fields.length];
            int from = 0;
            for (int i = 0; i < fields.length - 1; i++) {
                int comma = rest.indexOf(',', from);
                if (comma < 0) { from = rest.length(); break; }
                cols[i] = rest.substring(from, comma);
                from = comma + 1;
            }
            cols[fields.length - 1] = from <= rest.length() ? rest.substring(from) : "";
            if (startIdx >= cols.length || endIdx >= cols.length || textIdx >= cols.length) continue;
            String start = assTime(cols[startIdx]);
            String end = assTime(cols[endIdx]);
            String body = cleanAssText(cols[textIdx]);
            if (start.isEmpty() || end.isEmpty() || body.isEmpty()) continue;
            out.add(start + " --> " + end + "\n" + body + "\n");
        }
        return "WEBVTT\n\n" + String.join("\n", out);
    }

    private static String assTime(String value) {
        if (value == null) return "";
        String s = value.trim().replace(',', '.');
        String[] p = s.split(":");
        try {
            double seconds;
            if (p.length == 3) seconds = Double.parseDouble(p[0]) * 3600 + Double.parseDouble(p[1]) * 60 + Double.parseDouble(p[2]);
            else if (p.length == 2) seconds = Double.parseDouble(p[0]) * 60 + Double.parseDouble(p[1]);
            else return "";
            long ms = Math.round(seconds * 1000);
            long h = ms / 3600000; ms %= 3600000;
            long m = ms / 60000; ms %= 60000;
            long sec = ms / 1000;
            long milli = ms % 1000;
            return String.format(Locale.US, "%02d:%02d:%02d.%03d", h, m, sec, milli);
        } catch (Exception e) { return ""; }
    }

    private static String cleanAssText(String value) {
        String s = value.replaceAll("\\{[^{}]*\\}", "");
        s = s.replace("\\N", "\n").replace("\\n", "\n").replace("\\h", " ");
        return s.replace("\r", "").trim();
    }

    private static String srtToVtt(String text) {
        StringBuilder out = new StringBuilder("WEBVTT\n\n");
        String normalized = text.replace("\r\n", "\n").replace('\r', '\n');
        for (String block : normalized.split("\\n\\s*\\n")) {
            String[] lines = block.split("\\n");
            int timeLine = -1;
            for (int i = 0; i < lines.length && i < 2; i++) {
                if (lines[i].contains("-->")) { timeLine = i; break; }
            }
            if (timeLine < 0) continue;
            String timing = lines[timeLine].replace(',', '.').trim();
            StringBuilder body = new StringBuilder();
            for (int i = timeLine + 1; i < lines.length; i++) {
                if (i > timeLine + 1) body.append('\n');
                body.append(lines[i]);
            }
            String cue = body.toString().trim();
            if (cue.isEmpty()) continue;
            out.append(timing).append('\n').append(cue).append("\n\n");
        }
        return out.toString();
    }
}
