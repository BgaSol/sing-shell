use super::{Color, Part, PARTS, RECORD_BYTES};
use std::sync::Arc;

#[derive(Default)]
pub(super) struct Context {
    secrets: Vec<String>,
    keep: usize,
    suppressed: bool,
}
impl Context {
    pub(super) fn new(secrets: Vec<String>) -> Self {
        let mut context = Self::default();
        for secret in secrets.into_iter().filter(|s| !s.is_empty()) {
            if secret.len() > RECORD_BYTES || secret.contains(['\r', '\n']) {
                context.suppressed = true;
                continue;
            }
            let mut decoder = Normalizer::new(Arc::new(Self::default()));
            let mut records = decoder.feed(secret.as_bytes());
            records.extend(decoder.finish());
            let text: String = records.iter().flatten().map(|p| p.text.as_str()).collect();
            if text.is_empty() {
                context.suppressed = true;
                continue;
            }
            context.keep = context.keep.max(text.len().saturating_sub(1));
            context.secrets.push(text);
        }
        context.secrets.sort();
        context.secrets.dedup();
        context
    }
}
#[derive(Clone)]
struct Glyph {
    value: char,
    color: Option<Color>,
}
enum Control {
    Text,
    Escape,
    Csi(Vec<u8>),
    String { escaped: bool, count: usize },
    DropLine,
}
pub(super) struct Normalizer {
    context: Arc<Context>,
    control: Control,
    color: Option<Color>,
    utf8: Vec<u8>,
    glyphs: Vec<Glyph>,
    bytes: usize,
    cr: bool,
    line_started: bool,
    emitted: bool,
    reported: bool,
}
impl Normalizer {
    pub(super) fn new(context: Arc<Context>) -> Self {
        Self {
            context,
            control: Control::Text,
            color: None,
            utf8: Vec::new(),
            glyphs: Vec::new(),
            bytes: 0,
            cr: false,
            line_started: false,
            emitted: false,
            reported: false,
        }
    }
    pub(super) fn feed(&mut self, input: &[u8]) -> Vec<Vec<Part>> {
        let mut out = Vec::new();
        if self.context.suppressed {
            if !self.reported && !input.is_empty() {
                out.push(vec![Part {
                    text: "日志正文已隐藏：凭据无法在有界窗口内安全脱敏".into(),
                    color: None,
                }]);
                self.reported = true;
            }
            return out;
        }
        for &byte in input {
            if byte == b'\n' || byte == b'\r' {
                if byte == b'\n' && self.cr {
                    self.cr = false;
                    continue;
                }
                self.flush_utf8();
                self.flush(true, &mut out);
                if !self.line_started && !self.emitted {
                    out.push(Vec::new());
                }
                self.control = Control::Text;
                self.color = None;
                self.line_started = false;
                self.emitted = false;
                self.cr = byte == b'\r';
                continue;
            }
            self.cr = false;
            self.line_started = true;
            let control = std::mem::replace(&mut self.control, Control::Text);
            self.control = match control {
                Control::Text => {
                    if byte == 0x1b {
                        self.flush_utf8();
                        Control::Escape
                    } else {
                        self.text_byte(byte);
                        Control::Text
                    }
                }
                Control::Escape => match byte {
                    b'[' => Control::Csi(Vec::new()),
                    b']' | b'P' | b'^' | b'_' => Control::String {
                        escaped: false,
                        count: 0,
                    },
                    0x20..=0x2f => Control::Escape,
                    _ => Control::Text,
                },
                Control::Csi(mut parameters) => {
                    if (0x40..=0x7e).contains(&byte) {
                        if byte == b'm' {
                            self.sgr(&parameters);
                        }
                        Control::Text
                    } else if parameters.len() >= 256 {
                        Control::DropLine
                    } else if (0x20..=0x3f).contains(&byte) {
                        parameters.push(byte);
                        Control::Csi(parameters)
                    } else {
                        Control::DropLine
                    }
                }
                Control::String { escaped, count } => {
                    if byte == 7 || (escaped && byte == b'\\') {
                        Control::Text
                    } else if count >= 256 {
                        Control::DropLine
                    } else {
                        Control::String {
                            escaped: byte == 0x1b,
                            count: count + 1,
                        }
                    }
                }
                Control::DropLine => Control::DropLine,
            };
            if self.bytes >= RECORD_BYTES + self.context.keep + 4 {
                self.flush(false, &mut out);
            }
        }
        out
    }
    fn text_byte(&mut self, byte: u8) {
        if byte < 0x20 || byte == 0x7f {
            self.flush_utf8();
            if byte == b'\t' {
                self.glyph('\t');
            }
            return;
        }
        if self.utf8.is_empty() && byte.is_ascii() {
            self.glyph(byte as char);
            return;
        }
        self.utf8.push(byte);
        loop {
            match std::str::from_utf8(&self.utf8) {
                Ok(text) => {
                    let values: Vec<_> = text.chars().collect();
                    self.utf8.clear();
                    for value in values {
                        self.glyph(value);
                    }
                    break;
                }
                Err(e) if e.error_len().is_none() && e.valid_up_to() == 0 => break,
                Err(e) => {
                    let valid = e.valid_up_to();
                    let values: Vec<_> = std::str::from_utf8(&self.utf8[..valid])
                        .unwrap()
                        .chars()
                        .collect();
                    for value in values {
                        self.glyph(value);
                    }
                    self.utf8.drain(..valid + e.error_len().unwrap_or(0));
                    if e.error_len().is_some() {
                        self.glyph('\u{fffd}');
                    }
                    if self.utf8.is_empty() {
                        break;
                    }
                }
            }
        }
    }
    fn glyph(&mut self, value: char) {
        if !value.is_control() || value == '\t' {
            self.bytes += value.len_utf8();
            self.glyphs.push(Glyph {
                value,
                color: self.color,
            });
        }
    }
    fn flush_utf8(&mut self) {
        if !self.utf8.is_empty() {
            self.utf8.clear();
            self.glyph('\u{fffd}');
        }
    }
    fn sgr(&mut self, bytes: &[u8]) {
        let Ok(text) = std::str::from_utf8(bytes) else {
            return;
        };
        let groups: Vec<_> = text.split(';').collect();
        let mut i = 0;
        while i < groups.len() {
            let group = groups[i];
            i += 1;
            if group.contains(':') {
                let values: Vec<_> = group.split(':').collect();
                self.extended(&values);
                continue;
            }
            let number = if group.is_empty() {
                0
            } else {
                let Ok(n) = group.parse::<u16>() else {
                    continue;
                };
                n
            };
            match number {
                0 | 39 => self.color = None,
                30..=37 => self.color = basic((number - 30) as u8),
                90..=97 => self.color = basic((number - 90) as u8),
                38 | 48 | 58 => {
                    let count = match groups.get(i).copied() {
                        Some("5") => 2,
                        Some("2") => 4,
                        _ => {
                            break;
                        }
                    };
                    let end = (i + count).min(groups.len());
                    if number == 38 && end - i == count {
                        let mut values = vec!["38"];
                        values.extend_from_slice(&groups[i..end]);
                        self.extended(&values);
                    }
                    i = end;
                }
                _ => {}
            }
        }
    }
    fn extended(&mut self, values: &[&str]) {
        if values.first() != Some(&"38") {
            return;
        }
        let rgb = match values {
            [_, "5", n] => n.parse::<u8>().ok().map(indexed),
            [_, "2", r, g, b] | [_, "2", "", r, g, b] | [_, "2", "0", r, g, b] => r
                .parse::<u8>()
                .ok()
                .zip(g.parse::<u8>().ok())
                .zip(b.parse::<u8>().ok())
                .map(|((r, g), b)| (r, g, b)),
            _ => None,
        };
        if let Some(rgb) = rgb {
            self.color = classify(rgb);
        }
    }
    fn flush(&mut self, all: bool, out: &mut Vec<Vec<Part>>) {
        if self.glyphs.is_empty() {
            return;
        }
        let text: String = self.glyphs.iter().map(|g| g.value).collect();
        let mut ranges = Vec::new();
        for secret in &self.context.secrets {
            let mut offset = 0;
            while let Some(found) = text[offset..].find(secret) {
                let start = offset + found;
                ranges.push((start, start + secret.len()));
                offset = start + text[start..].chars().next().unwrap().len_utf8();
            }
        }
        ranges.sort_unstable();
        let mut merged: Vec<(usize, usize)> = Vec::new();
        for (start, end) in ranges {
            if let Some(last) = merged.last_mut().filter(|last| start <= last.1) {
                last.1 = last.1.max(end);
            } else {
                merged.push((start, end));
            }
        }
        let mut cut = if all {
            text.len()
        } else {
            text.len()
                .saturating_sub(self.context.keep)
                .min(RECORD_BYTES)
        };
        while !text.is_char_boundary(cut) {
            cut -= 1;
        }
        for &(start, end) in &merged {
            if start < cut && end > cut {
                cut = start;
                break;
            }
        }
        if cut == 0 {
            return;
        }
        let count = self
            .glyphs
            .iter()
            .scan(0, |pos, g| {
                *pos += g.value.len_utf8();
                Some(*pos)
            })
            .take_while(|pos| *pos <= cut)
            .count();
        let mut styled = Vec::new();
        let mut offset = 0;
        let mut range = 0;
        for glyph in self.glyphs.drain(..count) {
            while range < merged.len() && offset >= merged[range].1 {
                range += 1;
            }
            if let Some(&(start, end)) = merged.get(range) {
                if offset == start {
                    for value in "[已隐藏]".chars() {
                        styled.push(Glyph { value, color: None });
                    }
                }
                if offset >= start && offset < end {
                    offset += glyph.value.len_utf8();
                    continue;
                }
            }
            offset += glyph.value.len_utf8();
            styled.push(glyph);
        }
        self.bytes -= cut;
        let mut parts = Vec::new();
        let mut bytes = 0;
        for glyph in styled {
            if bytes + glyph.value.len_utf8() > RECORD_BYTES {
                emit(&mut parts, out);
                bytes = 0;
            }
            bytes += glyph.value.len_utf8();
            if let Some(last) = parts
                .last_mut()
                .filter(|p: &&mut Part| p.color == glyph.color)
            {
                last.text.push(glyph.value);
            } else {
                parts.push(Part {
                    text: glyph.value.to_string(),
                    color: glyph.color,
                });
            }
        }
        if !parts.is_empty() {
            emit(&mut parts, out);
            self.emitted = true;
        }
    }
    pub(super) fn finish(&mut self) -> Vec<Vec<Part>> {
        let mut out = Vec::new();
        self.flush_utf8();
        self.flush(true, &mut out);
        out
    }
}
fn emit(parts: &mut Vec<Part>, out: &mut Vec<Vec<Part>>) {
    if parts.len() > PARTS {
        let text = parts.iter().map(|p| p.text.as_str()).collect();
        parts.clear();
        parts.push(Part { text, color: None });
    }
    out.push(std::mem::take(parts));
}
fn basic(index: u8) -> Option<Color> {
    match index % 8 {
        0 => None,
        1 => Some(Color::Red),
        2 => Some(Color::Green),
        3 => Some(Color::Yellow),
        4 => Some(Color::Blue),
        5 => Some(Color::Purple),
        6 => Some(Color::Cyan),
        _ => Some(Color::Muted),
    }
}
fn indexed(n: u8) -> (u8, u8, u8) {
    const BASIC: [(u8, u8, u8); 16] = [
        (0, 0, 0),
        (128, 0, 0),
        (0, 128, 0),
        (128, 128, 0),
        (0, 0, 128),
        (128, 0, 128),
        (0, 128, 128),
        (192, 192, 192),
        (128, 128, 128),
        (255, 0, 0),
        (0, 255, 0),
        (255, 255, 0),
        (0, 0, 255),
        (255, 0, 255),
        (0, 255, 255),
        (255, 255, 255),
    ];
    if n < 16 {
        BASIC[n as usize]
    } else if n >= 232 {
        let v = 8 + (n - 232) * 10;
        (v, v, v)
    } else {
        let n = n - 16;
        let level = |v| if v == 0 { 0 } else { 55 + v * 40 };
        (level(n / 36), level(n / 6 % 6), level(n % 6))
    }
}
fn classify((r, g, b): (u8, u8, u8)) -> Option<Color> {
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    if max - min < 24 {
        return if max < 80 { None } else { Some(Color::Muted) };
    }
    let (r, g, b) = (r as f32, g as f32, b as f32);
    let delta = max as f32 - min as f32;
    let hue = if max as f32 == r {
        ((g - b) / delta).rem_euclid(6.0)
    } else if max as f32 == g {
        (b - r) / delta + 2.0
    } else {
        (r - g) / delta + 4.0
    };
    Some(match ((hue * 60.0 + 30.0) / 60.0) as u8 % 6 {
        0 => Color::Red,
        1 => Color::Yellow,
        2 => Color::Green,
        3 => Color::Cyan,
        4 => Color::Blue,
        _ => Color::Purple,
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    fn decode(bytes: &[u8], split: usize, secrets: Vec<String>) -> Vec<Vec<Part>> {
        let mut n = Normalizer::new(Arc::new(Context::new(secrets)));
        let mut out = Vec::new();
        for chunk in bytes.chunks(split) {
            out.extend(n.feed(chunk));
        }
        out.extend(n.finish());
        out
    }
    fn text(records: &[Vec<Part>]) -> String {
        records.iter().flatten().map(|p| p.text.as_str()).collect()
    }
    #[test]
    fn every_byte_boundary_preserves_unicode_colors_and_redaction() {
        let input = "\x1b[36mINFO\x1b[0m 中文👩‍💻 demo-\x1b[38;5;149mtoken\x1b[0m\r\nnext";
        let expected = decode(input.as_bytes(), 1000, vec!["demo-token".into()]);
        assert_eq!(text(&expected), "INFO 中文👩‍💻 [已隐藏]next");
        for split in 1..input.len() {
            assert_eq!(
                decode(input.as_bytes(), split, vec!["demo-token".into()]),
                expected
            );
        }
        assert_eq!(expected[0][0].color, Some(Color::Cyan));
        assert_eq!(expected[1][0].color, None);
    }
    #[test]
    fn long_lines_redact_across_output_boundaries_and_stay_bounded() {
        let input = format!(
            "{}demo-\x1b[31mtoken\x1b[0m{}中",
            "a".repeat(8190),
            "z".repeat(10000)
        );
        let out = decode(input.as_bytes(), 1, vec!["demo-token".into()]);
        assert_eq!(
            text(&out),
            format!("{}[已隐藏]{}中", "a".repeat(8190), "z".repeat(10000))
        );
        assert!(out
            .iter()
            .all(|p| p.iter().map(|p| p.text.len()).sum::<usize>() <= RECORD_BYTES));
    }
    #[test]
    fn controls_styles_and_literal_text_have_no_terminal_effects() {
        let input = b"\x1b[48;2;0;0;0mnormal\x1b[38;2;255;0;0mred\x1b[39mplain\x1b]8;;https://example.com\x07link\x1b]8;;\x1b\\<b>\\u001b[31m\rnext\r\nlast\t\0";
        let out = decode(input, 1, vec![]);
        assert_eq!(text(&out), "normalredplainlink<b>\\u001b[31mnextlast\t");
        assert_eq!(out.len(), 3);
        assert_eq!(out[0][0].color, None);
        assert_eq!(out[0][1].color, Some(Color::Red));
        let broken = format!("before\x1b]{}\nvisible", "x".repeat(10000));
        assert_eq!(text(&decode(broken.as_bytes(), 3, vec![])), "beforevisible");
    }
    #[test]
    fn too_many_parts_fall_back_and_suppression_is_explicit() {
        let input = "\x1b[31mr\x1b[32mg".repeat(100);
        let out = decode(input.as_bytes(), 10, vec![]);
        assert_eq!(out[0].len(), 1);
        assert_eq!(out[0][0].color, None);
        assert_eq!(text(&out), "rg".repeat(100));
        let out = decode(b"private\nmore", 1, vec!["s".repeat(9000)]);
        assert_eq!(out.len(), 1);
        assert!(text(&out).contains("已隐藏"));
    }
}
