//! A terminal character set other than UTF-8, for a legacy host or device
//! (an old UNIX server in EUC-KR): what it sends is turned into UTF-8 as it
//! is read, before anything looks at it (the screen, the log, a paste
//! waiting for its prompt, auto-fill), and what is typed is turned back into
//! its bytes on the way out. Telnet and serial only: ssh.exe hands over its
//! console's text, already decoded as UTF-8.
//!
//! Windows' own code pages do the conversion (no tables of our own). A
//! double-byte character that a read cuts in two waits for the next read.

use std::borrow::Cow;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Globalization::{IsDBCSLeadByteEx, MultiByteToWideChar, WideCharToMultiByte};

/// The character sets a session can choose (sessionEditor.ts CHARSETS).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Charset {
    #[default]
    Utf8,
    /// Korean: EUC-KR, as Windows' code page 949 (its superset).
    EucKr,
    ShiftJis,
    Gbk,
    Big5,
}

impl Charset {
    /// A session's setting: empty (or "utf-8") is UTF-8; an unknown name is
    /// refused rather than shown as UTF-8.
    pub fn parse(name: &str) -> Result<Self, String> {
        match name.trim().to_ascii_lowercase().as_str() {
            "" | "utf-8" | "utf8" => Ok(Self::Utf8),
            "euc-kr" => Ok(Self::EucKr),
            "shift_jis" => Ok(Self::ShiftJis),
            "gbk" => Ok(Self::Gbk),
            "big5" => Ok(Self::Big5),
            _ => Err(format!("지원하지 않는 문자 인코딩입니다: {name}")),
        }
    }

    fn code_page(self) -> Option<u32> {
        match self {
            Self::Utf8 => None,
            Self::EucKr => Some(949),
            Self::ShiftJis => Some(932),
            Self::Gbk => Some(936),
            Self::Big5 => Some(950),
        }
    }

    /// Typed text (UTF-8) as the bytes the host expects. A character its
    /// character set lacks becomes "?". Callers send whole characters (a
    /// paste paced by the character too: paste::utf8_chunks).
    pub fn encode(self, text: &[u8]) -> Cow<'_, [u8]> {
        let Some(cp) = self.code_page() else { return Cow::Borrowed(text) };
        if text.is_ascii() {
            return Cow::Borrowed(text);
        }
        let wide: Vec<u16> = String::from_utf8_lossy(text).encode_utf16().collect();
        let Ok(len) = i32::try_from(wide.len()) else { return Cow::Owned(question_marks(text)) };
        // SAFETY: `wide` holds `len` UTF-16 units; a null output buffer of size 0 asks for the size.
        let need = unsafe { WideCharToMultiByte(cp, 0, wide.as_ptr(), len, null_mut(), 0, null(), null_mut()) };
        if need <= 0 {
            return Cow::Owned(question_marks(text));
        }
        let mut out = vec![0u8; need as usize];
        // SAFETY: `out` has room for `need` bytes, the size Windows asked for.
        let n = unsafe { WideCharToMultiByte(cp, 0, wide.as_ptr(), len, out.as_mut_ptr(), need, null(), null_mut()) };
        out.truncate(usize::try_from(n).unwrap_or(0));
        Cow::Owned(out)
    }
}

/// The text with every non-ASCII character as "?" (Windows refused it).
fn question_marks(text: &[u8]) -> Vec<u8> {
    String::from_utf8_lossy(text).chars().map(|c| if c.is_ascii() { c as u8 } else { b'?' }).collect()
}

/// A host's output in its character set, turned into UTF-8 read by read.
pub struct Decoder {
    cp: u32,
    /// Bytes 0x80..=0xFF that begin a double-byte character in this code page.
    leads: [bool; 128],
    /// A first byte that ended the last read: half of a character.
    lead: Option<u8>,
}

impl Decoder {
    /// None for UTF-8: there is nothing to do.
    pub fn new(charset: Charset) -> Option<Self> {
        let cp = charset.code_page()?;
        let mut leads = [false; 128];
        for (i, lead) in leads.iter_mut().enumerate() {
            // SAFETY: plain query of the code page's lead-byte ranges.
            *lead = unsafe { IsDBCSLeadByteEx(cp, 0x80 + i as u8) } != 0;
        }
        Some(Self { cp, leads, lead: None })
    }

    fn is_lead(&self, b: u8) -> bool {
        b >= 0x80 && self.leads[usize::from(b - 0x80)]
    }

    /// One read's bytes as UTF-8 (ASCII, most of any output, as it is).
    pub fn decode<'a>(&mut self, bytes: &'a [u8]) -> Cow<'a, [u8]> {
        if self.lead.is_none() && bytes.is_ascii() {
            return Cow::Borrowed(bytes);
        }
        let mut input = Vec::with_capacity(bytes.len() + 1);
        input.extend(self.lead.take());
        input.extend_from_slice(bytes);
        let mut out = Vec::with_capacity(input.len() * 3 / 2);
        // `run..i`: bytes checked and not yet converted.
        let (mut run, mut i) = (0, 0);
        while i < input.len() {
            if !self.is_lead(input[i]) {
                i += 1;
                continue;
            }
            match input.get(i + 1) {
                // The read ended inside the character: its second byte comes next.
                None => {
                    self.lead = Some(input[i]);
                    break;
                }
                // A second byte is never a control character or a digit: a lone
                // first byte (line noise) shows as such, and an escape sequence
                // right after it is kept whole.
                Some(&next) if next < 0x40 => {
                    self.convert(&input[run..i], &mut out);
                    out.extend_from_slice("\u{FFFD}".as_bytes());
                    i += 1;
                    run = i;
                }
                Some(_) => i += 2,
            }
        }
        self.convert(&input[run..i], &mut out);
        Cow::Owned(out)
    }

    /// Whole characters of this code page, appended as UTF-8.
    fn convert(&self, bytes: &[u8], out: &mut Vec<u8>) {
        if bytes.is_ascii() {
            out.extend_from_slice(bytes);
            return;
        }
        let Ok(len) = i32::try_from(bytes.len()) else { return out.extend_from_slice(String::from_utf8_lossy(bytes).as_bytes()) };
        // SAFETY: `bytes` holds `len` bytes; a null output buffer of size 0 asks for the size.
        let need = unsafe { MultiByteToWideChar(self.cp, 0, bytes.as_ptr(), len, null_mut(), 0) };
        if need <= 0 {
            return out.extend_from_slice(String::from_utf8_lossy(bytes).as_bytes());
        }
        let mut wide = vec![0u16; need as usize];
        // SAFETY: `wide` has room for `need` units, the size Windows asked for.
        let n = unsafe { MultiByteToWideChar(self.cp, 0, bytes.as_ptr(), len, wide.as_mut_ptr(), need) };
        wide.truncate(usize::try_from(n).unwrap_or(0));
        out.extend_from_slice(String::from_utf16_lossy(&wide).as_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode_all(charset: Charset, reads: &[&[u8]]) -> String {
        let mut d = Decoder::new(charset).unwrap();
        let mut out = Vec::new();
        for r in reads {
            out.extend_from_slice(&d.decode(r));
        }
        String::from_utf8(out).unwrap()
    }

    #[test]
    fn parses_names() {
        assert_eq!(Charset::parse(""), Ok(Charset::Utf8));
        assert_eq!(Charset::parse("UTF-8"), Ok(Charset::Utf8));
        assert_eq!(Charset::parse("EUC-KR"), Ok(Charset::EucKr));
        assert_eq!(Charset::parse("shift_jis"), Ok(Charset::ShiftJis));
        assert_eq!(Charset::parse("gbk"), Ok(Charset::Gbk));
        assert_eq!(Charset::parse("big5"), Ok(Charset::Big5));
        assert!(Charset::parse("latin1").is_err());
        assert!(Decoder::new(Charset::Utf8).is_none());
    }

    #[test]
    fn decodes_euc_kr() {
        // "안녕 ls" in EUC-KR.
        assert_eq!(decode_all(Charset::EucKr, &[&[0xBE, 0xC8, 0xB3, 0xE7, b' ', b'l', b's']]), "안녕 ls");
    }

    #[test]
    fn keeps_a_character_cut_by_a_read() {
        assert_eq!(decode_all(Charset::EucKr, &[&[b'a', 0xBE], &[0xC8, b'!']]), "a안!");
        assert_eq!(decode_all(Charset::EucKr, &[&[0xBE], &[], &[0xC8]]), "안");
    }

    #[test]
    fn ascii_passes_through_unchanged() {
        let mut d = Decoder::new(Charset::EucKr).unwrap();
        let text = b"\x1b[1;32mok\x1b[0m\r\n";
        assert!(matches!(d.decode(text), Cow::Borrowed(b) if b == text));
    }

    #[test]
    fn a_lone_first_byte_keeps_the_escape_after_it() {
        assert_eq!(decode_all(Charset::EucKr, &[&[0xBE, 0x1B, b'[', b'm', b'x']]), "\u{FFFD}\x1b[mx");
    }

    #[test]
    fn decodes_other_code_pages() {
        // "日本" and half-width katakana "ｱ" (one byte) in Shift_JIS.
        assert_eq!(decode_all(Charset::ShiftJis, &[&[0x93, 0xFA, 0x96, 0x7B, 0xB1]]), "日本ｱ");
        // "中文" in GBK and in Big5.
        assert_eq!(decode_all(Charset::Gbk, &[&[0xD6, 0xD0, 0xCE, 0xC4]]), "中文");
        assert_eq!(decode_all(Charset::Big5, &[&[0xA4, 0xA4, 0xA4, 0xE5]]), "中文");
    }

    #[test]
    fn encodes_typed_text() {
        assert_eq!(&*Charset::EucKr.encode("안녕 hi".as_bytes()), &[0xBE, 0xC8, 0xB3, 0xE7, b' ', b'h', b'i']);
        assert_eq!(&*Charset::Utf8.encode("안녕".as_bytes()), "안녕".as_bytes());
        assert!(matches!(Charset::EucKr.encode(b"ls -al\r"), Cow::Borrowed(_)));
        // Not in EUC-KR: a question mark (or one per UTF-16 unit), never other bytes.
        let emoji = Charset::EucKr.encode("😀".as_bytes());
        assert!(!emoji.is_empty() && emoji.iter().all(|&b| b == b'?'), "{emoji:?}");
    }
}
