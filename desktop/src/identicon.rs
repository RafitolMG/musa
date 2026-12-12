//! HomeAuth's picture for accounts without a photo (its Identicon.tsx): a 5x5
//! grid mirrored left to right, drawn from the username. Same hash, same bits
//! and same colour pick, so the app shows what HomeAuth and the web show.

/// djb2 with xor over UTF-16 units, as `charCodeAt` walks the string in JS.
fn hash(s: &str) -> u32 {
    s.encode_utf16().fold(5381u32, |h, c| h.wrapping_mul(33) ^ c as u32)
}

/// Whether it's drawn in hot (else cool), and the 25 cells row by row.
pub fn identicon(seed: &str) -> (bool, [bool; 25]) {
    let hot = hash(seed) % 2 == 0;
    let mut b = hash(&format!("{seed}:bits"));
    let mut cells = [false; 25];
    for y in 0..5 {
        for x in 0..3 {
            let on = b & 1 == 1;
            cells[y * 5 + x] = on;
            cells[y * 5 + 4 - x] = on;
            b >>= 1;
        }
    }
    (hot, cells)
}

/// The avatar: the HomeAuth photo when there is one, the identicon under it.
pub fn face(username: &str, photo: Option<&str>) -> crate::Face {
    let (hot, cells) = identicon(username);
    crate::Face {
        photo: photo.unwrap_or_default().into(),
        hot,
        cells: slint::ModelRc::new(slint::VecModel::from(cells.to_vec())),
    }
}

#[cfg(test)]
mod tests {
    use super::identicon;

    fn rows(seed: &str) -> (bool, Vec<String>) {
        let (hot, cells) = identicon(seed);
        (hot, cells.chunks(5).map(|r| r.iter().map(|&c| if c { '#' } else { '.' }).collect()).collect())
    }

    // What HomeAuth draws for these usernames.
    #[test]
    fn matches_homeauth() {
        assert_eq!(rows("rafa"), (false, vec!["#####".into(), ".....".into(), "#...#".into(), ".###.".into(), ".#.#.".into()]));
        assert_eq!(rows("lola"), (false, vec!["#.#.#".into(), "##.##".into(), ".###.".into(), "..#..".into(), "#.#.#".into()]));
        assert_eq!(rows("Esther"), (true, vec![".###.".into(), "#...#".into(), "#...#".into(), "#####".into(), ".....".into()]));
    }
}
