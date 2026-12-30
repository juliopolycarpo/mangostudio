//! Text for PowerShell scripts, spelled so Windows PowerShell 5.1 and PowerShell 7 read it alike.

/// Quotes `text` as a PowerShell single-quoted literal.
///
/// PowerShell takes the four typographic single quotes for the ASCII one, so the apostrophe of
/// `C:\Users\D’Angelo` would end the literal too. Each is doubled.
///
/// Usage: `ps_quote("O'Brien")` is `'O''Brien'`.
pub(crate) fn ps_quote(text: &str) -> String {
    let mut literal = String::with_capacity(text.len() + 2);
    literal.push('\'');
    for character in text.chars() {
        if matches!(character, '\'' | '\u{2018}'..='\u{201B}') {
            literal.push(character);
        }
        literal.push(character);
    }
    literal.push('\'');
    literal
}

#[cfg(test)]
mod tests {
    use super::ps_quote;

    #[test]
    fn doubles_every_character_powershell_reads_as_a_single_quote() {
        for (text, expected) in [
            (r"C:\plain path", r"'C:\plain path'"),
            ("O'Brien", "'O''Brien'"),
            (
                "a\u{2018}b\u{2019}c",
                "'a\u{2018}\u{2018}b\u{2019}\u{2019}c'",
            ),
            (
                "a\u{201A}b\u{201B}c",
                "'a\u{201A}\u{201A}b\u{201B}\u{201B}c'",
            ),
            // The prime and the full-width apostrophe are ordinary characters to PowerShell.
            ("5\u{2032}\u{FF07}", "'5\u{2032}\u{FF07}'"),
        ] {
            assert_eq!(ps_quote(text), expected, "literal for {text:?}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_powershell_reads_the_literal_back_as_the_same_text() {
        let text = "D'\u{2018}\u{2019}\u{201A}\u{201B}Angelo";
        let script = format!(
            "[Console]::Out.Write((({}).ToCharArray() | ForEach-Object {{ '{{0:X4}}' -f [int]$_ }}) -join ' ')",
            ps_quote(text)
        );
        let output = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .output()
            .expect("expected powershell.exe to start");
        let expected: Vec<String> = text
            .encode_utf16()
            .map(|unit| format!("{unit:04X}"))
            .collect();
        assert_eq!(
            String::from_utf8_lossy(&output.stdout),
            expected.join(" "),
            "stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
}
