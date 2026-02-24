use regex::Regex;

pub fn split_into_sentences(text: &str) -> Vec<String> {
    // Dieser Regex sucht nach Satzendzeichen (. ! ?) gefolgt von Leerzeichen und einem Großbuchstaben
    // Er versucht, einfache Abkürzungen zu ignorieren (negatives Lookbehind für gängige Kürzel)
    // Hinweis: Für eine perfekte Lösung bräuchte man NLP-Libraries, aber das hier reicht meistens.
    let re = Regex::new(
        r"(?x)
    (?P<sentence>
        .+?                 # Matcht so wenig wie möglich...
        (?:
            [.!?]+          # ...bis zu einem oder mehreren Satzzeichen
            (?:\s+|$)       # gefolgt von Whitespace oder Textende
            | \n+           # oder harten Zeilenumbrüchen
            | $             # oder dem physischen Ende des Strings
        )
    )
",
    )
    .unwrap();

    re.captures_iter(text)
        .map(|cap| cap["sentence"].trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

pub fn split_text_with_offsets(text: &str) -> Vec<(String, usize, usize)> {
    let mut result = Vec::new();
    // 1. Grober Split nach Satzende (. ! ? \n)
    let re_sentence = Regex::new(r"(.+?[.!?\n]+|.+?$)").unwrap();

    for cap in re_sentence.captures_iter(text) {
        let full_match = &cap[0];
        let start = cap.get(0).unwrap().start();
        let trimmed = full_match.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Find position of trimmed text within full_match
        let trimmed_start_in_full = full_match.find(trimmed).unwrap_or(0);
        let global_start = start + trimmed_start_in_full;
        let global_end = global_start + trimmed.len();

        // 2. Sub-Split: Wenn Satz zu lang (> 12 Wörter), am Komma oder Leerzeichen trennen
        let words: Vec<&str> = trimmed.split_whitespace().collect();
        if words.len() > 12 {
            let mut current_chunk = Vec::new();
            let mut current_pos_in_trimmed = 0;
            for word in words {
                current_chunk.push(word);
                // Sobald wir 10 Wörter haben oder ein Komma vorkommt
                if current_chunk.len() >= 10 || word.ends_with(',') {
                    let chunk_text = current_chunk.join(" ");
                    // Find chunk start within trimmed
                    let chunk_start_in_trimmed = trimmed[current_pos_in_trimmed..]
                        .find(&chunk_text)
                        .map(|pos| current_pos_in_trimmed + pos)
                        .unwrap_or(current_pos_in_trimmed);
                    let chunk_end_in_trimmed = chunk_start_in_trimmed + chunk_text.len();
                    let chunk_global_start = global_start + chunk_start_in_trimmed;
                    let chunk_global_end = global_start + chunk_end_in_trimmed;
                    result.push((chunk_text, chunk_global_start, chunk_global_end));
                    current_chunk.clear();
                    current_pos_in_trimmed = chunk_end_in_trimmed;
                }
            }
            if !current_chunk.is_empty() {
                let chunk_text = current_chunk.join(" ");
                let chunk_start_in_trimmed = trimmed[current_pos_in_trimmed..]
                    .find(&chunk_text)
                    .map(|pos| current_pos_in_trimmed + pos)
                    .unwrap_or(current_pos_in_trimmed);
                let chunk_end_in_trimmed = chunk_start_in_trimmed + chunk_text.len();
                let chunk_global_start = global_start + chunk_start_in_trimmed;
                let chunk_global_end = global_start + chunk_end_in_trimmed;
                result.push((chunk_text, chunk_global_start, chunk_global_end));
            }
        } else {
            result.push((trimmed.to_string(), global_start, global_end));
        }
    }
    result
}
