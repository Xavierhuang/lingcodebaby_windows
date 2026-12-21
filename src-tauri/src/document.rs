//! Extract only the main Word document. No macros, network relationships,
//! embedded objects or archive paths are opened.
use quick_xml::{events::Event, Reader};
use std::io::{Cursor, Read};

const MAX_XML: u64 = 8 * 1024 * 1024;
const MAX_TEXT: usize = 1024 * 1024;

pub fn word_text(bytes: &[u8]) -> Result<String, String> {
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes))
        .map_err(|_| "Choose an unencrypted .docx file.")?;
    let entry = zip
        .by_name("word/document.xml")
        .map_err(|_| "Missing Word document body.")?;
    if entry.size() > MAX_XML {
        return Err("The Word document is too large.".into());
    }
    let mut xml = Vec::new();
    entry
        .take(MAX_XML + 1)
        .read_to_end(&mut xml)
        .map_err(|e| e.to_string())?;
    if xml.len() as u64 > MAX_XML {
        return Err("The Word document is too large.".into());
    }
    parse(&xml)
}

fn parse(xml: &[u8]) -> Result<String, String> {
    let mut reader = Reader::from_reader(xml);
    let mut text = String::new();
    let mut in_text = false;
    let mut depth = 0;
    loop {
        match reader.read_event().map_err(|e| e.to_string())? {
            Event::Start(tag) => {
                depth += 1;
                if depth > 256 {
                    return Err("The Word document is nested too deeply.".into());
                }
                in_text = tag.local_name().as_ref() == b"t";
            }
            Event::Empty(tag) => match tag.local_name().as_ref() {
                b"tab" => text.push('\t'),
                b"br" | b"cr" => text.push('\n'),
                _ => {}
            },
            Event::Text(t) if in_text => text.push_str(&t.decode().map_err(|e| e.to_string())?),
            Event::CData(t) if in_text => text.push_str(&t.decode().map_err(|e| e.to_string())?),
            Event::GeneralRef(r) if in_text => {
                if let Some(c) = r.resolve_char_ref().map_err(|e| e.to_string())? {
                    text.push(c);
                } else {
                    let name = r.decode().map_err(|e| e.to_string())?;
                    text.push_str(
                        quick_xml::escape::resolve_xml_entity(&name)
                            .ok_or("Unsupported XML reference.")?,
                    );
                }
            }
            Event::End(tag) => {
                depth -= 1;
                if tag.local_name().as_ref() == b"p" {
                    text.push('\n');
                }
                in_text = false;
            }
            Event::DocType(_) => return Err("Unsupported Word document XML.".into()),
            Event::Eof => break,
            _ => {}
        }
        if text.len() > MAX_TEXT {
            return Err("Extracted text exceeds 1 MiB. Attach a shorter excerpt.".into());
        }
    }
    if depth != 0 {
        return Err("Incomplete Word document.".into());
    }
    if text.trim().is_empty() {
        return Err("No readable text found in this Word document.".into());
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    #[test]
    fn word_paragraphs_runs_tabs_and_entities() {
        let mut zip = zip::ZipWriter::new(Cursor::new(Vec::new()));
        zip.start_file(
            "word/document.xml",
            zip::write::SimpleFileOptions::default(),
        )
        .unwrap();
        zip.write_all(br#"<w:document><w:body><w:p><w:r><w:t>R&amp;D</w:t><w:tab/><w:t>&#x4e2d;</w:t><w:br/><w:t>Next</w:t></w:r></w:p><w:p><w:r><w:t>Last</w:t></w:r></w:p></w:body></w:document>"#).unwrap();
        assert_eq!(
            word_text(&zip.finish().unwrap().into_inner()).unwrap(),
            "R&D\t中\nNext\nLast\n"
        );
    }
    #[test]
    fn reject_missing_invalid_empty_or_excessive_input() {
        assert!(word_text(b"not a zip").is_err());
        assert!(parse(b"<w:document/>").is_err());
        assert!(parse(b"<w:t>partial").is_err());
        assert!(parse(b"<!DOCTYPE doc><w:t>text</w:t>").is_err());
        assert!(parse(format!("<w:t>{}</w:t>", "A".repeat(MAX_TEXT + 1)).as_bytes()).is_err());
    }
}
