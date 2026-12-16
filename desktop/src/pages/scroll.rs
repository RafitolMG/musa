//! Every page opens at the top, and back or forward finds it where it was
//! left, as the web's ScrollManager does.

use crate::app::App;
use crate::*;
use slint::ComponentHandle;

impl App {
    /// The page on screen is about to go: keep how far down it was.
    pub fn keep_scroll(&self) {
        let y = self.ui().global::<Nav>().get_scroll_y();
        let route = self.current();
        let mut s = self.scrolls.borrow_mut();
        if s.len() > 256 {
            s.clear();
        }
        s.insert(route, y);
    }

    /// The page now on screen: from the top, or where it was left when
    /// coming `back` (or forward) to it.
    pub fn show_scroll(&self, back: bool) {
        let y = if back { self.scrolls.borrow().get(&self.current()).copied().unwrap_or(0.0) } else { 0.0 };
        let ui = self.ui();
        let g = ui.global::<Nav>();
        g.set_scroll_to(y);
        g.set_scroll_gen(g.get_scroll_gen() + 1);
    }
}
