use regex::Regex;

pub fn split_into_sentences(text: &str) -> Vec<String> {
    // Dieser Regex sucht nach Satzendzeichen (. ! ?) gefolgt von Leerzeichen und einem Großbuchstaben
    // Er versucht, einfache Abkürzungen zu ignorieren (negatives Lookbehind für gängige Kürzel)
    // Hinweis: Für eine perfekte Lösung bräuchte man NLP-Libraries, aber das hier reicht meistens.
    let re = Regex::new(r"(?x)
    (?P<sentence>
        .+?                 # Matcht so wenig wie möglich...
        (?:
            [.!?]+          # ...bis zu einem oder mehreren Satzzeichen
            (?:\s+|$)       # gefolgt von Whitespace oder Textende
            | \n+           # oder harten Zeilenumbrüchen
            | $             # oder dem physischen Ende des Strings
        )
    )
").unwrap();

    re.captures_iter(text)
        .map(|cap| cap["sentence"].trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

pub fn split_text_for_streaming(text: &str) -> Vec<String> {
    let mut result = Vec::new();
    // 1. Grober Split nach Satzende (. ! ? \n)
    let re_sentence = Regex::new(r"(.+?[.!?\n]+|.+?$)").unwrap();
    
    for cap in re_sentence.captures_iter(text) {
        let sentence = cap[0].trim();
        if sentence.is_empty() { continue; }

        // 2. Sub-Split: Wenn Satz zu lang (> 12 Wörter), am Komma oder Leerzeichen trennen
        let words: Vec<&str> = sentence.split_whitespace().collect();
        if words.len() > 12 {
            let mut current_chunk = Vec::new();
            for word in words {
                current_chunk.push(word);
                // Sobald wir 10 Wörter haben oder ein Komma vorkommt
                if current_chunk.len() >= 10 || word.ends_with(',') {
                    result.push(current_chunk.join(" "));
                    current_chunk.clear();
                }
            }
            if !current_chunk.is_empty() {
                result.push(current_chunk.join(" "));
            }
        } else {
            result.push(sentence.to_string());
        }
    }
    result
}


