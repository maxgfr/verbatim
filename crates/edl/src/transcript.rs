//! Cuts found in a transcript (fillers, silences, a phrase), and the
//! transcript moved onto the edited timeline.
//!
//! The shape is llm-connect's `Transcript`, the one the site exports as JSON
//! and the CLI writes: `segments` and `words` of `{ text, start, end }`.

use crate::ranges::{Range, merge};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Piece {
    pub text: String,
    pub start: f64,
    pub end: f64,
    /// For a segment: how sure the model was of it, 0 to 1. Unknown for a corrected segment, and
    /// for models that do not say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<f64>,
}

/// Under this, a segment is reported as unsure. The site has the same limit (`UNSURE` in
/// src/engine/confidence.ts, with what it was measured on).
pub const UNSURE: f64 = 0.5;

impl Piece {
    /// Whether the model was not sure of it: a short or unclear clip can come back as a sentence
    /// nobody said, worded as well as the others.
    pub fn unsure(&self) -> bool {
        self.confidence.is_some_and(|c| c < UNSURE)
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Transcript {
    #[serde(default)]
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    #[serde(default)]
    pub segments: Vec<Piece>,
    #[serde(default)]
    pub words: Vec<Piece>,
    #[serde(default = "no_timings")]
    pub word_timings: String,
}

fn no_timings() -> String {
    "none".into()
}

/// Hesitations, in the languages the models hear most. Matched on the whole
/// word, case and punctuation aside.
pub const DEFAULT_FILLERS: &[&str] = &[
    // French
    "euh", "euhh", "heu", "heuu", "hum", "hmm", "hm", "bah", "beh", "mmh", "mh", "eh",
    // English
    "um", "umm", "uh", "uhh", "uhm", "erm", "er", "ah", "mm", "mhm",
    // German, Spanish, Italian
    "äh", "ähm", "öh", "ehm", "eeh",
];

/// Hesitations that are ordinary words elsewhere, and the languages where they are:
/// "er" is "he" in German, "is" in Danish; "um" is "a" in Portuguese, "at" in German.
const ORDINARY: &[(&str, &[&str])] = &[
    (
        "er",
        &["de", "nl", "da", "nb", "nn", "no", "sv", "lb", "is"],
    ),
    (
        "um",
        &[
            "de", "pt", "gl", "lb", "is", "hr", "sr", "bs", "sl", "sk", "cs",
        ],
    ),
];

/// Everyday words that give those languages away when the model did not name one.
const TELLTALES: &[(&str, &str)] = &[
    ("und", "de"),
    ("nicht", "de"),
    ("não", "pt"),
    ("uma", "pt"),
    ("het", "nl"),
    ("een", "nl"),
    ("og", "da"),
    ("ikke", "da"),
    ("och", "sv"),
    ("inte", "sv"),
];

fn bare(word: &str) -> String {
    word.trim_matches(|c: char| !c.is_alphanumeric())
        .to_lowercase()
}

/// The filler words, each as its own range. `language` (ISO 639-1, a region is ignored) leaves out
/// those that are ordinary words in it.
pub fn fillers(words: &[Piece], language: Option<&str>) -> Vec<Range> {
    let code = language
        .and_then(|l| l.split(['-', '_']).next())
        .map(str::to_lowercase)
        .filter(|l| !l.is_empty())
        .or_else(|| {
            words.iter().find_map(|w| {
                let b = bare(&w.text);
                TELLTALES
                    .iter()
                    .find(|(t, _)| *t == b)
                    .map(|(_, l)| (*l).to_string())
            })
        })
        .unwrap_or_default();
    let list: Vec<&str> = DEFAULT_FILLERS
        .iter()
        .copied()
        .filter(|f| {
            !ORDINARY
                .iter()
                .any(|(w, langs)| w == f && langs.contains(&code.as_str()))
        })
        .collect();
    fillers_in(words, &list)
}

/// The words of `list` (a filler list for any language), each as its own range.
pub fn fillers_in<S: AsRef<str>>(words: &[Piece], list: &[S]) -> Vec<Range> {
    let list: Vec<String> = list
        .iter()
        .map(|w| bare(w.as_ref()))
        .filter(|w| !w.is_empty())
        .collect();
    merge(
        words
            .iter()
            .filter(|w| list.contains(&bare(&w.text)))
            .map(|w| Range::new(w.start, w.end))
            .collect(),
    )
}

/// Pauses of at least `min_gap` seconds between words (and before the first
/// and after the last one, given the duration), shortened by `pad` on each side
/// so speech is not clipped.
pub fn silences(words: &[Piece], duration: f64, min_gap: f64, pad: f64) -> Vec<Range> {
    let mut out = Vec::new();
    let mut at = 0.0_f64;
    let mut first = true;
    for w in words {
        let gap_start = if first { 0.0 } else { at + pad };
        let gap_end = w.start - pad;
        if w.start - at >= min_gap && gap_end > gap_start {
            out.push(Range::new(gap_start, gap_end));
        }
        at = at.max(w.end);
        first = false;
    }
    if !words.is_empty() && duration - at >= min_gap {
        out.push(Range::new(at + pad, duration));
    }
    merge(out)
}

/// Every place the words say `query` (a word or a phrase), from its first
/// word's start to its last word's end.
pub fn find_text(words: &[Piece], query: &str) -> Vec<Range> {
    let q: Vec<String> = query
        .split_whitespace()
        .map(bare)
        .filter(|w| !w.is_empty())
        .collect();
    if q.is_empty() {
        return vec![];
    }
    let norm: Vec<String> = words.iter().map(|w| bare(&w.text)).collect();
    let mut out = Vec::new();
    for i in 0..words.len().saturating_sub(q.len() - 1) {
        if norm[i..i + q.len()] == q[..] {
            out.push(Range::new(words[i].start, words[i + q.len() - 1].end));
        }
    }
    merge(out)
}

/// Words joined back into text, without a space before closing punctuation.
pub fn join_words<'a>(words: impl IntoIterator<Item = &'a str>) -> String {
    let mut out = String::new();
    for w in words.into_iter().map(str::trim).filter(|w| !w.is_empty()) {
        let glued = w.starts_with([',', '.', '!', '?', ';', ':', ')', '…', '%'])
            || out.ends_with(['(', '\'', '’']);
        if !out.is_empty() && !glued {
            out.push(' ');
        }
        out.push_str(w);
    }
    out
}

/// Words grouped into segments: at the end of a sentence, before a pause of
/// `pause` seconds, or past `max_words` words (then at the next comma when one comes soon).
pub fn segments_from_words(words: &[Piece], pause: f64, max_words: usize) -> Vec<Piece> {
    let mut out: Vec<Piece> = Vec::new();
    let mut cur: Vec<&Piece> = Vec::new();
    let flush = |cur: &mut Vec<&Piece>, out: &mut Vec<Piece>| {
        if let (Some(first), Some(last)) = (cur.first(), cur.last()) {
            out.push(Piece {
                text: join_words(cur.iter().map(|w| w.text.as_str())),
                start: first.start,
                end: last.end,
                ..Piece::default()
            });
        }
        cur.clear();
    };
    for (i, w) in words.iter().enumerate() {
        // A word that is only punctuation belongs to the phrase that just ended.
        if cur.is_empty()
            && !w.text.chars().any(char::is_alphanumeric)
            && let Some(last) = out.last_mut()
        {
            last.text = join_words([last.text.as_str(), w.text.as_str()]);
            last.end = last.end.max(w.end);
            continue;
        }
        cur.push(w);
        let t = w.text.trim_end();
        let next_gap = words.get(i + 1).map_or(0.0, |n| n.start - w.end);
        let sentence = t.ends_with(['.', '!', '?', '…']);
        let long = cur.len() >= max_words
            && (t.ends_with([',', ';', ':']) || cur.len() >= max_words + max_words / 2);
        if sentence || next_gap >= pause || long {
            flush(&mut cur, &mut out);
        }
    }
    flush(&mut cur, &mut out);
    out
}

/// Each segment's time spread over its words, in proportion to their length:
/// for models that time phrases, not words (Canary).
pub fn words_from_segments(segments: &[Piece]) -> Vec<Piece> {
    let mut out = Vec::new();
    for s in segments {
        out.extend(words_from_tokens(s.text.split_whitespace(), s.start, s.end));
    }
    out
}

fn words_from_tokens<'a>(
    words: impl Iterator<Item = &'a str> + Clone,
    start: f64,
    end: f64,
) -> Vec<Piece> {
    let total: usize = words.clone().map(|w| w.chars().count()).sum();
    let mut at = start;
    words
        .map(|w| {
            let len = (end - start) * w.chars().count() as f64 / total as f64;
            let piece = Piece {
                text: w.to_string(),
                start: at,
                end: at + len,
                ..Piece::default()
            };
            at += len;
            piece
        })
        .collect()
}

/// Where a segment's words are in `words`, both in time order.
fn own_words(segment: &Piece, words: &[Piece]) -> std::ops::Range<usize> {
    let first = words.partition_point(|w| w.start < segment.start - 0.005);
    let last = words.partition_point(|w| w.start < segment.end - 0.005);
    first..last.max(first)
}

fn same_letters(words: &[Piece], text: &str) -> bool {
    words
        .iter()
        .flat_map(|w| w.text.chars())
        .filter(|c| !c.is_whitespace())
        .eq(text.chars().filter(|c| !c.is_whitespace()))
}

/// A text's words; a sign standing alone ("«", "?", "–") stays with its neighbour, space included.
fn tokens(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut lead = String::new();
    for t in text.split_whitespace() {
        if t.chars().any(char::is_alphanumeric) {
            out.push(format!("{lead}{t}"));
            lead.clear();
        } else if let Some(last) = out.last_mut() {
            last.push(' ');
            last.push_str(t);
        } else {
            lead.push_str(t);
            lead.push(' ');
        }
    }
    out
}

/// `text`'s words timed from what was said: a word that is still there keeps its time, the
/// others share the time of the words they replace, or of the word before them.
fn retime(text: &str, said: &[Piece], segment: &Piece) -> Vec<Piece> {
    let new = tokens(text);
    let spread = |texts: &[String], start: f64, end: f64, out: &mut Vec<Piece>| {
        out.extend(words_from_tokens(
            texts.iter().map(String::as_str),
            start,
            end.max(start),
        ));
    };
    let mut out = Vec::with_capacity(new.len());
    if said.is_empty() || new.len().saturating_mul(said.len()) > 4_000_000 {
        spread(&new, segment.start, segment.end, &mut out);
        return out;
    }
    // Longest common subsequence of the two word lists.
    let a: Vec<String> = new.iter().map(|w| bare(w)).collect();
    let b: Vec<String> = said.iter().map(|w| bare(&w.text)).collect();
    let width = b.len() + 1;
    let mut lcs = vec![0_u32; (a.len() + 1) * width];
    for i in (0..a.len()).rev() {
        for j in (0..b.len()).rev() {
            lcs[i * width + j] = if a[i] == b[j] {
                lcs[(i + 1) * width + j + 1] + 1
            } else {
                lcs[(i + 1) * width + j].max(lcs[i * width + j + 1])
            };
        }
    }
    let (mut i, mut j) = (0, 0);
    loop {
        // The words changed before the next one the two lists share.
        let (from, was) = (i, j);
        while i < a.len() && j < b.len() && a[i] != b[j] {
            if lcs[(i + 1) * width + j] >= lcs[i * width + j + 1] {
                i += 1;
            } else {
                j += 1;
            }
        }
        if i == a.len() || j == b.len() {
            (i, j) = (a.len(), b.len());
        }
        if from < i {
            if was < j {
                spread(&new[from..i], said[was].start, said[j - 1].end, &mut out);
            } else if let Some(prev) = out.pop() {
                let mut texts = vec![prev.text];
                texts.extend_from_slice(&new[from..i]);
                spread(&texts, prev.start, prev.end, &mut out);
            } else {
                // Added before the first word: they share its time.
                let first = &said[j.min(said.len() - 1)];
                let mut texts = new[from..i].to_vec();
                if i < a.len() {
                    texts.push(new[i].clone());
                    (i, j) = (i + 1, j + 1);
                }
                spread(&texts, first.start, first.end, &mut out);
                continue;
            }
        }
        if i == a.len() {
            return out;
        }
        out.push(Piece {
            text: new[i].clone(),
            start: said[j].start,
            end: said[j].end,
            ..Piece::default()
        });
        (i, j) = (i + 1, j + 1);
    }
}

/// The words of a transcript whose segments were corrected: those of a corrected segment are
/// its text's, on the times of the words said. Untouched segments keep theirs.
pub fn sync_words(t: &Transcript) -> Vec<Piece> {
    if t.words.is_empty() {
        return vec![];
    }
    let mut out = Vec::with_capacity(t.words.len());
    let mut done = 0;
    for s in &t.segments {
        let own = own_words(s, &t.words);
        let own = own.start.max(done)..own.end.max(done);
        out.extend_from_slice(&t.words[done..own.start]);
        done = own.end;
        let said = &t.words[own];
        if same_letters(said, &s.text) {
            out.extend_from_slice(said);
        } else {
            out.extend(retime(&s.text, said, s));
        }
    }
    out.extend_from_slice(&t.words[done..]);
    out
}

/// A time on the original timeline moved onto the edited one: earlier cuts
/// pulled out, and a time inside a cut taken to where the cut was.
fn shift(t: f64, delete: &[Range]) -> f64 {
    let mut removed = 0.0;
    for r in delete {
        if t >= r.end {
            removed += r.len();
        } else if t > r.start {
            removed += t - r.start;
        } else {
            break;
        }
    }
    ((t - removed) * 1000.0).round() / 1000.0
}

fn remap_pieces(pieces: &[Piece], delete: &[Range]) -> Vec<Piece> {
    pieces
        .iter()
        .filter_map(|p| {
            let (start, end) = (shift(p.start, delete), shift(p.end, delete));
            // A piece that lies entirely inside a cut is gone.
            (end - start > 0.01).then(|| Piece {
                start,
                end,
                ..p.clone()
            })
        })
        .collect()
}

/// The transcript of the edited media: pieces that were cut are dropped, the
/// others moved earlier by what was cut before them. A corrected segment keeps its
/// correction. `delete` must be merged.
pub fn remap(t: &Transcript, delete: &[Range]) -> Transcript {
    let spoken = sync_words(t);
    let words = remap_pieces(&spoken, delete);
    let segments = if spoken.is_empty() {
        remap_pieces(&t.segments, delete)
    } else {
        // A segment cut in part keeps only the words that are left.
        let inside = |w: &Piece| {
            delete
                .iter()
                .any(|r| w.start >= r.start - 0.005 && w.end <= r.end + 0.005)
        };
        t.segments
            .iter()
            .filter_map(|s| {
                let own = &spoken[own_words(s, &spoken)];
                let kept: Vec<&Piece> = own.iter().filter(|w| !inside(w)).collect();
                let (first, last) = (kept.first()?, kept.last()?);
                let text = if kept.len() == own.len() {
                    s.text.trim().to_string()
                } else {
                    join_words(kept.iter().map(|w| w.text.as_str()))
                };
                text.chars().any(char::is_alphanumeric).then(|| Piece {
                    text,
                    start: shift(first.start, delete),
                    end: shift(last.end, delete),
                    confidence: s.confidence,
                })
            })
            .collect()
    };
    let text = segments
        .iter()
        .map(|s| s.text.trim())
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    Transcript {
        text,
        language: t.language.clone(),
        duration: t.duration.map(|d| shift(d, delete)),
        segments,
        words,
        word_timings: t.word_timings.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(text: &str, start: f64, end: f64) -> Piece {
        Piece {
            text: text.into(),
            start,
            end,
            ..Piece::default()
        }
    }

    #[test]
    fn an_unsure_segment_stays_so_once_cut_and_written_out() {
        let t = Transcript {
            text: "Hello. Thanks for watching.".into(),
            language: None,
            duration: Some(4.0),
            segments: vec![
                Piece {
                    confidence: Some(0.94),
                    ..w("Hello.", 1.0, 1.4)
                },
                Piece {
                    confidence: Some(0.31),
                    ..w("Thanks for watching.", 2.0, 3.0)
                },
                // A corrected segment, or a model that does not say.
                w("Bye.", 3.2, 3.6),
            ],
            words: vec![
                w("Hello.", 1.0, 1.4),
                w("Thanks", 2.0, 2.4),
                w("for", 2.4, 2.6),
                w("watching.", 2.6, 3.0),
                w("Bye.", 3.2, 3.6),
            ],
            word_timings: "exact".into(),
        };
        let cut = remap(&t, &[Range::new(0.0, 0.5)]);
        let back: Transcript = serde_json::from_str(&serde_json::to_string(&cut).unwrap()).unwrap();
        let unsure: Vec<bool> = back.segments.iter().map(Piece::unsure).collect();
        assert_eq!(unsure, [false, true, false]);
        assert!(
            !serde_json::to_string(&back.words)
                .unwrap()
                .contains("confidence")
        );
    }

    #[test]
    fn finds_fillers() {
        let words = [
            w("Bonjour,", 0.0, 0.5),
            w("euh", 0.6, 0.9),
            w("je", 1.0, 1.1),
            w("Um.", 1.2, 1.4),
            w("euro", 1.5, 1.9),
        ];
        assert_eq!(
            fillers(&words, None),
            vec![Range::new(0.6, 0.9), Range::new(1.2, 1.4)]
        );
    }

    #[test]
    fn fillers_in_any_language() {
        let words = [w("ähm", 0.0, 0.3), w("also", 0.4, 0.8), w("ēto", 1.0, 1.3)];
        assert_eq!(
            fillers_in(&words, &["ēto", "ÄHM"]),
            vec![Range::new(0.0, 0.3), Range::new(1.0, 1.3)]
        );
        assert!(fillers_in(&words, &[""; 0]).is_empty());
    }

    #[test]
    fn finds_silences_with_padding() {
        let words = [w("a", 2.0, 2.5), w("b", 2.6, 3.0), w("c", 6.0, 6.5)];
        assert_eq!(
            silences(&words, 10.0, 1.0, 0.1),
            vec![
                Range::new(0.0, 1.9),
                Range::new(3.1, 5.9),
                Range::new(6.6, 10.0)
            ]
        );
    }

    #[test]
    fn finds_phrases() {
        let words = [
            w("Le", 0.0, 0.2),
            w("prix,", 0.2, 0.6),
            w("c'est", 0.7, 1.0),
            w("le", 1.0, 1.1),
            w("Prix", 1.1, 1.5),
        ];
        assert_eq!(
            find_text(&words, "le prix"),
            vec![Range::new(0.0, 0.6), Range::new(1.0, 1.5)]
        );
        assert!(find_text(&words, "").is_empty());
        assert!(find_text(&words, "absent du texte entier ici").is_empty());
    }

    #[test]
    fn remaps_after_cuts() {
        let t = Transcript {
            text: String::new(),
            language: Some("fr".into()),
            duration: Some(10.0),
            segments: vec![w("un", 0.0, 2.0), w("deux", 3.0, 4.0), w("trois", 6.0, 8.0)],
            words: vec![],
            word_timings: "exact".into(),
        };
        let out = remap(&t, &[Range::new(2.5, 4.5), Range::new(9.0, 10.0)]);
        assert_eq!(out.segments, vec![w("un", 0.0, 2.0), w("trois", 4.0, 6.0)]);
        assert_eq!(out.duration, Some(7.0));
        assert_eq!(out.text, "un trois");
    }

    #[test]
    fn remap_rebuilds_partly_cut_segments_from_words() {
        let words = vec![
            w("Bonjour", 0.0, 0.5),
            w("euh", 0.6, 0.9),
            w("toi.", 1.0, 1.4),
            w("Euh.", 2.0, 2.3),
        ];
        let t = Transcript {
            text: String::new(),
            language: None,
            duration: Some(3.0),
            segments: vec![w("Bonjour euh toi.", 0.0, 1.4), w("Euh.", 2.0, 2.3)],
            words: words.clone(),
            word_timings: "exact".into(),
        };
        let out = remap(&t, &fillers(&words, None));
        assert_eq!(out.segments, vec![w("Bonjour toi.", 0.0, 1.1)]);
        assert_eq!(out.words.len(), 2);
    }

    fn corrected(text: &str) -> Transcript {
        Transcript {
            text: String::new(),
            language: Some("fr".into()),
            duration: Some(4.0),
            segments: vec![w("Bonjour.", 0.0, 0.5), w(text, 1.0, 3.0)],
            words: vec![
                w("Bonjour.", 0.0, 0.5),
                w("Le", 1.0, 1.2),
                w("pris", 1.2, 1.6),
                w("euh", 1.7, 2.0),
                w("des", 2.1, 2.3),
                w("logiciels.", 2.3, 3.0),
            ],
            word_timings: "exact".into(),
        }
    }

    #[test]
    fn a_corrected_segment_keeps_its_text_in_the_edit() {
        let t = corrected("Le prix, euh, des logiciels libres ?");
        // Nothing of it cut: the text as corrected.
        let out = remap(&t, &[Range::new(0.0, 0.8)]);
        assert_eq!(
            out.segments,
            vec![w("Le prix, euh, des logiciels libres ?", 0.2, 2.2)]
        );
        // A word of it cut: the rest, still as corrected.
        let out = remap(&t, &fillers(&t.words, None));
        assert_eq!(out.segments[1].text, "Le prix, des logiciels libres ?");
        assert_eq!((out.segments[1].start, out.segments[1].end), (1.0, 2.7));
        // Emptied: gone.
        assert_eq!(remap(&corrected(""), &[]).segments.len(), 1);
    }

    #[test]
    fn corrected_words_take_the_times_of_what_was_said() {
        let words = sync_words(&corrected("Alors le prix des logiciels."));
        let ms = |t: f64| (t * 1000.0).round() / 1000.0;
        let times: Vec<(&str, f64, f64)> = words
            .iter()
            .map(|p| (p.text.as_str(), ms(p.start), ms(p.end)))
            .collect();
        assert_eq!(times[0], ("Bonjour.", 0.0, 0.5));
        assert_eq!((times[1].0, times[1].1), ("Alors", 1.0));
        assert_eq!((times[2].0, times[2].2), ("le", 1.2));
        assert_eq!(times[3], ("prix", 1.2, 2.0));
        assert_eq!(times[4], ("des", 2.1, 2.3));
        assert_eq!(times[5], ("logiciels.", 2.3, 3.0));
        // Untouched, nothing moves.
        let same = corrected("Le pris euh des logiciels.");
        assert_eq!(sync_words(&same), same.words);
        // Every word stays inside its segment, in order.
        for text in [
            "un",
            "un deux trois quatre cinq six sept huit neuf",
            "?",
            "des des des",
        ] {
            let words = sync_words(&corrected(text));
            assert!(
                words[1..]
                    .iter()
                    .all(|p| p.start >= 1.0 && p.end <= 3.0 + 1e-9 && p.end >= p.start),
                "{words:?}"
            );
            assert!(words.is_sorted_by(|a, b| a.start <= b.start), "{words:?}");
        }
    }

    #[test]
    fn ordinary_words_are_not_hesitations() {
        let pt = [w("um", 0.0, 0.2), w("livro", 0.2, 0.6), w("hum", 1.0, 1.3)];
        assert_eq!(fillers(&pt, Some("pt-BR")), vec![Range::new(1.0, 1.3)]);
        let de = [
            w("Er", 0.0, 0.2),
            w("ist", 0.2, 0.4),
            w("um", 0.4, 0.5),
            w("äh", 0.6, 0.8),
            w("und", 0.8, 1.0),
        ];
        assert_eq!(fillers(&de, None), vec![Range::new(0.6, 0.8)]);
        let es = [w("este", 0.0, 0.2), w("libro", 0.2, 0.6)];
        assert!(fillers(&es, Some("es")).is_empty());
        let en = [w("um", 0.0, 0.2), w("er", 0.3, 0.4)];
        assert_eq!(fillers(&en, Some("en")).len(), 2);
    }

    #[test]
    fn groups_words_into_segments() {
        let words = [
            w("Bonjour", 0.0, 0.4),
            w(",", 0.4, 0.4),
            w("ça", 0.5, 0.7),
            w("va.", 0.7, 1.0),
            w("Oui", 1.1, 1.3),
            w("l'", 3.0, 3.1),
            w("ami", 3.1, 3.4),
        ];
        let segs = segments_from_words(&words, 1.0, 30);
        assert_eq!(
            segs,
            vec![
                w("Bonjour, ça va.", 0.0, 1.0),
                w("Oui", 1.1, 1.3),
                w("l'ami", 3.0, 3.4)
            ]
        );
    }

    #[test]
    fn spreads_segment_time_over_words() {
        let words = words_from_segments(&[w("un deux", 0.0, 1.0), w("   ", 1.0, 2.0)]);
        assert_eq!(words.len(), 2);
        // "un" is a third of the letters, so a third of the time.
        assert!(
            (words[0].end - 1.0 / 3.0).abs() < 1e-9 && words[1].end == 1.0,
            "{words:?}"
        );
    }

    #[test]
    fn reads_llm_connect_json() {
        let json = r#"{"text":"a","segments":[{"text":"a","start":0,"end":1}],"words":[],"wordTimings":"exact"}"#;
        let t: Transcript = serde_json::from_str(json).unwrap();
        assert_eq!(t.word_timings, "exact");
        assert!(serde_json::to_string(&t).unwrap().contains("wordTimings"));
    }

    #[test]
    fn bare_punctuation_stays_with_the_phrase_before_it() {
        let word = |text: &str, start: f64, end: f64| Piece {
            text: text.into(),
            start,
            end,
            ..Piece::default()
        };
        let words = [
            word("de", 0.0, 0.2),
            word("profil", 0.2, 0.5),
            word(".", 2.0, 2.2),
            word("Donc", 3.0, 3.2),
        ];
        let segments = segments_from_words(&words, 1.0, 30);
        assert_eq!(segments.len(), 2, "{segments:?}");
        assert_eq!(segments[0].text, "de profil.");
        assert_eq!(segments[1].text, "Donc");
    }
}
